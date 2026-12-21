import type { QrLoginAttemptEntity } from '../auth.types';
import { createQrLoginE2eHarness } from './fixtures/qr-login-e2e.harness';

describe('QR Login Preview Identity E2E — registration & version transitions', () => {
  it('1. registers a brand-new 1.60 user via QR preview (skipMusic=true, empty local musics), issues JWT, then hits fast path on second scan', async () => {
    const h = createQrLoginE2eHarness({ catalog: [] });

    h.qrRegistry.set('SGWCMAID-NEW-160', {
      cabinetUserId: 12345678,
      rivalName: 'ｍａｉｍａｉ',
      playerRating: 16_322,
      totalAwake: 893,
      lastRomVersion: '1.60.00',
      lastDataVersion: '1.60.01',
      music: [],
    });

    const firstInit = await h.qrLoginService.loginByQr('SGWCMAID-NEW-160');
    expect(firstInit.kind).toBe('async');
    if (firstInit.kind !== 'async') {
      throw new Error('expected async result');
    }

    expect(h.capturedScanRequests).toHaveLength(1);
    expect(h.capturedScanRequests[0].skipMusic).toBe(true);

    const attempt = h.attemptRows.get(firstInit.attemptId)!;
    expect(attempt.computedRating).toBe(16_322);
    expect(attempt.expectedAwakeningCount).toBe(893);
    expect(attempt.ratingSource).toBe('preview');

    await h.simulateDxnetWorkerIdentityExecution(firstInit.attemptId, [
      {
        friendCode: '634142510810999',
        userName: 'ｍａｉｍａｉ',
        rating: 16_322,
        awakeningCount: 893,
      },
    ]);

    const polled = await h.qrLoginService.pollAttempt(firstInit.attemptId);
    expect(polled.status).toBe('matched');
    expect(polled.token).toContain('jwt.634142510810999');
    expect(polled.user?.friendCode).toBe('634142510810999');

    const createdUser = h.userRows.get('634142510810999')!;
    expect(createdUser.cabinetUserId).toBe(12345678);
    expect(createdUser.profile).toMatchObject({
      username: 'ｍａｉｍａｉ',
      rating: 16_322,
      awakeningCount: 893,
    });
    expect(h.capturedAddRivals).toHaveLength(1);

    const secondInit = await h.qrLoginService.loginByQr('SGWCMAID-NEW-160');
    expect(secondInit.kind).toBe('fast');
    if (secondInit.kind === 'fast') {
      expect(secondInit.token).toContain('jwt.634142510810999');
      expect(secondInit.user.friendCode).toBe('634142510810999');
    }
    expect(h.capturedAddRivals).toHaveLength(1);
  });

  it('2. registers a 0-rating brand-new beginner (playerRating=0, totalAwake=0) cleanly via QR', async () => {
    const h = createQrLoginE2eHarness({ catalog: [] });

    h.qrRegistry.set('SGWCMAID-BEGINNER-0', {
      cabinetUserId: 20000001,
      rivalName: 'ＢＥＧＩＮＮＥＲ',
      playerRating: 0,
      totalAwake: 0,
      lastRomVersion: '1.60.00',
    });

    const init = await h.qrLoginService.loginByQr('SGWCMAID-BEGINNER-0');
    expect(init.kind).toBe('async');
    if (init.kind !== 'async') {
      throw new Error('expected async result');
    }

    await h.simulateDxnetWorkerIdentityExecution(init.attemptId, [
      {
        friendCode: '100000000000001',
        userName: 'ＢＥＧＩＮＮＥＲ',
        rating: 0,
        awakeningCount: 0,
      },
    ]);

    const polled = await h.qrLoginService.pollAttempt(init.attemptId);
    expect(polled.status).toBe('matched');
    expect(polled.token).toContain('jwt.100000000000001');
    expect(h.userRows.get('100000000000001')?.cabinetUserId).toBe(20000001);
  });

  it('3. registers a version-transition user (1.55 DXNet rating vs incompatible local 1.60 catalog) via native playerRating', async () => {
    const h = createQrLoginE2eHarness({
      catalog: [
        {
          id: '11234',
          type: 'dx',
          isNew: true,
          charts: [{}, {}, {}, { detailLevel: 15.0 }],
        },
      ],
    });

    h.qrRegistry.set('SGWCMAID-VER-155', {
      cabinetUserId: 30000001,
      rivalName: 'ＶＥＲ１５５',
      playerRating: 15_488,
      totalAwake: 412,
      lastRomVersion: '1.55.00',
      lastDataVersion: '1.55.04',
    });

    const init = await h.qrLoginService.loginByQr('SGWCMAID-VER-155');
    expect(init.kind).toBe('async');
    if (init.kind !== 'async') {
      throw new Error('expected async result');
    }

    await h.simulateDxnetWorkerIdentityExecution(init.attemptId, [
      {
        friendCode: '300000000000001',
        userName: 'ＶＥＲ１５５',
        rating: 15_488,
        awakeningCount: 412,
      },
    ]);

    const polled = await h.qrLoginService.pollAttempt(init.attemptId);
    expect(polled.status).toBe('matched');
    expect(polled.user?.friendCode).toBe('300000000000001');
    expect(h.userRows.get('300000000000001')?.cabinetUserId).toBe(30000001);
  });
});

describe('QR Login Preview Identity E2E — security hardening', () => {
  it('4. anti-hijack attack simulation: attacker renames to victim userName and races victim into bot friend list, rejected by (playerRating, totalAwake)', async () => {
    const h = createQrLoginE2eHarness({
      initialUsers: [
        {
          _id: '507f1f77bcf86cd799439090',
          id: '507f1f77bcf86cd799439090',
          friendCode: '400000000000001',
          cabinetUserId: null,
          profile: { username: 'ＶＩＣＴＩＭ', rating: 16_000 },
        },
      ],
    });

    h.qrRegistry.set('SGWCMAID-ATTACKER-A', {
      cabinetUserId: 49999001,
      rivalName: 'ＶＩＣＴＩＭ',
      playerRating: 12_345,
      totalAwake: 10,
      lastRomVersion: '1.60.00',
    });

    const initA = await h.qrLoginService.loginByQr('SGWCMAID-ATTACKER-A');
    expect(initA.kind).toBe('async');
    if (initA.kind !== 'async') {
      throw new Error('expected async');
    }

    await h.simulateDxnetWorkerIdentityExecution(initA.attemptId, [
      {
        friendCode: '400000000000001',
        userName: 'ＶＩＣＴＩＭ',
        rating: 16_000,
        awakeningCount: 500,
      },
    ]);

    const polledA = await h.qrLoginService.pollAttempt(initA.attemptId);
    expect(polledA.status).toBe('failed');
    expect(polledA.token).toBeNull();
    expect(h.userRows.get('400000000000001')?.cabinetUserId).toBeNull();

    h.qrRegistry.set('SGWCMAID-ATTACKER-B', {
      cabinetUserId: 49999002,
      rivalName: 'ＶＩＣＴＩＭ',
      playerRating: 16_000,
      totalAwake: 10,
      lastRomVersion: '1.60.00',
    });

    const initB = await h.qrLoginService.loginByQr('SGWCMAID-ATTACKER-B');
    expect(initB.kind).toBe('async');
    if (initB.kind !== 'async') {
      throw new Error('expected async');
    }

    await h.simulateDxnetWorkerIdentityExecution(
      initB.attemptId,
      [
        {
          friendCode: '400000000000001',
          userName: 'ＶＩＣＴＩＭ',
          rating: 16_000,
          awakeningCount: 500,
        },
      ],
      new Date(Date.now() + 10_000),
    );

    const polledB = await h.qrLoginService.pollAttempt(initB.attemptId);
    expect(polledB.status).toBe('failed');
    expect(polledB.token).toBeNull();
    expect(h.userRows.get('400000000000001')?.cabinetUserId).toBeNull();
  });

  it('5. anti-overwrite protection: refuses to bind or overwrite a friendCode already bound to another cabinetUserId', async () => {
    const h = createQrLoginE2eHarness({
      initialUsers: [
        {
          _id: '507f1f77bcf86cd799439091',
          id: '507f1f77bcf86cd799439091',
          friendCode: '500000000000001',
          cabinetUserId: 500001,
          profile: { username: 'BOUND_USER', rating: 15_500 },
        },
      ],
    });

    h.qrRegistry.set('SGWCMAID-IMPERSONATOR', {
      cabinetUserId: 599999,
      rivalName: 'BOUND_USER',
      playerRating: 15_500,
      totalAwake: 300,
      lastRomVersion: '1.60.00',
    });

    const init = await h.qrLoginService.loginByQr('SGWCMAID-IMPERSONATOR');
    expect(init.kind).toBe('async');
    if (init.kind !== 'async') {
      throw new Error('expected async');
    }

    await h.simulateDxnetWorkerIdentityExecution(init.attemptId, [
      {
        friendCode: '500000000000001',
        userName: 'BOUND_USER',
        rating: 15_500,
        awakeningCount: 300,
      },
    ]);

    const polled = await h.qrLoginService.pollAttempt(init.attemptId);
    expect(polled.status).toBe('failed');
    expect(polled.token).toBeNull();
    expect(h.userRows.get('500000000000001')?.cabinetUserId).toBe(500001);

    const racedAttempt = h.attemptRows.get(init.attemptId)!;
    racedAttempt.status = 'waiting_snapshot';
    racedAttempt.error = null;
    await (
      h.qrLoginService as unknown as {
        completeResolvedClaim(
          attempt: QrLoginAttemptEntity,
          friendCode: string,
        ): Promise<void>;
      }
    ).completeResolvedClaim(racedAttempt, '500000000000001');

    expect(h.attemptRows.get(init.attemptId)?.status).toBe('failed');
    expect(h.attemptRows.get(init.attemptId)?.error).toContain(
      '已绑定其他机台二维码',
    );
    expect(h.userRows.get('500000000000001')?.cabinetUserId).toBe(500001);
  });
});

describe('QR Login Preview Identity E2E — rolling-deploy backwards compatibility', () => {
  it('6. legacy sdgb-worker falls back to computeB50, and legacy DXNet worker omitting awakeningCount still matches preview', async () => {
    const hLegacySdgb = createQrLoginE2eHarness({
      catalog: [
        {
          id: '10001',
          type: 'dx',
          isNew: false,
          charts: [{}, {}, {}, { detailLevel: 14.0 }],
        },
      ],
    });
    hLegacySdgb.qrRegistry.set('SGWCMAID-LEGACY-SDGB', {
      cabinetUserId: 60000001,
      rivalName: 'ＬＥＧＡＣＹ',
      legacyWorker: true,
      music: [
        {
          musicId: 10001,
          userRivalMusicDetailList: [
            { level: 3, achievement: 1_005_000, deluxscoreMax: 2000 },
          ],
        },
      ],
    });

    const initLegacySdgb = await hLegacySdgb.qrLoginService.loginByQr(
      'SGWCMAID-LEGACY-SDGB',
    );
    expect(initLegacySdgb.kind).toBe('async');
    if (initLegacySdgb.kind !== 'async') {
      throw new Error('expected async');
    }
    const legacyAttempt = hLegacySdgb.attemptRows.get(
      initLegacySdgb.attemptId,
    )!;
    expect(legacyAttempt.ratingSource).toBe('computed_b50');
    expect(legacyAttempt.computedRating).toBeGreaterThan(0);

    await hLegacySdgb.simulateDxnetWorkerIdentityExecution(
      initLegacySdgb.attemptId,
      [
        {
          friendCode: '600000000000001',
          userName: 'ＬＥＧＡＣＹ',
          rating: legacyAttempt.computedRating!,
        },
      ],
    );

    const polledLegacySdgb = await hLegacySdgb.qrLoginService.pollAttempt(
      initLegacySdgb.attemptId,
    );
    expect(polledLegacySdgb.status).toBe('matched');
    expect(polledLegacySdgb.user?.friendCode).toBe('600000000000001');

    const hLegacyDxnet = createQrLoginE2eHarness({ catalog: [] });
    hLegacyDxnet.qrRegistry.set('SGWCMAID-LEGACY-DXNET', {
      cabinetUserId: 60000002,
      rivalName: 'ＯＬＤＷＯＲＫＥＲ',
      playerRating: 15_800,
      totalAwake: 620,
      lastRomVersion: '1.60.00',
    });

    const initLegacyDxnet = await hLegacyDxnet.qrLoginService.loginByQr(
      'SGWCMAID-LEGACY-DXNET',
    );
    expect(initLegacyDxnet.kind).toBe('async');
    if (initLegacyDxnet.kind !== 'async') {
      throw new Error('expected async');
    }

    await hLegacyDxnet.simulateDxnetWorkerIdentityExecution(
      initLegacyDxnet.attemptId,
      [
        {
          friendCode: '600000000000002',
          userName: 'ＯＬＤＷＯＲＫＥＲ',
          rating: 15_800,
        },
      ],
    );

    const polledLegacyDxnet = await hLegacyDxnet.qrLoginService.pollAttempt(
      initLegacyDxnet.attemptId,
    );
    expect(polledLegacyDxnet.status).toBe('matched');
    expect(polledLegacyDxnet.user?.friendCode).toBe('600000000000002');
    expect(hLegacyDxnet.userRows.get('600000000000002')?.cabinetUserId).toBe(
      60000002,
    );
  });
});
