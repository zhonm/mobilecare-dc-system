#!/bin/zsh
# Dedicated Mac Mini Startup Script for MDC DC System
# Starts Colima (free, open-source Docker runtime), local Supabase stack, Caddy edge proxy, and verifies Cloudflare Tunnel.

set -uo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export HOME="/Users/zhonmanaois"
export DOCKER_HOST="unix://${HOME}/.colima/default/docker.sock"

PROJECT_DIR="/Users/mobilecare-dc-system"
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
  # Use an anonymous Docker config so public image pulls don't fail if ~/.docker/config.json references missing docker-credential-osxkeychain
  mkdir -p /tmp/docker-anon && echo '{}' > /tmp/docker-anon/config.json
  if DOCKER_CONFIG=/tmp/docker-anon supabase start >> "${LOG_FILE}" 2>&1; then
    log "Supabase stack started."
  else
    log "ERROR: Supabase stack failed to start! Check ${LOG_FILE} for details."
    exit 1
  fi
fi

# 3. Ensure Caddy compression + CORS-caching edge proxy is running on port 54328
mkdir -p "${HOME}/.config/mdc-system"
cp -f "${PROJECT_DIR}/scripts/Caddyfile" "${HOME}/.config/mdc-system/Caddyfile"
if ! docker ps --format '{{.Names}}' | grep -qx 'mdc_edge_proxy'; then
  log "Starting mdc_edge_proxy (gzip/zstd + CORS preflight caching)..."
  docker start mdc_edge_proxy >> "${LOG_FILE}" 2>&1 || {
    mkdir -p /tmp/docker-anon && echo '{}' > /tmp/docker-anon/config.json
    DOCKER_CONFIG=/tmp/docker-anon docker run -d \
      --name mdc_edge_proxy \
      --restart unless-stopped \
      --network supabase_network_mdc-system2 \
      -p 127.0.0.1:54328:54328 \
      -v "${HOME}/.config/mdc-system/Caddyfile:/etc/caddy/Caddyfile:ro" \
      caddy:2-alpine >> "${LOG_FILE}" 2>&1 || true
  }
fi

# 4. Verify Cloudflare Tunnel launchd agent (HTTPS -> Caddy -> local Supabase Kong)
if launchctl list com.mobilecare.mdc-cloudflared >/dev/null 2>&1; then
  CF_URL=$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "${LOG_DIR}/cloudflared.log" 2>/dev/null | tail -n 1 || true)
  if [ -n "${CF_URL}" ]; then
    log "Cloudflare Quick Tunnel active: ${CF_URL} -> http://127.0.0.1:54328"
  else
    log "Cloudflare Tunnel agent is loaded (see ${LOG_DIR}/cloudflared.log for URL)."
  fi
else
  log "WARNING: com.mobilecare.mdc-cloudflared launchd agent is not loaded."
fi

log "=== Startup check complete ==="
