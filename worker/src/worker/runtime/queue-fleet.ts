import {
  AckPolicy,
  connect,
  StringCodec,
  type Consumer,
  type ConsumerConfig,
  type JetStreamClient,
  type JetStreamManager,
  type JsMsg,
  type NatsConnection,
} from "nats";
import {
  DXNET_EXECUTION_LANES,
  DXNET_JETSTREAM_STREAM,
  getDxnetDeliveryJobId,
  getDxnetPinnedConsumerName,
  getDxnetPinnedQueueName,
  getDxnetPinnedSubject,
  getDxnetSharedConsumerName,
  getDxnetSharedQueueName,
  getDxnetSharedSubject,
  type DxnetExecutionLane,
  type DxnetWorkerJobData,
} from "@maimai-score-hub/shared";

import {
  buildDxnetNatsConnectionOptions,
  buildDxnetStreamConfig,
  getDxnetLaneConcurrency,
} from "../../common/nats.ts";

const sc = StringCodec();

const NANOS_PER_MS = 1_000_000;
const CONSUMER_ACK_WAIT_NS = 60_000 * NANOS_PER_MS;
const PINNED_CONSUMER_INACTIVE_THRESHOLD_NS =
  7 * 24 * 60 * 60 * 1_000 * NANOS_PER_MS;
const HEARTBEAT_INTERVAL_MS = 15_000;
const PULL_EXPIRES_MS = 2_000;
const LOOP_ERROR_BACKOFF_MS = 1_500;
const CONSUMER_MAX_ACK_PENDING = 512;

export interface DxnetQueueDelivery {
  queueName: string;
  lane: DxnetExecutionLane;
  consumerBotFriendCode: string;
  deliveryId: string;
  data: DxnetWorkerJobData;
  attemptsStarted: number;
  ack(): void;
  requeue(): void;
  delay(runAtMs: number): void;
  term(reason?: string): void;
  isSettled(): boolean;
}

type DeliveryProcessor = (delivery: DxnetQueueDelivery) => Promise<void>;

export interface SharedQueueControl {
  pauseShared(): Promise<void>;
  resumeShared(): Promise<void>;
}

interface ConsumerLoopSpec {
  queueName: string;
  subject: string;
  consumerName: string;
  lane: DxnetExecutionLane;
  consumerBotFriendCode: string;
  concurrency: number;
  shared: boolean;
}

class JetStreamConsumerLoop {
  readonly spec: ConsumerLoopSpec;
  private readonly processDelivery: DeliveryProcessor;
  private readonly onLockRenewalFailed: (deliveryId: string) => void;
  private readonly onReady: () => void;
  private readonly getConnection: () => Promise<NatsConnection>;
  private readonly ensureStream: () => Promise<void>;

  private paused = false;
  private stopped = false;
  private inFlight = 0;
  private readonly activeTasks = new Set<Promise<void>>();
  private wakeResolver: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(
    spec: ConsumerLoopSpec,
    deps: {
      processDelivery: DeliveryProcessor;
      onLockRenewalFailed: (deliveryId: string) => void;
      onReady: () => void;
      getConnection: () => Promise<NatsConnection>;
      ensureStream: () => Promise<void>;
    },
  ) {
    this.spec = spec;
    this.processDelivery = deps.processDelivery;
    this.onLockRenewalFailed = deps.onLockRenewalFailed;
    this.onReady = deps.onReady;
    this.getConnection = deps.getConnection;
    this.ensureStream = deps.ensureStream;
  }

  start(): void {
    if (this.loopPromise) return;
    this.loopPromise = this.run().catch((err) => {
      if (!this.stopped) {
        console.error(
          `[Worker] NATS JetStream loop exited unexpectedly queue=${this.spec.queueName}:`,
          err,
        );
      }
    });
  }

  pause(): void {
    this.paused = true;
    this.wake();
  }

  resume(): void {
    if (this.stopped) return;
    this.paused = false;
    this.wake();
  }

  async close(force = false): Promise<void> {
    this.stopped = true;
    this.paused = true;
    this.wake();
    if (!force && this.activeTasks.size > 0) {
      await Promise.allSettled([...this.activeTasks]);
    }
    if (this.loopPromise) {
      await Promise.race([
        this.loopPromise,
        sleep(force ? 500 : PULL_EXPIRES_MS + 1_000),
      ]);
    }
  }

  private wake(): void {
    const resolve = this.wakeResolver;
    if (resolve) {
      this.wakeResolver = null;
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
        if (this.wakeResolver === done) {
          this.wakeResolver = null;
        }
        resolve();
      };
      this.wakeResolver = done;
      if (timeoutMs !== undefined) {
        timer = setTimeout(done, timeoutMs);
      }
    });
  }

  private async ensureConsumer(
    jsm: JetStreamManager,
    js: JetStreamClient,
  ): Promise<Consumer> {
    const cfg: Partial<ConsumerConfig> = {
      durable_name: this.spec.consumerName,
      filter_subject: this.spec.subject,
      ack_policy: AckPolicy.Explicit,
      ack_wait: CONSUMER_ACK_WAIT_NS,
      max_deliver: -1,
      max_ack_pending: CONSUMER_MAX_ACK_PENDING,
      ...(this.spec.shared
        ? {}
        : { inactive_threshold: PINNED_CONSUMER_INACTIVE_THRESHOLD_NS }),
    };

    try {
      await jsm.consumers.info(DXNET_JETSTREAM_STREAM, this.spec.consumerName);
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
      await jsm.consumers.add(DXNET_JETSTREAM_STREAM, cfg);
    }

    return js.consumers.get(DXNET_JETSTREAM_STREAM, this.spec.consumerName);
  }

  private async run(): Promise<void> {
    let consumer: Consumer | null = null;
    let signaledReady = false;

    while (!this.stopped) {
      if (this.paused || this.inFlight >= this.spec.concurrency) {
        await this.waitForWake();
        continue;
      }

      try {
        if (!consumer) {
          await this.ensureStream();
          const nc = await this.getConnection();
          const jsm = await nc.jetstreamManager();
          const js = nc.jetstream();
          consumer = await this.ensureConsumer(jsm, js);
          if (!signaledReady && !this.stopped) {
            signaledReady = true;
            this.onReady();
          }
        }

        const availableSlots = this.spec.concurrency - this.inFlight;
        if (availableSlots <= 0 || this.paused || this.stopped) {
          continue;
        }

        const messages = await consumer.fetch({
          max_messages: availableSlots,
          expires: PULL_EXPIRES_MS,
        });

        for await (const msg of messages) {
          if (this.paused || this.stopped) {
            msg.nak();
            continue;
          }
          this.dispatchMessage(msg);
        }
      } catch (err) {
        consumer = null;
        if (this.stopped) break;
        console.error(
          `[Worker] NATS JetStream error queue=${this.spec.queueName}:`,
          err,
        );
        await this.waitForWake(LOOP_ERROR_BACKOFF_MS);
      }
    }
  }

  private dispatchMessage(msg: JsMsg): void {
    const parsed = parseJobData(msg.data);
    if (!parsed) {
      console.warn(
        `[Worker] Terminating malformed DXNet JetStream message queue=${this.spec.queueName} seq=${msg.seq}`,
      );
      msg.term();
      return;
    }

    const deliveryId = getDxnetDeliveryJobId(
      parsed.jobId,
      parsed.deliveryEpoch,
    );
    this.inFlight += 1;

    let settled = false;
    const delivery: DxnetQueueDelivery = {
      queueName: this.spec.queueName,
      lane: this.spec.lane,
      consumerBotFriendCode: this.spec.consumerBotFriendCode,
      deliveryId,
      data: parsed,
      attemptsStarted: Math.max(1, msg.info?.redeliveryCount ?? 1),
      ack: () => {
        if (settled) return;
        settled = true;
        msg.ack();
      },
      requeue: () => {
        if (settled) return;
        settled = true;
        msg.nak();
      },
      delay: (runAtMs: number) => {
        if (settled) return;
        settled = true;
        const delayMs = Math.max(1, Math.ceil(runAtMs - Date.now()));
        msg.nak(delayMs);
      },
      term: () => {
        if (settled) return;
        settled = true;
        msg.term();
      },
      isSettled: () => settled,
    };

    const heartbeat = setInterval(() => {
      if (settled) return;
      try {
        msg.working();
      } catch (err) {
        console.warn(
          `[Worker] NATS JetStream working() heartbeat failed delivery=${deliveryId}:`,
          err,
        );
        this.onLockRenewalFailed(deliveryId);
      }
    }, HEARTBEAT_INTERVAL_MS);

    const task = Promise.resolve()
      .then(() => this.processDelivery(delivery))
      .then(() => {
        if (!settled) {
          delivery.ack();
        }
      })
      .catch((error) => {
        console.error(
          `[Worker] NATS JetStream unhandled delivery error queue=${this.spec.queueName} delivery=${deliveryId}:`,
          error,
        );
        if (!settled) {
          delivery.requeue();
        }
      })
      .finally(() => {
        clearInterval(heartbeat);
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.activeTasks.delete(task);
        this.wake();
      });

    this.activeTasks.add(task);
  }
}

export class DxnetQueueFleet implements SharedQueueControl {
  private readonly processDelivery: DeliveryProcessor;
  private readonly onLockRenewalFailed: (deliveryId: string) => void;
  private readonly loops = new Map<string, JetStreamConsumerLoop>();
  private readonly closingLoops = new Set<JetStreamConsumerLoop>();
  private readonly readyQueues = new Set<string>();
  private botFriendCode: string | null = null;
  private stopping = false;
  private connection: NatsConnection | null = null;
  private connectPromise: Promise<NatsConnection> | null = null;
  private streamReady = false;
  private ensureStreamPromise: Promise<void> | null = null;

  constructor(
    processDelivery: DeliveryProcessor,
    onLockRenewalFailed: (deliveryId: string) => void,
  ) {
    this.processDelivery = processDelivery;
    this.onLockRenewalFailed = onLockRenewalFailed;
  }

  async syncBot(nextBotFriendCode: string | null): Promise<void> {
    if (this.stopping) return;
    if (nextBotFriendCode === this.botFriendCode && this.loops.size > 0) {
      return;
    }

    await this.closeLoops();
    if (this.stopping) return;
    if (!nextBotFriendCode) {
      console.log(
        "[Worker] Waiting for a valid bot before starting NATS JetStream consumers",
      );
      return;
    }

    this.botFriendCode = nextBotFriendCode;
    for (const lane of DXNET_EXECUTION_LANES) {
      const concurrency = getDxnetLaneConcurrency(lane);
      this.createLoop({
        queueName: getDxnetSharedQueueName(lane),
        subject: getDxnetSharedSubject(lane),
        consumerName: getDxnetSharedConsumerName(lane),
        lane,
        consumerBotFriendCode: nextBotFriendCode,
        concurrency,
        shared: true,
      });
      this.createLoop({
        queueName: getDxnetPinnedQueueName(nextBotFriendCode, lane),
        subject: getDxnetPinnedSubject(nextBotFriendCode, lane),
        consumerName: getDxnetPinnedConsumerName(nextBotFriendCode, lane),
        lane,
        consumerBotFriendCode: nextBotFriendCode,
        concurrency,
        shared: false,
      });
    }
  }

  async pauseShared(): Promise<void> {
    for (const lane of DXNET_EXECUTION_LANES) {
      this.loops.get(getDxnetSharedQueueName(lane))?.pause();
    }
  }

  async resumeShared(): Promise<void> {
    if (this.stopping) return;
    for (const lane of DXNET_EXECUTION_LANES) {
      this.loops.get(getDxnetSharedQueueName(lane))?.resume();
    }
  }

  async pauseForShutdown(): Promise<void> {
    this.stopping = true;
    for (const loop of this.loops.values()) {
      loop.pause();
    }
  }

  async close(force = false): Promise<void> {
    this.stopping = true;
    const alreadyClosing = [...this.closingLoops];
    await Promise.allSettled([
      this.closeLoops(force),
      ...alreadyClosing.map((loop) => loop.close(force)),
    ]);
    await this.closeConnection();
  }

  getBotFriendCode(): string | null {
    return this.botFriendCode;
  }

  getReadyQueues(): string[] {
    return [...this.readyQueues];
  }

  private createLoop(spec: ConsumerLoopSpec): void {
    const loop = new JetStreamConsumerLoop(spec, {
      processDelivery: this.processDelivery,
      onLockRenewalFailed: this.onLockRenewalFailed,
      onReady: () => {
        if (this.loops.get(spec.queueName) !== loop) return;
        this.readyQueues.add(spec.queueName);
        console.log(
          `[Worker] NATS JetStream consumer ready queue=${spec.queueName} subject=${spec.subject} concurrency=${spec.concurrency}`,
        );
      },
      getConnection: () => this.ensureConnected(),
      ensureStream: () => this.ensureStream(),
    });
    this.loops.set(spec.queueName, loop);
    loop.start();
  }

  private async ensureConnected(): Promise<NatsConnection> {
    if (this.connection && !this.connection.isClosed()) {
      return this.connection;
    }
    if (this.stopping) {
      throw new Error("DxnetQueueFleet is stopping");
    }
    if (!this.connectPromise) {
      this.connectPromise = this.connectNow().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  private async connectNow(): Promise<NatsConnection> {
    const nc = await connect(buildDxnetNatsConnectionOptions());
    if (this.stopping) {
      await nc.close().catch(() => undefined);
      throw new Error("DxnetQueueFleet stopped during NATS connect");
    }
    this.connection = nc;
    console.log(`[Worker] Connected to NATS at ${nc.getServer()}`);
    void this.monitorConnection(nc);
    return nc;
  }

  private async monitorConnection(nc: NatsConnection): Promise<void> {
    for await (const status of nc.status()) {
      const type = String(status.type);
      if (type === "disconnect") {
        console.warn("[Worker] Disconnected from NATS:", status.data);
      } else if (type === "reconnect") {
        console.log("[Worker] Reconnected to NATS:", status.data);
      } else if (type === "error") {
        console.warn("[Worker] NATS status error:", status.data);
      }
    }
  }

  private async ensureStream(): Promise<void> {
    if (this.streamReady) return;
    if (!this.ensureStreamPromise) {
      this.ensureStreamPromise = this.ensureStreamInternal().finally(() => {
        this.ensureStreamPromise = null;
      });
    }
    return this.ensureStreamPromise;
  }

  private async ensureStreamInternal(): Promise<void> {
    const nc = await this.ensureConnected();
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info(DXNET_JETSTREAM_STREAM);
      this.streamReady = true;
      return;
    } catch (err) {
      if (!isNotFoundError(err)) {
        throw err;
      }
    }
    await jsm.streams.add(buildDxnetStreamConfig());
    this.streamReady = true;
    console.log(
      `[Worker] Created NATS JetStream stream ${DXNET_JETSTREAM_STREAM}`,
    );
  }

  private async closeLoops(force = false): Promise<void> {
    const active = [...this.loops.values()];
    this.loops.clear();
    this.readyQueues.clear();
    this.botFriendCode = null;
    for (const loop of active) this.closingLoops.add(loop);
    try {
      await Promise.allSettled(active.map((loop) => loop.close(force)));
    } finally {
      for (const loop of active) this.closingLoops.delete(loop);
    }
  }

  private async closeConnection(): Promise<void> {
    const nc = this.connection;
    this.connection = null;
    this.streamReady = false;
    if (!nc || nc.isClosed()) return;
    try {
      await Promise.race([nc.drain(), sleep(3_000)]);
      if (!nc.isClosed()) {
        await nc.close();
      }
    } catch {
      await nc.close().catch(() => undefined);
    }
  }
}

function parseJobData(raw: Uint8Array): DxnetWorkerJobData | null {
  try {
    const parsed = JSON.parse(sc.decode(raw)) as Partial<DxnetWorkerJobData>;
    if (
      typeof parsed?.jobId === "string" &&
      parsed.jobId.length > 0 &&
      typeof parsed.deliveryEpoch === "number" &&
      Number.isSafeInteger(parsed.deliveryEpoch) &&
      parsed.deliveryEpoch >= 1
    ) {
      return { jobId: parsed.jobId, deliveryEpoch: parsed.deliveryEpoch };
    }
    return null;
  } catch {
    return null;
  }
}

function isNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err);
  const code = (err as { api_error?: { err_code?: number } })?.api_error
    ?.err_code;
  return (
    code === 10059 ||
    code === 10014 ||
    msg.includes("not found") ||
    msg.includes("404")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
