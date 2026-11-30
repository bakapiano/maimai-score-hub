# Server 5 ephemeral results and memory/storage optimization

## Runtime and consumer changes

- `SDGB_REDIS_RESULT_ENABLED` defaults to `false`. Redis result reads are
  available in both flag states. Deploy reader-compatible code to both backend
  replicas before enabling writes in a separate rolling release.
- Completed `get_rival_hash`, `get_user_map`, and `scan_qr` results use
  `${REDIS_KEY_PREFIX}sdgb:job-result:${jobId}:${resultRef}` with a unique UUID
  per completion and a 300-second TTL. Redis writes precede the fenced Mongo
  update; a lost CAS deletes only its own reference. Failed Redis writes use
  inline Mongo storage and emit a warning.
- Dispatcher RPCs and completion waits hydrate results once after observing a
  terminal status. One-shot calls use GETDEL; idempotent calls use GET. Direct
  `get`, `getOwned`, and `getEntity` lookups use GET. Expired results raise
  `SdgbJobResultExpiredError` with code `SDGB_RESULT_EXPIRED`.
- Consumer audit: cabinet binding, QR login, admin bot binding, and auto-update
  Rival/Map requests all go through the dispatcher. Cabinet score-sync uses
  `getEntity`/`getOwned` and retains its tiny inline finalization receipt.
  DXNet cabinet preparation uses inline `add_rival` terminal results. Admin
  status/list queries return Mongo metadata and `resultSummary` directly.
- DXNet `update_score` results remain available throughout score persistence.
  Successful sync/history processing is followed by a fenced atomic job
  completion update that also unsets `result`. This includes unchanged-score
  commits. Persistence failures and completion CAS losses retain the pending
  payload for retry. Other job types retain their result metadata (including
  QR-login friend-snapshot timestamps). Frontend/admin DXNet consumers use
  status, progress, duration, and profile rather than raw score results;
  frontend prober-export results belong to a separate collection.
- Decoded remote-image and icon caches are LRU-bounded at 100 and 64 entries.
  The backend runtime image sets `MALLOC_ARENA_MAX=2`.

## Production index follow-up

These are operator follow-up actions after local verification and approval.
Schema changes apply to index declarations; existing production indexes need
separate inspection and migration.

1. Inspect `score_changes` indexes and retain all compound indexes. The three
   redundant single-field indexes to retire are `friendCode_1`,
   `ownerUserId_1`, and `observedAt_1`. Their replacements are the existing
   `friend_timeline`, owner/observedAt compound, and `daily_changed_users`
   indexes respectively. Verify actual production names before dropping.
2. `prober_export_jobs` now declares one `{ createdAt: 1 }` TTL index with
   `expireAfterSeconds: 604800`. The prior source schema has compound
   `friend_recent` and `status_createdAt` indexes and has no single-field
   `createdAt` declaration. Inspect actual production indexes first: an
   existing non-TTL `createdAt_1` needs an explicitly approved controlled
   drop/recreate (or an operator-managed TTL conversion). Keep the compound
   indexes. Review records older than seven days before activating retention,
   including any unexpectedly old pending exports and deletion workload.
3. Keep the existing Mongo cache/container sizing for this code rollout.
   Evaluate WiredTiger sizing and historical disk reclamation separately after
   observing the ephemeral-result turnover. Historical collection cleanup is
   likewise a separate production operation.

## Implementation file manifest

Runtime, configuration, and documentation:

- `backend/Dockerfile`
- `backend/docker-compose.yml`
- `backend/src/common/cache/lru-cache.ts`
- `backend/src/modules/job/services/job.service.ts`
- `backend/src/modules/prober-export/schemas/prober-export-job.schema.ts`
- `backend/src/modules/score-export/services/score-export.service.ts`
- `backend/src/modules/sdgb-worker/schemas/sdgb-job.schema.ts`
- `backend/src/modules/sdgb-worker/sdgb-worker.module.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job-patch.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job-result-store.service.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job.dispatcher.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job.service.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job.view.ts`
- `backend/src/modules/sync/schemas/score-change.schema.ts`
- `docs/operations/server5-memory-storage-optimization.md`

Unit tests:

- `backend/src/common/cache/lru-cache.spec.ts`
- `backend/src/modules/job/services/job.service.spec.ts`
- `backend/src/modules/prober-export/schemas/prober-export-job.schema.spec.ts`
- `backend/src/modules/score-export/services/score-export.cache.spec.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job-result-store.service.spec.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job.dispatcher.spec.ts`
- `backend/src/modules/sdgb-worker/services/sdgb-job.service.spec.ts`
- `backend/src/modules/sync/schemas/score-change.schema.spec.ts`
