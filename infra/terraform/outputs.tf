output "alb_dns_name" {
  description = "Public entrypoint. Clients POST /rooms/:id/route here; WebSockets go to /ws."
  value       = aws_lb.this.dns_name
}

output "s3_bucket" {
  value = aws_s3_bucket.blobs.bucket
}

output "postgres_endpoint" {
  value = aws_db_instance.postgres.endpoint
}

output "redis_endpoint" {
  value = aws_elasticache_cluster.redis.cache_nodes[0].address
}

output "cluster_name" {
  value = aws_ecs_cluster.this.name
}
