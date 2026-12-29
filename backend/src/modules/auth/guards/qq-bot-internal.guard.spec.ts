import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

import {
  QQ_BOT_INTERNAL_SECRET_ENV,
  QqBotInternalGuard,
} from './qq-bot-internal.guard';

function makeGuard(secret?: string) {
  const config = {
    get: jest.fn((key: string) =>
      key === QQ_BOT_INTERNAL_SECRET_ENV ? secret : undefined,
    ),
  } as unknown as ConfigService;
  return new QqBotInternalGuard(config);
}

function makeContext(
  headers: Record<string, string | undefined>,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
    }),
  } as unknown as ExecutionContext;
}

describe('QqBotInternalGuard', () => {
  it('allows requests with matching secret', () => {
    const guard = makeGuard('super-secret-value');
    expect(
      guard.canActivate(
        makeContext({ 'x-qq-bot-secret': 'super-secret-value' }),
      ),
    ).toBe(true);
  });

  it('rejects when secret env is unset', () => {
    const guard = makeGuard(undefined);
    expect(() =>
      guard.canActivate(makeContext({ 'x-qq-bot-secret': 'anything' })),
    ).toThrow(UnauthorizedException);
  });

  it('rejects missing or mismatched header', () => {
    const guard = makeGuard('super-secret-value');
    expect(() => guard.canActivate(makeContext({}))).toThrow(
      UnauthorizedException,
    );
    expect(() =>
      guard.canActivate(
        makeContext({ 'x-qq-bot-secret': 'wrong-secret-value' }),
      ),
    ).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(makeContext({ 'x-qq-bot-secret': 'short' })),
    ).toThrow(UnauthorizedException);
  });
});
