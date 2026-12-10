import { ProberExportJobSchema } from './prober-export-job.schema';

describe('ProberExportJobSchema retention', () => {
  it('defines a single seven-day createdAt TTL while preserving active compound indexes', () => {
    const indexes = ProberExportJobSchema.indexes();
    const createdAtIndexes = indexes.filter(
      ([keys]) => Object.keys(keys).length === 1 && keys.createdAt === 1,
    );
    expect(createdAtIndexes).toHaveLength(1);
    expect(createdAtIndexes[0]).toEqual([
      { createdAt: 1 },
      expect.objectContaining({ expireAfterSeconds: 604800 }),
    ]);
    expect(indexes.map(([keys]) => keys)).toEqual([
      { id: 1 },
      { friendCode: 1 },
      { status: 1 },
      { friendCode: 1, createdAt: -1 },
      { status: 1, createdAt: 1 },
      { status: 1, claimedAt: 1 },
      { status: 1, trigger: 1 },
      { status: 1, updatedAt: -1 },
      { createdAt: 1 },
      { status: 1, claimedAt: 1, createdAt: 1 },
      { status: 1, kind: 1, createdAt: 1 },
    ]);
    expect(indexes).toEqual(
      expect.arrayContaining([
        [
          { friendCode: 1, createdAt: -1 },
          expect.objectContaining({ name: 'friend_recent' }),
        ],
        [
          { status: 1, createdAt: 1 },
          expect.objectContaining({ name: 'status_createdAt' }),
        ],
        [
          { status: 1, claimedAt: 1 },
          expect.objectContaining({ name: 'status_claimedAt' }),
        ],
        [
          { status: 1, trigger: 1 },
          expect.objectContaining({ name: 'status_trigger' }),
        ],
        [
          { status: 1, updatedAt: -1 },
          expect.objectContaining({ name: 'status_updatedAt' }),
        ],
        [
          { status: 1, claimedAt: 1, createdAt: 1 },
          expect.objectContaining({
            name: 'active_status_claimedAt_createdAt',
            partialFilterExpression: {
              status: { $in: ['queued', 'processing'] },
            },
          }),
        ],
        [
          { status: 1, kind: 1, createdAt: 1 },
          expect.objectContaining({
            name: 'active_status_kind_createdAt',
            partialFilterExpression: {
              status: { $in: ['queued', 'processing'] },
            },
          }),
        ],
      ]),
    );
  });
});
