# Local Dev Environment

This project can run locally on Windows without Docker or WSL. The recommended setup is:

- MongoDB as a native Windows service
- Redis-compatible Memurai as a native Windows process
- NATS Core as a portable native Windows process (`.local-dev/tools/nats/nats-server.exe`)
- backend / frontend / worker / Go `sdgb-worker` started with npm, VS Code tasks, or the PM2
  local-dev supervisor

## Current Windows machine

### MongoDB

MongoDB is already installed and running as a Windows service:

```text
Service: MongoDB
Status: Running
Binary: D:\MongoDB\bin\mongod.exe
Endpoint: 127.0.0.1:27017
```

Verify:

```powershell
Test-NetConnection 127.0.0.1 -Port 27017
```

### Redis

Redis is provided by Memurai Developer portable, installed by Chocolatey:

```text
Package: memurai-developer.portable 4.1.8
Binary: C:\ProgramData\chocolatey\lib\memurai-developer.portable\tools\memurai.exe
CLI: C:\ProgramData\chocolatey\bin\memurai-cli.exe
Endpoint: 127.0.0.1:6379
```

This portable install is not registered as a Windows service. Start it manually when needed:

```powershell
C:\ProgramData\chocolatey\lib\memurai-developer.portable\tools\memurai.exe --port 6379 --dir C:\ProgramData\MemuraiDev
```

Verify:

```powershell
Test-NetConnection 127.0.0.1 -Port 6379
C:\ProgramData\chocolatey\bin\memurai-cli.exe -h 127.0.0.1 -p 6379 ping
```

The `ping` command should return:

```text
PONG
```

### Portable Toolchain & NATS Core (`.local-dev/tools/`)

The SDGB NATS Core + Go `sdgb-worker` stack uses portable Windows amd64 binaries unpacked under the git-ignored `.local-dev/tools/` directory (so the host's global Go/PATH does not need modification):

```text
Go 1.24.x:      .local-dev\tools\go\bin\go.exe
NATS Server:    .local-dev\tools\nats\nats-server.exe
Buf CLI:        .local-dev\tools\buf\buf.exe
protoc-gen-go:  .local-dev\tools\bin\protoc-gen-go.exe
```

NATS Core runs locally using `scripts/dev/nats-local.conf` (loopback only, `max_payload: 8MB`):

```text
Client endpoint:     nats://127.0.0.1:4222
Monitoring endpoint: http://127.0.0.1:8222/healthz
PID file (managed):  .local-dev\nats.pid
Log file:            .local-dev\nats.log
```

Start NATS manually when needed:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev/run-nats.ps1
```

Verify:

```powershell
Test-NetConnection 127.0.0.1 -Port 4222
Invoke-RestMethod http://127.0.0.1:8222/healthz
```

Regenerate Protobuf contracts (`proto/sdgb/v1/sdgb.proto` -> `shared/src/gen/sdgb/v1/` and `sdgb-worker/go/gen/sdgb/v1/`):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev/proto-gen.ps1
```

## One-command local dev with PM2

The repo includes a local dev supervisor. It starts Memurai and NATS Core directly as
hidden native processes (tracked by `.local-dev/memurai.pid` and `.local-dev/nats.pid`),
waits for ports `6379` and `4222`, then starts the application services with PM2. This
avoids console windows flashing or detaching from PM2. It starts:

- Memurai on `127.0.0.1:6379`
- NATS Core on `127.0.0.1:4222` (HTTP monitor on `127.0.0.1:8222`)
- backend on `127.0.0.1:9050`
- frontend on `127.0.0.1:3001`
- admin portal on `127.0.0.1:3002` (`/admin/`)
- DXNet worker (`msh-worker`) connected to local backend/Redis
- SDGB workers depending on `SDGB_TRANSPORT`:
  - **`SDGB_TRANSPORT=nats` (default)**: builds `sdgb-worker/go/bin/sdgb-worker.exe`
    using `.local-dev/tools/go/bin/go.exe` and starts two Go workers under PM2:
    `msh-sdgb-go-stable` (`stable` class, primary Interactive) and
    `msh-sdgb-go-recoverable` (`recoverable` class, primary Probe Pull + Interactive
    fallback). Both load `sdgb-worker/.env` for real cabinet credentials.
  - **`SDGB_TRANSPORT=legacy`**: builds and starts the four legacy TypeScript sdgb
    worker processes (`msh-sdgb-stable-*` / `msh-sdgb-recoverable-*`) over BullMQ.
- Microsoft Dev Tunnels for frontend and admin portal public access

First-time setup:

```powershell
cd D:\maimaidx-prober-proxy-updater
Copy-Item .env.local-dev.example .env.local-dev
```

Edit `.env.local-dev`:

- Set `ADMIN_PASSWORD` / `API_SHARED_SECRET`.
- Set `CLICKHOUSE_PASSWORD` to the 101 ClickHouse writer password.
- Set `FRONTEND_API_PROXY_TARGET` to the backend the Vite frontend should use;
  use `https://api.maiscorehub.bakapiano.com` to test against production.
- Set `SDGB_TRANSPORT=nats` (default) for Go `sdgb-worker` over NATS Core, or
  `SDGB_TRANSPORT=legacy` to run the legacy TS/BullMQ workers.
- Set `NATS_URL=nats://127.0.0.1:4222` (and optional `NATS_TOKEN=` if auth is enabled).
- **Real SDGB mode (`SDGB_FAKE_UPSTREAM=0`)**: real QR/Probe/Session calls against
  the cabinet upstream using runtime credentials loaded from `sdgb-worker/.env`.
- **Fake SDGB mode (`SDGB_FAKE_UPSTREAM=1`)**: deterministic fake upstream responses
  for local failover, edge-hash diff, and Probe Pull/Report testing without touching
  real cabinet endpoints.
- Set `SDGB_PROBE_PULL_ENABLED=true|false` to override active probe pulling
  (defaults to `true` on `recoverable` and `false` on `stable`).

Start everything:

```powershell
npm run dev:local:start
```

Check status:

```powershell
npm run dev:local:status
```

Show logs:

```powershell
npm run dev:local:logs
npm run dev:local:logs -- msh-backend
npm run dev:local:logs -- msh-sdgb-go-stable
npm run dev:local:logs -- msh-sdgb-go-recoverable
npm run dev:local:logs -- msh-devtunnel
npm run dev:local:logs -- msh-admin-devtunnel
```

Stop everything managed by the supervisor:

```powershell
npm run dev:local:stop
```

Notes:

- `start-local.ps1` builds `shared`, `backend`, and (in `nats` mode) Go `sdgb-worker.exe`
  once, then starts backend from `backend/dist/main.js`. This avoids repeatedly triggering
  `prestart -> openapi:generate` just to boot local dev.
- `sdgb-worker\` is still untracked and secret-bearing. The supervisor starts it
  only if the directory and its source/dependencies exist on this machine.
- The scripts only stop PM2-managed processes plus the PIDs recorded in
  `.local-dev/memurai.pid` and `.local-dev/nats.pid`. They do not kill unrelated
  processes by name.
- The frontend Dev Tunnel URL is printed in `msh-devtunnel` logs. The first
  startup creates a tunnel and stores its ID in the Git-ignored
  `.local-dev/devtunnel.json`; later startups reuse that ID and URL. If the
  remote tunnel has expired or been deleted, the script creates and stores a
  replacement automatically.
- The admin portal Dev Tunnel URL is printed in `msh-admin-devtunnel` logs and
  includes the `/admin/` path. Its tunnel ID is fixed as
  `maiscorehub-admin-dev.jpe1`; local startup recreates that exact tunnel if it
  does not exist.

## Manual backend `.env`

Create or update `backend\.env`:

```env
PORT=9050

MONGO_HOST=127.0.0.1
MONGO_PORT=27017
MONGO_DB=maimai_web

# Leave empty if local MongoDB has no auth enabled.
MONGO_USER=
MONGO_PASSWORD=
MONGO_AUTH_SOURCE=admin

REDIS_URL=
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_DB=0
REDIS_PASSWORD=
REDIS_KEY_PREFIX=maimai:
BULLMQ_PREFIX=

SDGB_TRANSPORT=nats
NATS_URL=nats://127.0.0.1:4222
NATS_TOKEN=

AUTH_JWT_SECRET=change-me-local
ADMIN_PASSWORD=
SKIP_AUTH=true
```

If the local MongoDB restore uses an authenticated user, set `MONGO_USER`,
`MONGO_PASSWORD`, and `MONGO_AUTH_SOURCE` accordingly.

## DXNet worker `.env`

Create or update `worker\.env`:

```env
NODE_ENV=dev

JOB_SERVICE_BASE_URL=http://127.0.0.1:9050/

REDIS_URL=
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_DB=0
REDIS_PASSWORD=
REDIS_KEY_PREFIX=maimai:
BULLMQ_PREFIX=
```

The backend and worker must use the same Redis instance and the same
`REDIS_KEY_PREFIX` / `BULLMQ_PREFIX`, otherwise queued DXNet jobs will not be
picked up by the worker.

## sdgb-worker `.env`

The top-level `sdgb-worker\` directory is intentionally untracked because it
contains cabinet protocol configuration. For local startup, make sure
`sdgb-worker\.env` points at the local NATS/backend/Redis:

```env
NATS_URL=nats://127.0.0.1:4222
NATS_TOKEN=
BACKEND_URL=http://127.0.0.1:9050
WORKER_ID=sdgb-worker-local-dev
SDGB_WORKER_CLASS=stable
SDGB_WORKER_CAPABILITIES=probe,interactive
SDGB_PROBE_PULL_ENABLED=true
SDGB_FAKE_UPSTREAM=0

REDIS_URL=
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_DB=0
REDIS_PASSWORD=
REDIS_KEY_PREFIX=maimai:
BULLMQ_PREFIX=
```

Real Interactive jobs require the shared 32-byte session encryption key. In
development the worker reuses `sdgb-worker\.session-lease-key` and creates it
on first start when absent; the file is git-ignored. Do not delete or rotate it
while an Interactive session may still require cleanup.

## Start services

Build shared first:

```powershell
cd D:\maimaidx-prober-proxy-updater\shared
npm run build
```

Then start the services in separate terminals:

```powershell
# NATS Core (required when SDGB_TRANSPORT=nats)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/dev/run-nats.ps1
```

```powershell
cd D:\maimaidx-prober-proxy-updater\backend
npm run start:dev
```

```powershell
cd D:\maimaidx-prober-proxy-updater\frontend
npm run dev
```

```powershell
cd D:\maimaidx-prober-proxy-updater\admin
npm run dev
```

```powershell
cd D:\maimaidx-prober-proxy-updater\worker
npm run start:dev
```

```powershell
# Go sdgb-worker (SDGB_TRANSPORT=nats)
cd D:\maimaidx-prober-proxy-updater\sdgb-worker\go
$env:GOTOOLCHAIN = "local"
..\..\.local-dev\tools\go\bin\go.exe build -gcflags="all=-N -l" -o bin\sdgb-worker.exe ./cmd/sdgb-worker

# Run in fake mode (no real cabinet traffic):
$env:NATS_URL = "nats://127.0.0.1:4222"
$env:WORKER_ID = "sdgb-go-stable-local"
$env:SDGB_WORKER_CLASS = "stable"
$env:SDGB_FAKE_UPSTREAM = "1"
.\bin\sdgb-worker.exe

# Run in real mode (loads credentials from sdgb-worker\.env):
$env:ENV_PATH = "D:\maimaidx-prober-proxy-updater\sdgb-worker\.env"
$env:SDGB_FAKE_UPSTREAM = "0"
.\bin\sdgb-worker.exe
```

```powershell
# Legacy TS sdgb-worker (SDGB_TRANSPORT=legacy)
cd D:\maimaidx-prober-proxy-updater\sdgb-worker
npm run start:dev
```

Alternatively, use the VS Code `dev:all` task after MongoDB, Memurai, and NATS are
running.

## Docker Compose note

`backend\docker-compose.yml` is for deployed backend infrastructure. It now
includes MongoDB, Redis, backend, and nginx. For local Windows npm-based
development, prefer the native MongoDB service, Memurai process, and portable
NATS Core process described above.

## Backend / sdgb-worker E2E tests

Score concurrency and Prober Export ownership tests use two Nest Backend
instances against an isolated Mongo database and Redis prefix:

```powershell
npm --prefix backend run test:e2e:score-updates
```

They cover concurrent CAS merge, score diff persistence, cross-mode creation
locks, version reconciliation recovery, and single-user export ownership across
Backend replicas.

Cross-service sdgb tests live in the top-level `e2e\` package instead of
`backend\test`. By default they reuse the native MongoDB and Memurai endpoints,
but isolate every run with a unique Mongo database and Redis/BullMQ prefix.
They start their own Backend and 2 Stable + 2 Recoverable fake workers, so the
PM2 local-dev stack does not need to be running.

First-time dependency install:

```powershell
npm --prefix e2e install
```

Run against local MongoDB and Redis:

```powershell
npm run test:e2e:sdgb
```

An opt-in Testcontainers path is also available when Docker is running:

```powershell
npm run test:e2e:sdgb:containers
```

See `e2e\README.md` for overrides and the covered failover scenarios. No test
path calls a real cabinet upstream.
