# Separate database logins, so a leaked service credential cannot change the schema or read tables the
# service never touches. The RDS master login is left to the migrate task (and the bastion).
#
#   spaceborn_app  API, worker, consumer and rider-stream: read and write rows, no DDL, and no
#                  writes to schema_migrations.
#   spaceborn_cad  CAD worker: reads the job and its files, writes fab_file_analysis, nothing else.
#
# Terraform only generates the passwords. The migrate task creates or updates the roles, their grants
# and the row-level-security policies after every migration run (services/api/src/db/logins.ts), so
# ops/spaceborn.sh runs it before services start on a task definition that uses these logins.

locals {
  db_logins = {
    app = "spaceborn_app"
    cad = "spaceborn_cad"
  }
}

resource "random_password" "db_login" {
  for_each = local.db_logins
  length   = 40
  special  = false
}

resource "aws_secretsmanager_secret" "db_login" {
  for_each                = local.db_logins
  name                    = "${local.name}/db-${each.key}"
  description             = "Postgres login ${each.value}"
  recovery_window_in_days = var.environment == "prod" ? 7 : 0
}

# username and password keys: the format RDS Proxy reads.
resource "aws_secretsmanager_secret_version" "db_login" {
  for_each  = local.db_logins
  secret_id = aws_secretsmanager_secret.db_login[each.key].id
  secret_string = jsonencode({
    username = each.value
    password = random_password.db_login[each.key].result
  })
}
