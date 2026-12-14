#!/usr/bin/env bash
# Rolling PostgreSQL 17 backup script template for Server 5 (/usr/local/sbin/maimai-pg-backup.sh).
#
# Mirrors the safety guarantees of maimai-mongo-backup.sh:
#   - Serializes overlapping runs via flock (A19)
#   - Pre-flight free-space guard (MIN_FREE_MB=6144)
#   - Excludes ephemeral queue tables (jobs, sdgb_jobs, auto_update_tasks, prober_export_jobs)
#   - Verifies full archive decode (`pg_restore --exit-on-error --file=/dev/null`) + SHA-256
#     checksum before atomic promotion and `latest.dump` update (A19)
#   - Rolling retention pool (KEEP_COUNT=3, MAX_TOTAL_MB=8192), pruned only after verification
#
# Usage:
#   /usr/local/sbin/maimai-pg-backup.sh [tag]   # e.g. scheduled | pre-schema-change
set -euo pipefail
umask 077

TAG="${1:-scheduled}"
TAG="$(printf '%s' "$TAG" | tr -cd 'a-zA-Z0-9._-')"
: "${TAG:=scheduled}"

BACKUP_DIR="${BACKUP_DIR:-/var/backups/maimai-pg}"
CONTAINER="${PG_CONTAINER:-backend-postgres-1}"
PG_USER="${PG_USER:-maimai}"
PG_DB="${PG_DB:-maimai_web}"
KEEP_COUNT="${KEEP_COUNT:-3}"
MAX_TOTAL_MB="${MAX_TOTAL_MB:-8192}"
MIN_FREE_MB="${MIN_FREE_MB:-6144}"
LOCK_FILE="${BACKUP_DIR}/.maimai-pg-backup.lock"

mkdir -p "$BACKUP_DIR"

# Serialize overlapping manual/scheduled runs so two backups never collide or double-prune.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[pg-backup] ERROR: another backup process holds $LOCK_FILE" >&2
  exit 1
fi

avail_mb() {
  df -Pm "$BACKUP_DIR" | awk 'NR==2 {print $4}'
}

AVAIL_MB="$(avail_mb)"
if [ "$AVAIL_MB" -lt "$MIN_FREE_MB" ]; then
  echo "[pg-backup] ERROR: insufficient free space (${AVAIL_MB}MB < ${MIN_FREE_MB}MB)" >&2
  exit 1
fi

TS="$(date +%Y%m%d-%H%M%S)"
BASENAME="maimai-pg-${TS}-${TAG}.dump"
TMP_FILE="${BACKUP_DIR}/${BASENAME}.tmp"
TMP_SHA="${BACKUP_DIR}/${BASENAME}.sha256.tmp"
FINAL_FILE="${BACKUP_DIR}/${BASENAME}"
SHA_FILE="${FINAL_FILE}.sha256"

START_TS="$(date +%s)"
echo "[pg-backup] starting tag=${TAG} db=${PG_DB} avail=${AVAIL_MB}MB keep=${KEEP_COUNT} maxTotal=${MAX_TOTAL_MB}MB"

trap 'rm -f "$TMP_FILE" "$TMP_SHA"' EXIT

docker exec "$CONTAINER" pg_dump \
  -U "$PG_USER" \
  -d "$PG_DB" \
  --format=custom \
  --compress=6 \
  --no-owner \
  --no-privileges \
  --exclude-table-data='public.jobs' \
  --exclude-table-data='public.sdgb_jobs' \
  --exclude-table-data='public.auto_update_tasks' \
  --exclude-table-data='public.prober_export_jobs' \
  > "$TMP_FILE"

# Full archive decode verification (decompresses all table-data blocks, not just TOC) (A19).
docker exec -i "$CONTAINER" pg_restore --exit-on-error --file=/dev/null < "$TMP_FILE"

# Promote archive + verify SHA-256 BEFORE updating latest.dump or pruning older backups.
chmod 600 "$TMP_FILE"
mv -f "$TMP_FILE" "$FINAL_FILE"
(
  cd "$BACKUP_DIR"
  sha256sum "$BASENAME" > "$TMP_SHA"
  chmod 600 "$TMP_SHA"
  mv -f "$TMP_SHA" "$SHA_FILE"
  sha256sum -c "$SHA_FILE" >/dev/null
)
ln -sfn "$BASENAME" "${BACKUP_DIR}/latest.dump"

# Prune older dumps beyond KEEP_COUNT or MAX_TOTAL_MB only after full verification succeeded.
PRUNED=0
while true; do
  mapfile -t DUMPS < <(ls -1t "${BACKUP_DIR}"/maimai-pg-*.dump 2>/dev/null || true)
  COUNT="${#DUMPS[@]}"
  TOTAL_MB="$(du -sm "$BACKUP_DIR" | awk '{print $1}')"
  if [ "$COUNT" -le "$KEEP_COUNT" ] && [ "$TOTAL_MB" -le "$MAX_TOTAL_MB" ]; then
    break
  fi
  if [ "$COUNT" -le 1 ]; then
    break
  fi
  OLDEST="${DUMPS[$((COUNT - 1))]}"
  rm -f "$OLDEST" "${OLDEST}.sha256"
  PRUNED=$((PRUNED + 1))
done

SIZE_MB="$(du -m "$FINAL_FILE" | awk '{print $1}')"
TOTAL_MB="$(du -sm "$BACKUP_DIR" | awk '{print $1}')"
DUR="$(( $(date +%s) - START_TS ))"
echo "[pg-backup] done file=${BASENAME} size=${SIZE_MB}MB duration=${DUR}s kept=${#DUMPS[@]}/${KEEP_COUNT} totalDir=${TOTAL_MB}MB pruned=${PRUNED} avail=$(avail_mb)MB"
