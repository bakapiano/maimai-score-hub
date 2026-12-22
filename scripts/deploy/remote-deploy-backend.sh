#!/usr/bin/env bash
set -euo pipefail

DEPLOY_PATH="${1:?DEPLOY_PATH required}"
SOURCE_ARCHIVE="${2:?SOURCE_ARCHIVE required}"
RELEASE="${3:?RELEASE required}"
CONFIRM_DXNET_V2_CUTOVER="${4:-false}"
ALLOW_FRESH_PG_BOOTSTRAP="${5:-false}"
STOP_LEGACY_MONGO_REPLICAS="${6:-false}"

test -n "$DEPLOY_PATH"
test -f "$SOURCE_ARCHIVE"

mkdir -p "$DEPLOY_PATH"
cd "$DEPLOY_PATH"
sudo chown -R "$USER:$USER" "$(pwd)" || true

if command -v docker-compose >/dev/null 2>&1; then
  COMPOSE_CMD="docker-compose"
else
  COMPOSE_CMD="docker compose"
fi

RUNTIME_DIR="$(mktemp -d)"
if [ -f backend/.env ]; then
  mkdir -p "$RUNTIME_DIR/backend"
  cp -a backend/.env "$RUNTIME_DIR/backend/.env"
fi
if [ -d backend/assets ]; then
  mkdir -p "$RUNTIME_DIR/backend"
  cp -a backend/assets "$RUNTIME_DIR/backend/assets"
fi

# Running replicas bind-mount backend/covers & backend/android-releases.
# Never delete or replace those directories while they are serving.
if [ -d backend ]; then
  find backend -mindepth 1 -maxdepth 1 \
    ! -name covers ! -name android-releases \
    -exec rm -rf -- {} +
fi
rm -rf shared package.json package-lock.json
tar -xzf "$SOURCE_ARCHIVE" -C "$DEPLOY_PATH"
rm -f "$SOURCE_ARCHIVE"

if [ -f "$RUNTIME_DIR/backend/.env" ]; then
  cp -a "$RUNTIME_DIR/backend/.env" backend/.env
  chmod 600 backend/.env
fi
if [ -d "$RUNTIME_DIR/backend/assets" ]; then
  mkdir -p backend/assets
  cp -a "$RUNTIME_DIR/backend/assets/." backend/assets/
fi
if [ ! -f backend/.env ]; then
  echo "❌ backend/.env is missing on target host; refusing to deploy"
  exit 1
fi
if ! grep -qE '^PG_PASSWORD=.+' backend/.env; then
  echo "❌ PG_PASSWORD is missing or empty in backend/.env; refusing to deploy PostgreSQL stack"
  exit 1
fi
if [ -f deploy/scripts/maimai-pg-backup.sh ]; then
  sudo install -m 700 -o root -g root deploy/scripts/maimai-pg-backup.sh \
    /usr/local/sbin/maimai-pg-backup.sh
  sudo sed -i 's/\r$//' /usr/local/sbin/maimai-pg-backup.sh
fi
if [ ! -f backend/assets/fonts/ResourceHanRoundedCN-Bold.ttf ]; then
  echo "❌ backend/assets/fonts/ResourceHanRoundedCN-Bold.ttf is missing; refusing to build incomplete backend image"
  exit 1
fi
rm -rf "$RUNTIME_DIR"

printf '%s\n' "$RELEASE" > "$DEPLOY_PATH/.deploy-revision"

cd backend
sudo docker builder prune --force --keep-storage=2GB || true
sudo $COMPOSE_CMD build backend || { echo "❌ Build failed"; exit 1; }

sudo $COMPOSE_CMD up -d postgres redis nats

wait_service_healthy() {
  local service="$1"
  for i in $(seq 1 30); do
    local healthy
    healthy=$(sudo $COMPOSE_CMD ps "$service" --format json 2>/dev/null \
      | grep -c '"Health":"healthy"' || true)
    if [ "$healthy" -eq 0 ]; then
      healthy=$(sudo $COMPOSE_CMD ps "$service" 2>/dev/null \
        | grep -c "(healthy)" || true)
    fi
    echo "[wait] $service healthy=$healthy (attempt $i/30)"
    if [ "$healthy" -ge 1 ]; then
      return 0
    fi
    sleep 5
  done
  return 1
}

if ! wait_service_healthy postgres; then
  echo "❌ PostgreSQL did not become healthy within 150s"
  sudo $COMPOSE_CMD logs --tail=100 postgres
  exit 1
fi

if ! wait_service_healthy redis; then
  echo "❌ Redis did not become healthy within 150s"
  sudo $COMPOSE_CMD logs --tail=100 redis
  exit 1
fi

if ! wait_service_healthy nats; then
  echo "❌ NATS did not become healthy within 150s"
  sudo $COMPOSE_CMD logs --tail=100 nats
  exit 1
fi

sudo $COMPOSE_CMD run -T --rm --no-deps \
  -e DXNET_V2_CUTOVER_CONFIRMED="$CONFIRM_DXNET_V2_CUTOVER" \
  -e ALLOW_FRESH_PG_BOOTSTRAP="$ALLOW_FRESH_PG_BOOTSTRAP" \
  backend \
  npm run migrate:dxnet-routing-indexes </dev/null || {
    echo "❌ PG cutover / routing readiness hook failed"
    exit 1
  }

wait_until_all_healthy() {
  local target_n="$1"
  for i in $(seq 1 30); do
    local healthy
    healthy=$(sudo $COMPOSE_CMD ps backend --format json 2>/dev/null \
      | grep -c '"Health":"healthy"' || true)
    if [ "$healthy" -eq 0 ]; then
      healthy=$(sudo $COMPOSE_CMD ps backend 2>/dev/null \
        | grep -c "(healthy)" || true)
    fi
    echo "[wait] healthy=$healthy / target=$target_n (attempt $i/30)"
    if [ "$healthy" -ge "$target_n" ]; then
      return 0
    fi
    sleep 5
  done
  return 1
}

# A-R2-13 / A-R3-03: Enumerate ALL backend containers (running AND stopped)
# before any cleanup or `up` command so stopped legacy MongoDB containers
# can never be restarted alongside PostgreSQL by `up --no-recreate`.
ALL_BACKEND_IDS=$(sudo $COMPOSE_CMD ps -aq backend) || {
  echo "❌ Failed to enumerate backend containers via '$COMPOSE_CMD ps -aq backend'"
  exit 1
}
LEGACY_MONGO_IDS=""
PG_RUNNING_COUNT=0
for cid in $ALL_BACKEND_IDS; do
  ENV_OUT=$(sudo docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$cid") || {
    echo "❌ Failed to inspect backend container $cid"
    exit 1
  }
  if ! printf '%s\n' "$ENV_OUT" | grep -qE '^(PG_HOST|PG_DB|DATABASE_URL)=.+'; then
    LEGACY_MONGO_IDS="$LEGACY_MONGO_IDS $cid"
  else
    STATE_OUT=$(sudo docker inspect --format '{{.State.Running}}' "$cid") || {
      echo "❌ Failed to inspect running state for backend container $cid"
      exit 1
    }
    if [ "$STATE_OUT" = "true" ]; then
      PG_RUNNING_COUNT=$((PG_RUNNING_COUNT + 1))
    fi
  fi
done

log_active_sdgb_sessions() {
  local phase="$1"
  sudo $COMPOSE_CMD exec -T postgres sh -c 'psql -U "${POSTGRES_USER:-maimai}" -d "${POSTGRES_DB:-maimai_web}" -Atc "
    SELECT '\''sdgb_active='\'' || count(*) FILTER (WHERE status IN ('\''queued'\'','\''processing'\''))
        || '\'' sdgb_cleanup_pending='\'' || count(*) FILTER (WHERE cleanup_status = '\''pending'\'')
        || '\'' qr_login_active='\'' || (SELECT count(*) FROM qr_login_attempts WHERE status IN ('\''pending'\'','\''adding_rival'\'','\''waiting_snapshot'\''))
    FROM sdgb_jobs;
  "' </dev/null 2>/dev/null | sed "s/^/[deploy][$phase] /" || true
}

roll_one_replica() {
  echo "── rolling one replica ──"
  sudo $COMPOSE_CMD up -d --no-deps --no-recreate --scale backend=3 backend
  echo "Waiting for 3 healthy backend containers..."
  if ! wait_until_all_healthy 3; then
    echo "❌ New replica did not become healthy within 150s"
    sudo $COMPOSE_CMD logs --tail=100 backend
    exit 1
  fi

  # Allow nginx internal DNS cache (valid=5s) to pick up the new replica before
  # draining the oldest one.
  sleep 6

  local oldest_id
  oldest_id=$(sudo $COMPOSE_CMD ps -q backend \
    | xargs -r sudo docker inspect --format '{{.Created}} {{.Id}}' \
    | sort \
    | head -1 \
    | awk '{print $2}')
  if [ -z "$oldest_id" ]; then
    echo "❌ Could not identify oldest backend container"
    exit 1
  fi
  log_active_sdgb_sessions "pre-stop"
  echo "Gracefully draining oldest backend container $oldest_id (timeout=120s; waiting for in-flight SDGB/login jobs to land)..."
  sudo docker stop --time=120 "$oldest_id"
  sudo docker rm "$oldest_id"
  log_active_sdgb_sessions "post-stop"

  sudo $COMPOSE_CMD up -d --no-deps --no-recreate --scale backend=2 backend
  sleep 5
  if ! wait_until_all_healthy 2; then
    echo "❌ After scale-down, fewer than 2 healthy backend containers"
    sudo $COMPOSE_CMD logs --tail=100 backend
    exit 1
  fi
}

if [ -n "$(echo "$LEGACY_MONGO_IDS" | tr -d ' ')" ]; then
  if [ "$STOP_LEGACY_MONGO_REPLICAS" != "true" ]; then
    echo "❌ Refusing rollout: legacy MongoDB backend container(s) exist (running or stopped: $LEGACY_MONGO_IDS)."
    echo "   Remove legacy containers first or pass STOP_LEGACY_MONGO_REPLICAS=true after fenced cutover."
    exit 1
  fi
  echo "Stopping and removing legacy MongoDB backend container(s) before starting PG replicas: $LEGACY_MONGO_IDS"
  for cid in $LEGACY_MONGO_IDS; do
    sudo docker stop --time=120 "$cid" || true
    sudo docker rm -f "$cid"
  done
  sudo $COMPOSE_CMD up -d --no-deps --force-recreate --scale backend=2 backend
  if ! wait_until_all_healthy 2; then
    echo "❌ New PostgreSQL backend replicas did not become healthy within 150s"
    sudo $COMPOSE_CMD logs --tail=100 backend
    exit 1
  fi
else
  STALE_PG_IDS=$(sudo $COMPOSE_CMD ps -aq backend | xargs -r sudo docker inspect --format '{{if or (not .State.Running) (eq .State.Health.Status "unhealthy")}}{{.Id}}{{end}}' | grep -v '^$' || true)
  if [ -n "$STALE_PG_IDS" ]; then
    echo "Removing leftover stopped/unhealthy PG containers: $STALE_PG_IDS"
    echo "$STALE_PG_IDS" | xargs -r sudo docker rm -f
  fi
  if [ "$PG_RUNNING_COUNT" -lt 2 ]; then
    sudo $COMPOSE_CMD up -d --no-deps --force-recreate --scale backend=2 backend
    if ! wait_until_all_healthy 2; then
      echo "❌ New PostgreSQL backend replicas did not become healthy within 150s"
      sudo $COMPOSE_CMD logs --tail=100 backend
      exit 1
    fi
  else
    roll_one_replica
    roll_one_replica
  fi
fi

sudo $COMPOSE_CMD run -T --rm --no-deps \
  -e DXNET_V2_CUTOVER_CONFIRMED="$CONFIRM_DXNET_V2_CUTOVER" \
  -e ALLOW_FRESH_PG_BOOTSTRAP="$ALLOW_FRESH_PG_BOOTSTRAP" \
  backend \
  npm run migrate:dxnet-routing-indexes </dev/null || {
    echo "❌ Post-rollout PG routing readiness hook failed"
    exit 1
  }

sudo $COMPOSE_CMD up -d nginx

test -s host-nginx/msh.conf
test -s host-nginx/msh-proxy-params.conf
test -s host-nginx/msh-web-locations.conf
sudo install -d -m 755 /etc/nginx/conf.d /etc/nginx/snippets
sudo install -m 644 host-nginx/msh.conf /etc/nginx/conf.d/msh.conf
sudo install -m 644 host-nginx/msh-proxy-params.conf /etc/nginx/snippets/msh-proxy-params.conf
sudo install -m 644 host-nginx/msh-web-locations.conf /etc/nginx/snippets/msh-web-locations.conf
sudo nginx -t
sudo systemctl reload nginx

post_deploy_http_smoke() {
  local base="https://api.maiscorehub.bakapiano.com"
  local resolve_opt="--resolve api.maiscorehub.bakapiano.com:443:127.0.0.1"
  curl -fsS http://localhost:8090/api/v1/health >/dev/null || return 1
  curl $resolve_opt -fsS "$base/api/v1/health" | grep -q '"ok"' || return 1
  curl $resolve_opt -fsS "$base/api/v1/statistics" >/dev/null || return 1
  curl $resolve_opt -fsS "$base/api/v1/catalog/music" -o /dev/null || return 1

  # Airmai iOS trailing-slash compatibility check (must hit AuthGuard 401, not 404/502)
  local me_status
  me_status=$(curl $resolve_opt -s -o /dev/null -w '%{http_code}' "$base/api/v1/me/")
  [ "$me_status" = "401" ] || { echo "Expected 401 on /api/v1/me/, got $me_status"; return 1; }

  # History export route mount check with delivery=url (must hit AuthGuard 401, not 404/502)
  local hist_status
  hist_status=$(curl $resolve_opt -s -o /dev/null -w '%{http_code}' "$base/api/v1/me/score-exports/history?delivery=url")
  [ "$hist_status" = "401" ] || { echo "Expected 401 on /api/v1/me/score-exports/history?delivery=url, got $hist_status"; return 1; }
}

for i in 1 2 3 4 5; do
  if post_deploy_http_smoke; then
    echo "✅ Backend rolling deployment & HTTP smoke checks successful: $RELEASE"
    log_active_sdgb_sessions "post-deploy"
    sudo $COMPOSE_CMD ps backend
    sudo docker image prune -f
    sudo docker builder prune --force --keep-storage=2GB || true
    exit 0
  fi
  echo "Final health/smoke check attempt $i failed, retrying..."
  sleep 5
done

echo "❌ Final nginx health check failed"
sudo $COMPOSE_CMD logs --tail=100 backend
exit 1
