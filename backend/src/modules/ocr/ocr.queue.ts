import {
  DiscardPolicy,
  RetentionPolicy,
  StorageType,
  type ObjectStoreOptions,
  type StreamConfig,
} from 'nats';
import type { OcrRecognitionItem } from '@maimai-score-hub/shared';

export const OCR_JETSTREAM_STREAM = 'OCR_JOBS';
export const OCR_IMAGE_BUCKET = 'ocr_images';
export const OCR_SUBJECT_PREFIX = 'ocr.jobs.v1';
export const OCR_RECOGNIZE_SUBJECT = `${OCR_SUBJECT_PREFIX}.recognize`;
export const OCR_RESULT_ITEM_SUBJECT = 'ocr.results.v1.item';
export const OCR_WORKER_HEARTBEAT_SUBJECT = 'ocr.workers.v1.heartbeat';
export const OCR_WORKER_PING_SUBJECT = 'ocr.workers.v1.ping';
export const OCR_CONSUMER_NAME = 'ocr_workers';
export const OCR_RESULT_QUEUE_GROUP = 'msh-backend-ocr-results';
export const OCR_HEARTBEAT_QUEUE_GROUP = 'msh-backend-ocr-heartbeats';

export interface OcrJobDispatchMessage {
  jobId: string;
  index: number;
  totalImages: number;
  filename: string;
  mimetype: string;
  objectKey: string;
  storage?: 'nats' | 'oss';
  createdAt: string;
}

export interface OcrResultItemMessage {
  jobId: string;
  index: number;
  totalImages: number;
  workerId: string;
  item: OcrRecognitionItem;
}

export interface OcrWorkerHeartbeatMessage {
  workerId: string;
  mode?: string;
  concurrency?: number;
  activeTasks?: number;
  timestamp?: string;
}

const NANOS_PER_MS = 1_000_000;

export function buildOcrStreamConfig(): Partial<StreamConfig> {
  return {
    name: OCR_JETSTREAM_STREAM,
    subjects: [`${OCR_SUBJECT_PREFIX}.>`],
    retention: RetentionPolicy.Workqueue,
    storage: StorageType.File,
    discard: DiscardPolicy.Old,
    max_age: 15 * 60 * 1_000 * NANOS_PER_MS,
    duplicate_window: 2 * 60 * 1_000 * NANOS_PER_MS,
    max_msgs: 2_000,
    max_bytes: 16 * 1024 * 1024,
  };
}

export function buildOcrObjectStoreConfig(): Partial<ObjectStoreOptions> {
  return {
    description: 'Temporary score screenshots awaiting OCR recognition',
    storage: StorageType.File,
    ttl: 15 * 60 * 1_000 * NANOS_PER_MS,
    max_bytes: 64 * 1024 * 1024,
    replicas: 1,
  };
}

export function isNatsNotFoundError(err: unknown): boolean {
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
