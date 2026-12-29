import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { DisallowQqBotActorGuard } from '../../modules/auth/guards/disallow-qq-bot-actor.guard';
import {
  OAuthBearerGuard,
  RequireOAuthAnyScope,
  RequireOAuthScopes,
  type OAuthAuthedRequest,
} from '../../modules/oauth/guards/oauth-bearer.guard';
import { OAuthService } from '../../modules/oauth/oauth.service';
import type {
  OAuthAuthorizeInput,
  OAuthTokenRequestInput,
} from '../../modules/oauth/oauth.types';

type SessionAuthedRequest = Request & {
  user?: { sub?: unknown };
  userId?: unknown;
};

function extractSessionUserId(req: SessionAuthedRequest): string {
  const candidate = req.user?.sub ?? req.userId;
  if (typeof candidate !== 'string' || !candidate) {
    throw new UnauthorizedException('登录状态已失效，请重新登录');
  }
  return candidate;
}

@Controller('oauth')
export class OAuthController {
  constructor(private readonly oauth: OAuthService) {}

  @Get('clients/:clientId')
  getClientInfo(
    @Param('clientId') clientId: string,
    @Query('redirect_uri') redirectUri?: string,
    @Query('scope') scope?: string,
  ) {
    return this.oauth.validateClientForConsent({
      clientId,
      redirectUri,
      scope,
    });
  }

  @Get('sync-status')
  @UseGuards(AuthGuard)
  async getSyncStatus(
    @Req() req: SessionAuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    const userId = extractSessionUserId(req);
    return this.oauth.getSyncStatusForUser(userId);
  }

  @Post('authorize')
  @UseGuards(AuthGuard, DisallowQqBotActorGuard)
  @HttpCode(200)
  async authorize(
    @Req() req: SessionAuthedRequest,
    @Body() body: Partial<OAuthAuthorizeInput>,
  ) {
    if (!body || typeof body !== 'object') {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: '请求体不能为空',
      });
    }

    const userId = extractSessionUserId(req);
    return this.oauth.createAuthorizationCode(userId, {
      client_id: String(body.client_id ?? ''),
      redirect_uri: String(body.redirect_uri ?? ''),
      response_type: String(body.response_type ?? ''),
      scope: typeof body.scope === 'string' ? body.scope : undefined,
      code_challenge: String(body.code_challenge ?? ''),
      code_challenge_method: String(body.code_challenge_method ?? ''),
      state: typeof body.state === 'string' ? body.state : undefined,
    });
  }

  @Post('token')
  @HttpCode(200)
  async exchangeToken(
    @Body() body: Partial<OAuthTokenRequestInput>,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    if (!body || typeof body !== 'object') {
      throw new BadRequestException({
        error: 'invalid_request',
        error_description: '请求体不能为空',
      });
    }

    return this.oauth.exchangeAuthorizationCode({
      grant_type: String(body.grant_type ?? ''),
      code: String(body.code ?? ''),
      redirect_uri: String(body.redirect_uri ?? ''),
      client_id: String(body.client_id ?? ''),
      code_verifier: String(body.code_verifier ?? ''),
    });
  }

  @Get('b50')
  @UseGuards(OAuthBearerGuard)
  @RequireOAuthScopes('scores:read')
  async getB50(
    @Req() req: OAuthAuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.oauthToken) {
      throw new UnauthorizedException({
        error: 'invalid_token',
        error_description: '缺少 OAuth 访问上下文',
      });
    }
    return this.oauth.getB50(req.oauthToken);
  }

  @Get('userinfo')
  @UseGuards(OAuthBearerGuard)
  @RequireOAuthAnyScope('profile:read', 'scores:read')
  async getUserInfo(
    @Req() req: OAuthAuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    if (!req.oauthToken) {
      throw new UnauthorizedException({
        error: 'invalid_token',
        error_description: '缺少 OAuth 访问上下文',
      });
    }
    return this.oauth.getUserInfo(req.oauthToken);
  }
}
