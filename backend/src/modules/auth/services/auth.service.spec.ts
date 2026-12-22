import { BadRequestException } from '@nestjs/common';

import { AuthService } from './auth.service';

describe('AuthService.requestLogin metrics', () => {
  function makeService(jobsCreate: jest.Mock, created = false) {
    const users = {
      findOrCreateByFriendCode: jest.fn().mockResolvedValue({
        user: {
          _id: '507f1f77bcf86cd799439011',
          friendCode: '123456789012345',
        },
        created,
      }),
    };
    const jobs = { create: jobsCreate };
    const config = { get: jest.fn().mockReturnValue('false') };
    const metrics = {
      recordAuthLogin: jest.fn(),
      recordAuthRegister: jest.fn(),
    };
    const service = new AuthService(
      {} as never,
      users as never,
      jobs as never,
      {} as never,
      config as never,
      metrics as never,
    );
    return { service, metrics };
  }

  it('records dxnet_qr failure with error code when no bot is available', async () => {
    const jobsCreate = jest.fn().mockRejectedValue(
      new BadRequestException({
        code: 'cabinet_bot_unavailable',
        message: '当前没有具备好友容量的 v2 Bot',
      }),
    );
    const { service, metrics } = makeService(jobsCreate);

    await expect(
      service.requestLogin('123456789012345', 'bot_sends_request'),
    ).rejects.toThrow(BadRequestException);

    expect(metrics.recordAuthLogin).toHaveBeenCalledWith(
      'dxnet_qr',
      'failed',
      'cabinet_bot_unavailable',
    );
  });

  it('records dxnet_qr failure with no_bot when accept_friend_request lacks botFriendCode', async () => {
    const jobsCreate = jest.fn().mockResolvedValue({
      job: { botUserFriendCode: null, createdAt: new Date().toISOString() },
    });
    const { service, metrics } = makeService(jobsCreate);

    await expect(
      service.requestLogin('123456789012345', 'user_sends_request'),
    ).rejects.toThrow(BadRequestException);

    expect(metrics.recordAuthLogin).toHaveBeenCalledWith(
      'dxnet_qr',
      'failed',
      'no_bot',
    );
  });

  it('records dxnet_qr register failure and tags job context authFlow=register for new users', async () => {
    const jobsCreate = jest.fn().mockRejectedValue(
      new BadRequestException({
        code: 'cabinet_bot_unavailable',
        message: '当前没有具备好友容量的 v2 Bot',
      }),
    );
    const { service, metrics } = makeService(jobsCreate, true);

    await expect(
      service.requestLogin('123456789012345', 'bot_sends_request'),
    ).rejects.toThrow(BadRequestException);

    expect(jobsCreate).toHaveBeenCalledWith({
      friendCode: '123456789012345',
      jobType: 'send_friend_request',
      context: { authFlow: 'register' },
    });
    expect(metrics.recordAuthRegister).toHaveBeenCalledWith(
      'dxnet_qr',
      'failed',
      'cabinet_bot_unavailable',
    );
    expect(metrics.recordAuthLogin).not.toHaveBeenCalled();
  });
});
