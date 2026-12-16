/**
 * Amalgative Cloud — infrastructure (pooled + autoscale model).
 *
 * Two ECS Fargate services behind an ALB:
 *   - control-plane   (routing, tenants/seats, tickets, billing) — internet-facing
 *   - session-server  (stateless room hosts) — autoscaled on active connections
 * plus ElastiCache Redis (routing + hot op-log), RDS Postgres (tenants/snapshots),
 * and S3 (PDF + snapshot blobs).
 *
 * This is a working STARTING POINT, not a turnkey production deploy — it omits
 * TLS certs/domain, WAF, multi-AZ RDS tuning, and secret rotation. `terraform
 * validate` + `terraform plan` are the CI gates (no apply in CI).
 */
terraform {
  required_version = ">= 1.5.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.5"
    }
  }
}

provider "aws" {
  region = var.region
}

locals {
  name = var.project
  tags = {
    Project   = var.project
    ManagedBy = "terraform"
  }
}

resource "aws_ecs_cluster" "this" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
  tags = local.tags
}

resource "aws_s3_bucket" "blobs" {
  bucket        = "${local.name}-blobs"
  force_destroy = false
  tags          = local.tags
}

resource "aws_s3_bucket_public_access_block" "blobs" {
  bucket                  = aws_s3_bucket.blobs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}
