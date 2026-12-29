import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { Request } from 'express';

type AuthedRequest = Request & {
  user?: { actor?: string };
};

@Injectable()
export class DisallowQqBotActorGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    if (req.user?.actor === 'qq_bot') {
      throw new ForbiddenException({
        code: 'QQ_BOT_FORBIDDEN_ACTION',
        message: '该敏感操作请在网页端或小程序中完成',
      });
    }
    return true;
  }
}
