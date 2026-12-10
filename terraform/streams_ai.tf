# Copilot (FastAPI + LangGraph on Bedrock), Kafka (Amazon MSK, three brokers), the analytics consumer and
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
  kafka_bootstrap = aws_msk_cluster.kafka.bootstrap_brokers_tls
  copilot_url     = "http://copilot.${local.internal_domain}:8000"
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

resource "aws_vpc_security_group_ingress_rule" "copilot_from_api" {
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
    description     = "Kafka clients (TLS)"
    from_port       = 9094
    to_port         = 9094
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
# Amazon MSK: three brokers in three AZs. Every partition has three copies and a write is acknowledged
# only once two of them have it (acks=all, min.insync.replicas=2), so losing a broker or an AZ loses
# no events. Clients connect over TLS inside the VPC; the security group limits who can connect.

resource "aws_cloudwatch_log_group" "msk" {
  name              = "/msk/${local.name}"
  retention_in_days = var.log_retention_days
}

resource "aws_msk_configuration" "kafka" {
  name           = "${local.name}-kafka"
  kafka_versions = [var.msk_kafka_version]

  server_properties = <<-EOT
    auto.create.topics.enable = true
    default.replication.factor = 3
    min.insync.replicas = 2
    num.partitions = 3
    log.retention.hours = 168
    unclean.leader.election.enable = false
  EOT
}

resource "aws_msk_cluster" "kafka" {
  cluster_name           = "${local.name}-kafka"
  kafka_version          = var.msk_kafka_version
  number_of_broker_nodes = 3

  broker_node_group_info {
    instance_type   = var.msk_instance_type
    client_subnets  = aws_subnet.msk[*].id
    security_groups = [aws_security_group.kafka.id]

    storage_info {
      ebs_storage_info {
        volume_size = var.msk_volume_gb
      }
    }
  }

  configuration_info {
    arn      = aws_msk_configuration.kafka.arn
    revision = aws_msk_configuration.kafka.latest_revision
  }

  encryption_info {
    encryption_in_transit {
      client_broker = "TLS"
      in_cluster    = true
    }
  }

  client_authentication {
    unauthenticated = true
  }

  logging_info {
    broker_logs {
      cloudwatch_logs {
        enabled   = true
        log_group = aws_cloudwatch_log_group.msk.name
      }
    }
  }

  tags = { Name = "${local.name}-kafka" }
}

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

resource "aws_iam_role_policy" "backend_ai_memory" {
  name   = "ai-memory"
  role   = aws_iam_role.backend_task.id
  policy = data.aws_iam_policy_document.backend_ai_memory.json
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

data "aws_iam_policy_document" "execution_copilot_token" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.copilot_token.arn]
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
    resources = ["arn:aws:bedrock:${var.aws_region}:${data.aws_caller_identity.current.account_id}:inference-profile/${var.copilot_model_id}"]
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

# The broker needs no AWS access at all; the role only carries ECS Exec for debugging.
resource "aws_iam_role_policy" "ecs_exec_extra" {
  for_each = {
    copilot    = aws_iam_role.copilot_task.id
    cad_worker = aws_iam_role.cad_worker_task.id
  }
  name   = "ecs-exec"
  role   = each.value
  policy = data.aws_iam_policy_document.ecs_exec.json
}

# ---------------------------------------------------------------------------------------------
# Container settings for the new services (task definitions and services live in ecs.tf)

locals {
  copilot_environment = [
    { name = "AWS_REGION", value = var.aws_region },
    { name = "BEDROCK_CHAT_MODEL", value = var.copilot_model_id },
    { name = "CATALOG_API_URL", value = "http://api.${local.internal_domain}:4000" },
  ]

  copilot_secrets = [
    { name = "COPILOT_TOKEN", valueFrom = aws_secretsmanager_secret.copilot_token.arn },
  ]

  cad_worker_environment = [
    { name = "AWS_REGION", value = var.aws_region },
    { name = "REDIS_URL", value = "rediss://${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379?ssl_cert_reqs=required" },
    { name = "CELERY_CAD_QUEUE", value = "cad" },
    { name = "UPLOADS_BUCKET", value = aws_s3_bucket.uploads.bucket },
    { name = "DB_HOST", value = aws_db_instance.main.address },
    { name = "DB_PORT", value = tostring(aws_db_instance.main.port) },
    { name = "DB_NAME", value = aws_db_instance.main.db_name },
    { name = "DB_SSL", value = "require" },
    { name = "DB_SSL_CA_PATH", value = "/etc/ssl/certs/rds-global-bundle.pem" },
  ]

  cad_worker_secrets = [
    { name = "DB_USER", valueFrom = "${local.db_secret_arn}:username::" },
    { name = "DB_PASSWORD", valueFrom = "${local.db_secret_arn}:password::" },
  ]

  streams_backend_environment = [
    # CloudFront and the ALB each append to X-Forwarded-For; the API must skip both to see the viewer.
    { name = "TRUST_PROXY_HOPS", value = local.cloudfront_enabled ? "2" : "1" },
    { name = "COPILOT_URL", value = local.copilot_url },
    { name = "AI_MEMORY_TABLE", value = aws_dynamodb_table.ai_memory.name },
    { name = "KAFKA_BROKERS", value = local.kafka_bootstrap },
    { name = "KAFKA_SSL", value = "true" },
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
resource "aws_cloudwatch_metric_alarm" "consumer_down" {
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
