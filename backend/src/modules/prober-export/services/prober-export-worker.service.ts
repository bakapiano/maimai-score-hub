import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AckPolicy,
  StringCodec,
  type Consumer,
  type ConsumerConfig,
  type JsMsg,
} from 'nats';

import { SdgbNatsClientService } from '../../sdgb-worker/services/sdgb-nats-client.service';
import {
  PROBER_EXPORT_AUTO_CONSUMER,
  PROBER_EXPORT_AUTO_SUBJECT,
  PROBER_EXPORT_JETSTREAM_STREAM,
  PROBER_EXPORT_MANUAL_CONSUMER,
  PROBER_EXPORT_MANUAL_SUBJECT,
  isProberExportStreamNotFoundError,
  type ProberExportJobData,
} from '../prober-export.queue';
import { ProberExportService } from './prober-export.service';

const sc = StringCodec();
const NANOS_PER_MS = 1_000_000;
const CONSUMER_ACK_WAIT_NS = 60_000 * NANOS_PER_MS;
const HEARTBEAT_INTERVAL_MS = 15_000;
const PULL_EXPIRES_MS = 2_000;
const ERROR_BACKOFF_MS = 1_500;
const MAX_UNEXPECTED_ERROR_DELIVERIES = 5;

function getPositiveInt(
  config: ConfigService,
  key: string,
  fallback: number,
): number {
  const raw = config.get<string | number>(key);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseDeliveryPayload(raw: Uint8Array): ProberExportJobData | null {
  try {
    const parsed = JSON.parse(sc.decode(raw)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    if (parsed.kind === 'auto' && typeof parsed.friendCode === 'string') {
      return { kind: 'auto', friendCode: parsed.friendCode };
    }
    if (
      parsed.kind === 'manual' &&
      typeof parsed.jobId === 'string' &&
      typeof parsed.friendCode === 'string'
    ) {
      return {
        kind: 'manual',
        jobId: parsed.jobId,
        friendCode: parsed.friendCode,
      };
    }
    if (typeof parsed.jobId === 'string') {
      return { jobId: parsed.jobId };
    }
    return null;
  } catch {
    return null;
  }
}

@Injectable()
export class ProberExportWorkerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(ProberExportWorkerService.name);
  private readonly concurrency: number;
  private stopped = false;
  private inFlight = 0;
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly loopPromises: Promise<void>[] = [];
  private readonly wakeResolvers = new Set<() => void>();

  constructor(
    private readonly exports: ProberExportService,
    private readonly natsClient: SdgbNatsClientService,
    config: ConfigService,
  ) {
    this.concurrency = getPositiveInt(config, 'PROBER_EXPORT_CONCURRENCY', 32);
  }

  onModuleInit(): void {
    if (process.env.PROCESS_ROLE === 'scheduler') {
      return;
    }
    this.stopped = false;
    this.loopPromises.push(
      this.runConsumerLoop(
        PROBER_EXPORT_MANUAL_CONSUMER,
        PROBER_EXPORT_MANUAL_SUBJECT,
        true,
      ),
      this.runConsumerLoop(
        PROBER_EXPORT_AUTO_CONSUMER,
        PROBER_EXPORT_AUTO_SUBJECT,
        false,
      ),
    );
    this.logger.log(
      `Prober export JetStream worker started (concurrency=${this.concurrency})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    this.wakeAll();
    if (this.activeTasks.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.activeTasks]),
        sleep(10_000),
      ]);
    }
    if (this.loopPromises.length > 0) {
      await Promise.race([
        Promise.allSettled(this.loopPromises),
        sleep(PULL_EXPIRES_MS + 1_000),
      ]);
    }
  }

  private wakeAll(): void {
    for (const resolve of [...this.wakeResolvers]) {
      this.wakeResolvers.delete(resolve);
      resolve();
    }
  }

  private waitForWake(timeoutMs?: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const done = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.wakeResolvers.delete(done);
        resolve();
      };
      this.wakeResolvers.add(done);
      if (timeoutMs !== undefined) {
        timer = setTimeout(done, timeoutMs);
      }
    });
  }

  private async ensureConsumer(
    consumerName: string,
    filterSubject: string,
  ): Promise<Consumer> {
    await this.exports.ensureStream();
    const nc = await this.natsClient.getConnection();
    const jsm = await nc.jetstreamManager();
    const js = nc.jetstream();
    const cfg: Partial<ConsumerConfig> = {
      durable_name: consumerName,
      filter_subject: filterSubject,
      ack_policy: AckPolicy.Explicit,
      ack_wait: CONSUMER_ACK_WAIT_NS,
      max_deliver: -1,
      max_ack_pending: Math.max(256, this.concurrency * 4),
    };
    try {
      await jsm.consumers.info(PROBER_EXPORT_JETSTREAM_STREAM, consumerName);
    } catch (err) {
      if (!isProberExportStreamNotFoundError(err)) {
        throw err;
      }
      await jsm.consumers.add(PROBER_EXPORT_JETSTREAM_STREAM, cfg);
    }
    return js.consumers.get(PROBER_EXPORT_JETSTREAM_STREAM, consumerName);
  }

  private async runConsumerLoop(
    consumerName: string,
    filterSubject: string,
    isManual: boolean,
  ): Promise<void> {
    let consumer: Consumer | null = null;

    while (!this.stopped) {
      // Reserve at least 1 slot for manual exports when auto traffic is heavy.
      const maxSlotsForLoop =
        !isManual && this.concurrency > 1
          ? this.concurrency - 1
          : this.concurrency;
      const available = maxSlotsForLoop - this.inFlight;
      if (available <= 0) {
        await this.waitForWake();
        continue;
      }

      try {
        if (!consumer) {
          consumer = await this.ensureConsumer(consumerName, filterSubject);
        }
        const batch = Math.max(1, Math.min(available, isManual ? 8 : 16));
        const messages = await consumer.fetch({
          max_messages: batch,
          expires: PULL_EXPIRES_MS,
        });
        for await (const msg of messages) {
          if (this.stopped) {
            msg.nak();
            continue;
          }
          this.dispatchMessage(msg);
        }
      } catch (err) {
        consumer = null;
        if (this.stopped) {
          break;
        }
        this.logger.warn(
          `Prober export JetStream consumer error (${consumerName}): ${errorMessage(err)}`,
        );
        await this.waitForWake(ERROR_BACKOFF_MS);
      }
    }
  }

  private dispatchMessage(msg: JsMsg): void {
    const data = parseDeliveryPayload(msg.data);
    if (!data) {
      this.logger.warn(
        `Terminating malformed prober export JetStream message seq=${msg.seq}`,
      );
      msg.term();
      return;
    }

    this.inFlight += 1;
    let settled = false;
    const heartbeat = setInterval(() => {
      if (settled) {
        return;
      }
      try {
        msg.working();
      } catch {
        // Ignore heartbeat errors; JetStream will redeliver after ack_wait.
      }
    }, HEARTBEAT_INTERVAL_MS);

    const task = Promise.resolve()
      .then(async () => {
        const outcome = await this.exports.processDelivery(data);
        if (outcome.kind === 'lease_busy') {
          settled = true;
          msg.nak(Math.max(50, Math.ceil(outcome.delayMs)));
          return;
        }
        settled = true;
        msg.ack();
      })
      .catch(async (err: unknown) => {
        const reason = errorMessage(err);
        const attempts = msg.info?.redeliveryCount ?? 1;
        this.logger.warn(
          `Prober export JetStream delivery failed (attempt=${attempts}): ${reason}`,
        );
        settled = true;
        if (attempts >= MAX_UNEXPECTED_ERROR_DELIVERIES) {
          const manualJobId =
            'kind' in data
              ? data.kind === 'manual'
                ? data.jobId
                : null
              : data.jobId;
          if (manualJobId) {
            await this.exports
              .markManualDeliveryFailed(manualJobId, reason)
              .catch(() => undefined);
          }
          msg.term();
        } else {
          msg.nak(5_000);
        }
      })
      .finally(() => {
        clearInterval(heartbeat);
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.activeTasks.delete(task);
        this.wakeAll();
      });

    this.activeTasks.add(task);
  }
}
