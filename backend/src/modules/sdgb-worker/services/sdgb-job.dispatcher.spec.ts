import { SdgbJobDispatcher, SdgbJobFailedError } from './sdgb-job.dispatcher';
import type { SdgbJobView } from './sdgb-job.view';

function setup() {
  const jobs = {
    enqueue: jest.fn().mockResolvedValue({ id: 'job' }),
    waitForTerminal: jest.fn().mockResolvedValue({
      id: 'job',
      status: 'completed',
      result: { ok: true },
    }),
  };
  return { jobs, dispatcher: new SdgbJobDispatcher(jobs as never) };
}

describe('SdgbJobDispatcher', () => {
  it.each([
    ['scanQr', 'scan_qr', { qrCode: 'qr' }],
    ['getRivalHash', 'get_rival_hash', { cabinetUserId: 42 }],
    ['getUserMap', 'get_user_map', { cabinetUserId: 42 }],
    ['addRival', 'add_rival', { botCabinetUserId: 1, targetCabinetUserId: 42 }],
  ] as const)(
    'dispatches %s as a one-shot RPC',
    async (method, jobType, payload) => {
      const { jobs, dispatcher } = setup();
      await expect(dispatcher[method](payload as never)).resolves.toEqual({
        ok: true,
      });
      expect(jobs.enqueue).toHaveBeenCalledWith({
        jobType,
        payload,
        requesterTag: null,
        idempotencyKey: null,
        priority: undefined,
      });
      expect(jobs.waitForTerminal).toHaveBeenCalledWith('job', {
        timeoutMs: undefined,
        deleteAfterRead: true,
      });
    },
  );

  it('preserves idempotent results and forwards scheduling options', async () => {
    const { jobs, dispatcher } = setup();
    await dispatcher.getRivalHash(
      { cabinetUserId: 42 },
      { idempotencyKey: 'key', timeoutMs: 1000, tag: 'tag', priority: 2 },
    );
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: 'key',
        requesterTag: 'tag',
        priority: 2,
      }),
    );
    expect(jobs.waitForTerminal).toHaveBeenCalledWith('job', {
      timeoutMs: 1000,
      deleteAfterRead: false,
    });
  });

  it('delegates idempotent add-rival terminal waits', async () => {
    const { jobs, dispatcher } = setup();
    const payload = { botCabinetUserId: 1, targetCabinetUserId: 42 };
    const opts = {
      idempotencyKey: 'key',
      tag: 'tag',
      timeoutMs: 500,
      priority: 1,
    };
    await dispatcher.addRivalTerminal(payload, opts);
    expect(jobs.enqueue).toHaveBeenCalledWith({
      jobType: 'add_rival',
      payload,
      requesterTag: 'tag',
      idempotencyKey: 'key',
      priority: 1,
    });
    expect(jobs.waitForTerminal).toHaveBeenCalledWith('job', opts);
    await dispatcher.enqueueAddRival(payload, { idempotencyKey: 'another' });
    expect(jobs.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ requesterTag: null }),
    );
    await dispatcher.waitForTerminal('other');
    expect(jobs.waitForTerminal).toHaveBeenLastCalledWith('other', {});
  });

  it.each(['worker failed', null])(
    'keeps typed failure details (%s)',
    async (error) => {
      const { jobs, dispatcher } = setup();
      const job = {
        id: 'job',
        status: 'failed',
        error,
        outcomeUnknown: true,
        failureClass: 'outcome_unknown',
      };
      jobs.waitForTerminal.mockResolvedValue(job);
      await expect(
        dispatcher.getUserMap({ cabinetUserId: 42 }),
      ).rejects.toMatchObject({
        name: 'SdgbJobFailedError',
        jobId: 'job',
        outcomeUnknown: true,
        failureClass: 'outcome_unknown',
      });
      expect(new SdgbJobFailedError(job as SdgbJobView).message).toBe(
        error ?? 'sdgb job job failed',
      );
    },
  );

  it('reports an empty inline result explicitly', async () => {
    const { jobs, dispatcher } = setup();
    jobs.waitForTerminal.mockResolvedValue({
      id: 'job',
      status: 'completed',
      result: null,
    });
    await expect(dispatcher.getUserMap({ cabinetUserId: 42 })).rejects.toThrow(
      'returned no result',
    );
  });
});
