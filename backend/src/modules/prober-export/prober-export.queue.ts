import {
  DiscardPolicy,
  RetentionPolicy,
  StorageType,
  type StreamConfig,
} from 'nats';

export const PROBER_EXPORT_JETSTREAM_STREAM = 'PROBER_EXPORT_JOBS';
export const PROBER_EXPORT_SUBJECT_PREFIX = 'prober.export.v1';
export const PROBER_EXPORT_MANUAL_SUBJECT = `${PROBER_EXPORT_SUBJECT_PREFIX}.manual`;
export const PROBER_EXPORT_AUTO_SUBJECT = `${PROBER_EXPORT_SUBJECT_PREFIX}.auto`;
export const PROBER_EXPORT_MANUAL_CONSUMER = 'prober_export_manual';
export const PROBER_EXPORT_AUTO_CONSUMER = 'prober_export_auto';

export type ProberExportJobData =
  | { kind: 'auto'; friendCode: string }
  | { kind: 'manual'; jobId: string; friendCode: string }
  | { jobId: string };

const NANOS_PER_MS = 1_000_000;

export function buildProberExportStreamConfig(): Partial<StreamConfig> {
  return {
    name: PROBER_EXPORT_JETSTREAM_STREAM,
    subjects: [`${PROBER_EXPORT_SUBJECT_PREFIX}.>`],
    retention: RetentionPolicy.Workqueue,
    storage: StorageType.File,
    discard: DiscardPolicy.Old,
    max_age: 24 * 60 * 60 * 1_000 * NANOS_PER_MS,
    duplicate_window: 2 * 60 * 1_000 * NANOS_PER_MS,
    max_msgs: 50_000,
    max_bytes: 128 * 1024 * 1024,
  };
}

export function isProberExportStreamNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err);
  const code = (err as { api_error?: { err_code?: number } })?.api_error
    ?.err_code;
  return (
    code === 10059 ||
    code === 10014 ||
    msg.includes('not found') ||
    msg.includes('404')
  );
}
