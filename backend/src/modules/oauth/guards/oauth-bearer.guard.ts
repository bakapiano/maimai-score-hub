import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { OAuthService } from '../oauth.service';
import type { OAuthAccessTokenRecord, OAuthScope } from '../oauth.types';

export const OAUTH_REQUIRED_SCOPES_KEY = 'oauth:required_scopes';
export const OAUTH_ANY_SCOPES_KEY = 'oauth:any_scopes';

export const RequireOAuthScopes = (...scopes: OAuthScope[]) =>
  SetMetadata(OAUTH_REQUIRED_SCOPES_KEY, scopes);

export const RequireOAuthAnyScope = (...scopes: OAuthScope[]) =>
  SetMetadata(OAUTH_ANY_SCOPES_KEY, scopes);

export type OAuthAuthedRequest = Request & {
  oauthToken?: OAuthAccessTokenRecord;
};

@Injectable()
export class OAuthBearerGuard implements CanActivate {
  constructor(
    private readonly oauth: OAuthService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<OAuthAuthedRequest>();
    const res = http.getResponse<Response>();

    const rawHeader: unknown =
      req.headers['authorization'] || req.headers['Authorization'];
    const header = Array.isArray(rawHeader)
      ? (rawHeader as unknown[])[0]
      : rawHeader;

    if (
      !header ||
      typeof header !== 'string' ||
      !header.toLowerCase().startsWith('bearer ')
    ) {
      res.setHeader(
        'WWW-Authenticate',
        'Bearer realm="maimai-score-hub", error="invalid_token"',
      );
      throw new UnauthorizedException({
        error: 'invalid_token',
        error_description: '缺少有效的 OAuth Bearer Token',
      });
    }

    const token = header.slice(7).trim();
    const record = await this.oauth.verifyAccessToken(token);
    if (!record) {
      res.setHeader(
        'WWW-Authenticate',
        'Bearer realm="maimai-score-hub", error="invalid_token"',
      );
      throw new UnauthorizedException({
        error: 'invalid_token',
        error_description: 'OAuth access_token 无效或已过期',
      });
    }

    const granted = new Set<string>(record.scopes);

    const requiredAll =
      this.reflector.getAllAndOverride<OAuthScope[] | undefined>(
        OAUTH_REQUIRED_SCOPES_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? [];
    for (const scope of requiredAll) {
      if (!granted.has(scope)) {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer realm="maimai-score-hub", error="insufficient_scope", scope="${requiredAll.join(' ')}"`,
        );
        throw new ForbiddenException({
          error: 'insufficient_scope',
          error_description: `缺少所需权限范围: ${scope}`,
        });
      }
    }

    const requiredAny =
      this.reflector.getAllAndOverride<OAuthScope[] | undefined>(
        OAUTH_ANY_SCOPES_KEY,
        [context.getHandler(), context.getClass()],
      ) ?? [];
    if (
      requiredAny.length > 0 &&
      !requiredAny.some((scope) => granted.has(scope))
    ) {
      res.setHeader(
        'WWW-Authenticate',
        `Bearer realm="maimai-score-hub", error="insufficient_scope", scope="${requiredAny.join(' ')}"`,
      );
      throw new ForbiddenException({
        error: 'insufficient_scope',
        error_description: `需要以下任一权限范围: ${requiredAny.join(' ')}`,
      });
    }

    req.oauthToken = record;
    return true;
  }
}
