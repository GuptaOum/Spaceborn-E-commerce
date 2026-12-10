# What is watched, and the one page that shows it. Alarms go to the alerts SNS topic (email when
# alert_email is set). Every API log line carries a requestId, so a spike here leads straight to the
# requests behind it in CloudWatch Logs Insights.

locals {
  api_tg_dims = {
    LoadBalancer = aws_lb.public.arn_suffix
    TargetGroup  = aws_lb_target_group.api_public.arn_suffix
  }
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${local.name}-api-5xx"
  alarm_description   = "The API answered 10 or more requests with a server error in 5 minutes."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = local.api_tg_dims
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_latency" {
  alarm_name          = "${local.name}-api-slow"
  alarm_description   = "The slowest 5% of API requests took over 1.5 s for 3 of the last 5 minutes."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  extended_statistic  = "p95"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 3
  threshold           = 1.5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = local.api_tg_dims
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_unhealthy" {
  alarm_name          = "${local.name}-api-unhealthy-task"
  alarm_description   = "At least one API task has failed its load balancer health check for 3 minutes."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = local.api_tg_dims
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "db_cpu" {
  alarm_name          = "${local.name}-db-cpu-high"
  alarm_description   = "Postgres CPU above 80% for 10 minutes."
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "db_storage" {
  alarm_name          = "${local.name}-db-storage-low"
  alarm_description   = "Less than 2 GB of database storage left."
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 2 * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# An outbox event that exhausted its retries is an email, refund or CAD job that never happened.
resource "aws_cloudwatch_log_metric_filter" "outbox_gave_up" {
  name           = "${local.name}-outbox-gave-up"
  log_group_name = aws_cloudwatch_log_group.service["worker"].name
  pattern        = "\"outbox event failed permanently\""

  metric_transformation {
    name      = "OutboxEventsGivenUp"
    namespace = "Spaceborn"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "outbox_gave_up" {
  alarm_name          = "${local.name}-outbox-gave-up"
  alarm_description   = "The worker gave up on an outbox event after every retry. Search the worker logs for its requestId."
  namespace           = "Spaceborn"
  metric_name         = "OutboxEventsGivenUp"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = local.name
  dashboard_body = jsonencode({
    widgets = [
      {
        type       = "text", x = 0, y = 0, width = 24, height = 2,
        properties = { markdown = "## Spaceborn\nTraffic, errors and latency at the load balancer; tasks per service (watch them scale out under load); database and pipeline health. To follow one order, copy its `requestId` from the API logs into the Logs Insights query at the bottom." }
      },
      {
        type = "metric", x = 0, y = 2, width = 8, height = 6,
        properties = {
          title = "API requests and server errors", region = var.aws_region, stat = "Sum", period = 60,
          metrics = [
            ["AWS/ApplicationELB", "RequestCountPerTarget", "TargetGroup", aws_lb_target_group.api_public.arn_suffix, { label = "Requests per task" }],
            ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", aws_lb.public.arn_suffix, "TargetGroup", aws_lb_target_group.api_public.arn_suffix, { label = "5xx", color = "#d62728" }],
          ]
        }
      },
      {
        type = "metric", x = 8, y = 2, width = 8, height = 6,
        properties = {
          title = "API response time (seconds)", region = var.aws_region, period = 60,
          metrics = [
            ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.public.arn_suffix, "TargetGroup", aws_lb_target_group.api_public.arn_suffix, { stat = "p50", label = "p50" }],
            ["...", { stat = "p95", label = "p95" }],
            ["...", { stat = "p99", label = "p99" }],
          ]
        }
      },
      {
        type = "metric", x = 16, y = 2, width = 8, height = 6,
        properties = {
          title = "Running tasks", region = var.aws_region, stat = "Average", period = 60,
          metrics = [for svc in ["api", "storefront", "worker", "consumer"] :
            ["ECS/ContainerInsights", "RunningTaskCount", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.service[svc].name, { label = svc }]
          ]
        }
      },
      {
        type = "metric", x = 0, y = 8, width = 8, height = 6,
        properties = {
          title = "Service CPU %", region = var.aws_region, stat = "Average", period = 60,
          metrics = [for svc in ["api", "storefront"] :
            ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.service[svc].name, { label = svc }]
          ]
        }
      },
      {
        type = "metric", x = 8, y = 8, width = 8, height = 6,
        properties = {
          title = "Database", region = var.aws_region, stat = "Average", period = 60,
          metrics = [
            ["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", aws_db_instance.main.identifier, { label = "CPU %" }],
            [".", "DatabaseConnections", ".", ".", { label = "Connections", yAxis = "right" }],
          ]
        }
      },
      {
        type = "metric", x = 16, y = 8, width = 8, height = 6,
        properties = {
          title = "Pipeline failures", region = var.aws_region, stat = "Sum", period = 300,
          metrics = [
            ["Spaceborn", "OutboxEventsGivenUp", { label = "Outbox events given up" }],
            ["Spaceborn", "DeadLetterMessages", { label = "Kafka dead letters" }],
          ]
        }
      },
      {
        type = "log", x = 0, y = 14, width = 24, height = 7,
        properties = {
          title = "Slowest and failing API requests (last hour)", region = var.aws_region,
          query = "SOURCE '${aws_cloudwatch_log_group.service["api"].name}' | filter msg = 'request' and (status >= 500 or ms > 1000) | fields @timestamp, requestId, method, route, status, ms | sort ms desc | limit 50"
          view  = "table"
        }
      },
    ]
  })
}

output "dashboard_url" {
  description = "CloudWatch dashboard for the stack."
  value       = "https://${var.aws_region}.console.aws.amazon.com/cloudwatch/home?region=${var.aws_region}#dashboards/dashboard/${aws_cloudwatch_dashboard.main.dashboard_name}"
}
