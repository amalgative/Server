variable "region" {
  description = "AWS region"
  type        = string
  default     = "us-east-1"
}

variable "project" {
  description = "Name prefix for all resources"
  type        = string
  default     = "amalgative-collab"
}

variable "control_plane_image" {
  description = "ECR image URI for the control-plane"
  type        = string
}

variable "session_server_image" {
  description = "ECR image URI for the session-server"
  type        = string
}

variable "session_desired_count" {
  description = "Baseline number of session-server tasks"
  type        = number
  default     = 2
}

variable "session_max_count" {
  description = "Autoscaling ceiling for session-server tasks"
  type        = number
  default     = 20
}

variable "ticket_secret" {
  description = "HMAC secret shared between control-plane and session-servers"
  type        = string
  sensitive   = true
}

variable "target_connections_per_task" {
  description = "Autoscale target: active WebSocket connections per session task"
  type        = number
  default     = 200
}
