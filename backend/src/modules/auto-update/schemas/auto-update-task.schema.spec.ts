import { AutoUpdateTaskSchema } from './auto-update-task.schema';

describe('AutoUpdateTaskSchema indexes', () => {
  it('defines active-queue and enrichment recent-window partial indexes without key conflicts', () => {
    const indexes = AutoUpdateTaskSchema.indexes();
    const keyPatterns = indexes.map(([keys]) => JSON.stringify(keys));
    expect(new Set(keyPatterns).size).toBe(keyPatterns.length);

    expect(indexes).toEqual(
      expect.arrayContaining([
        [
          { type: 1, status: 1, runAt: 1 },
          expect.objectContaining({ name: 'type_status_due' }),
        ],
        [
          { createdAt: 1 },
          expect.objectContaining({ expireAfterSeconds: 3 * 24 * 60 * 60 }),
        ],
        [
          { type: 1, status: 1, runAt: 1, updatedAt: 1 },
          expect.objectContaining({
            name: 'active_type_status_due',
            partialFilterExpression: {
              status: { $in: ['queued', 'processing'] },
            },
          }),
        ],
        [
          { type: 1, status: 1, updatedAt: -1 },
          expect.objectContaining({
            name: 'enrichment_type_status_updatedAt',
            partialFilterExpression: {
              type: {
                $in: [
                  'fcfs_enrichment',
                  'settled_full_update',
                  'daily_full_update',
                ],
              },
            },
          }),
        ],
      ]),
    );
  });
});
