resource "aws_ecs_cluster" "main" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  # While ECS Exec is on, every shell session is encrypted with its own key and every command and
  # its output is logged, so a debugging session leaves a record.
  dynamic "configuration" {
    for_each = var.enable_ecs_exec ? [1] : []
    content {
      execute_command_configuration {
        kms_key_id = aws_kms_key.ecs_exec[0].arn
        logging    = "OVERRIDE"
        log_configuration {
          cloud_watch_log_group_name = aws_cloudwatch_log_group.ecs_exec[0].name
        }
      }
    }
  }
}

resource "aws_kms_key" "ecs_exec" {
  count               = var.enable_ecs_exec ? 1 : 0
  description         = "${local.name} ECS Exec sessions"
  enable_key_rotation = true
}

resource "aws_cloudwatch_log_group" "ecs_exec" {
  count             = var.enable_ecs_exec ? 1 : 0
  name              = "/ecs/${local.name}/exec"
  retention_in_days = var.log_retention_days
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name       = aws_ecs_cluster.main.name
  capacity_providers = ["FARGATE", "FARGATE_SPOT"]

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
}

resource "aws_cloudwatch_log_group" "service" {
  for_each          = toset(["api", "worker", "migrate", "storefront", "vendor-hub", "admin-panel", "copilot", "cad-worker", "consumer", "rider-stream"])
  name              = "/ecs/${local.name}/${each.key}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# Used by ECS itself: pull images, write logs, inject secrets
resource "aws_iam_role" "execution" {
  name               = "${local.name}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "execution_managed" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "execution_secrets" {
  statement {
    actions = ["secretsmanager:GetSecretValue"]
    resources = concat([
      aws_secretsmanager_secret.app.arn,
      aws_secretsmanager_secret.redis.arn,
      aws_db_instance.main.master_user_secret[0].secret_arn,
    ], [for s in aws_secretsmanager_secret.db_login : s.arn])
  }
}

resource "aws_iam_role_policy" "execution_secrets" {
  name   = "read-secrets"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution_secrets.json
}

# Runtime identity of the containers. Only needs the channel used by `aws ecs execute-command`.
resource "aws_iam_role" "backend_task" {
  name               = "${local.name}-backend-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

data "aws_iam_policy_document" "backend_s3" {
  statement {
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject"
    ]
    resources = [
      aws_s3_bucket.uploads.arn,
      "${aws_s3_bucket.uploads.arn}/*"
    ]
  }
}

resource "aws_iam_role_policy" "backend_s3_access" {
  name   = "s3-uploads-access"
  role   = aws_iam_role.backend_task.id
  policy = data.aws_iam_policy_document.backend_s3.json
}

data "aws_iam_policy_document" "backend_bedrock" {
  statement {
    actions = ["bedrock:InvokeModel"]
    resources = [
      "arn:aws:bedrock:${local.bedrock_region}::foundation-model/amazon.titan-embed-text-v2:0",
      "arn:aws:bedrock:${local.bedrock_region}::foundation-model/amazon.titan-embed-image-v1",
    ]
  }
}

resource "aws_iam_role_policy" "backend_bedrock" {
  name   = "bedrock-embeddings"
  role   = aws_iam_role.backend_task.id
  policy = data.aws_iam_policy_document.backend_bedrock.json
}

resource "aws_iam_role" "web_task" {
  name               = "${local.name}-web-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

data "aws_iam_policy_document" "ecs_exec" {
  statement {
    actions = [
      "ssmmessages:CreateControlChannel",
      "ssmmessages:CreateDataChannel",
      "ssmmessages:OpenControlChannel",
      "ssmmessages:OpenDataChannel",
    ]
    resources = ["*"]
  }
  # The session key and the session log (see the cluster's execute_command_configuration).
  dynamic "statement" {
    for_each = var.enable_ecs_exec ? [1] : []
    content {
      actions   = ["kms:Decrypt"]
      resources = [aws_kms_key.ecs_exec[0].arn]
    }
  }
  dynamic "statement" {
    for_each = var.enable_ecs_exec ? [1] : []
    content {
      actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
      resources = ["${aws_cloudwatch_log_group.ecs_exec[0].arn}:*"]
    }
  }
  dynamic "statement" {
    for_each = var.enable_ecs_exec ? [1] : []
    content {
      actions   = ["logs:DescribeLogGroups"]
      resources = ["*"]
    }
  }
}

resource "aws_iam_role_policy" "ecs_exec" {
  for_each = var.enable_ecs_exec ? {
    backend = aws_iam_role.backend_task.id
    web     = aws_iam_role.web_task.id
  } : {}
  name   = "ecs-exec"
  role   = each.value
  policy = data.aws_iam_policy_document.ecs_exec.json
}

locals {
  db_secret_arn  = aws_db_instance.main.master_user_secret[0].secret_arn
  app_secret_arn = aws_secretsmanager_secret.app.arn

  # Long-running services reach Postgres through RDS Proxy when it is on (rds_proxy.tf). The proxy
  # sets statement_timeout on its own connections, so the client must not set it and pin itself.
  db_app_host          = var.enable_rds_proxy ? aws_db_proxy.main[0].endpoint : aws_db_instance.main.address
  db_statement_timeout = var.enable_rds_proxy ? "0" : "10000"

  backend_environment = concat([
    { name = "NODE_ENV", value = "production" },
    { name = "PORT", value = "4000" },
    { name = "AWS_REGION", value = var.aws_region },
    { name = "DB_HOST", value = local.db_app_host },
    { name = "DB_STATEMENT_TIMEOUT_MS", value = local.db_statement_timeout },
    { name = "DB_PORT", value = tostring(aws_db_instance.main.port) },
    { name = "DB_NAME", value = aws_db_instance.main.db_name },
    { name = "DB_SSL", value = "require" },
    { name = "FIREBASE_PROJECT_ID", value = var.firebase_project_id },
    # RDS certificates plus Amazon Root CA 1, which signs the proxy's certificate.
    { name = "DB_SSL_CA_PATH", value = "/etc/ssl/certs/db-ca-bundle.pem" },
    { name = "UPLOADS_BUCKET", value = aws_s3_bucket.uploads.bucket },
    { name = "BEDROCK_TEXT_MODEL", value = "amazon.titan-embed-text-v2:0" },
    { name = "BEDROCK_IMAGE_MODEL", value = "amazon.titan-embed-image-v1" },
    { name = "BEDROCK_REGION", value = local.bedrock_region },
    # Non-prod stacks may run with mock payments until real Razorpay keys are put in the app secret.
    { name = "PAYMENTS_ALLOW_MOCK", value = tostring(var.environment != "prod" || var.payments_mock) },
    { name = "MAIL_PROVIDER", value = var.mail_from == "" ? "log" : "ses" },
    { name = "MAIL_FROM", value = var.mail_from },
    { name = "MAIL_CONFIGURATION_SET", value = aws_sesv2_configuration_set.main.configuration_set_name },
    { name = "PUBLIC_ORIGIN", value = local.public_origin },
    { name = "VENDOR_ORIGIN", value = local.vendor_origin },
  ], local.streams_backend_environment)

  # Migrations and seeds hold a session-level advisory lock, so they go straight to the instance.
  migrate_environment = concat([for e in local.backend_environment :
    e.name == "DB_HOST" ? { name = "DB_HOST", value = aws_db_instance.main.address } :
    e.name == "DB_STATEMENT_TIMEOUT_MS" ? { name = "DB_STATEMENT_TIMEOUT_MS", value = "0" } : e
    ], [
    { name = "DB_APP_USER", value = local.db_logins.app },
    { name = "DB_API_USER", value = local.db_logins.api },
    { name = "DB_CAD_USER", value = local.db_logins.cad },
  ])

  backend_shared_secrets = concat([
    { name = "REDIS_URL", valueFrom = "${aws_secretsmanager_secret.redis.arn}:url::" },
    { name = "FIREBASE_SERVICE_ACCOUNT_JSON", valueFrom = "${local.app_secret_arn}:FIREBASE_SERVICE_ACCOUNT_JSON::" },
    { name = "RAZORPAY_KEY_ID", valueFrom = "${local.app_secret_arn}:RAZORPAY_KEY_ID::" },
    { name = "RAZORPAY_KEY_SECRET", valueFrom = "${local.app_secret_arn}:RAZORPAY_KEY_SECRET::" },
    { name = "RAZORPAY_WEBHOOK_SECRET", valueFrom = "${local.app_secret_arn}:RAZORPAY_WEBHOOK_SECRET::" },
  ], local.streams_backend_secrets)

  backend_secrets = concat([
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.db_login["app"].arn}:username::" },
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_login["app"].arn}:password::" },
  ], local.backend_shared_secrets)

  # The API serves requests on its own login, which has no system fallback (db_logins.tf).
  api_secrets = concat([
    { name = "DB_USER", valueFrom = "${aws_secretsmanager_secret.db_login["api"].arn}:username::" },
    { name = "DB_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_login["api"].arn}:password::" },
  ], local.backend_shared_secrets)

  # The master login, plus the service passwords it sets on their roles after migrating.
  migrate_secrets = concat([
    { name = "DB_USER", valueFrom = "${local.db_secret_arn}:username::" },
    { name = "DB_PASSWORD", valueFrom = "${local.db_secret_arn}:password::" },
    { name = "DB_APP_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_login["app"].arn}:password::" },
    { name = "DB_API_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_login["api"].arn}:password::" },
    { name = "DB_CAD_PASSWORD", valueFrom = "${aws_secretsmanager_secret.db_login["cad"].arn}:password::" },
  ], local.backend_shared_secrets)

  web_environment = [
    { name = "NODE_ENV", value = "production" },
    { name = "PORT", value = "3000" },
    { name = "HOSTNAME", value = "0.0.0.0" },
  ]

  image = { for k, repo in aws_ecr_repository.app : k => "${repo.repository_url}:${var.image_tag}" }
  # Consumers start at zero until Kafka is attached (desired_count is not managed after creation;
  # ops/spaceborn.sh kafka-attach scales them up).
  consumer_count = var.kafka_bootstrap == "" ? 0 : 1

  # `discovery` registers the tasks as <name>.spaceborn.internal. `min_healthy`/`max_percent` control
  # rolling deploys. Kafka is Amazon MSK (streams_ai.tf), not an ECS service.
  services = { for name, service in local.all_services : name => service if name != "copilot" || !local.copilot_on_agentcore }

  all_services = {
    api = {
      image         = local.image["api"], cpu = 512, memory = 1024, port = 4000
      command       = null, environment = concat(local.backend_environment, local.copilot_client_environment), secrets = local.api_secrets
      task_role     = aws_iam_role.backend_task.arn, sg = aws_security_group.api.id
      desired       = var.api_desired_count
      target_groups = [aws_lb_target_group.api_public.arn, aws_lb_target_group.api_internal.arn]
      discovery     = "api", min_healthy = 100, max_percent = 200
    }
    # Two workers share the outbox (each event is leased to one of them); the Kafka relay and the
    # sweeps take a Postgres advisory lock so only one worker runs each at a time.
    worker = {
      image     = local.image["api"], cpu = 256, memory = 512, port = null
      command   = ["node", "dist/worker.js"], environment = local.backend_environment, secrets = local.backend_secrets
      task_role = aws_iam_role.backend_task.arn, sg = aws_security_group.worker.id
      desired   = var.worker_desired_count, target_groups = []
      discovery = null, min_healthy = 100, max_percent = 200
    }
    # Kafka consumer groups, one per job (services/api/src/streams/groups). Table-building groups here;
    # rider tracking in its own service below, so a burst of pings never waits behind them.
    consumer = {
      image       = local.image["api"], cpu = 256, memory = 512, port = null
      command     = ["node", "dist/consumer.js"]
      environment = concat(local.backend_environment, [{ name = "CONSUMER_GROUPS", value = "analytics,recommender,seller-alerts,trending" }])
      secrets     = local.backend_secrets
      task_role   = aws_iam_role.backend_task.arn, sg = aws_security_group.worker.id
      desired     = local.consumer_count, target_groups = []
      discovery   = null, min_healthy = 0, max_percent = 100
    }
    rider-stream = {
      image       = local.image["api"], cpu = 256, memory = 512, port = null
      command     = ["node", "dist/consumer.js"]
      environment = concat(local.backend_environment, [{ name = "CONSUMER_GROUPS", value = "rider-tracking" }])
      secrets     = local.backend_secrets
      task_role   = aws_iam_role.backend_task.arn, sg = aws_security_group.worker.id
      desired     = local.consumer_count, target_groups = []
      discovery   = null, min_healthy = 0, max_percent = 100
    }
    copilot = {
      image     = local.image["copilot"], cpu = 512, memory = 1024, port = 8000
      command   = null, environment = local.copilot_environment, secrets = local.copilot_secrets
      task_role = aws_iam_role.copilot_task.arn, sg = aws_security_group.copilot.id
      desired   = var.copilot_desired_count, target_groups = []
      discovery = "copilot", min_healthy = 100, max_percent = 200
    }
    cad-worker = {
      image     = local.image["cad-worker"], cpu = 1024, memory = 2048, port = null
      command   = null, environment = local.cad_worker_environment, secrets = local.cad_worker_secrets
      task_role = aws_iam_role.cad_worker_task.arn, sg = aws_security_group.cad_worker.id
      desired   = 1, target_groups = []
      discovery = null, min_healthy = 100, max_percent = 200
    }
    storefront = {
      image     = local.image["storefront"], cpu = 512, memory = 1024, port = 3000
      command   = null, environment = local.web_environment, secrets = []
      task_role = aws_iam_role.web_task.arn, sg = aws_security_group.web.id
      desired   = var.storefront_desired_count, target_groups = [aws_lb_target_group.storefront.arn]
      discovery = null, min_healthy = 100, max_percent = 200
    }
    vendor-hub = {
      image     = local.image["vendor-hub"], cpu = 256, memory = 512, port = 3000
      command   = null, environment = local.web_environment, secrets = []
      task_role = aws_iam_role.web_task.arn, sg = aws_security_group.web.id
      desired   = 1, target_groups = [aws_lb_target_group.vendor_hub.arn]
      discovery = null, min_healthy = 100, max_percent = 200
    }
    admin-panel = {
      image     = local.image["admin-panel"], cpu = 256, memory = 512, port = 3000
      command   = null, environment = local.web_environment, secrets = []
      task_role = aws_iam_role.web_task.arn, sg = aws_security_group.web.id
      desired   = 1, target_groups = [aws_lb_target_group.admin_panel.arn]
      discovery = null, min_healthy = 100, max_percent = 200
    }
  }
}

resource "aws_ecs_task_definition" "service" {
  for_each                 = local.services
  family                   = "${local.name}-${each.key}"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = each.value.task_role

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name         = each.key
    image        = each.value.image
    essential    = true
    command      = each.value.command
    environment  = each.value.environment
    secrets      = each.value.secrets
    portMappings = each.value.port == null ? [] : [{ containerPort = each.value.port, protocol = "tcp" }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service[each.key].name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = each.key
      }
    }
  }])
}

resource "aws_ecs_service" "service" {
  for_each               = local.services
  name                   = each.key
  cluster                = aws_ecs_cluster.main.id
  task_definition        = aws_ecs_task_definition.service[each.key].arn
  desired_count          = var.start_services ? each.value.desired : 0
  launch_type            = "FARGATE"
  enable_execute_command = var.enable_ecs_exec
  propagate_tags         = "SERVICE"

  deployment_minimum_healthy_percent = each.value.min_healthy
  deployment_maximum_percent         = each.value.max_percent

  health_check_grace_period_seconds = length(each.value.target_groups) > 0 ? 60 : null

  dynamic "service_registries" {
    for_each = each.value.discovery == null ? [] : [each.value.discovery]
    content {
      registry_arn = aws_service_discovery_service.internal[service_registries.value].arn
    }
  }

  network_configuration {
    subnets          = aws_subnet.app[*].id
    security_groups  = [each.value.sg]
    assign_public_ip = false
  }

  dynamic "load_balancer" {
    for_each = each.value.target_groups
    content {
      target_group_arn = load_balancer.value
      container_name   = each.key
      container_port   = each.value.port

      dynamic "advanced_configuration" {
        for_each = contains(keys(local.blue_green), each.key) ? [local.blue_green[each.key][load_balancer.value]] : []
        content {
          alternate_target_group_arn = advanced_configuration.value.green
          production_listener_rule   = advanced_configuration.value.rule
          role_arn                   = aws_iam_role.ecs_load_balancers.arn
        }
      }
    }
  }

  dynamic "deployment_configuration" {
    for_each = contains(keys(local.blue_green), each.key) ? [1] : []
    content {
      strategy             = "BLUE_GREEN"
      bake_time_in_minutes = var.release_bake_minutes
    }
  }

  # Healthy tasks can still serve errors. These alarms undo such a release.
  dynamic "alarms" {
    for_each = contains(keys(local.release_alarms), each.key) ? [local.release_alarms[each.key]] : []
    content {
      alarm_names = alarms.value
      enable      = true
      rollback    = true
    }
  }

  # A release whose new tasks keep failing health checks or crashing is stopped and the previous
  # task definition is put back automatically, instead of ECS retrying the bad one forever.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  lifecycle {
    ignore_changes = [desired_count]
  }

  depends_on = [
    aws_lb_listener.public_http,
    aws_lb_listener.public_https,
    aws_lb_listener.vendor_http,
    aws_lb_listener.admin_http,
    aws_lb_listener_rule.storefront,
    aws_lb_listener_rule.api,
    aws_lb_listener_rule.admin_api,
    aws_iam_role_policy_attachment.ecs_load_balancers,
  ]
}

# One-off task that runs database migrations with the API image
resource "aws_ecs_task_definition" "migrate" {
  family                   = "${local.name}-migrate"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.backend_task.arn

  container_definitions = jsonencode([{
    name        = "migrate"
    image       = local.image["api"]
    essential   = true
    command     = ["node", "dist/db/migrate.js"]
    environment = local.migrate_environment
    secrets     = local.migrate_secrets
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service["migrate"].name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "migrate"
      }
    }
  }])
}

locals {
  autoscaled = merge({
    api        = var.api_max_count
    storefront = var.storefront_max_count
    vendor-hub = var.vendor_hub_max_count
  }, local.copilot_on_agentcore ? {} : { copilot = var.copilot_max_count })
}

resource "aws_appautoscaling_target" "service" {
  for_each           = local.autoscaled
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.service[each.key].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = local.services[each.key].desired
  max_capacity       = each.value
}

# Second scaling signal for services behind the public ALB: requests per task. CPU alone misses
# load that waits on I/O (database, Razorpay, long-lived tracking streams). With two target
# tracking policies ECS scales out when either asks and scales in only when both allow it.
# The ready-made ALBRequestCountPerTarget metric does not support blue-green services, so this is the
# same number worked out by hand: requests to both colours divided by the running tasks.
locals {
  request_scaled = {
    api        = { colours = local.api_colours, per_task = var.api_requests_per_task }
    storefront = { colours = local.storefront_colours, per_task = var.storefront_requests_per_task }
  }
}

resource "aws_appautoscaling_policy" "requests" {
  for_each           = local.request_scaled
  name               = "${each.key}-alb-requests"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.service[each.key].service_namespace
  resource_id        = aws_appautoscaling_target.service[each.key].resource_id
  scalable_dimension = aws_appautoscaling_target.service[each.key].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = each.value.per_task
    scale_in_cooldown  = 120
    scale_out_cooldown = 30
    customized_metric_specification {
      dynamic "metrics" {
        for_each = each.value.colours
        content {
          id          = metrics.key
          return_data = false
          metric_stat {
            stat = "Sum"
            metric {
              namespace   = "AWS/ApplicationELB"
              metric_name = "RequestCount"
              dimensions {
                name  = "LoadBalancer"
                value = aws_lb.public.arn_suffix
              }
              dimensions {
                name  = "TargetGroup"
                value = metrics.value
              }
            }
          }
        }
      }
      metrics {
        id          = "tasks"
        return_data = false
        metric_stat {
          stat = "Average"
          metric {
            namespace   = "ECS/ContainerInsights"
            metric_name = "RunningTaskCount"
            dimensions {
              name  = "ClusterName"
              value = aws_ecs_cluster.main.name
            }
            dimensions {
              name  = "ServiceName"
              value = each.key
            }
          }
        }
      }
      metrics {
        id          = "per_task"
        label       = "Requests per running task"
        expression  = "(FILL(blue, 0) + FILL(green, 0)) / tasks"
        return_data = true
      }
    }
  }
}

resource "aws_appautoscaling_policy" "cpu" {
  for_each           = aws_appautoscaling_target.service
  name               = "${each.key}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = each.value.service_namespace
  resource_id        = each.value.resource_id
  scalable_dimension = each.value.scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = var.cpu_scale_target
    scale_in_cooldown  = 120
    scale_out_cooldown = 30

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
