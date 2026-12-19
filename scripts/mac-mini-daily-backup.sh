#!/bin/zsh
# Automated Daily Backup for Dedicated Mac Mini MDC DC System
# 1. Creates a full compressed PostgreSQL 17 dump (roles + auth + public + storage) locally.
# 2. Keeps the last 14 days of local SQL dumps.
# 3. Runs the Google Drive backup uploader against the local Supabase instance.

set -uo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export HOME="/Users/zhonmanaois"
export DOCKER_HOST="unix://${HOME}/.colima/default/docker.sock"

PROJECT_DIR="/Users/zhonmanaois/Documents/mobilecare-dc-system"
DAILY_DIR="${PROJECT_DIR}/backups/daily"
LOG_DIR="${PROJECT_DIR}/backups/logs"
LOG_FILE="${LOG_DIR}/mac-mini-backup.log"
TIMESTAMP="$(date '+%Y-%m-%d_%H%M%S')"
DUMP_FILE="${DAILY_DIR}/mdc_full_${TIMESTAMP}.sql.gz"

mkdir -p "${DAILY_DIR}" "${LOG_DIR}"

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "${LOG_FILE}"
}

log "=== Starting MDC Daily Backup ==="

# 1. Full PostgreSQL dump from running Supabase container
if docker exec supabase_db_mdc-system2 pg_dumpall -U postgres | gzip -9 > "${DUMP_FILE}"; then
  SIZE=$(du -h "${DUMP_FILE}" | cut -f1)
  log "Local PostgreSQL dump saved: ${DUMP_FILE} (${SIZE})"
else
  log "ERROR: PostgreSQL dump failed!"
  rm -f "${DUMP_FILE}"
  exit 1
fi

# 2. Prune local daily dumps older than 14 days
find "${DAILY_DIR}" -name "mdc_full_*.sql.gz" -mtime +14 -delete

# 3. Upload structured backup snapshot to Google Drive (pointing at local Mac Mini Supabase)
cd "${PROJECT_DIR}" || exit 1
if [ -f "${PROJECT_DIR}/.env.local" ]; then
  set -a
  source "${PROJECT_DIR}/.env.local"
  set +a
fi

if node "${PROJECT_DIR}/scripts/backup_to_google_drive.mjs" >> "${LOG_FILE}" 2>&1; then
  log "Google Drive backup completed successfully."
else
  log "WARNING: Google Drive backup script exited with non-zero status (see log above)."
fi

log "=== Daily Backup Finished ==="
