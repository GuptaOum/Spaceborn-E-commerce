# RDS Proxy: a managed connection pool in front of PostgreSQL.
#
# Every API, worker and consumer task opens its own pg pool (DB_POOL_MAX each). With autoscaling
# that adds up to more connections than a small instance allows, and each new task pays a TLS
# handshake per connection. The proxy keeps a small set of warm connections to the database and
# shares them across all tasks at transaction boundaries. It also holds client connections open
# during a Multi-AZ failover and reconnects to the new primary, so a failover looks like a pause.
#
# What stays direct: the migrate task. It takes a session-level advisory lock, which would pin a
# proxy connection for the whole run, so it talks to the instance itself.

resource "aws_security_group" "db_proxy" {
  count       = var.enable_rds_proxy ? 1 : 0
  name        = "${local.name}-db-proxy"
  description = "RDS Proxy, reachable only from the API and worker tasks and the bastion"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "PostgreSQL through the proxy"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    security_groups = [
      aws_security_group.api.id,
      aws_security_group.worker.id,
      aws_security_group.cad_worker.id,
      aws_security_group.bastion.id,
    ]
  }

  egress {
    description     = "To the database"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.db.id]
  }
}

resource "aws_security_group_rule" "db_from_proxy" {
  count                    = var.enable_rds_proxy ? 1 : 0
  type                     = "ingress"
  description              = "PostgreSQL from RDS Proxy"
  from_port                = 5432
  to_port                  = 5432
  protocol                 = "tcp"
  security_group_id        = aws_security_group.db.id
  source_security_group_id = aws_security_group.db_proxy[0].id
}

data "aws_iam_policy_document" "db_proxy_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["rds.amazonaws.com"]
    }
  }
}

# The proxy accepts the app and API logins (db_logins.tf) and the master login for the bastion, and
# reads only those three secrets.
data "aws_iam_policy_document" "db_proxy_secret" {
  statement {
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = [local.db_secret_arn, aws_secretsmanager_secret.db_login["app"].arn, aws_secretsmanager_secret.db_login["api"].arn]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${var.aws_region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "db_proxy" {
  count              = var.enable_rds_proxy ? 1 : 0
  name               = "${local.name}-db-proxy"
  assume_role_policy = data.aws_iam_policy_document.db_proxy_assume.json
}

resource "aws_iam_role_policy" "db_proxy" {
  count  = var.enable_rds_proxy ? 1 : 0
  name   = "read-db-secret"
  role   = aws_iam_role.db_proxy[0].id
  policy = data.aws_iam_policy_document.db_proxy_secret.json
}

resource "aws_db_proxy" "main" {
  count                  = var.enable_rds_proxy ? 1 : 0
  name                   = "${local.name}-db-proxy"
  engine_family          = "POSTGRESQL"
  role_arn               = aws_iam_role.db_proxy[0].arn
  vpc_subnet_ids         = aws_subnet.db[*].id
  vpc_security_group_ids = [aws_security_group.db_proxy[0].id]
  require_tls            = true
  idle_client_timeout    = 1800
  debug_logging          = false

  auth {
    auth_scheme = "SECRETS"
    iam_auth    = "DISABLED"
    secret_arn  = local.db_secret_arn
  }

  auth {
    auth_scheme = "SECRETS"
    iam_auth    = "DISABLED"
    secret_arn  = aws_secretsmanager_secret.db_login["app"].arn
  }

  auth {
    auth_scheme = "SECRETS"
    iam_auth    = "DISABLED"
    secret_arn  = aws_secretsmanager_secret.db_login["api"].arn
  }

  depends_on = [aws_iam_role_policy.db_proxy, aws_secretsmanager_secret_version.db_login]
}

resource "aws_db_proxy_default_target_group" "main" {
  count         = var.enable_rds_proxy ? 1 : 0
  db_proxy_name = aws_db_proxy.main[0].name

  connection_pool_config {
    # Leave headroom on the instance for the migrate task, the bastion and RDS itself.
    max_connections_percent      = var.db_proxy_max_connections_percent
    max_idle_connections_percent = 25
    connection_borrow_timeout    = 30
    # Set on every database connection the proxy opens. Setting it from the client instead
    # would pin each client to one connection and undo the pooling.
    init_query = "SET statement_timeout = 10000"
  }
}

resource "aws_db_proxy_target" "main" {
  count                  = var.enable_rds_proxy ? 1 : 0
  db_proxy_name          = aws_db_proxy.main[0].name
  target_group_name      = aws_db_proxy_default_target_group.main[0].name
  db_instance_identifier = aws_db_instance.main.identifier
}

resource "aws_cloudwatch_metric_alarm" "db_proxy_borrow_latency" {
  count               = var.enable_rds_proxy ? 1 : 0
  alarm_name          = "${local.name}-db-proxy-slow-borrow"
  alarm_description   = "Requests wait for a database connection: raise db_proxy_max_connections_percent or the instance size."
  namespace           = "AWS/RDS"
  metric_name         = "DatabaseConnectionsBorrowLatency"
  dimensions          = { ProxyName = aws_db_proxy.main[0].name }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 2
  threshold           = 100000 # microseconds, 100 ms
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}
