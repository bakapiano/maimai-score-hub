import {
  Body,
  Controller,
  Get,
  HttpCode,
  Optional,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  AcquireFriendScanFreezeBodySchema,
  ClaimFriendshipEvictionsBodySchema,
  CompleteFriendshipEvictionBodySchema,
  JobPatchBodySchema,
  PrepareCabinetFriendshipBodySchema,
  ReleaseFriendScanFreezeBodySchema,
  type AcquireFriendScanFreezeBody,
  type ClaimFriendshipEvictionsBody,
  type CompleteFriendshipEvictionBody,
  type PrepareCabinetFriendshipBody,
  type ReleaseFriendScanFreezeBody,
} from '@maimai-score-hub/shared';

import { BotFriendMutationBarrierService } from '../../modules/bots/services/bot-friend-mutation-barrier.service';
import { BotFriendshipPoolService } from '../../modules/bots/services/bot-friendship-pool.service';
import { JobService } from '../../modules/job/services/job.service';
import { QrLoginService } from '../../modules/auth/services/qr-login.service';
import { SharedSecretGuard } from '../../common/guards/shared-secret.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { JobPatchBody } from '../../modules/job/job.types';
import { DxnetCabinetPreparationService } from '../../modules/job/services/dxnet-cabinet-preparation.service';

@Controller('workers/dxnet')
@UseGuards(SharedSecretGuard)
export class WorkerDxnetJobsController {
  constructor(
    private readonly jobs: JobService,
    private readonly qrLogin: QrLoginService,
    private readonly cabinetPreparation: DxnetCabinetPreparationService,
    private readonly friendshipPool: BotFriendshipPoolService,
    @Optional()
    private readonly friendMutationBarrier?: BotFriendMutationBarrierService,
  ) {}

  @Get('bots/:botUserFriendCode/active-friend-codes')
  async getActiveFriendCodes(
    @Param('botUserFriendCode') botUserFriendCode: string,
  ) {
    return this.jobs.getActiveFriendCodesByBot(botUserFriendCode);
  }

  @Post('bots/:botUserFriendCode/friendships/claim-evictions')
  @HttpCode(200)
  async claimFriendshipEvictions(
    @Param('botUserFriendCode') botUserFriendCode: string,
    @Body(new ZodValidationPipe(ClaimFriendshipEvictionsBodySchema))
    body: ClaimFriendshipEvictionsBody,
  ) {
    if (await this.friendMutationBarrier?.isScanFrozen(botUserFriendCode)) {
      return { evictFriendCodes: [] };
    }
    const [activeJobFriendCodes, protectedRivalNames] = await Promise.all([
      this.jobs.getActiveFriendCodesByBot(botUserFriendCode),
      this.qrLogin.getRunningRivalNames(),
    ]);
    return this.friendshipPool.claimEvictions({
      botFriendCode: botUserFriendCode,
      observedFriends: body.observedFriends,
      activeJobFriendCodes,
      protectedRivalNames,
      softLimit: body.softLimit,
    });
  }

  @Post('bots/:botUserFriendCode/friendships/scan-freeze')
  @HttpCode(200)
  async acquireFriendScanFreeze(
    @Param('botUserFriendCode') botUserFriendCode: string,
    @Body(new ZodValidationPipe(AcquireFriendScanFreezeBodySchema))
    body: AcquireFriendScanFreezeBody,
  ) {
    if (!this.friendMutationBarrier) {
      return { acquired: true, drained: true, inFlightRemaining: 0 };
    }
    return this.friendMutationBarrier.acquireScanFreeze(
      botUserFriendCode,
      body.holderId,
      {
        ttlMs: body.ttlMs,
        waitTimeoutMs: body.waitTimeoutMs,
        drainTimeoutMs: body.drainTimeoutMs,
      },
    );
  }

  @Post('bots/:botUserFriendCode/friendships/scan-unfreeze')
  @HttpCode(200)
  async releaseFriendScanFreeze(
    @Param('botUserFriendCode') botUserFriendCode: string,
    @Body(new ZodValidationPipe(ReleaseFriendScanFreezeBodySchema))
    body: ReleaseFriendScanFreezeBody,
  ) {
    if (!this.friendMutationBarrier) {
      return { released: true };
    }
    const released = await this.friendMutationBarrier.releaseScanFreeze(
      botUserFriendCode,
      body.holderId,
    );
    return { released };
  }

  @Post('bots/:botUserFriendCode/friendships/complete-eviction')
  @HttpCode(200)
  async completeFriendshipEviction(
    @Param('botUserFriendCode') botUserFriendCode: string,
    @Body(new ZodValidationPipe(CompleteFriendshipEvictionBodySchema))
    body: CompleteFriendshipEvictionBody,
  ) {
    await this.friendshipPool.completeEviction({
      botFriendCode: botUserFriendCode,
      userFriendCode: body.friendCode,
      succeeded: body.succeeded,
    });
    return { ok: true };
  }

  @Get('jobs/:jobId')
  async get(@Param('jobId') jobId: string) {
    return this.jobs.getWorker(jobId);
  }

  @Post('jobs/:jobId/prepare-cabinet-friendship')
  @HttpCode(200)
  async prepareCabinetFriendship(
    @Param('jobId') jobId: string,
    @Body(new ZodValidationPipe(PrepareCabinetFriendshipBodySchema))
    body: PrepareCabinetFriendshipBody,
  ) {
    return this.cabinetPreparation.prepare(jobId, body);
  }

  @Patch('jobs/:jobId')
  async patch(
    @Param('jobId') jobId: string,
    @Body(new ZodValidationPipe(JobPatchBodySchema)) body: JobPatchBody,
  ) {
    return this.jobs.patch(jobId, body);
  }
}
