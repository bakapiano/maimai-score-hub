import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Optional,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  JobCreateBodySchema,
  type JobCreateBody,
} from '@maimai-score-hub/shared';

import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { JobFriendshipService } from '../../modules/job/services/job-friendship.service';
import { JobService } from '../../modules/job/services/job.service';
import { CabinetScoreSyncService } from '../../modules/cabinet-score-sync/cabinet-score-sync.service';
import { ExternalApiCompat } from '../../common/decorators/external-api-compat.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { UpstreamCircuitService } from '../../common/upstream-circuit';

type AuthedRequest = Request & {
  user?: { friendCode?: string; sub?: string };
};

@Controller('me/dxnet-jobs')
@UseGuards(AuthGuard)
export class MeDxnetJobsController {
  constructor(
    private readonly jobs: JobService,
    private readonly friendship: JobFriendshipService,
    private readonly cabinetScores: CabinetScoreSyncService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {}

  @ExternalApiCompat({
    consumers: [
      'Airmai (iOS)',
      'rRanker-mobile/1.0',
      'python-httpx Bot',
      'MaiScore-QQBot/1.0',
      'MarisaBot-maimai-sync/1.0',
    ],
    notes:
      'Airmai sends trailing slash; keep jobType/musicIds/diffsToScrape optional compatibility',
  })
  @Post()
  async create(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(JobCreateBodySchema)) body: JobCreateBody,
  ) {
    const friendCode = req.user?.friendCode;
    if (!friendCode) {
      throw new BadRequestException('Missing friendCode in token');
    }
    await this.upstreamCircuit?.assertInteractiveAllowed('dxnet');

    return this.cabinetScores.withCreateLock(friendCode, 'dxnet', async () => {
      return this.jobs.create({
        friendCode,
        jobType: body.jobType,
        friendshipJobId: body.friendshipJobId,
        musicIds: body.musicIds,
        fcfsOnly: body.fcfsOnly,
        diffsToScrape: body.diffsToScrape,
      });
    });
  }

  @ExternalApiCompat({
    consumers: ['MaiScore-QQBot/1.0', 'python-httpx Bot'],
    notes: 'Keep { job } wrapper response',
  })
  @Get('active')
  async getActive(@Req() req: AuthedRequest) {
    const friendCode = req.user?.friendCode;
    if (!friendCode) {
      throw new BadRequestException('Missing friendCode in token');
    }
    const job = await this.jobs.getActiveByFriendCode(friendCode);
    return { job };
  }

  @ExternalApiCompat({
    consumers: ['Airmai (iOS)', 'MaiScore-QQBot/1.0', 'python-httpx Bot'],
    notes: 'Airmai sends trailing slash; keep friendship status fields',
  })
  @Get('friendship')
  async getFriendshipStatus(@Req() req: AuthedRequest) {
    const friendCode = req.user?.friendCode;
    if (!friendCode) {
      throw new BadRequestException('Missing friendCode in token');
    }
    return this.friendship.getFriendshipStatus(friendCode);
  }

  @ExternalApiCompat({
    consumers: [
      'Airmai (iOS)',
      'rRanker-mobile/1.0',
      'python-httpx Bot',
      'MaiScore-QQBot/1.0',
      'MarisaBot-maimai-sync/1.0',
    ],
    notes:
      'Highest-volume external polling endpoint; Airmai sends trailing slash',
  })
  @Get(':jobId')
  async get(@Req() req: AuthedRequest, @Param('jobId') jobId: string) {
    const friendCode = req.user?.friendCode;
    if (!friendCode) {
      throw new BadRequestException('Missing friendCode in token');
    }

    const job = await this.jobs.get(jobId);
    if (job.friendCode !== friendCode) {
      throw new BadRequestException('Cannot get jobs for other users');
    }

    return job;
  }

  @Post(':jobId/verify')
  @HttpCode(200)
  async verify(@Req() req: AuthedRequest, @Param('jobId') jobId: string) {
    const friendCode = req.user?.friendCode;
    if (!friendCode) {
      throw new BadRequestException('Missing friendCode in token');
    }

    const job = await this.jobs.get(jobId);
    if (job.friendCode !== friendCode) {
      throw new BadRequestException('Cannot verify jobs for other users');
    }

    return { job: await this.jobs.wake(jobId) };
  }
}
