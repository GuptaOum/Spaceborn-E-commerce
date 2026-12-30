# What is watched, and the one page that shows it. Alarms go to the alerts SNS topic (email when
# alert_email is set). Every API log line carries a requestId, so a spike here leads straight to the
# requests behind it in CloudWatch Logs Insights.

# Either colour of a blue-green service can be the live one, so its alarms read both target groups.
locals {
  api_colours        = { blue = aws_lb_target_group.api_public.arn_suffix, green = aws_lb_target_group.api_public_green.arn_suffix }
  storefront_colours = { blue = aws_lb_target_group.storefront.arn_suffix, green = aws_lb_target_group.storefront_green.arn_suffix }
}

# The 5xx and latency alarms also undo a release (local.release_alarms in blue_green.tf). They work on
# one-minute data so they can go off within release_bake_minutes.
resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${local.name}-api-5xx"
  alarm_description   = "The API answered 5 or more requests a minute with a server error in 2 of the last 5 minutes."
  evaluation_periods  = 5
  datapoints_to_alarm = 2
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dynamic "metric_query" {
    for_each = local.api_colours
    content {
      id = metric_query.key
      metric {
        namespace   = "AWS/ApplicationELB"
        metric_name = "HTTPCode_Target_5XX_Count"
        stat        = "Sum"
        period      = 60
        dimensions  = { LoadBalancer = aws_lb.public.arn_suffix, TargetGroup = metric_query.value }
      }
    }
  }
  metric_query {
    id          = "both"
    label       = "Blue and green"
    expression  = "SUM([FILL(blue, 0), FILL(green, 0)])"
    return_data = true
  }
}

resource "aws_cloudwatch_metric_alarm" "storefront_5xx" {
  alarm_name          = "${local.name}-storefront-5xx"
  alarm_description   = "The storefront answered 5 or more requests a minute with a server error in 2 of the last 5 minutes."
  evaluation_periods  = 5
  datapoints_to_alarm = 2
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dynamic "metric_query" {
    for_each = local.storefront_colours
    content {
      id = metric_query.key
      metric {
        namespace   = "AWS/ApplicationELB"
        metric_name = "HTTPCode_Target_5XX_Count"
        stat        = "Sum"
        period      = 60
        dimensions  = { LoadBalancer = aws_lb.public.arn_suffix, TargetGroup = metric_query.value }
      }
    }
  }
  metric_query {
    id          = "both"
    label       = "Blue and green"
    expression  = "SUM([FILL(blue, 0), FILL(green, 0)])"
    return_data = true
  }
}

# Errors the load balancer answers itself (502, 503, 504): no healthy task, or one that hangs up.
resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  alarm_name          = "${local.name}-alb-5xx"
  alarm_description   = "The load balancer could not get an answer for 5 or more requests a minute in 2 of the last 5 minutes."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 2
  threshold           = 5
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { LoadBalancer = aws_lb.public.arn_suffix }
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

resource "aws_cloudwatch_metric_alarm" "api_latency" {
  alarm_name          = "${local.name}-api-slow"
  alarm_description   = "The slowest 5% of API requests took over 1.5 s for 3 of the last 5 minutes."
  evaluation_periods  = 5
  datapoints_to_alarm = 3
  threshold           = 1.5
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]

  dynamic "metric_query" {
    for_each = local.api_colours
    content {
      id = metric_query.key
      metric {
        namespace   = "AWS/ApplicationELB"
        metric_name = "TargetResponseTime"
        stat        = "p95"
        period      = 60
        dimensions  = { LoadBalancer = aws_lb.public.arn_suffix, TargetGroup = metric_query.value }
      }
    }
  }
  metric_query {
    id          = "both"
    label       = "Blue and green"
    expression  = "MAX([blue, green])"
    return_data = true
  }
}

resource "aws_cloudwatch_metric_alarm" "api_unhealthy" {
  alarm_name          = "${local.name}-api-unhealthy-task"
  alarm_description   = "At least one API task has failed its load balancer health check for 3 minutes."
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]

  dynamic "metric_query" {
    for_each = local.api_colours
    content {
      id = metric_query.key
      metric {
        namespace   = "AWS/ApplicationELB"
        metric_name = "UnHealthyHostCount"
        stat        = "Maximum"
        period      = 60
        dimensions  = { LoadBalancer = aws_lb.public.arn_suffix, TargetGroup = metric_query.value }
      }
    }
  }
  metric_query {
    id          = "both"
    label       = "Blue and green"
    expression  = "MAX([FILL(blue, 0), FILL(green, 0)])"
    return_data = true
  }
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

# One page that walks the architecture top to bottom, the way a request travels: the load balancer,
# the Fargate services, the data stores, the event pipeline and the network out. Resources that come
# in several copies (brokers, Redis nodes, the optional RDS Proxy) are found with SEARCH expressions,
# so a widget shows nothing rather than breaking when a switch turns that resource off.
locals {
  dash_services = sort(keys(local.services))
  dash_web_tgs = {
    "storefront (blue)"  = local.storefront_colours.blue
    "storefront (green)" = local.storefront_colours.green
    "seller hub"         = aws_lb_target_group.vendor_hub.arn_suffix
    "api (blue)"         = local.api_colours.blue
    "api (green)"        = local.api_colours.green
  }
  dash_alarms = concat(
    [
      aws_cloudwatch_metric_alarm.api_5xx.arn,
      aws_cloudwatch_metric_alarm.storefront_5xx.arn,
      aws_cloudwatch_metric_alarm.alb_5xx.arn,
      aws_cloudwatch_metric_alarm.api_latency.arn,
      aws_cloudwatch_metric_alarm.api_unhealthy.arn,
      aws_cloudwatch_metric_alarm.db_cpu.arn,
      aws_cloudwatch_metric_alarm.db_storage.arn,
      aws_cloudwatch_metric_alarm.outbox_gave_up.arn,
      aws_cloudwatch_metric_alarm.dead_letter.arn,
    ],
    aws_cloudwatch_metric_alarm.consumer_down[*].arn,
    aws_cloudwatch_metric_alarm.rider_stream_down[*].arn,
    aws_cloudwatch_metric_alarm.db_proxy_borrow_latency[*].arn,
  )
  kafka_name = "${local.name}-kafka"
  redis_id   = aws_elasticache_replication_group.redis.replication_group_id
  proxy_name = "${local.name}-db-proxy"
}

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = local.name
  dashboard_body = jsonencode({
    widgets = [
      {
        type       = "text", x = 0, y = 0, width = 24, height = 2,
        properties = { markdown = "# Spaceborn: live telemetry, top to bottom\nRead it the way a request travels: **1** the load balancer, **2** the Fargate services, **3** the data stores, **4** the event pipeline, **5** the network out. To follow one order end to end, copy its `requestId` from the tables at the bottom into Logs Insights." }
      },
      {
        type       = "alarm", x = 0, y = 2, width = 24, height = 3,
        properties = { title = "Alarms (green is OK)", alarms = local.dash_alarms, sortBy = "stateUpdatedTimestamp", states = [] }
      },

      { type = "text", x = 0, y = 5, width = 24, height = 1, properties = { markdown = "### 1. Front door: Application Load Balancer (TLS 1.3)" } },
      {
        type = "metric", x = 0, y = 6, width = 8, height = 6,
        properties = {
          title = "Requests per app (per minute)", region = var.aws_region, stat = "Sum", period = 60, view = "timeSeries", stacked = true,
          metrics = [for label, tg in local.dash_web_tgs :
            ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", aws_lb.public.arn_suffix, "TargetGroup", tg, { label = label }]
          ]
        }
      },
      {
        type = "metric", x = 8, y = 6, width = 8, height = 6,
        properties = {
          title = "Response codes", region = var.aws_region, stat = "Sum", period = 60,
          metrics = [
            ["AWS/ApplicationELB", "HTTPCode_Target_2XX_Count", "LoadBalancer", aws_lb.public.arn_suffix, { label = "2xx", color = "#2ca02c" }],
            [".", "HTTPCode_Target_4XX_Count", ".", ".", { label = "4xx", color = "#ff7f0e" }],
            [".", "HTTPCode_Target_5XX_Count", ".", ".", { label = "5xx from apps", color = "#d62728" }],
            [".", "HTTPCode_ELB_5XX_Count", ".", ".", { label = "5xx from ALB", color = "#9467bd" }],
          ]
        }
      },
      {
        type = "metric", x = 16, y = 6, width = 8, height = 6,
        properties = {
          title = "API response time (seconds)", region = var.aws_region, period = 60,
          metrics = [
            ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.public.arn_suffix, "TargetGroup", local.api_colours.blue, { stat = "p50", label = "p50 blue" }],
            ["...", { stat = "p95", label = "p95 blue" }],
            ["...", { stat = "p99", label = "p99 blue" }],
            ["...", local.api_colours.green, { stat = "p50", label = "p50 green" }],
            ["...", { stat = "p95", label = "p95 green" }],
            ["...", { stat = "p99", label = "p99 green" }],
          ]
          annotations = { horizontal = [{ label = "p95 alarm", value = 1.5, color = "#d62728" }] }
        }
      },

      { type = "text", x = 0, y = 12, width = 24, height = 1, properties = { markdown = "### 2. Compute: ECS Fargate, ${length(local.dash_services)} services in private subnets" } },
      {
        type = "metric", x = 0, y = 13, width = 8, height = 6,
        properties = {
          title = "Running tasks (watch them scale out)", region = var.aws_region, stat = "Average", period = 60,
          metrics = [for svc in local.dash_services :
            ["ECS/ContainerInsights", "RunningTaskCount", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.service[svc].name, { label = svc }]
          ]
        }
      },
      {
        type = "metric", x = 8, y = 13, width = 8, height = 6,
        properties = {
          title = "CPU % per service", region = var.aws_region, stat = "Average", period = 60,
          metrics = [for svc in local.dash_services :
            ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.service[svc].name, { label = svc }]
          ]
          annotations = { horizontal = [{ label = "scale-out target", value = var.cpu_scale_target, color = "#ff7f0e" }] }
          yAxis       = { left = { min = 0, max = 100 } }
        }
      },
      {
        type = "metric", x = 16, y = 13, width = 8, height = 6,
        properties = {
          title = "Memory % per service", region = var.aws_region, stat = "Average", period = 60,
          metrics = [for svc in local.dash_services :
            ["AWS/ECS", "MemoryUtilization", "ClusterName", aws_ecs_cluster.main.name, "ServiceName", aws_ecs_service.service[svc].name, { label = svc }]
          ]
          yAxis = { left = { min = 0, max = 100 } }
        }
      },

      { type = "text", x = 0, y = 19, width = 24, height = 1, properties = { markdown = "### 3. Data: RDS PostgreSQL (Multi-AZ) behind RDS Proxy, ElastiCache Redis" } },
      {
        type = "metric", x = 0, y = 20, width = 6, height = 6,
        properties = {
          title = "Postgres CPU and connections", region = var.aws_region, stat = "Average", period = 60,
          metrics = [
            ["AWS/RDS", "CPUUtilization", "DBInstanceIdentifier", aws_db_instance.main.identifier, { label = "CPU %" }],
            [".", "DatabaseConnections", ".", ".", { label = "Connections", yAxis = "right" }],
          ]
        }
      },
      {
        type = "metric", x = 6, y = 20, width = 6, height = 6,
        properties = {
          title = "Postgres read and write latency (s)", region = var.aws_region, stat = "Average", period = 60,
          metrics = [
            ["AWS/RDS", "ReadLatency", "DBInstanceIdentifier", aws_db_instance.main.identifier, { label = "read" }],
            [".", "WriteLatency", ".", ".", { label = "write" }],
          ]
        }
      },
      {
        type = "metric", x = 12, y = 20, width = 6, height = 6,
        properties = {
          title = "RDS Proxy: app connections vs database connections", region = var.aws_region, period = 60,
          metrics = [
            [{ expression = "SEARCH('{AWS/RDS,ProxyName} MetricName=\"ClientConnections\" ProxyName=\"${local.proxy_name}\"', 'Sum', 60)", id = "client", label = "from tasks" }],
            [{ expression = "SEARCH('{AWS/RDS,ProxyName} MetricName=\"DatabaseConnections\" ProxyName=\"${local.proxy_name}\"', 'Sum', 60)", id = "pooled", label = "to Postgres" }],
          ]
        }
      },
      {
        type = "metric", x = 18, y = 20, width = 6, height = 6,
        properties = {
          title = "Redis CPU, memory and hit rate", region = var.aws_region, period = 60,
          metrics = [
            [{ expression = "SEARCH('{AWS/ElastiCache,CacheClusterId} MetricName=\"EngineCPUUtilization\" \"${local.redis_id}\"', 'Average', 60)", id = "cpu", label = "CPU %" }],
            [{ expression = "SEARCH('{AWS/ElastiCache,CacheClusterId} MetricName=\"DatabaseMemoryUsagePercentage\" \"${local.redis_id}\"', 'Average', 60)", id = "mem", label = "memory %" }],
            [{ expression = "SEARCH('{AWS/ElastiCache,CacheClusterId} MetricName=\"CacheHitRate\" \"${local.redis_id}\"', 'Average', 60)", id = "hit", label = "hit rate %" }],
          ]
        }
      },

      { type = "text", x = 0, y = 26, width = 24, height = 1, properties = { markdown = "### 4. Events: outbox worker → Amazon MSK (3 brokers) → consumer" } },
      {
        type = "metric", x = 0, y = 27, width = 8, height = 6,
        properties = {
          title = "Kafka traffic per broker (bytes/s)", region = var.aws_region, period = 60,
          metrics = [
            [{ expression = "SEARCH('{AWS/Kafka,\"Cluster Name\",\"Broker ID\"} MetricName=\"BytesInPerSec\" \"Cluster Name\"=\"${local.kafka_name}\"', 'Average', 60)", id = "bin", label = "in" }],
            [{ expression = "SEARCH('{AWS/Kafka,\"Cluster Name\",\"Broker ID\"} MetricName=\"BytesOutPerSec\" \"Cluster Name\"=\"${local.kafka_name}\"', 'Average', 60)", id = "bout", label = "out" }],
          ]
        }
      },
      {
        type = "metric", x = 8, y = 27, width = 8, height = 6,
        properties = {
          title = "Consumer lag (messages behind)", region = var.aws_region, period = 60,
          metrics = [
            [{ expression = "SEARCH('{AWS/Kafka,\"Cluster Name\",\"Consumer Group\",\"Topic\"} MetricName=\"SumOffsetLag\" \"Cluster Name\"=\"${local.kafka_name}\"', 'Maximum', 60)", id = "lag", label = "lag" }],
          ]
        }
      },
      {
        type = "metric", x = 16, y = 27, width = 8, height = 6,
        properties = {
          title = "Pipeline failures", region = var.aws_region, stat = "Sum", period = 300,
          metrics = [
            ["Spaceborn", "OutboxEventsGivenUp", { label = "outbox events given up", color = "#d62728" }],
            ["Spaceborn", "DeadLetterMessages", { label = "Kafka dead letters", color = "#9467bd" }],
          ]
        }
      },

      { type = "text", x = 0, y = 33, width = 24, height = 1, properties = { markdown = "### 5. Network out: NAT gateways (Bedrock, SES, Razorpay, Firebase)" } },
      {
        type = "metric", x = 0, y = 34, width = 12, height = 6,
        properties = {
          title = "Traffic out through NAT (bytes)", region = var.aws_region, stat = "Sum", period = 300,
          metrics = [for i, id in aws_nat_gateway.main[*].id :
            ["AWS/NATGateway", "BytesOutToDestination", "NatGatewayId", id, { label = "NAT ${i + 1}" }]
          ]
        }
      },
      {
        type = "metric", x = 12, y = 34, width = 12, height = 6,
        properties = {
          title = "NAT connections and dropped ports", region = var.aws_region, stat = "Sum", period = 300,
          metrics = flatten([for i, id in aws_nat_gateway.main[*].id : [
            ["AWS/NATGateway", "ActiveConnectionCount", "NatGatewayId", id, { stat = "Maximum", label = "active, NAT ${i + 1}" }],
            ["AWS/NATGateway", "ErrorPortAllocation", "NatGatewayId", id, { label = "port errors, NAT ${i + 1}", color = "#d62728" }],
          ]])
        }
      },

      { type = "text", x = 0, y = 40, width = 24, height = 1, properties = { markdown = "### Logs: every line carries a requestId" } },
      {
        type = "log", x = 0, y = 41, width = 12, height = 7,
        properties = {
          title = "Slowest and failing API requests", region = var.aws_region, view = "table",
          query = "SOURCE '${aws_cloudwatch_log_group.service["api"].name}' | filter msg = 'request' and (status >= 500 or ms > 1000) | fields @timestamp, requestId, method, route, status, ms | sort ms desc | limit 50"
        }
      },
      {
        type = "log", x = 12, y = 41, width = 12, height = 7,
        properties = {
          title = "Errors from the API, worker and consumers", region = var.aws_region, view = "table",
          query = "SOURCE '${aws_cloudwatch_log_group.service["api"].name}' | SOURCE '${aws_cloudwatch_log_group.service["worker"].name}' | SOURCE '${aws_cloudwatch_log_group.service["consumer"].name}' | SOURCE '${aws_cloudwatch_log_group.service["rider-stream"].name}' | filter level >= 50 | fields @timestamp, @log, requestId, msg | sort @timestamp desc | limit 50"
        }
      },
    ]
  })
}

output "dashboard_url" {
  description = "CloudWatch dashboard for the stack."
  value       = "https://${var.aws_region}.console.aws.amazon.com/cloudwatch/home?region=${var.aws_region}#dashboards/dashboard/${aws_cloudwatch_dashboard.main.dashboard_name}"
}

# A broker whose data disk fills stops taking writes, and every event then waits in the outbox.
# One alarm per broker once Kafka is attached; the cluster is created by terraform/kafka.
resource "aws_cloudwatch_metric_alarm" "msk_disk" {
  count               = var.kafka_bootstrap == "" ? 0 : 3
  alarm_name          = "${local.name}-msk-broker-${count.index + 1}-disk"
  alarm_description   = "Kafka broker ${count.index + 1} data disk is over 75% full."
  namespace           = "AWS/Kafka"
  metric_name         = "KafkaDataLogsDiskUsed"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 75
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions = {
    "Cluster Name" = "${local.name}-kafka"
    "Broker ID"    = tostring(count.index + 1)
  }
  alarm_actions = [aws_sns_topic.alerts.arn]
  ok_actions    = [aws_sns_topic.alerts.arn]
}
