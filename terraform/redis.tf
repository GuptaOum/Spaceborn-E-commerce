# Redis: catalog cache, rate limits and the Celery broker for CAD jobs. Postgres remains the source of
# truth for orders. A replica in a second AZ with automatic failover keeps the cache and queued CAD jobs
# available when a node or its AZ fails. Set redis_multi_az = false for a single cheaper node.

resource "aws_security_group" "redis" {
  name        = "${local.name}-redis"
  description = "Redis, reachable only from the API and the worker"
  vpc_id      = aws_vpc.main.id

  ingress {
    description     = "Redis"
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.api.id, aws_security_group.worker.id, aws_security_group.cad_worker.id]
  }

  egress {
    description = "Nowhere"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = [var.vpc_cidr]
  }
}

resource "aws_elasticache_subnet_group" "redis" {
  name       = "${local.name}-redis"
  subnet_ids = aws_subnet.app[*].id
}

resource "aws_elasticache_replication_group" "redis" {
  replication_group_id       = "${local.name}-redis"
  description                = "Spaceborn cache, rate limits and Celery broker"
  engine                     = "redis"
  engine_version             = "7.1"
  node_type                  = "cache.t4g.micro"
  num_cache_clusters         = var.redis_multi_az ? 2 : 1
  automatic_failover_enabled = var.redis_multi_az
  multi_az_enabled           = var.redis_multi_az
  parameter_group_name       = "default.redis7"
  port                       = 6379
  subnet_group_name          = aws_elasticache_subnet_group.redis.name
  security_group_ids         = [aws_security_group.redis.id]

  # TLS between the tasks and Redis, and encrypted snapshots and swap on disk. Clients connect
  # with rediss://; enabling either setting on an existing group replaces it.
  transit_encryption_enabled = true
  at_rest_encryption_enabled = true

  # Clients must also present this token (AUTH). ROTATE adds it to a running group without
  # recreating it; a later token change keeps the old one valid until clients have the new one.
  auth_token                 = random_password.redis_auth.result
  auth_token_update_strategy = "ROTATE"

  tags = { Name = "${local.name}-redis" }
}

resource "random_password" "redis_auth" {
  length  = 64
  special = false
}

# The tasks get whole URLs: ECS injects a secret as one variable and cannot splice it into one.
resource "aws_secretsmanager_secret" "redis" {
  name                    = "${local.name}/redis"
  description             = "Redis URLs with the AUTH token"
  recovery_window_in_days = var.environment == "prod" ? 7 : 0
}

resource "aws_secretsmanager_secret_version" "redis" {
  secret_id = aws_secretsmanager_secret.redis.id
  secret_string = jsonencode({
    url        = "rediss://:${random_password.redis_auth.result}@${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379"
    celery_url = "rediss://:${random_password.redis_auth.result}@${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379?ssl_cert_reqs=required"
  })
}
