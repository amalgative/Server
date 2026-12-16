/** ECS Fargate services + ALB + connection-based autoscaling. */

data "aws_region" "current" {}

# ── IAM ──────────────────────────────────────────────────────────────────────
data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${local.name}-exec"
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "task" {
  name               = "${local.name}-task"
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = local.tags
}

# Session-servers read/write PDF + snapshot blobs in S3.
data "aws_iam_policy_document" "task_s3" {
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
    resources = [aws_s3_bucket.blobs.arn, "${aws_s3_bucket.blobs.arn}/*"]
  }
}

resource "aws_iam_role_policy" "task_s3" {
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.task_s3.json
}

resource "aws_cloudwatch_log_group" "cp" {
  name              = "/ecs/${local.name}/control-plane"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_cloudwatch_log_group" "session" {
  name              = "/ecs/${local.name}/session-server"
  retention_in_days = 14
  tags              = local.tags
}

# ── Load balancer ────────────────────────────────────────────────────────────
resource "aws_lb" "this" {
  name               = local.name
  load_balancer_type = "application"
  security_groups    = [aws_security_group.alb.id]
  subnets            = aws_subnet.public[*].id
  tags               = local.tags
}

resource "aws_lb_target_group" "cp" {
  name        = "${local.name}-cp"
  port        = 8080
  protocol    = "HTTP"
  vpc_id      = aws_vpc.this.id
  target_type = "ip"
  health_check {
    path    = "/health"
    matcher = "200"
  }
}

resource "aws_lb_target_group" "session" {
  name        = "${local.name}-sess"
  port        = 8790
  protocol    = "HTTP"
  vpc_id      = aws_vpc.this.id
  target_type = "ip"
  health_check {
    path    = "/health"
    matcher = "200"
  }
  # WebSockets: long-lived connections; use the ALB stickiness-friendly settings.
  deregistration_delay = 30
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.this.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.cp.arn
  }
}

# Route the session WebSocket path to the session-server pool; everything else
# (routing, billing, metrics) goes to the control-plane (listener default).
resource "aws_lb_listener_rule" "session_ws" {
  listener_arn = aws_lb_listener.http.arn
  priority     = 10
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.session.arn
  }
  condition {
    path_pattern {
      values = ["/ws", "/ws/*"]
    }
  }
}

# ── Task definitions ─────────────────────────────────────────────────────────
resource "aws_ecs_task_definition" "cp" {
  family                   = "${local.name}-control-plane"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  container_definitions = jsonencode([
    {
      name      = "control-plane"
      image     = var.control_plane_image
      essential = true
      portMappings = [{ containerPort = 8080 }]
      environment = [
        { name = "AMED_CP_PORT", value = "8080" },
        { name = "AMED_TICKET_SECRET", value = var.ticket_secret },
        { name = "DATABASE_URL", value = local.database_url },
        { name = "REDIS_URL", value = local.redis_url },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.cp.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "cp"
        }
      }
    }
  ])
  tags = local.tags
}

resource "aws_ecs_task_definition" "session" {
  family                   = "${local.name}-session-server"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "512"
  memory                   = "1024"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  container_definitions = jsonencode([
    {
      name      = "session-server"
      image     = var.session_server_image
      essential = true
      portMappings = [{ containerPort = 8790 }]
      environment = [
        { name = "AMED_SESSION_PORT", value = "8790" },
        { name = "AMED_TICKET_SECRET", value = var.ticket_secret },
        { name = "AMED_CP_URL", value = "http://${aws_lb.this.dns_name}" },
        { name = "DATABASE_URL", value = local.database_url },
        { name = "REDIS_URL", value = local.redis_url },
        { name = "S3_BUCKET", value = aws_s3_bucket.blobs.bucket },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.session.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "session"
        }
      }
    }
  ])
  tags = local.tags
}

# ── Services ─────────────────────────────────────────────────────────────────
resource "aws_ecs_service" "cp" {
  name            = "control-plane"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.cp.arn
  desired_count   = 2
  launch_type     = "FARGATE"
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.tasks.id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.cp.arn
    container_name   = "control-plane"
    container_port   = 8080
  }
  depends_on = [aws_lb_listener.http]
  tags       = local.tags
}

resource "aws_ecs_service" "session" {
  name            = "session-server"
  cluster         = aws_ecs_cluster.this.id
  task_definition = aws_ecs_task_definition.session.arn
  desired_count   = var.session_desired_count
  launch_type     = "FARGATE"
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.tasks.id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.session.arn
    container_name   = "session-server"
    container_port   = 8790
  }
  depends_on = [aws_lb_listener_rule.session_ws]
  tags       = local.tags
}

# ── Autoscaling: add session tasks as concurrent connections climb ───────────
resource "aws_appautoscaling_target" "session" {
  max_capacity       = var.session_max_count
  min_capacity       = var.session_desired_count
  resource_id        = "service/${aws_ecs_cluster.this.name}/${aws_ecs_service.session.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  service_namespace  = "ecs"
}

# Track a custom CloudWatch metric the control-plane publishes: active
# WebSocket connections per task. This is the "generate additional instances as
# clients start collaborations" lever — pooled, not instance-per-client.
resource "aws_appautoscaling_policy" "session_conns" {
  name               = "${local.name}-session-conns"
  policy_type        = "TargetTrackingScaling"
  resource_id        = aws_appautoscaling_target.session.resource_id
  scalable_dimension = aws_appautoscaling_target.session.scalable_dimension
  service_namespace  = aws_appautoscaling_target.session.service_namespace

  target_tracking_scaling_policy_configuration {
    target_value       = var.target_connections_per_task
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    customized_metric_specification {
      metric_name = "ActiveConnectionsPerTask"
      namespace   = "Amalgative/Collab"
      statistic   = "Average"
    }
  }
}
