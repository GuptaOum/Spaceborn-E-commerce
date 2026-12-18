# Copilot (FastAPI + LangGraph on Gemini or Bedrock), Kafka (Amazon MSK, three brokers), the analytics consumer and
# the Celery CAD worker. Internal services find each other through Cloud Map DNS: <name>.spaceborn.internal.

resource "aws_service_discovery_private_dns_namespace" "internal" {
  name        = "spaceborn.internal"
  description = "Service-to-service names inside the VPC"
  vpc         = aws_vpc.main.id
}

resource "aws_service_discovery_service" "internal" {
  for_each = toset(["api", "copilot"])
  name     = each.key

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.internal.id
    routing_policy = "MULTIVALUE"
    dns_records {
      type = "A"
      ttl  = 10
    }
  }

  # ECS reports task health to Cloud Map; unhealthy tasks are removed from DNS.
  health_check_custom_config {
    failure_threshold = 1
  }
}

locals {
  internal_domain = aws_service_discovery_private_dns_namespace.internal.name
  kafka_bootstrap = var.kafka_bootstrap
  copilot_url     = "http://copilot.${local.internal_domain}:8000"
  bedrock_region  = var.bedrock_region != "" ? var.bedrock_region : var.aws_region
  # "global.amazon.nova-2-lite-v1:0" -> "amazon.nova-2-lite-v1:0"
  copilot_base_model = replace(var.copilot_model_id, "/^(global|us|eu|apac|jp|au)\\./", "")
}

# ---------------------------------------------------------------------------------------------
# Security groups

# The API group references this one inline (catalog tools call the API directly), so this group's own
# ingress is a separate rule resource; inline rules on both sides would form a dependency cycle.
resource "aws_security_group" "copilot" {
  name        = "${local.name}-copilot"
  description = "Copilot microservice, reachable only from the API"
  vpc_id      = aws_vpc.main.id

  egress {
    description = "Bedrock (through NAT) and the catalog API"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# AgentCore takes no traffic through the VPC; the API calls it over the AWS API.
resource "aws_vpc_security_group_ingress_rule" "copilot_from_api" {
  count                        = local.copilot_on_agentcore ? 0 : 1
  security_group_id            = aws_security_group.copilot.id
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = 8000
  to_port                      = 8000
  ip_protocol                  = "tcp"
  description                  = "Chat requests from the API gateway"
}

resource "aws_security_group" "kafka" {
  name        = "${local.name}-kafka"
  description = "Amazon MSK brokers, reachable over TLS from the API, worker and consumer"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "Kafka clients (TLS, IAM sign-in)"
    from_port       = 9098
    to_port         = 9098
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id, aws_security_group.worker.id]
  }

  egress {
    description = "Inside the VPC"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = [var.vpc_cidr]
  }
}

# ---------------------------------------------------------------------------------------------
# Amazon MSK lives in its own state (terraform/kafka) so it can be created alongside this stack:
# it takes 20-30 minutes and nothing else needs to wait for it. This stack keeps the subnets and
# security group it runs in, and gets the broker addresses through var.kafka_bootstrap. Until they
# are set, events wait in the outbox and the consumers stay at zero tasks.

# ---------------------------------------------------------------------------------------------
# DynamoDB: copilot conversation memory (one item per conversation, expired by TTL)

resource "aws_dynamodb_table" "ai_memory" {
  name         = "${local.name}-ai-memory"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk"

  attribute {
    name = "pk"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = var.environment == "prod"
  }

  server_side_encryption {
    enabled = true
  }

  deletion_protection_enabled = var.environment == "prod" && !var.allow_teardown
}

data "aws_iam_policy_document" "backend_ai_memory" {
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem"]
    resources = [aws_dynamodb_table.ai_memory.arn]
  }
}

# One item per signed-in shopper: product ids, quantities and a version that stops two devices
# overwriting each other. Names, prices and stock stay in Postgres.
resource "aws_dynamodb_table" "carts" {
  name         = "${local.name}-carts"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "uid"

  attribute {
    name = "uid"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = var.environment == "prod"
  }

  server_side_encryption {
    enabled = true
  }

  deletion_protection_enabled = var.environment == "prod" && !var.allow_teardown
}

data "aws_iam_policy_document" "backend_carts" {
  statement {
    actions   = ["dynamodb:GetItem", "dynamodb:PutItem"]
    resources = [aws_dynamodb_table.carts.arn]
  }
}

resource "aws_iam_role_policy" "backend_carts" {
  name   = "carts"
  role   = aws_iam_role.backend_task.id
  policy = data.aws_iam_policy_document.backend_carts.json
}

resource "aws_iam_role_policy" "backend_ai_memory" {
  name   = "ai-memory"
  role   = aws_iam_role.backend_task.id
  policy = data.aws_iam_policy_document.backend_ai_memory.json
}

# MSK signs clients in with IAM (terraform/kafka), and these are the only Kafka permissions anything
# has: the backend's own topics and consumer groups on this stack's cluster.
locals {
  msk_arn_scope = "arn:aws:kafka:${var.aws_region}:${data.aws_caller_identity.current.account_id}"
  msk_cluster   = "${local.name}-kafka"
}

data "aws_iam_policy_document" "backend_kafka" {
  statement {
    actions   = ["kafka-cluster:Connect", "kafka-cluster:DescribeCluster", "kafka-cluster:WriteDataIdempotently"]
    resources = ["${local.msk_arn_scope}:cluster/${local.msk_cluster}/*"]
  }
  statement {
    actions = [
      "kafka-cluster:CreateTopic",
      "kafka-cluster:DescribeTopic",
      "kafka-cluster:DescribeTopicDynamicConfiguration",
      "kafka-cluster:AlterTopicDynamicConfiguration",
      "kafka-cluster:ReadData",
      "kafka-cluster:WriteData",
    ]
    resources = ["${local.msk_arn_scope}:topic/${local.msk_cluster}/*/spaceborn.*"]
  }
  statement {
    actions   = ["kafka-cluster:AlterGroup", "kafka-cluster:DescribeGroup"]
    resources = ["${local.msk_arn_scope}:group/${local.msk_cluster}/*/spaceborn-*"]
  }
}

resource "aws_iam_role_policy" "backend_kafka" {
  name   = "kafka"
  role   = aws_iam_role.backend_task.id
  policy = data.aws_iam_policy_document.backend_kafka.json
}

# ---------------------------------------------------------------------------------------------
# Shared secret between the API gateway and the copilot

resource "random_password" "copilot_token" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "copilot_token" {
  name                    = "${local.name}/copilot-token"
  description             = "Shared token the API sends to the copilot service"
  recovery_window_in_days = var.environment == "prod" ? 7 : 0
}

resource "aws_secretsmanager_secret_version" "copilot_token" {
  secret_id     = aws_secretsmanager_secret.copilot_token.id
  secret_string = random_password.copilot_token.result
}

# Gemini API key for the copilot. Terraform only creates the placeholder; store the real key with
# `ops/spaceborn.sh gemini-key`. Until then the copilot uses Bedrock.
resource "aws_secretsmanager_secret" "gemini_key" {
  name                    = "${local.name}/gemini-key"
  description             = "Gemini API key the copilot uses"
  recovery_window_in_days = var.environment == "prod" ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "gemini_key" {
  secret_id     = aws_secretsmanager_secret.gemini_key.id
  secret_string = "REPLACE_ME"

  lifecycle {
    ignore_changes = [secret_string]
  }
}

data "aws_iam_policy_document" "execution_copilot_token" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.copilot_token.arn, aws_secretsmanager_secret.gemini_key.arn]
  }
}

resource "aws_iam_role_policy" "execution_copilot_token" {
  name   = "read-copilot-token"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution_copilot_token.json
}

# ---------------------------------------------------------------------------------------------
# Task roles

resource "aws_iam_role" "copilot_task" {
  name               = "${local.name}-copilot-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

# Cross-region inference profiles route to the model in several regions, so the foundation model is
# allowed in every region, but only when called through the profile.
data "aws_iam_policy_document" "copilot_bedrock" {
  statement {
    sid       = "InferenceProfile"
    actions   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = ["arn:aws:bedrock:${local.bedrock_region}:${data.aws_caller_identity.current.account_id}:inference-profile/${var.copilot_model_id}"]
  }

  statement {
    sid     = "FoundationModelViaProfile"
    actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = [
      "arn:aws:bedrock:*::foundation-model/${local.copilot_base_model}",
      "arn:aws:bedrock:::foundation-model/${local.copilot_base_model}",
    ]
    condition {
      test     = "StringLike"
      variable = "bedrock:InferenceProfileArn"
      values   = ["arn:aws:bedrock:*:${data.aws_caller_identity.current.account_id}:inference-profile/${var.copilot_model_id}"]
    }
  }
}

resource "aws_iam_role_policy" "copilot_bedrock" {
  name   = "bedrock-chat"
  role   = aws_iam_role.copilot_task.id
  policy = data.aws_iam_policy_document.copilot_bedrock.json
}

resource "aws_iam_role" "cad_worker_task" {
  name               = "${local.name}-cad-worker-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

data "aws_iam_policy_document" "cad_worker_s3" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.uploads.arn}/*"]
  }
}

resource "aws_iam_role_policy" "cad_worker_s3" {
  name   = "read-uploads"
  role   = aws_iam_role.cad_worker_task.id
  policy = data.aws_iam_policy_document.cad_worker_s3.json
}

# ECS Exec channel for the copilot and CAD worker, only while var.enable_ecs_exec is on.
resource "aws_iam_role_policy" "ecs_exec_extra" {
  for_each = var.enable_ecs_exec ? {
    copilot    = aws_iam_role.copilot_task.id
    cad_worker = aws_iam_role.cad_worker_task.id
  } : {}
  name   = "ecs-exec"
  role   = each.value
  policy = data.aws_iam_policy_document.ecs_exec.json
}

# ---------------------------------------------------------------------------------------------
# Container settings for the new services (task definitions and services live in ecs.tf)

locals {
  copilot_environment = [
    { name = "AWS_REGION", value = var.aws_region },
    { name = "BEDROCK_REGION", value = local.bedrock_region },
    { name = "BEDROCK_CHAT_MODEL", value = var.copilot_model_id },
    { name = "COPILOT_PROVIDER", value = var.copilot_provider },
    { name = "GEMINI_CHAT_MODEL", value = var.gemini_model_id },
    { name = "CATALOG_API_URL", value = "http://api.${local.internal_domain}:4000" },
  ]

  copilot_secrets = [
    { name = "COPILOT_TOKEN", valueFrom = aws_secretsmanager_secret.copilot_token.arn },
    { name = "GEMINI_API_KEY", valueFrom = aws_secretsmanager_secret.gemini_key.arn },
  ]

  cad_worker_environment = [
    { name = "AWS_REGION", value = var.aws_region },
    { name = "CELERY_CAD_QUEUE", value = "cad" },
    { name = "UPLOADS_BUCKET", value = aws_s3_bucket.uploads.bucket },
    { name = "DB_HOST", value = aws_db_instance.main.address },
    { name = "DB_PORT", value = tostring(aws_db_instance.main.port) },
    { name = "DB_NAME", value = aws_db_instance.main.db_name },
    { name = "DB_SSL", value = "require" },
    { name = "DB_SSL_CA_PATH", value = "/etc/ssl/certs/rds-global-bundle.pem" },
  ]

  cad_worker_secrets = [
    { name = "REDIS_URL", valueFrom = "${aws_secretsmanager_secret.redis.arn}:celery_url::" },
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.db_login["cad"].arn}:username::" },
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_login["cad"].arn}:password::" },
  ]

  streams_backend_environment = [
    # CloudFront and the ALB each append to X-Forwarded-For; the API must skip both to see the viewer.
    # Two hops is only sound because the ALB refuses /v1 requests that lack CloudFront's origin header (alb.tf).
    { name = "TRUST_PROXY_HOPS", value = local.cloudfront_enabled ? "2" : "1" },
    { name = "AI_MEMORY_TABLE", value = aws_dynamodb_table.ai_memory.name },
    { name = "CARTS_TABLE", value = aws_dynamodb_table.carts.name },
    { name = "KAFKA_BROKERS", value = local.kafka_bootstrap },
    { name = "KAFKA_SSL", value = "true" },
    { name = "KAFKA_SASL", value = "aws-iam" },
    { name = "KAFKA_REPLICATION_FACTOR", value = "3" },
    { name = "KAFKA_TOPIC_PREFIX", value = "spaceborn" },
    { name = "CAD_ANALYSIS_ENABLED", value = "true" },
    { name = "CELERY_CAD_QUEUE", value = "cad" },
  ]

  streams_backend_secrets = [
    { name = "COPILOT_TOKEN", valueFrom = aws_secretsmanager_secret.copilot_token.arn },
  ]
}

# ---------------------------------------------------------------------------------------------
# Alarms. The consumer logs "message moved to dead-letter topic" whenever an event is parked, so a
# metric filter turns that into a count and an alarm tells a human that events need attention.

resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  count     = var.alert_email == "" ? 0 : 1
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_log_metric_filter" "dead_letter" {
  name           = "${local.name}-dead-letter"
  log_group_name = aws_cloudwatch_log_group.service["consumer"].name
  pattern        = "\"moved to dead-letter topic\""

  metric_transformation {
    name      = "DeadLetterMessages"
    namespace = "Spaceborn"
    value     = "1"
  }
}

# The rider-stream service parks bad pings on the same topic; count them into the same metric.
resource "aws_cloudwatch_log_metric_filter" "dead_letter_rider" {
  name           = "${local.name}-dead-letter-rider"
  log_group_name = aws_cloudwatch_log_group.service["rider-stream"].name
  pattern        = "\"moved to dead-letter topic\""

  metric_transformation {
    name      = "DeadLetterMessages"
    namespace = "Spaceborn"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "dead_letter" {
  alarm_name          = "${local.name}-dead-letter-messages"
  alarm_description   = "The analytics consumer parked at least one event on the dead-letter topic."
  namespace           = "Spaceborn"
  metric_name         = "DeadLetterMessages"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# The consumer service must keep running, or analytics silently stop and the broker backlog grows.
# Both "not running" alarms exist only once Kafka is attached: before that the consumers are at zero
# on purpose, and every `up` would email an alarm for the 20-30 minutes MSK takes.
resource "aws_cloudwatch_metric_alarm" "consumer_down" {
  count               = var.kafka_bootstrap == "" ? 0 : 1
  alarm_name          = "${local.name}-consumer-not-running"
  alarm_description   = "No consumer task is running."
  namespace           = "ECS/ContainerInsights"
  metric_name         = "RunningTaskCount"
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  dimensions = {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.service["consumer"].name
  }
  alarm_actions = [aws_sns_topic.alerts.arn]
}

# Without the rider-stream service, customers' delivery maps stop moving.
resource "aws_cloudwatch_metric_alarm" "rider_stream_down" {
  count               = var.kafka_bootstrap == "" ? 0 : 1
  alarm_name          = "${local.name}-rider-stream-not-running"
  alarm_description   = "No rider-stream task is running, so live delivery positions are not saved or pushed."
  namespace           = "ECS/ContainerInsights"
  metric_name         = "RunningTaskCount"
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  dimensions = {
    ClusterName = aws_ecs_cluster.main.name
    ServiceName = aws_ecs_service.service["rider-stream"].name
  }
  alarm_actions = [aws_sns_topic.alerts.arn]
}
