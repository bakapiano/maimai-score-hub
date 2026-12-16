import {
  Body,
  Controller,
  HttpCode,
  Optional,
  Post,
  Req,
} from '@nestjs/common';
import {
  AnalyticsBatchBodySchema,
  RumBatchBodySchema,
  type AnalyticsBatchBody,
  type RumBatchBody,
} from '@maimai-score-hub/shared';
import type { Request } from 'express';

import { AuthService } from '../../modules/auth/services/auth.service';
import { ObservabilityIngestService } from '../../modules/observability/services/observability-ingest.service';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';

@Controller('observability')
export class ObservabilityController {
  constructor(
    private readonly ingest: ObservabilityIngestService,
    @Optional() private readonly auth?: AuthService,
  ) {}

  @Post('rum')
  @HttpCode(202)
  ingestRum(
    @Body(new ZodValidationPipe(RumBatchBodySchema)) body: RumBatchBody,
    @Req() req?: Request,
  ) {
    const rawUserAgent = req?.headers?.['user-agent'];
    const userAgent =
      typeof rawUserAgent === 'string' ? rawUserAgent : undefined;
    return this.ingest.recordFrontendRum(
      body.events,
      this.extractAuthedFriendCode(req),
      userAgent,
    );
  }

  @Post('events')
  @HttpCode(202)
  ingestEvents(
    @Body(new ZodValidationPipe(AnalyticsBatchBodySchema))
    body: AnalyticsBatchBody,
    @Req() req?: Request,
  ) {
    return this.ingest.recordAnalyticsEvents(
      body.events,
      this.extractAuthedFriendCode(req),
    );
  }

  private extractAuthedFriendCode(req?: Request): string | null {
    const header = req?.headers?.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return null;
    }
    const token = header.slice('Bearer '.length).trim();
    if (!token) {
      return null;
    }
    const payload = this.auth?.verifyToken(token);
    return typeof payload?.friendCode === 'string' && payload.friendCode
      ? payload.friendCode
      : null;
  }
}
