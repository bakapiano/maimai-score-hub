import {
  Body,
  Controller,
  HttpCode,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  QqBotBindByTokenRequestSchema,
  QqBotCreateBindTicketRequestSchema,
  QqBotInternalUpdatePreferencesBodySchema,
  QqBotSessionRequestSchema,
  QqBotUnbindRequestSchema,
  type QqBotBindByTokenRequest,
  type QqBotCreateBindTicketRequest,
  type QqBotInternalUpdatePreferencesBody,
  type QqBotSessionRequest,
  type QqBotUnbindRequest,
} from '@maimai-score-hub/shared';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { QqBotInternalGuard } from '../../modules/auth/guards/qq-bot-internal.guard';
import { QqBotAuthService } from '../../modules/auth/services/qq-bot-auth.service';

@Controller('internal/qq-bot')
@UseGuards(QqBotInternalGuard)
export class InternalQqBotController {
  constructor(private readonly qqBotAuth: QqBotAuthService) {}

  @Post('session')
  @HttpCode(200)
  async exchangeSession(
    @Body(new ZodValidationPipe(QqBotSessionRequestSchema))
    body: QqBotSessionRequest,
  ) {
    return this.qqBotAuth.exchangeSession(body);
  }

  @Post('bind-by-token')
  @HttpCode(200)
  async bindByToken(
    @Body(new ZodValidationPipe(QqBotBindByTokenRequestSchema))
    body: QqBotBindByTokenRequest,
  ) {
    return this.qqBotAuth.bindByToken(body);
  }

  @Post('bind-ticket')
  @HttpCode(201)
  async createBindTicket(
    @Body(new ZodValidationPipe(QqBotCreateBindTicketRequestSchema))
    body: QqBotCreateBindTicketRequest,
  ) {
    return this.qqBotAuth.createBindTicket(body);
  }

  @Post('unbind')
  @HttpCode(200)
  async unbind(
    @Body(new ZodValidationPipe(QqBotUnbindRequestSchema))
    body: QqBotUnbindRequest,
  ) {
    return this.qqBotAuth.unbindByExternalId(body);
  }

  @Patch('preferences')
  @HttpCode(200)
  async updatePreferences(
    @Body(new ZodValidationPipe(QqBotInternalUpdatePreferencesBodySchema))
    body: QqBotInternalUpdatePreferencesBody,
  ) {
    return this.qqBotAuth.updatePreferencesByExternalId(body);
  }
}
