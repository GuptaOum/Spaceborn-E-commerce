# Amazon MSK in its own Terraform state, so `ops/spaceborn.sh up` can create it alongside the main
# stack instead of before it. MSK takes 20-30 minutes to create; with it here the shop, database
# and services come up in parallel and the site is usable long before the brokers are.
#
# It needs the VPC pieces the main stack owns: the three MSK subnets (tag Tier=msk) and the
# spaceborn-<env>-kafka security group. `up` creates those first with a short targeted apply, then
# runs this stack in the background. When it finishes, `ops/spaceborn.sh kafka-attach` hands the
# broker addresses to the main stack and starts the consumers.
#
# Three brokers in three AZs. Every partition has three copies and a write is acknowledged only once
# two of them have it (acks=all, min.insync.replicas=2), so losing a broker or an AZ loses no events.
# Clients connect over TLS inside the VPC and sign in with their IAM task role; the main stack's IAM
# policy (backend_kafka in streams_ai.tf) says which topics and groups that role may use.

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.70"
    }
  }

  # Same per-account bucket as the main stack: terraform init -backend-config="bucket=..."
  backend "s3" {
    key          = "spaceborn/prod/kafka.tfstate"
    region       = "ap-south-1"
    encrypt      = true
    use_lockfile = true
  }
}

variable "aws_region" {
  type    = string
  default = "ap-south-1"
}

variable "aws_account_id" {
  type        = string
  description = "The only account this stack may touch (same as the main stack)."
}

variable "environment" {
  type    = string
  default = "prod"
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "msk_kafka_version" {
  type        = string
  description = "Amazon MSK Kafka version. MSK only offers 3.8+ on standard brokers; kafkajs works with 3.x (4.x drops the old protocol versions it uses)."
  default     = "3.9.x"
}

variable "msk_instance_type" {
  type    = string
  default = "kafka.t3.small"
}

variable "msk_volume_gb" {
  type    = number
  default = 20
}

# Credentials come from AWS_PROFILE (ops/spaceborn.sh sets it), never from this file.
provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project     = "spaceborn"
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}

locals {
  name = "spaceborn-${var.environment}"
}

data "aws_subnets" "msk" {
  filter {
    name   = "tag:Tier"
    values = ["msk"]
  }
  filter {
    name   = "tag:Project"
    values = ["spaceborn"]
  }
  filter {
    name   = "tag:Environment"
    values = [var.environment]
  }
}

# Plural lookups: they return nothing instead of failing, so `destroy` still runs after the main
# stack has already deleted the subnets and security group.
data "aws_security_groups" "kafka" {
  filter {
    name   = "group-name"
    values = ["${local.name}-kafka"]
  }
}

resource "aws_cloudwatch_log_group" "msk" {
  name              = "/msk/${local.name}"
  retention_in_days = var.log_retention_days
}

resource "aws_msk_configuration" "kafka" {
  name           = "${local.name}-kafka"
  kafka_versions = [var.msk_kafka_version]

  server_properties = <<-EOT
    auto.create.topics.enable = false
    default.replication.factor = 3
    min.insync.replicas = 2
    num.partitions = 3
    log.retention.hours = 168
    log.retention.bytes = 536870912
    unclean.leader.election.enable = false
  EOT
}

resource "aws_msk_cluster" "kafka" {
  cluster_name           = "${local.name}-kafka"
  kafka_version          = var.msk_kafka_version
  number_of_broker_nodes = 3

  broker_node_group_info {
    instance_type   = var.msk_instance_type
    client_subnets  = sort(data.aws_subnets.msk.ids)
    security_groups = data.aws_security_groups.kafka.ids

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
    unauthenticated = false
    sasl {
      iam = true
    }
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

  lifecycle {
    precondition {
      condition     = length(data.aws_subnets.msk.ids) == 3
      error_message = "Expected the main stack's three MSK subnets (tag Tier=msk). Create them first: ops/spaceborn.sh up does."
    }
    precondition {
      condition     = length(data.aws_security_groups.kafka.ids) == 1
      error_message = "Expected the main stack's ${local.name}-kafka security group. Create it first: ops/spaceborn.sh up does."
    }
  }
}

output "bootstrap_brokers_sasl_iam" {
  value = aws_msk_cluster.kafka.bootstrap_brokers_sasl_iam
}

output "cluster_name" {
  value = aws_msk_cluster.kafka.cluster_name
}
