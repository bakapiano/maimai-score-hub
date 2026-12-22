import { botManager } from "../../common/bots/bot-manager.ts";
import { runCleanup } from "../../common/bots/background-tasks/cleanup-friends.ts";
import {
  DxnetWorkerApiError,
  getJob,
  prepareCabinetFriendship,
  updateJob,
} from "../../common/backend/jobs.ts";
import { WORKER_DEFAULTS } from "../../common/config.ts";
import type { Job, JobExecutionIdentity } from "../../common/types.ts";
import {
  ActiveExecutionRegistry,
  type ActiveExecution,
  ShutdownRequeueError,
} from "./active-executions.ts";
import { JobHandler } from "../jobs/index.ts";
import type { DxnetQueueDelivery } from "./queue-fleet.ts";
import {
  LocalEligibilityError,
  SharedEligibility,
} from "./shared-eligibility.ts";

const WORKER_ID =
  process.env.WORKER_ID || `dxnet-worker-${process.env.HOSTNAME || "unknown"}`;
/** Pause accepting new background cabinet-friendship jobs when bot approaches DXNet's 100-friend cap. */
const BACKGROUND_FRIEND_HIGH_WATERMARK = 80;
const BACKGROUND_BACKPRESSURE_DELAY_MS = 10_000;

class DeliverySettledSignal extends Error {
  constructor(action: string) {
    super(`delivery settled: ${action}`);
    this.name = "DeliverySettledSignal";
  }
}

export class DxnetJobProcessor {
  private readonly active: ActiveExecutionRegistry;
  private readonly sharedEligibility: SharedEligibility;

  constructor(
    active: ActiveExecutionRegistry,
    sharedEligibility: SharedEligibility,
  ) {
    this.active = active;
    this.sharedEligibility = sharedEligibility;
  }

  async process(delivery: DxnetQueueDelivery): Promise<void> {
    const { queueName, lane, consumerBotFriendCode, deliveryId } = delivery;
    const context = this.active.begin(deliveryId, lane);
    try {
      await this.processOnce(
        queueName,
        consumerBotFriendCode,
        delivery,
        context,
      );
      if (!delivery.isSettled()) {
        delivery.ack();
      }
    } catch (error) {
      if (error instanceof DeliverySettledSignal) return;
      if (error instanceof ShutdownRequeueError) {
        delivery.requeue();
        return;
      }
      if (context.controller.signal.aborted) {
        delivery.requeue();
        return;
      }
      if (error instanceof LocalEligibilityError) {
        delivery.delay(Date.now() + retryJitter());
        return;
      }
      if (error instanceof DxnetWorkerApiError) {
        if (error.code === "stale_execution" || error.code === "job_terminal") {
          delivery.ack();
          return;
        }
        if (
          error.code === "bot_ineligible" ||
          error.code === "bot_assignment_busy"
        ) {
          delivery.delay(Date.now() + retryJitter());
          return;
        }
        if (error.code === "invalid_route") {
          console.error(
            `[Worker] Terminating invalid_route DXNet job ${deliveryId}:`,
            error,
          );
          delivery.term("invalid_route");
          return;
        }
      }
      console.error(
        `[Worker] NATS JetStream job ${deliveryId} infrastructure error; retrying:`,
        error,
      );
      delivery.delay(Date.now() + WORKER_DEFAULTS.queueRetryDelayMs);
    } finally {
      this.active.end(context);
    }
  }

  private async processOnce(
    queueName: string,
    consumerBotFriendCode: string,
    delivery: DxnetQueueDelivery,
    active: ActiveExecution,
  ): Promise<void> {
    let job = await getJob(delivery.data.jobId);
    if (isTerminal(job)) {
      delivery.ack();
      return;
    }
    if (job.runAt && job.runAt.getTime() > Date.now()) {
      delayDelivery(delivery, job.runAt.getTime());
    }
    const bot = botManager.getBot();
    if (!bot || bot.expired) {
      delayDelivery(delivery, Date.now() + retryJitter());
    }
    if (bot.friendCode !== consumerBotFriendCode) {
      delayDelivery(delivery, Date.now() + retryJitter());
    }

    if (!job.routing || job.routing.version !== 2) {
      delivery.term("missing_routing_v2");
      return;
    }
    if (
      delivery.data.deliveryEpoch !== job.routing.deliveryEpoch ||
      delivery.data.deliveryEpoch === undefined
    ) {
      delivery.ack();
      return;
    }
    active.lane = job.routing.lane;
    active.friendCode = job.friendCode ?? null;
    if (
      job.routing.lane === "background" &&
      job.cabinetFriendshipStatus &&
      job.cabinetFriendshipStatus !== "not_required"
    ) {
      const cachedFriendCount =
        botManager.friendListSnapshots.getSnapshot()?.friends.length ?? 0;
      if (cachedFriendCount >= BACKGROUND_FRIEND_HIGH_WATERMARK) {
        console.warn(
          `[Worker] Bot ${bot.friendCode} friend count ${cachedFriendCount} >= ${BACKGROUND_FRIEND_HIGH_WATERMARK}; delaying background job ${job.id} and triggering cleanup`,
        );
        void runCleanup(botManager);
        delayDelivery(delivery, Date.now() + BACKGROUND_BACKPRESSURE_DELAY_MS);
      }
    }
    try {
      if (requiresSharedEligibility(job, bot.friendCode)) {
        await this.sharedEligibility.ensureEligible(
          job,
          active.controller.signal,
        );
      }
      const execution: JobExecutionIdentity = {
        deliveryEpoch: job.routing.deliveryEpoch,
        attemptsStarted: Math.max(1, delivery.attemptsStarted),
        queueName,
        workerId: WORKER_ID,
      };
      job = await updateJob(
        job.id,
        {
          status: "processing",
          botUserFriendCode: bot.friendCode,
          runAt: null,
          updatedAt: new Date(),
        },
        active.controller.signal,
        execution,
      );
      active.executionRegistered = true;
      if (
        job.cabinetFriendshipStatus === "pending" ||
        job.cabinetFriendshipStatus === "running"
      ) {
        const prepared = await prepareCabinetFriendship(
          job.id,
          execution,
          active.controller.signal,
        );
        job.cabinetFriendshipStatus = prepared.status;
      }
      if (job.cabinetFriendshipStatus === "failed") {
        delivery.ack();
        return;
      }

      const handler = new JobHandler(
        job,
        bot.client,
        execution,
        active.controller,
        {
          shouldKeepTemporaryFriend: (friendCode) =>
            this.active.hasOtherActiveExecutionForFriendCode(
              friendCode,
              delivery.deliveryId,
            ),
        },
      );
      const finalJob = await handler.execute();
      rescheduleIfNeeded(delivery, finalJob);
    } finally {
      active.executionRegistered = false;
    }
  }
}

function isTerminal(job: Job): boolean {
  return ["completed", "failed", "canceled"].includes(job.status);
}

function requiresSharedEligibility(job: Job, botFriendCode: string): boolean {
  const friendshipStatus = job.cabinetFriendshipStatus;
  return (
    job.routing?.deliveryMode === "shared" &&
    friendshipStatus !== undefined &&
    friendshipStatus !== "not_required" &&
    (job.botUserFriendCode !== botFriendCode ||
      !["running", "ready", "uncertain"].includes(friendshipStatus))
  );
}

function rescheduleIfNeeded(delivery: DxnetQueueDelivery, job: Job): void {
  if (isTerminal(job)) {
    delivery.ack();
    return;
  }
  if (
    job.routing?.version === 2 &&
    delivery.data.deliveryEpoch !== job.routing.deliveryEpoch
  ) {
    delivery.ack();
    return;
  }
  if (job.runAt && job.runAt.getTime() > Date.now()) {
    delayDelivery(delivery, job.runAt.getTime());
  }
  requeueDelivery(delivery);
}

function requeueDelivery(delivery: DxnetQueueDelivery): never {
  delivery.requeue();
  throw new DeliverySettledSignal("requeue");
}

function delayDelivery(delivery: DxnetQueueDelivery, runAtMs: number): never {
  delivery.delay(Math.max(Date.now() + 1, runAtMs));
  throw new DeliverySettledSignal("delay");
}

function retryJitter(): number {
  return 5_000 + Math.floor(Math.random() * 5_001);
}
