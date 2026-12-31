import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ClaimFriendshipEvictionsBodySchema,
  CompleteFriendshipEvictionBodySchema,
  JobPatchBodySchema,
  PrepareCabinetFriendshipBodySchema,
  type ClaimFriendshipEvictionsBody,
  type CompleteFriendshipEvictionBody,
  type PrepareCabinetFriendshipBody,
} from '@maimai-score-hub/shared';

import { BotFriendshipPoolService } from '../../modules/bots/services/bot-friendship-pool.service';
import { JobService } from '../../modules/job/services/job.service';
import { QrLoginService } from '../../modules/auth/services/qr-login.service';
import { UsersService } from '../../modules/users/services/users.service';
import { SharedSecretGuard } from '../../common/guards/shared-secret.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import type { JobPatchBody } from '../../modules/job/job.types';
import { DxnetCabinetPreparationService } from '../../modules/job/services/dxnet-cabinet-preparation.service';

@Controller('workers/dxnet')
@UseGuards(SharedSecretGuard)
export class WorkerDxnetJobsController {
  constructor(
    private readonly jobs: JobService,
    private readonly users: UsersService,
    private readonly qrLogin: QrLoginService,
    private readonly cabinetPreparation: DxnetCabinetPreparationService,
    private readonly friendshipPool: BotFriendshipPoolService,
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

  @Get('qr-login/rival-names')
  async getRunningQrLoginRivalNames() {
    return this.qrLogin.getRunningRivalNames();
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

  @Post('users/activity')
  @HttpCode(200)
  async getUsersActivity(@Body() body: { friendCodes?: unknown }): Promise<
    {
      friendCode: string;
      lastActiveAt: string | null;
      cabinetUserId: number | null;
    }[]
  > {
    if (!Array.isArray(body.friendCodes)) {
      throw new BadRequestException('friendCodes must be an array');
    }
    const friendCodes = body.friendCodes.filter(
      (value): value is string => typeof value === 'string',
    );
    const rows = await this.users.getActivityByFriendCodes(friendCodes);
    return rows.map((row) => ({
      friendCode: row.friendCode,
      lastActiveAt: row.lastActiveAt?.toISOString() ?? null,
      cabinetUserId: row.cabinetUserId,
    }));
  }
}
