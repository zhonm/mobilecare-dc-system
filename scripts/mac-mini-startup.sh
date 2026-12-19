#!/bin/zsh
# Dedicated Mac Mini Startup Script for MDC DC System
# Starts Colima (free, open-source Docker runtime), local Supabase stack, and Tailscale Funnel.

set -uo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export HOME="/Users/zhonmanaois"
export DOCKER_HOST="unix://${HOME}/.colima/default/docker.sock"

PROJECT_DIR="/Users/zhonmanaois/Documents/mobilecare-dc-system"
LOG_DIR="${PROJECT_DIR}/backups/logs"
LOG_FILE="${LOG_DIR}/mac-mini-startup.log"

mkdir -p "${LOG_DIR}"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "${LOG_FILE}"
}

log "=== MDC DC System Mac Mini Startup ==="

# 1. Start Colima VM if not already running
if ! colima status >/dev/null 2>&1; then
  log "Starting Colima VM (6 CPU, 6 GB RAM, 100 GB disk, vz + virtiofs)..."
  colima start --cpu 6 --memory 6 --disk 100 --vm-type vz --mount-type virtiofs >> "${LOG_FILE}" 2>&1
else
  log "Colima VM is already running."
fi

# Wait until Docker daemon inside Colima is responsive
for i in {1..30}; do
  if docker info >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

# 2. Start Supabase stack
log "Ensuring Supabase stack (mdc-system2) is running..."
cd "${PROJECT_DIR}" || exit 1
if supabase status >/dev/null 2>&1; then
  log "Supabase stack is already running."
else
  supabase start >> "${LOG_FILE}" 2>&1
  log "Supabase stack started."
fi

# 3. Ensure Tailscale Funnel is active on port 54321 (HTTPS -> local Supabase API)
if command -v tailscale >/dev/null 2>&1; then
  if tailscale status >/dev/null 2>&1; then
    log "Ensuring Tailscale Funnel is forwarding HTTPS -> 127.0.0.1:54321..."
    tailscale funnel --bg 54321 >> "${LOG_FILE}" 2>&1 || log "Warning: tailscale funnel returned non-zero (check tailscale login / funnel ACL)."
  else
    log "Tailscale daemon is not logged in yet; skipping funnel."
  fi
fi

log "=== Startup check complete ==="
