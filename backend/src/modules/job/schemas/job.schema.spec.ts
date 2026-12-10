import { JobSchema } from './job.schema';

describe('JobSchema indexes', () => {
  it('defines active-queue partial indexes without duplicate key patterns', () => {
    const indexes = JobSchema.indexes();
    const keyPatterns = indexes.map(([keys]) => JSON.stringify(keys));
    expect(new Set(keyPatterns).size).toBe(keyPatterns.length);

    expect(indexes).toEqual(
      expect.arrayContaining([
        [
          { status: 1, jobType: 1, createdAt: 1 },
          expect.objectContaining({
            name: 'active_status_jobType_createdAt',
            partialFilterExpression: {
              status: { $in: ['queued', 'processing'] },
            },
          }),
        ],
        [
          { botUserFriendCode: 1, status: 1, 'routing.version': 1 },
          expect.objectContaining({
            name: 'active_bot_routing_status',
            partialFilterExpression: {
              status: { $in: ['queued', 'processing'] },
            },
          }),
        ],
        [
          { status: 1, 'routing.version': 1, deadlineAt: 1 },
          expect.objectContaining({
            name: 'active_deadline_sweep',
            partialFilterExpression: {
              status: { $in: ['queued', 'processing'] },
            },
          }),
        ],
      ]),
    );
  });
});
