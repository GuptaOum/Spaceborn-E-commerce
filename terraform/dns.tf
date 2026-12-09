# Site DNS, created only when the domain's hosted zone lives in this account (route53_zone_name).
# Without CloudFront the names alias straight to the public load balancer; with it, the apex and
# vendor names alias to the distributions and the origin names point at the load balancer.

locals {
  manage_dns = var.route53_zone_name != "" && local.https_enabled
  dns_targets = local.manage_dns ? {
    apex          = { name = var.domain_name, cf = local.cloudfront_enabled ? "main" : "" }
    vendor        = { name = "vendor.${var.domain_name}", cf = local.cloudfront_enabled ? "vendor" : "" }
    origin        = { name = "origin.${var.domain_name}", cf = "" }
    vendor_origin = { name = "vendor-origin.${var.domain_name}", cf = "" }
  } : {}
}

data "aws_route53_zone" "site" {
  count = local.manage_dns ? 1 : 0
  name  = var.route53_zone_name
}

resource "aws_route53_record" "site" {
  for_each = local.dns_targets
  zone_id  = data.aws_route53_zone.site[0].zone_id
  name     = each.value.name
  type     = "A"

  alias {
    name = each.value.cf == "main" ? aws_cloudfront_distribution.main[0].domain_name : (
      each.value.cf == "vendor" ? aws_cloudfront_distribution.vendor[0].domain_name : aws_lb.public.dns_name
    )
    zone_id                = each.value.cf != "" ? "Z2FDTNDATAQYW2" : aws_lb.public.zone_id # Z2FDTNDATAQYW2 is CloudFront's fixed zone
    evaluate_target_health = false
  }
}
