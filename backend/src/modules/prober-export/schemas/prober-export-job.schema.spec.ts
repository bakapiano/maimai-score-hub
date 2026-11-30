import { ProberExportJobSchema } from './prober-export-job.schema';

describe('ProberExportJobSchema retention', () => {
  it('defines a single seven-day createdAt TTL while preserving compound indexes', () => {
    const indexes = ProberExportJobSchema.indexes();
    const createdAtIndexes = indexes.filter(
      ([keys]) => Object.keys(keys).length === 1 && keys.createdAt === 1,
    );
    expect(createdAtIndexes).toHaveLength(1);
    expect(createdAtIndexes[0]).toEqual([
      { createdAt: 1 },
      expect.objectContaining({ expireAfterSeconds: 604800 }),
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
          { trigger: 1, sourceJobId: 1 },
          expect.objectContaining({ name: 'unique_source_job', unique: true }),
        ],
        [
          { trigger: 1, sourceTaskId: 1 },
          expect.objectContaining({ name: 'unique_source_task', unique: true }),
        ],
      ]),
    );
  });
});
