#!/usr/bin/env bash
set -euo pipefail

DEPLOY_PATH="${1:?missing deploy path}"
SOURCE_ARCHIVE="${2:?missing source archive}"
RELEASE="${3:?missing release id}"

if [ ! -f "$SOURCE_ARCHIVE" ]; then
  echo "❌ Source archive not found: $SOURCE_ARCHIVE"
  exit 1
fi

sudo mkdir -p "$DEPLOY_PATH"
sudo chown -R "$USER:$USER" "$DEPLOY_PATH" || true
cd "$DEPLOY_PATH"

RUNTIME_DIR="$(mktemp -d)"
if [ -f .env ]; then
  cp -a .env "$RUNTIME_DIR/.env"
fi

rm -rf vm grafana docker-compose.yml README.md .env.example
tar -xzf "$SOURCE_ARCHIVE" -C "$DEPLOY_PATH"
rm -f "$SOURCE_ARCHIVE"

if [ -f "$RUNTIME_DIR/.env" ]; then
  cp -a "$RUNTIME_DIR/.env" .env
  chmod 600 .env
else
  echo "❌ Missing $DEPLOY_PATH/.env on target host"
  rm -rf "$RUNTIME_DIR"
  exit 1
fi
rm -rf "$RUNTIME_DIR"

printf '%s\n' "$RELEASE" > "$DEPLOY_PATH/.deploy-revision"

if command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD="docker-compose"
else
  COMPOSE_CMD="docker compose"
fi

# Force-recreate grafana so bind-mounted provisioning files never stay pinned to a deleted inode.
sudo $COMPOSE_CMD -f docker-compose.yml up -d --force-recreate grafana
sudo $COMPOSE_CMD -f docker-compose.yml up -d

for i in $(seq 1 40); do
  if curl -fsS http://127.0.0.1:8428/health >/dev/null \
    && curl -fsS http://127.0.0.1:9428/health >/dev/null \
    && curl -fsS http://127.0.0.1:3000/grafana/api/health >/dev/null; then
    echo "✅ VLG observability deployment successful: $RELEASE"
    sudo $COMPOSE_CMD -f docker-compose.yml ps
    exit 0
  fi
  echo "VLG health check attempt $i failed, retrying..."
  sleep 3
done

echo "❌ VLG observability health check failed"
sudo $COMPOSE_CMD -f docker-compose.yml logs --tail=100
exit 1
