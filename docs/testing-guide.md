# Testing Standard

This repository organizes automated verification into four layers so fast deterministic checks run on every PR while real infrastructure and live upstream boundaries stay cleanly isolated.

| Layer | Naming Convention | Dependencies | CI Gate | When Required |
|---|---|---|---|---|
| **L1 Unit** | `src/**/*.spec.ts` | In-memory only | PR required (`npm test`) | All business logic, edge cases, and error paths |
| **L2 DST (Deterministic Simulation & Fault Injection)** | `src/**/*.dst.spec.ts` | In-memory + seeded PRNG + virtual clock | PR required (runs with `npm test`) | Multi-writer / concurrent state machines (friendship pool, session leases, schedulers) |
| **L3 Integration** | `test/**/*.int-spec.ts` | Real PostgreSQL 17 (plus Redis/NATS as needed); contract-backed fakes at external boundaries | PR required (`build-backend.yml` `integration` job runs `npm run test:int`) | All SQL migrations, row locks (`FOR UPDATE`), `ON CONFLICT` upserts, and HTTP/Zod controller pipelines |
| **L4 Live E2E / Acceptance** | `*.live-e2e.*` / `test:e2e:live` | Live staging or production stack | Manual post-deploy | Major feature launches and release smoke verification |

Legacy `backend/test/*.e2e-spec.ts` files remain runnable locally; new database-backed tests should follow `*.int-spec.ts` so they are picked up automatically by `npm run test:int` and CI.

## External Dependency Rules for Integration Tests

1. **Infrastructure (PostgreSQL, Redis, NATS)**: always use real containers (`services:` in CI, Docker locally). Never mock SQL execution, transactions, or row locks.
2. **Owned Services across boundaries (`backend` <-> `sdgb-worker-go`, `backend` <-> `worker`)**: place fakes at the wire/contract boundary using the shared `proto/` or `shared/` `ts-rest` + Zod contracts so serialization, routing, and validation execute for real.
3. **Third-party Upstreams (Wahlap DXNet, SDGB arcade protocol, Diving-Fish, LXNS)**: never call live third-party services in PR CI; use recorded response fixtures and fault stubs (HTTP 503 maintenance pages, missing `friend_vs_block`, timeouts).

## Common Commands

```bash
# Backend L1 Unit + L2 DST
cd backend && npm test

# Backend L3 Integration (requires local PG test database via PG_TEST_HOST/PORT/DB)
cd backend && npm run test:int

# Reproducing a specific DST seed
cd backend && DST_SEED=20270101 npx jest src/modules/bots/services/bot-friendship-pool.dst.spec.ts

# Worker typecheck + mocked DXNet protocol & lifecycle tests
cd worker && npm run typecheck && npm test
```
