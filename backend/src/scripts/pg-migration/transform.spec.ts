import { Binary } from 'bson';

import {
  BULK_COPY_TABLES,
  copyJson,
  mapScoreChangeLine,
  mapUserLine,
  SMALL_COLLECTION_MAPPERS,
} from './bulk-copy-mappers';
import { scrubMongoDoc } from './migration-safety';
import {
  extractBinary,
  getSanitizationStats,
  jsonClean,
  parseAchievement,
  resetSanitizationStats,
  shouldDuplicateSyncWin,
  splitSync,
  StreamingUserScoresDigest,
  toBotStatus,
  toDailyProductMetrics,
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

describe('pg-migration/transform redteam hardening (A06, A08, A09, A10)', () => {
  it('prevents timestamp-less or empty duplicate syncs from overwriting populated historical syncs (A06)', () => {
    const validHistorical = splitSync({
      id: 'sync-valid',
      friendCode: '900000000000099',
      __v: 4,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-02T00:00:00.000Z',
      scores: [
        {
          musicId: '100',
          cid: '100_3',
          chartIndex: 3,
          type: 'DX',
          score: '100.5000%',
        },
      ],
    });
    const emptyNoTs = splitSync({
      id: 'sync-empty',
      friendCode: '900000000000099',
      __v: 0,
      // missing createdAt, updatedAt, scores
    });
    expect(emptyNoTs.sourceMeta.hasValidUpdatedAt).toBe(false);
    expect(emptyNoTs.sourceMeta.sourceUpdatedAtMs).toBeNull();
    expect(
      shouldDuplicateSyncWin(emptyNoTs.sourceMeta, validHistorical.sourceMeta),
    ).toBe(false);
    expect(
      shouldDuplicateSyncWin(validHistorical.sourceMeta, emptyNoTs.sourceMeta),
    ).toBe(true);

    // Populated duplicate with no timestamp still cannot beat valid historical timestamp
    const populatedNoTs = splitSync({
      id: 'sync-nots',
      friendCode: '900000000000099',
      __v: 99,
      scores: [
        {
          musicId: '100',
          cid: '100_3',
          chartIndex: 3,
          type: 'DX',
          score: '99.0000%',
        },
      ],
    });
    expect(
      shouldDuplicateSyncWin(
        populatedNoTs.sourceMeta,
        validHistorical.sourceMeta,
      ),
    ).toBe(false);

    // Newer valid timestamp with populated scores wins
    const newerValid = splitSync({
      id: 'sync-newer',
      friendCode: '900000000000099',
      __v: 5,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      scores: [
        {
          musicId: '100',
          cid: '100_3',
          chartIndex: 3,
          type: 'DX',
          score: '100.8000%',
        },
      ],
    });
    expect(
      shouldDuplicateSyncWin(newerValid.sourceMeta, validHistorical.sourceMeta),
    ).toBe(true);
  });

  it('rejects fractional, whitespace, boolean, out-of-bounds, and missing chartIndex entries (A10/A-R2-19)', () => {
    const res = splitSync({
      id: 'sync-bad-charts',
      friendCode: '900000000000077',
      scores: [
        { musicId: '100', chartIndex: 0, type: 'DX', score: '98.0000%' },
        { musicId: '100', chartIndex: ' ', type: 'DX', score: '1.0000%' },
        { musicId: '100', chartIndex: false, type: 'DX', score: '2.0000%' },
        { musicId: '100', chartIndex: [], type: 'DX', score: '3.0000%' },
        { musicId: '100', chartIndex: 1, type: 'DX', score: '100.0000%' },
        { musicId: '100', chartIndex: 1.1, type: 'DX', score: '50.0000%' },
        { musicId: '200', type: 'DX', score: '99.0000%' },
        { musicId: '', chartIndex: 2, type: 'DX', score: '99.0000%' },
        { musicId: '300', chartIndex: -1, type: 'DX', score: '99.0000%' },
        { musicId: '100018', chartIndex: '10', type: 'DX', score: '100.2000%' },
      ],
    });
    expect(res.rawScoreCount).toBe(10);
    expect(res.scores).toHaveLength(3);
    expect(res.scores[0].score).toBe('98.0000%'); // ' '/false/[] did NOT overwrite chart 0!
    expect(res.scores[1].score).toBe('100.0000%'); // 1.1 did NOT overwrite chart 1
    expect(res.scores[2].chartIndex).toBe(10); // Canonical string '10' accepted
    expect(res.rejectedCharts).toBe(7);
    expect(res.duplicateCharts).toBe(0);
  });
});

describe('pg-migration/transform sanitization & COPY mappers (A08, A09)', () => {
  it('sanitizes embedded NUL bytes and lone UTF-16 surrogates in JSONB and COPY lines (A09)', () => {
    resetSanitizationStats();
    const loneHigh = '\uD800';
    const loneLow = '\uDC00';
    const validPair = '\uD83D\uDE00'; // 😀
    const dirty = {
      [`bad\0key${loneHigh}`]: `hello\0world${loneLow}${validPair}`,
      nested: [{ note: `a\0b` }],
    };
    const cleaned = jsonClean<Record<string, unknown>>(dirty);
    expect(JSON.stringify(cleaned)).not.toContain('\\u0000');
    expect(cleaned['badkey\uFFFD']).toBe(`helloworld\uFFFD${validPair}`);

    const copyStr = copyJson(dirty);
    expect(copyStr).not.toContain('\\u0000');
    expect(copyStr).not.toContain('\0');

    const userLine = mapUserLine(
      {
        _id: '675000000000000000000055',
        friendCode: '12345',
        profile: { username: `pl\0ayer${loneHigh}` },
      },
      false,
    );
    expect(userLine.join('\t')).not.toContain('\\u0000');
    expect(getSanitizationStats().stringsSanitized).toBeGreaterThan(0);
    expect(getSanitizationStats().keysSanitized).toBeGreaterThan(0);
  });

  it('maps all 4 queue tables + legacy_object_id + dau_score in COPY mappers (A08/B6/B11)', () => {
    for (const table of [
      'jobs',
      'sdgb_jobs',
      'prober_export_jobs',
      'auto_update_tasks',
    ] as const) {
      expect(BULK_COPY_TABLES[table]).toBeDefined();
      expect(SMALL_COLLECTION_MAPPERS[table]).toBeDefined();
      const mapped = SMALL_COLLECTION_MAPPERS[table](
        { id: `${table}-1` },
        false,
      );
      expect(mapped.table).toBe(table);
      expect(mapped.line).toHaveLength(BULK_COPY_TABLES[table].length);
    }

    const sc = toScoreChange({
      _id: { $oid: '6750000000000000000000aa' },
      id: 'sc-legacy',
      friendCode: '1',
      musicId: '100',
      chartIndex: 3,
      type: 'DX',
    });
    expect(sc.legacyObjectId).toBe('6750000000000000000000aa');
    const scLine = mapScoreChangeLine({
      _id: { $oid: '6750000000000000000000aa' },
      id: 'sc-legacy',
      friendCode: '1',
      musicId: '100',
      chartIndex: 3,
      type: 'DX',
    });
    expect(scLine.ok).toBe(true);
    if (scLine.ok) {
      expect(scLine.line).toHaveLength(BULK_COPY_TABLES.score_changes.length);
      expect(scLine.line).toContain('6750000000000000000000aa');
    }

    const dpm = toDailyProductMetrics({
      date: '2026-12-14',
      dauSite: 100,
      dauScore: 42,
      wauScore: 150,
      mauScore: 400,
    });
    expect(dpm.dauScore).toBe(42);
    expect(dpm.wauScore).toBe(150);
    expect(dpm.mauScore).toBe(400);
    const dpmLine = SMALL_COLLECTION_MAPPERS.daily_product_metrics(
      { date: '2026-12-14', dauScore: 42, wauScore: 150, mauScore: 400 },
      false,
    );
    expect(dpmLine.line).toHaveLength(
      BULK_COPY_TABLES.daily_product_metrics.length,
    );

    // B-R2-07: bot_statuses maps friends_snapshot_updated_at
    const bot = toBotStatus({
      friendCode: '848172199864100',
      available: true,
      friendsUpdatedAt: '2026-12-10T00:00:00.000Z',
      friends: [{ friendCode: '1', userName: 'A', rating: 15000 }],
    });
    expect(bot.friendsSnapshotUpdatedAt?.toISOString()).toBe(
      '2026-12-10T00:00:00.000Z',
    );
    const botLine = SMALL_COLLECTION_MAPPERS.bot_statuses(
      {
        friendCode: '848172199864100',
        available: true,
        friendsUpdatedAt: '2026-12-10T00:00:00.000Z',
        friends: [{ friendCode: '1', userName: 'A', rating: 15000 }],
      },
      false,
    );
    expect(botLine.line).toHaveLength(BULK_COPY_TABLES.bot_statuses.length);
  });
});

describe('pg-migration/transform JSON edge cases & PII scrubbing (A-R2-10, A-R2-20)', () => {
  it('preserves __proto__, rejects normalized key collisions & circular objects (A-R2-20)', () => {
    const withProto = JSON.parse('{"__proto__":{"x":1},"ok":2}') as Record<
      string,
      unknown
    >;
    const cleaned = jsonClean<Record<string, unknown>>(withProto);
    expect(JSON.stringify(cleaned)).toBe('{"__proto__":{"x":1},"ok":2}');

    expect(() => jsonClean({ 'a\0b': 1, ab: 2 })).toThrow(
      /Normalized JSON key collision/,
    );

    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    expect(() => jsonClean(cyclic)).toThrow(/Circular reference detected/);
  });

  it('scrubs PII across sdgb_jobs, jobs, users, and rejects unknown collections (A-R2-10)', () => {
    const sdgbLine = SMALL_COLLECTION_MAPPERS.sdgb_jobs(
      {
        id: 'sdgb-1',
        payload: { qrCode: 'SGWCMAID-SECRET-QR-TOKEN' },
        result: { secret: 'raw' },
      },
      true,
    );
    expect(sdgbLine.line.join('\t')).not.toContain('SGWCMAID-SECRET-QR-TOKEN');

    const scrubbedUser = scrubMongoDoc(
      'userentities',
      {
        _id: 'u1',
        passwordHash: '$2b$secret',
        divingFishImportToken: 'df-secret',
        profile: { username: 'RealName', avatarUrl: 'https://img' },
      },
      true,
    );
    expect(scrubbedUser.passwordHash).toBeNull();
    expect(scrubbedUser.divingFishImportToken).toBe('redacted-df-token');

    expect(() => scrubMongoDoc('unknown_collection', {}, true)).toThrow(
      /no.*redaction policy|without an established redaction policy/i,
    );
  });
});
