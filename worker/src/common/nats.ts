import { readFileSync } from "node:fs";
import {
  DiscardPolicy,
  RetentionPolicy,
  StorageType,
  type ConnectionOptions,
  type StreamConfig,
} from "nats";
import {
  DXNET_JETSTREAM_STREAM,
  DXNET_JETSTREAM_SUBJECT_PREFIX,
  type DxnetQueueLane,
} from "@maimai-score-hub/shared";

const DEFAULT_NATS_URL = "nats://127.0.0.1:4222";
const NANOS_PER_MS = 1_000_000;

function getOptionalString(key: string): string | undefined {
  const raw = process.env[key];
  return raw && raw.trim() ? raw.trim() : undefined;
}

function getInt(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw == null || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
}

export function buildDxnetNatsConnectionOptions(): ConnectionOptions {
  const rawUrl = getOptionalString("NATS_URL") ?? DEFAULT_NATS_URL;
  const servers = rawUrl
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  const workerId =
    getOptionalString("WORKER_ID") ??
    `dxnet-worker-${process.env.HOSTNAME || "unknown"}`;

  const opts: ConnectionOptions = {
    servers: servers.length > 0 ? servers : [DEFAULT_NATS_URL],
    name: getOptionalString("NATS_NAME") ?? workerId,
    timeout: Math.max(1_000, getInt("NATS_CONNECT_TIMEOUT_MS", 5_000)),
    reconnect: true,
    maxReconnectAttempts: -1,
    reconnectTimeWait: 1_000,
  };

  const token = getOptionalString("NATS_TOKEN");
  if (token) opts.token = token;

  const user = getOptionalString("NATS_USER");
  const pass = getOptionalString("NATS_PASS");
  if (user) opts.user = user;
  if (pass) opts.pass = pass;

  const tlsEnabled =
    (getOptionalString("NATS_TLS_ENABLED") ?? "false").toLowerCase() === "true";
  const caFile = getOptionalString("NATS_TLS_CA_FILE");
  const certFile = getOptionalString("NATS_TLS_CERT_FILE");
  const keyFile = getOptionalString("NATS_TLS_KEY_FILE");
  const servername = getOptionalString("NATS_TLS_SERVERNAME");

  if (tlsEnabled || caFile || certFile || keyFile || servername) {
    const tlsOpts: ConnectionOptions["tls"] & { servername?: string } = {
      ...(caFile ? { ca: readFileSync(caFile, "utf8") } : {}),
      ...(certFile ? { cert: readFileSync(certFile, "utf8") } : {}),
      ...(keyFile ? { key: readFileSync(keyFile, "utf8") } : {}),
      ...(servername ? { servername } : {}),
    };
    opts.tls = tlsOpts;
  }

  return opts;
}

export function buildDxnetStreamConfig(): Partial<StreamConfig> {
  return {
    name: DXNET_JETSTREAM_STREAM,
    subjects: [`${DXNET_JETSTREAM_SUBJECT_PREFIX}.>`],
    retention: RetentionPolicy.Workqueue,
    storage: StorageType.File,
    discard: DiscardPolicy.Old,
    max_age: 24 * 60 * 60 * 1_000 * NANOS_PER_MS,
    duplicate_window: 2 * 60 * 1_000 * NANOS_PER_MS,
    max_msgs: 100_000,
    max_bytes: 256 * 1024 * 1024,
  };
}

export function getDxnetLaneConcurrency(lane: DxnetQueueLane): number {
  const envName =
    lane === "interactive"
      ? "DXNET_LANE_INTERACTIVE_CONCURRENCY"
      : lane === "user_sync"
        ? "DXNET_LANE_USER_SYNC_CONCURRENCY"
        : "DXNET_LANE_BACKGROUND_CONCURRENCY";
  const fallback = lane === "interactive" ? 8 : lane === "user_sync" ? 16 : 4;
  return Math.max(1, getInt(envName, fallback));
}

export function getDxnetWorkerConcurrency(): number {
  return Math.max(
    1,
    getInt("DXNET_WORKER_CONCURRENCY", getInt("MAX_PROCESS_JOBS", 1)),
  );
}
