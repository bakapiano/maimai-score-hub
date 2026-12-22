/**
 * Process-wide graceful shutdown / draining flag.
 *
 * When a backend replica receives SIGTERM during a rolling deploy:
 *  1. `markProcessDraining()` flips `draining = true` immediately.
 *  2. `/api/v1/health` and new SDGB job / QR-login write endpoints return HTTP 503
 *     so the internal nginx LB (`proxy_next_upstream http_503 non_idempotent`)
 *     transparently forwards new requests to healthy replicas.
 *  3. Existing in-flight SDGB jobs finish `get_music -> logout -> persist`
 *     atomically inside `onModuleDestroy()` before NATS (`beforeApplicationShutdown`)
 *     and PostgreSQL (`onApplicationShutdown`) connections are closed.
 */

let draining = false;

export function isProcessDraining(): boolean {
  return draining;
}

export function markProcessDraining(): void {
  draining = true;
}

export function resetProcessDrainingForTests(): void {
  draining = false;
}
