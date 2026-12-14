# The copilot on Amazon Bedrock AgentCore Runtime, when copilot_host is "agentcore". It is the same
# image ECS runs. AgentCore starts a separate microVM for every conversation and bills only while one
# is alive, so there is no always-on copilot task. The ECS service is not created in this mode.
#
# The runtime is a CloudFormation stack because the AWS provider 5.x has no resource for it.

locals {
  copilot_on_agentcore = var.copilot_host == "agentcore"
  copilot_runtime_arn  = one(aws_cloudformation_stack.copilot_runtime[*].outputs["RuntimeArn"])

  # Only the API calls the copilot, so only its task definition follows where the copilot runs.
  copilot_client_environment = local.copilot_on_agentcore ? [
    { name = "COPILOT_RUNTIME_ARN", value = local.copilot_runtime_arn },
    ] : [
    { name = "COPILOT_URL", value = local.copilot_url },
  ]
}

data "aws_iam_policy_document" "copilot_runtime_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["bedrock-agentcore.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:bedrock-agentcore:${var.aws_region}:${data.aws_caller_identity.current.account_id}:*"]
    }
  }
}

resource "aws_iam_role" "copilot_runtime" {
  count              = local.copilot_on_agentcore ? 1 : 0
  name               = "${local.name}-copilot-runtime"
  assume_role_policy = data.aws_iam_policy_document.copilot_runtime_assume.json
}

data "aws_iam_policy_document" "copilot_runtime" {
  source_policy_documents = [data.aws_iam_policy_document.copilot_bedrock.json]

  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "PullCopilotImage"
    actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [aws_ecr_repository.app["copilot"].arn]
  }
  # The container reads these itself: a runtime's environment is visible to anyone who can describe it.
  statement {
    sid       = "ReadSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.copilot_token.arn, aws_secretsmanager_secret.gemini_key.arn]
  }
  statement {
    sid       = "FindLogGroups"
    actions   = ["logs:DescribeLogGroups"]
    resources = ["arn:aws:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:log-group:*"]
  }
  statement {
    sid     = "WriteLogs"
    actions = ["logs:CreateLogGroup", "logs:DescribeLogStreams", "logs:CreateLogStream", "logs:PutLogEvents"]
    resources = [
      "arn:aws:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/bedrock-agentcore/runtimes/*",
    ]
  }
}

resource "aws_iam_role_policy" "copilot_runtime" {
  count  = local.copilot_on_agentcore ? 1 : 0
  name   = "run-copilot"
  role   = aws_iam_role.copilot_runtime[0].id
  policy = data.aws_iam_policy_document.copilot_runtime.json
}

resource "aws_cloudformation_stack" "copilot_runtime" {
  count              = local.copilot_on_agentcore ? 1 : 0
  name               = "${local.name}-copilot-runtime"
  timeout_in_minutes = 30

  template_body = jsonencode({
    AWSTemplateFormatVersion = "2010-09-09"
    Description              = "Spaceborn copilot on Bedrock AgentCore Runtime (managed by Terraform)"
    Resources = {
      Runtime = {
        Type = "AWS::BedrockAgentCore::Runtime"
        Properties = {
          AgentRuntimeName      = replace("${local.name}-copilot", "-", "_")
          Description           = "Spaceborn shopping copilot (FastAPI + LangGraph)"
          RoleArn               = aws_iam_role.copilot_runtime[0].arn
          ProtocolConfiguration = "HTTP"
          # V2 runs the x86_64 images the build already makes; V1 is ARM only.
          PlatformVersion   = "V2"
          CpuConfigurations = [{ Architecture = "X86_64" }]
          AgentRuntimeArtifact = {
            ContainerConfiguration = { ContainerUri = local.image["copilot"] }
          }
          # Inside the VPC, so the catalog and order tools reach the private API address.
          NetworkConfiguration = {
            NetworkMode = "VPC"
            NetworkModeConfig = {
              Subnets        = aws_subnet.app[*].id
              SecurityGroups = [aws_security_group.copilot.id]
            }
          }
          # A quiet conversation gives its microVM back after five minutes. Nothing is lost: history
          # lives in DynamoDB and travels with every request.
          LifecycleConfiguration = {
            IdleRuntimeSessionTimeout = 300
            MaxLifetime               = 3600
          }
          EnvironmentVariables = merge(
            { for e in local.copilot_environment : e.name => e.value },
            {
              COPILOT_HOST             = "agentcore"
              COPILOT_TOKEN_SECRET_ID  = aws_secretsmanager_secret.copilot_token.arn
              GEMINI_API_KEY_SECRET_ID = aws_secretsmanager_secret.gemini_key.arn
              UVICORN_PORT             = "8080"
              UVICORN_WORKERS          = "1"
            },
          )
        }
      }
    }
    Outputs = {
      RuntimeArn = { Value = { "Fn::GetAtt" = ["Runtime", "AgentRuntimeArn"] } }
    }
  })

  depends_on = [
    aws_iam_role_policy.copilot_runtime,
    aws_route_table_association.app,
    aws_secretsmanager_secret_version.copilot_token,
  ]
}

# The API's task role may call this one runtime and nothing else in AgentCore.
data "aws_iam_policy_document" "invoke_copilot_runtime" {
  count = local.copilot_on_agentcore ? 1 : 0
  statement {
    actions   = ["bedrock-agentcore:InvokeAgentRuntime"]
    resources = [local.copilot_runtime_arn, "${local.copilot_runtime_arn}/runtime-endpoint/DEFAULT"]
  }
}

resource "aws_iam_role_policy" "invoke_copilot_runtime" {
  count  = local.copilot_on_agentcore ? 1 : 0
  name   = "invoke-copilot-runtime"
  role   = aws_iam_role.backend_task.id
  policy = data.aws_iam_policy_document.invoke_copilot_runtime[0].json
}
