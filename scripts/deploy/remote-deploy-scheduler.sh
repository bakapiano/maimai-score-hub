#!/usr/bin/env bash
set -euo pipefail

DEPLOY_PATH="${1:?DEPLOY_PATH required}"
RELEASE="${2:?RELEASE required}"

test -n "$DEPLOY_PATH"
cd "$DEPLOY_PATH/backend"

if command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD="docker-compose"
else
  COMPOSE_CMD="docker compose"
fi

if [ ! -f .env ]; then
  echo "backend/.env is missing on target host; refusing to start backend-scheduler"
  exit 1
fi

echo "Starting/recreating single-replica backend-scheduler (release=$RELEASE)..."
sudo $COMPOSE_CMD up -d --no-deps --force-recreate backend-scheduler

for i in $(seq 1 20); do
  healthy=$(sudo $COMPOSE_CMD ps backend-scheduler --format json 2>/dev/null \
    | grep -c '"Health":"healthy"' || true)
  if [ "$healthy" -eq 0 ]; then
    healthy=$(sudo $COMPOSE_CMD ps backend-scheduler 2>/dev/null \
      | grep -c "(healthy)" || true)
  fi
  echo "[wait] backend-scheduler healthy=$healthy (attempt $i/20)"
  if [ "$healthy" -ge 1 ]; then
    sudo $COMPOSE_CMD exec -T backend-scheduler curl -fsS http://127.0.0.1:9051/api/v1/health >/dev/null
    echo "backend-scheduler is healthy"
    exit 0
  fi
  sleep 2
done

echo "backend-scheduler did not become healthy within 40s"
sudo $COMPOSE_CMD logs --tail=80 backend-scheduler
exit 1
