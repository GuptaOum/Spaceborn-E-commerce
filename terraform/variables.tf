variable "aws_region" {
  type    = string
  default = "ap-south-1"
}

variable "aws_profile" {
  type        = string
  description = "Named AWS CLI profile holding the credentials (see `aws configure --profile`)."
  default     = "spaceborn"
}

variable "aws_account_id" {
  type        = string
  description = "12-digit AWS account ID. Terraform refuses to run against any other account."

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be a 12-digit AWS account ID."
  }
}

variable "environment" {
  type    = string
  default = "prod"

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "environment must be dev, staging or prod."
  }
}

variable "vpc_cidr" {
  type    = string
  default = "10.20.0.0/16"
}

variable "single_nat_gateway" {
  type        = bool
  description = "One shared NAT gateway (cheaper) instead of one per AZ (survives an AZ outage)."
  default     = false
}

variable "domain_name" {
  type        = string
  description = "Root domain, e.g. spaceborn.in. Storefront serves the root, vendor hub serves vendor.<domain>."
  default     = "example.com"
}

variable "acm_certificate_arn" {
  type        = string
  description = "ACM certificate covering domain_name and *.domain_name. Leave empty to serve plain HTTP (dev only)."
  default     = ""
}

variable "cloudfront_certificate_arn" {
  type        = string
  description = "ACM certificate in us-east-1 covering domain_name and *.domain_name (CloudFront only accepts certificates from that region). Leave empty to serve the distributions on their *.cloudfront.net names only."
  default     = ""
}

variable "admin_allowed_cidrs" {
  type        = list(string)
  description = "CIDRs allowed to reach the internal admin load balancer (VPN ranges). The VPC itself is always allowed."
  default     = []
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "db_engine_version" {
  type    = string
  default = "16"
}

variable "db_allocated_storage" {
  type    = number
  default = 20
}

variable "db_max_allocated_storage" {
  type    = number
  default = 100
}

variable "db_multi_az" {
  type    = bool
  default = true
}

variable "enable_rds_proxy" {
  description = "Put RDS Proxy between the services and PostgreSQL for connection pooling and faster failover."
  type        = bool
  default     = true
}

variable "db_proxy_max_connections_percent" {
  description = "Share of the instance's max_connections the proxy may open. The rest is left for migrations and the bastion."
  type        = number
  default     = 80
}

variable "db_backup_retention_days" {
  type    = number
  default = 7
}

variable "firebase_project_id" {
  type        = string
  description = "Firebase project used for identity. ID tokens are verified against it."
}

variable "image_tag" {
  type        = string
  description = "Container image tag deployed for every service (usually the git SHA)."
  default     = "latest"
}

variable "api_desired_count" {
  type    = number
  default = 2
}

variable "api_max_count" {
  type    = number
  default = 6
}

variable "storefront_desired_count" {
  type    = number
  default = 2
}

variable "storefront_max_count" {
  type    = number
  default = 6
}

variable "enable_cloudfront" {
  type        = bool
  description = "Front the public load balancer with CloudFront. Gives edge caching and HTTPS while no domain is attached. Off by default: a new AWS account must first be verified for CloudFront."
  default     = false
}

variable "enable_ecs_exec" {
  type        = bool
  description = "Allow `aws ecs execute-command` shells into the tasks. A shell can read every secret injected into its task (DB master password, Firebase key, Razorpay secrets), so keep this off in production and turn it on only while debugging."
  default     = false
}

variable "mail_from" {
  type        = string
  description = "Verified SES sender for transactional mail. Empty disables email (events are only logged)."
  default     = ""
}

variable "bedrock_region" {
  type        = string
  description = "Region the API and copilot call Bedrock in. ap-south-1 has zero on-demand quota for the Titan embedding and Nova 2 Lite models on this account; us-west-2 has quota for all three. Empty means aws_region."
  default     = "us-west-2"
}

variable "copilot_host" {
  type        = string
  description = "Where the shopping copilot's container runs: ecs (a Fargate service in this VPC) or agentcore (Amazon Bedrock AgentCore Runtime, one microVM per conversation). Both run the same image."
  default     = "ecs"
  validation {
    condition     = contains(["ecs", "agentcore"], var.copilot_host)
    error_message = "copilot_host must be ecs or agentcore."
  }
}

variable "copilot_provider" {
  type        = string
  description = "Where the shopping copilot's language model runs: gemini (Google's API, customer messages leave AWS) or bedrock. Gemini needs a key stored with `ops/spaceborn.sh gemini-key`; without one the copilot uses Bedrock."
  default     = "gemini"
  validation {
    condition     = contains(["gemini", "bedrock"], var.copilot_provider)
    error_message = "copilot_provider must be gemini or bedrock."
  }
}

variable "gemini_model_id" {
  type        = string
  description = "Gemini model the copilot uses when copilot_provider is gemini."
  default     = "gemini-3.5-flash-lite"
}

variable "copilot_model_id" {
  type        = string
  description = "Bedrock model or inference profile the shopping copilot uses (Converse API with tool use)."
  default     = "global.amazon.nova-2-lite-v1:0"
}

variable "copilot_desired_count" {
  type    = number
  default = 1
}

variable "enable_blue_green" {
  description = "Release the storefront and API blue-green. Set to false for plain rolling deploys on a fresh stack."
  type        = bool
  default     = true
}

variable "release_bake_minutes" {
  description = "How long the old storefront and API tasks keep running after a blue-green switch, ready to take traffic back."
  type        = number
  default     = 10
}

variable "start_services" {
  description = "Create the ECS services with tasks. `ops/spaceborn.sh up` creates them empty on a new stack and starts them once the images and database are ready."
  type        = bool
  default     = true
}

variable "api_requests_per_task" {
  description = "Target ALB requests per minute for each API task before another one starts."
  type        = number
  default     = 1000
}

variable "storefront_requests_per_task" {
  description = "Target ALB requests per minute for each storefront task before another one starts."
  type        = number
  default     = 600
}

variable "worker_desired_count" {
  description = "Outbox workers. They share the outbox safely; the relay and sweeps run on one at a time."
  type        = number
  default     = 2
}

variable "cpu_scale_target" {
  description = "Average CPU percent each autoscaled service (API, storefront, copilot, Seller Hub) is kept at; above it ECS adds a task."
  type        = number
  default     = 70
}

variable "vendor_hub_max_count" {
  description = "Most Seller Hub tasks CPU autoscaling may run; it rests at one."
  type        = number
  default     = 2
}

variable "copilot_max_count" {
  type    = number
  default = 4
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "redis_multi_az" {
  type        = bool
  default     = true
  description = "Add a Redis replica in a second AZ with automatic failover (about double the cache cost)."
}

variable "alert_email" {
  type        = string
  default     = ""
  description = "Email address subscribed to operational alarms. Leave empty to create the topic without a subscriber."
}

variable "kafka_bootstrap" {
  type        = string
  description = "MSK IAM broker addresses (port 9098) from terraform/kafka. Empty until the cluster is ready: the site runs without Kafka, events wait in the outbox, consumers stay at zero. Set by ops/spaceborn.sh kafka-attach."
  default     = ""
}

variable "firebase_web_api_key" {
  type        = string
  description = "Firebase web API key. Public (it ships in the browser bundle); identifies the project, grants nothing."
}

variable "firebase_web_app_id" {
  type        = string
  description = "Firebase web app ID, from the Firebase console project settings."
}

variable "route53_zone_name" {
  type        = string
  description = "Route 53 hosted zone for domain_name in this account. Set it to have Terraform create the site's DNS records; leave empty to add them at your registrar from the dns_records output."
  default     = ""
}

variable "payments_mock" {
  type        = bool
  description = "Simulate payments instead of calling Razorpay. Off by default in prod; turn it on only for a demo stack that has no Razorpay keys yet."
  default     = false
}

variable "allow_teardown" {
  description = "Turn off deletion protection and the final RDS snapshot so terraform destroy can finish. Set only by down.sh."
  type        = bool
  default     = false
}
