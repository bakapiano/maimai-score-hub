import { Binary } from 'bson';

import {
  extractBinary,
  parseAchievement,
  splitSync,
  StreamingUserScoresDigest,
  toJob,
  toPasskey,
  toScoreChange,
  toStatsCardArtifact,
  toStatsCardShare,
  toUser,
  userScoresDigest,
} from './transform';

describe('pg-migration/transform', () => {
  it('parses maimai percentage strings into integer achievements (x10000)', () => {
    expect(parseAchievement('100.5000%')).toBe(1005000);
    expect(parseAchievement('99.1234')).toBe(991234);
    expect(parseAchievement('0.0000%')).toBe(0);
    expect(parseAchievement(null)).toBeNull();
    expect(parseAchievement('invalid')).toBeNull();
  });

  it('extracts BSON Binary (over-allocated), Uint8Array slices, Buffer, and rejects bad shapes', () => {
    // Over-allocated BSON Binary: internal buffer is 256 bytes, position is 3
    const bin = new Binary();
    bin.write(Buffer.from([9, 8, 7]), 0);
    expect(bin.buffer.byteLength).toBeGreaterThan(3);
    expect(extractBinary(bin)).toEqual(Buffer.from([9, 8, 7]));

    // Plain Uint8Array with non-zero byteOffset slice
    const backing = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const slice = backing.subarray(2, 5);
    expect(extractBinary(slice)).toEqual(Buffer.from([3, 4, 5]));

    // Passkey public_key & Stats-Card svg_gzip preserve exact bytes
    const pk = toPasskey({
      _id: '675000000000000000000010',
      userId: '675000000000000000000001',
      credentialId: 'cred-1',
      publicKey: bin,
    });
    expect(pk.publicKey).toEqual(Buffer.from([9, 8, 7]));

    const art = toStatsCardArtifact({
      _id: '675000000000000000000011',
      shareId: 'sh-1',
      userId: 'u-1',
      theme: 'dark',
      svgGzip: slice,
    });
    expect(art.svgGzip).toEqual(Buffer.from([3, 4, 5]));

    expect(extractBinary(null)).toEqual(Buffer.alloc(0));
    expect(() => extractBinary({ unexpected: true })).toThrow(
      /Unsupported binary value shape/,
    );
  });

  it('normalizes empty username and stats-card share code to null', () => {
    expect(
      toUser({ _id: '675000000000000000000002', friendCode: '1', username: '' })
        .username,
    ).toBeNull();
    expect(
      toUser({
        _id: '675000000000000000000002',
        friendCode: '1',
        username: '   ',
      }).username,
    ).toBeNull();
    expect(
      toStatsCardShare({
        _id: '675000000000000000000003',
        userId: 'u1',
        code: '',
      }).code,
    ).toBeNull();
  });
});

describe('pg-migration/transform sync & domain mapping', () => {
  it('splits embedded syncs.scores[] and computes order-independent O(1) streaming digest', () => {
    const res = splitSync({
      id: 'sync-1',
      friendCode: '900000000000001',
      ownerUserId: { $oid: '675000000000000000000001' },
      __v: 12,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
      scores: [
        {
          musicId: '100',
          cid: '100_3',
          chartIndex: 3,
          type: 'DX',
          score: '100.1000%',
          dxScore: '2100/2200',
          fc: 'fc',
          fs: null,
          rating: 310,
          isNew: false,
          observedAt: '2026-12-01T01:00:00.000Z',
        },
        {
          musicId: '100',
          cid: '100_3',
          chartIndex: 3,
          type: 'DX',
          score: '100.5000%',
          dxScore: '2150/2200',
          fc: 'fcp',
          fs: 'fs',
          rating: 315,
          isNew: false,
          observedAt: '2026-12-02T01:00:00.000Z',
        },
        {
          musicId: '200',
          cid: '200_2',
          chartIndex: 2,
          type: 'SD',
          score: '99.5000%',
          dxScore: '1800/1900',
          fc: null,
          fs: null,
          rating: 280,
          isNew: false,
          observedAt: '2026-12-02T01:00:00.000Z',
        },
      ],
    });
    expect(res.state.scoreVersion).toBe(12);
    expect(res.state.ownerUserId).toBe('675000000000000000000001');
    expect(res.duplicateCharts).toBe(1);
    expect(res.scores).toHaveLength(2);
    expect(res.scores[0].score).toBe('100.5000%');
    expect(res.scores[0].achievement).toBe(1005000);

    const forward = userScoresDigest(res.scores);
    const reversed = userScoresDigest([...res.scores].reverse());
    expect(forward).toMatch(/^2:[0-9a-f]{32}$/);
    expect(forward).toBe(reversed);

    const acc = new StreamingUserScoresDigest();
    res.scores.forEach((r) => acc.add(r));
    expect(acc.digest()).toBe(forward);
  });

  it('transforms user, job, and score_change documents cleanly', () => {
    const user = toUser({
      _id: '675000000000000000000002',
      friendCode: '900000000000002',
      username: 'player_2',
      cabinetUserId: 10000002,
      autoUpdate: true,
    });
    expect(user.id).toBe('675000000000000000000002');
    expect(user.autoUpdate).toBe(true);

    const job = toJob({
      id: 'job-1',
      friendCode: '900000000000002',
      jobType: 'update_score',
      status: 'queued',
      stage: 'queued',
      routing: { version: 2 },
      context: { source: 'daily_full_update', dailyTaskId: 't-1' },
    });
    expect(job.id).toBe('job-1');
    expect(job.routing).toEqual({ version: 2 });

    const sc = toScoreChange({
      id: 'sc-1',
      changeSetId: 'cs-1',
      friendCode: '900000000000002',
      observedAt: '2026-12-10T10:00:00.000Z',
      sourceType: 'dxnet_update_score',
      sourceId: 'job-1',
      syncId: 'sync-1',
      afterScoreVersion: 5,
      musicId: '100',
      chartIndex: 3,
      type: 'DX',
      before: { score: '100.1000%' },
      after: { score: '100.5000%' },
      changedFields: ['score'],
      achievementDelta: 0.4,
    });
    expect(sc.observedAt.toISOString()).toBe('2026-12-10T10:00:00.000Z');
    expect(sc.changedFields).toEqual(['score']);
  });
});
