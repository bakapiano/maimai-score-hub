import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { SharedSecretGuard } from '../../common/guards/shared-secret.guard';
import { SdgbJobDispatcher } from '../../modules/sdgb-worker/services/sdgb-job.dispatcher';
import { SdgbJobService } from '../../modules/sdgb-worker/services/sdgb-job.service';
import { SdgbNatsClientService } from '../../modules/sdgb-worker/services/sdgb-nats-client.service';
import {
  SdgbNatsRpcService,
  type SdgbNatsWorkerClass,
} from '../../modules/sdgb-worker/services/sdgb-nats-rpc.service';
import {
  SdgbProbeQueueService,
  type SdgbProbeKind,
  type SdgbProbePriority,
} from '../../modules/sdgb-worker/services/sdgb-probe-queue.service';

@Controller('admin/sdgb/nats')
@UseGuards(SharedSecretGuard)
export class AdminSdgbNatsController {
  constructor(
    private readonly natsClient: SdgbNatsClientService,
    private readonly natsRpc: SdgbNatsRpcService,
    private readonly probeQueue: SdgbProbeQueueService,
    private readonly dispatcher: SdgbJobDispatcher,
    private readonly jobs: SdgbJobService,
  ) {}

  @Get('status')
  async status() {
    const [nats, probe] = await Promise.all([
      Promise.resolve(this.natsClient.getStatus()),
      this.probeQueue.getStats(),
    ]);
    return { nats, probe };
  }

  @Post('ping')
  @HttpCode(HttpStatus.OK)
  async ping(
    @Body()
    body: {
      workerId?: string;
      workerClass?: SdgbNatsWorkerClass;
      runUpstreamHealthCheck?: boolean;
      timeoutMs?: number;
    },
  ) {
    return this.natsRpc.ping({
      workerId: body?.workerId,
      workerClass: body?.workerClass,
      runUpstreamHealthCheck: body?.runUpstreamHealthCheck,
      timeoutMs: body?.timeoutMs,
    });
  }

  @Post('rpc/scan-qr')
  @HttpCode(HttpStatus.OK)
  async scanQr(
    @Body()
    body: {
      qrCode?: string;
      callerUid?: number;
      timeoutMs?: number;
    },
  ) {
    if (!body?.qrCode || typeof body.qrCode !== 'string') {
      throw new BadRequestException('qrCode (string) is required');
    }
    return this.dispatcher.scanQr(
      {
        qrCode: body.qrCode,
        ...(body.callerUid ? { callerUid: Number(body.callerUid) } : {}),
      },
      { tag: 'admin-nats-rpc', timeoutMs: body.timeoutMs },
    );
  }

  @Post('rpc/add-rival')
  @HttpCode(HttpStatus.OK)
  async addRival(
    @Body()
    body: {
      botCabinetUserId?: number;
      targetCabinetUserId?: number;
      idempotencyKey?: string;
      timeoutMs?: number;
    },
  ) {
    const botCabinetUserId = Number(body?.botCabinetUserId);
    const targetCabinetUserId = Number(body?.targetCabinetUserId);
    if (!Number.isInteger(botCabinetUserId) || botCabinetUserId <= 0) {
      throw new BadRequestException('botCabinetUserId must be a positive int');
    }
    if (!Number.isInteger(targetCabinetUserId) || targetCabinetUserId <= 0) {
      throw new BadRequestException(
        'targetCabinetUserId must be a positive int',
      );
    }
    return this.dispatcher.addRival(
      { botCabinetUserId, targetCabinetUserId },
      {
        tag: 'admin-nats-rpc',
        idempotencyKey: body?.idempotencyKey,
        timeoutMs: body?.timeoutMs,
      },
    );
  }

  @Post('rpc/get-rival-hash')
  @HttpCode(HttpStatus.OK)
  async getRivalHash(
    @Body()
    body: {
      cabinetUserId?: number;
      callerUid?: number;
      prevHash?: string;
      preferredClass?: SdgbNatsWorkerClass;
      timeoutMs?: number;
    },
  ) {
    const cabinetUserId = Number(body?.cabinetUserId);
    if (!Number.isInteger(cabinetUserId) || cabinetUserId <= 0) {
      throw new BadRequestException('cabinetUserId must be a positive int');
    }
    if (this.natsRpc.isEnabled()) {
      return this.natsRpc.getRivalHash(
        {
          cabinetUserId,
          ...(body?.callerUid ? { callerUid: Number(body.callerUid) } : {}),
          ...(body?.prevHash ? { prevHash: body.prevHash } : {}),
        },
        {
          timeoutMs: body?.timeoutMs,
          preferredClass: body?.preferredClass,
        },
      );
    }
    return this.dispatcher.getRivalHash(
      {
        cabinetUserId,
        ...(body?.callerUid ? { callerUid: Number(body.callerUid) } : {}),
      },
      { tag: 'admin-nats-rpc', timeoutMs: body?.timeoutMs },
    );
  }

  @Post('rpc/get-user-map')
  @HttpCode(HttpStatus.OK)
  async getUserMap(
    @Body()
    body: {
      cabinetUserId?: number;
      prevFingerprint?: string;
      preferredClass?: SdgbNatsWorkerClass;
      timeoutMs?: number;
    },
  ) {
    const cabinetUserId = Number(body?.cabinetUserId);
    if (!Number.isInteger(cabinetUserId) || cabinetUserId <= 0) {
      throw new BadRequestException('cabinetUserId must be a positive int');
    }
    if (this.natsRpc.isEnabled()) {
      return this.natsRpc.getUserMap(
        {
          cabinetUserId,
          ...(body?.prevFingerprint
            ? { prevFingerprint: body.prevFingerprint }
            : {}),
        },
        {
          timeoutMs: body?.timeoutMs,
          preferredClass: body?.preferredClass,
        },
      );
    }
    return this.dispatcher.getUserMap(
      { cabinetUserId },
      { tag: 'admin-nats-rpc', timeoutMs: body?.timeoutMs },
    );
  }

  @Post('rpc/get-music-score')
  @HttpCode(HttpStatus.OK)
  async getMusicScore(
    @Body()
    body: {
      qrCode?: string;
      expectedCabinetUserId?: number;
      wait?: boolean;
      timeoutMs?: number;
    },
  ) {
    if (!body?.qrCode || typeof body.qrCode !== 'string') {
      throw new BadRequestException('qrCode (string) is required');
    }
    const expectedCabinetUserId = Number(body?.expectedCabinetUserId);
    if (
      !Number.isInteger(expectedCabinetUserId) ||
      expectedCabinetUserId <= 0
    ) {
      throw new BadRequestException(
        'expectedCabinetUserId must be a positive int',
      );
    }
    const enqueued = await this.jobs.enqueue({
      jobType: 'get_music_score',
      payload: {
        qrCode: body.qrCode,
        expectedCabinetUserId,
      },
      requesterTag: 'admin-nats-rpc',
    });
    if (body.wait === false) {
      return enqueued;
    }
    return this.jobs.waitForTerminal(enqueued.id, {
      timeoutMs: body.timeoutMs ?? 120_000,
    });
  }

  @Post('probe/enqueue')
  @HttpCode(HttpStatus.OK)
  async enqueueProbe(
    @Body()
    body: {
      kind?: SdgbProbeKind;
      cabinetUserId?: number;
      callerUid?: number;
      prevHash?: string;
      targetId?: string;
      priority?: SdgbProbePriority;
      dueAtMs?: number;
      nextIntervalMs?: number;
    },
  ) {
    const kind: SdgbProbeKind =
      body?.kind === 'user_map' ? 'user_map' : 'rival_hash';
    const cabinetUserId = Number(body?.cabinetUserId);
    if (!Number.isInteger(cabinetUserId) || cabinetUserId <= 0) {
      throw new BadRequestException('cabinetUserId must be a positive int');
    }
    return this.probeQueue.enqueueTarget({
      kind,
      cabinetUserId,
      callerUid: body?.callerUid ? Number(body.callerUid) : undefined,
      prevHash: body?.prevHash,
      targetId: body?.targetId,
      priority: body?.priority,
      dueAtMs: body?.dueAtMs,
      nextIntervalMs: body?.nextIntervalMs,
    });
  }

  @Get('probe/stats')
  async probeStats() {
    return this.probeQueue.getStats();
  }
}
