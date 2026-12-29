import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import {
  MiniProgramLoginBodySchema,
  type MiniProgramLoginBody,
} from '@maimai-score-hub/shared';
import type { Request } from 'express';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { MiniProgramAuthService } from '../../modules/auth/services/mini-program-auth.service';

@Controller('auth/miniprogram')
export class MiniProgramAuthController {
  constructor(private readonly miniProgramAuth: MiniProgramAuthService) {}

  @Post('login')
  @HttpCode(200)
  async login(
    @Req() req: Request,
    @Body(new ZodValidationPipe(MiniProgramLoginBodySchema))
    body: MiniProgramLoginBody,
  ) {
    return this.miniProgramAuth.loginWithCode(body.provider, body.code, {
      userAgent: req.headers['user-agent'] ?? null,
    });
  }
}
