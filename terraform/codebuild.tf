# Image builds. ops/spaceborn.sh deploy uploads the last commit as src.zip to the build bucket and
# starts this project, which runs buildspec.yml and pushes the six images to ECR.

resource "aws_s3_bucket" "build" {
  bucket        = "spaceborn-build-${var.aws_account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "build" {
  bucket                  = aws_s3_bucket.build.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "build" {
  bucket = aws_s3_bucket.build.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "build" {
  bucket = aws_s3_bucket.build.id
  rule {
    id     = "expire-old-sources"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 7
    }
    expiration {
      days = 30
    }
  }
}

resource "aws_cloudwatch_log_group" "build" {
  name              = "/aws/codebuild/spaceborn-build"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "codebuild_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["codebuild.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "codebuild" {
  name               = "${local.name}-codebuild"
  assume_role_policy = data.aws_iam_policy_document.codebuild_assume.json
}

data "aws_iam_policy_document" "codebuild" {
  statement {
    sid       = "ReadSource"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.build.arn}/*"]
  }
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid = "PushImages"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [for repo in aws_ecr_repository.app : repo.arn]
  }
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.build.arn}:*"]
  }
}

resource "aws_iam_role_policy" "codebuild" {
  name   = "build-and-push"
  role   = aws_iam_role.codebuild.id
  policy = data.aws_iam_policy_document.codebuild.json
}

resource "aws_codebuild_project" "build" {
  name          = "spaceborn-build"
  description   = "Builds the Spaceborn container images and pushes them to ECR"
  service_role  = aws_iam_role.codebuild.arn
  build_timeout = 45

  source {
    type      = "S3"
    location  = "${aws_s3_bucket.build.bucket}/src.zip"
    buildspec = "buildspec.yml"
  }

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_MEDIUM"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = true # Docker builds need it

    environment_variable {
      name  = "AWS_ACCOUNT_ID"
      value = var.aws_account_id
    }
    environment_variable {
      name  = "IMAGE_TAG"
      value = "latest"
    }
    # Public Firebase web config; it is inlined into the browser bundles at build time.
    environment_variable {
      name  = "NEXT_PUBLIC_FIREBASE_API_KEY"
      value = var.firebase_web_api_key
    }
    environment_variable {
      name  = "NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN"
      value = "${var.firebase_project_id}.firebaseapp.com"
    }
    environment_variable {
      name  = "NEXT_PUBLIC_FIREBASE_PROJECT_ID"
      value = var.firebase_project_id
    }
    environment_variable {
      name  = "NEXT_PUBLIC_FIREBASE_APP_ID"
      value = var.firebase_web_app_id
    }
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.build.name
    }
  }
}

# Tests and load tests run in their own project and role. That role can read its source and write
# its logs, nothing else: no ECR push, so code under test can never replace a production image.
resource "aws_cloudwatch_log_group" "checks" {
  name              = "/aws/codebuild/spaceborn-checks"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "codebuild_checks" {
  name               = "${local.name}-codebuild-checks"
  assume_role_policy = data.aws_iam_policy_document.codebuild_assume.json
}

data "aws_iam_policy_document" "codebuild_checks" {
  statement {
    sid       = "ReadSource"
    actions   = ["s3:GetObject", "s3:GetObjectVersion"]
    resources = ["${aws_s3_bucket.build.arn}/src-test.zip", "${aws_s3_bucket.build.arn}/src-loadtest.zip"]
  }
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.checks.arn}:*"]
  }
}

resource "aws_iam_role_policy" "codebuild_checks" {
  name   = "read-source-write-logs"
  role   = aws_iam_role.codebuild_checks.id
  policy = data.aws_iam_policy_document.codebuild_checks.json
}

resource "aws_codebuild_project" "checks" {
  name          = "spaceborn-checks"
  description   = "Runs the Spaceborn test suite and load tests; cannot push images"
  service_role  = aws_iam_role.codebuild_checks.arn
  build_timeout = 30

  source {
    type      = "S3"
    location  = "${aws_s3_bucket.build.bucket}/src-test.zip"
    buildspec = "ops/buildspec-test.yml"
  }

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type    = "BUILD_GENERAL1_MEDIUM"
    image           = "aws/codebuild/amazonlinux2-x86_64-standard:5.0"
    type            = "LINUX_CONTAINER"
    privileged_mode = true # the throwaway Postgres runs in Docker
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.checks.name
    }
  }
}

