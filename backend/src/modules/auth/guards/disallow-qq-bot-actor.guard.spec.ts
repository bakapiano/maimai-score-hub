import { ForbiddenException, type ExecutionContext } from '@nestjs/common';

import { DisallowQqBotActorGuard } from './disallow-qq-bot-actor.guard';

function makeContext(actor?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user: actor ? { actor } : {} }),
    }),
  } as unknown as ExecutionContext;
}

describe('DisallowQqBotActorGuard', () => {
  const guard = new DisallowQqBotActorGuard();

  it('allows normal user tokens and missing actor', () => {
    expect(guard.canActivate(makeContext(undefined))).toBe(true);
    expect(guard.canActivate(makeContext('user'))).toBe(true);
  });

  it('rejects qq_bot actor tokens with ForbiddenException', () => {
    expect(() => guard.canActivate(makeContext('qq_bot'))).toThrow(
      ForbiddenException,
    );
  });
});
