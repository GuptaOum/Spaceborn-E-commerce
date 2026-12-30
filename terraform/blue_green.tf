# Blue-green releases for the storefront and API, built into ECS (no CodeDeploy). ECS starts the new
# version next to the old one, switches the load balancer to it once it is healthy, and keeps the old
# tasks running for release_bake_minutes. A release alarm in that time switches traffic straight back.
# The other services keep rolling deploys with the circuit breaker (ecs.tf).

locals {
  # Without a domain the API also answers on the vendor hub's own port. That third listener rule would
  # take the service past the five target groups ECS allows, so there the API keeps rolling deploys.
  blue_green = !var.enable_blue_green ? {} : merge(
    {
      storefront = {
        (aws_lb_target_group.storefront.arn) = { green = aws_lb_target_group.storefront_green.arn, rule = aws_lb_listener_rule.storefront.arn }
      }
    },
    local.https_enabled ? {
      api = {
        (aws_lb_target_group.api_public.arn)   = { green = aws_lb_target_group.api_public_green.arn, rule = aws_lb_listener_rule.api.arn }
        (aws_lb_target_group.api_internal.arn) = { green = aws_lb_target_group.api_internal_green.arn, rule = aws_lb_listener_rule.admin_api.arn }
      }
    } : {}
  )

  # Alarms that undo a release while it is still being watched, whichever way it was rolled out.
  release_alarms = {
    api        = [aws_cloudwatch_metric_alarm.api_5xx.alarm_name, aws_cloudwatch_metric_alarm.api_latency.alarm_name, aws_cloudwatch_metric_alarm.alb_5xx.alarm_name]
    storefront = [aws_cloudwatch_metric_alarm.storefront_5xx.alarm_name, aws_cloudwatch_metric_alarm.alb_5xx.alarm_name]
  }
}

data "aws_iam_policy_document" "ecs_infrastructure_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs.amazonaws.com"]
    }
  }
}

# Lets ECS register targets and change the listener rules during a release.
resource "aws_iam_role" "ecs_load_balancers" {
  name               = "${local.name}-ecs-load-balancers"
  assume_role_policy = data.aws_iam_policy_document.ecs_infrastructure_assume.json
}

resource "aws_iam_role_policy_attachment" "ecs_load_balancers" {
  role       = aws_iam_role.ecs_load_balancers.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonECSInfrastructureRolePolicyForLoadBalancers"
}
