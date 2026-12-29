import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { timingSafeEqual } from 'node:crypto';

export const QQ_BOT_INTERNAL_SECRET_ENV = 'QQ_BOT_INTERNAL_SECRET';
export const QQ_BOT_INTERNAL_SECRET_HEADER = 'x-qq-bot-secret';

@Injectable()
export class QqBotInternalGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const configuredSecret = this.config
      .get<string>(QQ_BOT_INTERNAL_SECRET_ENV)
      ?.trim();
    if (!configuredSecret) {
      throw new UnauthorizedException(
        'QQ Bot internal secret is not configured',
      );
    }

    const req = context.switchToHttp().getRequest<Request>();
    const rawHeader: unknown =
      req.headers[QQ_BOT_INTERNAL_SECRET_HEADER] ??
      req.headers['X-QQ-Bot-Secret'];
    const providedSecret: unknown = Array.isArray(rawHeader)
      ? (rawHeader as unknown[])[0]
      : rawHeader;

    if (typeof providedSecret !== 'string' || providedSecret.length === 0) {
      throw new UnauthorizedException('Missing QQ Bot internal secret');
    }

    if (!safeEqual(providedSecret, configuredSecret)) {
      throw new UnauthorizedException('Invalid QQ Bot internal secret');
    }

    return true;
  }
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}
