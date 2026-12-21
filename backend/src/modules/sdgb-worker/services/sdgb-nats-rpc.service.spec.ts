import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import { sdgbProtoV1 } from '@maimai-score-hub/shared';

import {
  SdgbNatsNoRespondersError,
  SdgbNatsTimeoutError,
} from './sdgb-nats-client.service';
import {
  encodeMusicEntryListZstd,
  encodeUserMapEntryListZstd,
  encodeUserMusicDetailListZstd,
} from './sdgb-nats-codec';
import { SdgbNatsRpcError, SdgbNatsRpcService } from './sdgb-nats-rpc.service';

type SubHandler = (msg: { data: Uint8Array }) => Promise<void> | void;

function makeMockNats() {
  const subs = new Map<string, SubHandler>();
  const unsubscribe = jest.fn();
  const nats = {
    isNatsEnabled: jest.fn().mockReturnValue(true),
    request: jest.fn(),
    subscribe: jest
      .fn()
      .mockImplementation((subject: string, handler: SubHandler) => {
        subs.set(subject, handler);
        return Promise.resolve({ unsubscribe });
      }),
  };
  return {
    nats,
    subs,
    unsubscribe,
    rpc: new SdgbNatsRpcService(nats as never),
  };
}

function requestCall(mock: jest.Mock, idx: number): [string, Uint8Array] {
  return (mock.mock.calls as Array<[string, Uint8Array]>)[idx];
}

describe('SdgbNatsRpcService interactive RPCs', () => {
  it('calls scan_qr and decompresses zstd MusicEntryList', async () => {
    const { nats, rpc } = makeMockNats();
    const music = [
      {
        musicId: 11234,
        userRivalMusicDetailList: [
          { level: 3, achievement: 1005000, deluxscoreMax: 2345 },
        ],
        length: 1,
      },
    ];
    const respBytes = toBinary(
      sdgbProtoV1.ScanQrRespSchema,
      create(sdgbProtoV1.ScanQrRespSchema, {
        cabinetUserId: 12345678n,
        rivalName: 'MAIMAI',
        hash: 'abc123',
        musicZstd: encodeMusicEntryListZstd(music),
        musicCount: 1,
        workerMeta: create(sdgbProtoV1.WorkerMetaSchema, {
          workerId: 'azure-stable-1',
          workerClass: 'stable',
          networkEpoch: 2n,
          publicIp: '1.2.3.4',
        }),
      }),
    );
    nats.request.mockResolvedValue({ data: respBytes, subject: '_INBOX.1' });

    const res = await rpc.scanQr({ qrCode: 'SGWCMAID123', callerUid: 99 });
    expect(nats.request).toHaveBeenCalledWith(
      'sdgb.interactive.stable.scan_qr',
      expect.any(Uint8Array),
      expect.objectContaining({ timeoutMs: 30_000 }),
    );
    const sentReq = fromBinary(
      sdgbProtoV1.ScanQrReqSchema,
      requestCall(nats.request, 0)[1],
    );
    expect(sentReq.qrCode).toBe('SGWCMAID123');
    expect(sentReq.callerUid).toBe(99n);
    expect(sentReq.skipMusic).toBeUndefined();
    expect(res).toEqual({
      cabinetUserId: 12345678,
      rivalName: 'MAIMAI',
      hash: 'abc123',
      music,
      musicCount: 1,
      workerMeta: {
        workerId: 'azure-stable-1',
        workerClass: 'stable',
        networkEpoch: 2,
        publicIp: '1.2.3.4',
      },
    });
  });

  it('routes get_rival_hash to recoverable first and fails over to stable on NO_RESPONDERS (503)', async () => {
    const { nats, rpc } = makeMockNats();
    const respBytes = toBinary(
      sdgbProtoV1.GetRivalHashRespSchema,
      create(sdgbProtoV1.GetRivalHashRespSchema, {
        unchanged: true,
        hash: 'deadbeef',
        musicCount: 42,
        workerMeta: create(sdgbProtoV1.WorkerMetaSchema, {
          workerId: 'azure-stable',
          workerClass: 'stable',
          networkEpoch: 5n,
        }),
      }),
    );
    nats.request
      .mockRejectedValueOnce(
        new SdgbNatsNoRespondersError(
          'sdgb.interactive.recoverable.get_rival_hash',
        ),
      )
      .mockResolvedValueOnce({ data: respBytes, subject: '_INBOX.2' });

    const res = await rpc.getRivalHash({
      cabinetUserId: 7777,
      prevHash: 'deadbeef',
    });

    expect(nats.request).toHaveBeenCalledTimes(2);
    expect(requestCall(nats.request, 0)[0]).toBe(
      'sdgb.interactive.recoverable.get_rival_hash',
    );
    expect(requestCall(nats.request, 1)[0]).toBe(
      'sdgb.interactive.stable.get_rival_hash',
    );
    expect(res).toEqual({
      unchanged: true,
      hash: 'deadbeef',
      music: [],
      musicCount: 42,
      workerMeta: {
        workerId: 'azure-stable',
        workerClass: 'stable',
        networkEpoch: 5,
        publicIp: '',
      },
    });
  });
});

describe('SdgbNatsRpcService failover & error semantics', () => {
  it('routes getUserMap to recoverable first, fails over to stable on timeout, and decodes maps_zstd', async () => {
    const { nats, rpc } = makeMockNats();
    const maps = [
      { mapId: 101, distance: 5000, isClear: true, isComplete: false },
    ];
    const respBytes = toBinary(
      sdgbProtoV1.GetUserMapRespSchema,
      create(sdgbProtoV1.GetUserMapRespSchema, {
        unchanged: false,
        fingerprint: 'fp-1',
        distanceSum: 5000n,
        mapsZstd: encodeUserMapEntryListZstd(maps),
        mapCount: 1,
      }),
    );
    nats.request
      .mockRejectedValueOnce(
        new SdgbNatsTimeoutError(
          'sdgb.interactive.recoverable.get_user_map',
          15_000,
        ),
      )
      .mockResolvedValueOnce({ data: respBytes, subject: '_INBOX.3' });

    const res = await rpc.getUserMap({
      cabinetUserId: 8888,
      prevFingerprint: 'fp-0',
    });
    expect(nats.request).toHaveBeenCalledTimes(2);
    expect(requestCall(nats.request, 0)[0]).toBe(
      'sdgb.interactive.recoverable.get_user_map',
    );
    expect(requestCall(nats.request, 1)[0]).toBe(
      'sdgb.interactive.stable.get_user_map',
    );
    expect(res.unchanged).toBe(false);
    expect(res.fingerprint).toBe('fp-1');
    expect(res.distanceSum).toBe(5000);
    expect(res.maps).toEqual(maps);
  });

  it('handles add_rival NO_RESPONDERS failover but marks timeout as outcomeUnknown without retry', async () => {
    const { nats, rpc } = makeMockNats();
    nats.request.mockRejectedValueOnce(
      new SdgbNatsTimeoutError('sdgb.interactive.stable.add_rival', 15_000),
    );

    await expect(
      rpc.addRival(
        { botCabinetUserId: 1, targetCabinetUserId: 2 },
        { idempotencyKey: 'idem-1' },
      ),
    ).rejects.toMatchObject({
      name: 'SdgbNatsRpcError',
      code: 'ADD_RIVAL_TIMEOUT',
      failureClass: 'outcome_unknown',
      outcomeUnknown: true,
    });
    expect(nats.request).toHaveBeenCalledTimes(1);

    nats.request
      .mockRejectedValueOnce(
        new SdgbNatsNoRespondersError('sdgb.interactive.stable.add_rival'),
      )
      .mockResolvedValueOnce({
        data: toBinary(
          sdgbProtoV1.AddRivalRespSchema,
          create(sdgbProtoV1.AddRivalRespSchema, {
            returnCode1: 1,
            returnCode2: 0,
          }),
        ),
        subject: '_INBOX.4',
      });
    const ok = await rpc.addRival(
      { botCabinetUserId: 1, targetCabinetUserId: 2 },
      { idempotencyKey: 'idem-2' },
    );
    expect(ok).toEqual({
      returnCode1: 1,
      returnCode2: 0,
      workerMeta: undefined,
    });
  });

  it('throws SdgbNatsRpcError when all interactive lanes return NO_RESPONDERS', async () => {
    const { nats, rpc } = makeMockNats();
    nats.request
      .mockRejectedValueOnce(
        new SdgbNatsNoRespondersError('sdgb.interactive.stable.scan_qr'),
      )
      .mockRejectedValueOnce(
        new SdgbNatsNoRespondersError('sdgb.interactive.recoverable.scan_qr'),
      );

    await expect(rpc.scanQr({ qrCode: 'qr' })).rejects.toBeInstanceOf(
      SdgbNatsRpcError,
    );
  });
});

describe('SdgbNatsRpcService stateful get_music_score & cleanup', () => {
  it('subscribes to progress events for get_music_score and decodes music_details_zstd', async () => {
    const { nats, subs, unsubscribe, rpc } = makeMockNats();
    const details = [
      {
        musicId: 834,
        level: 3,
        playCount: 5,
        achievement: 1007500,
        comboStatus: 3,
        syncStatus: 1,
        deluxscoreMax: 1999,
        scoreRank: 13,
      },
    ];
    const progressEvents: unknown[] = [];

    nats.request.mockImplementation(
      async (_subject: string, raw: Uint8Array) => {
        const req = fromBinary(sdgbProtoV1.GetMusicScoreExecReqSchema, raw);
        const handler = subs.get(req.progressSubject);
        expect(handler).toBeDefined();
        await handler?.({
          data: toBinary(
            sdgbProtoV1.GetMusicScoreProgressEventSchema,
            create(sdgbProtoV1.GetMusicScoreProgressEventSchema, {
              jobId: req.jobId,
              stage: 'get_music',
              cleanupStatus: 'pending',
              detailsFetched: 1,
              workerMeta: create(sdgbProtoV1.WorkerMetaSchema, {
                workerId: 'azure-1',
                workerClass: 'stable',
              }),
            }),
          ),
        });
        return {
          subject: '_INBOX.5',
          data: toBinary(
            sdgbProtoV1.GetMusicScoreExecRespSchema,
            create(sdgbProtoV1.GetMusicScoreExecRespSchema, {
              jobId: req.jobId,
              cabinetUserId: 55555n,
              musicDetailsZstd: encodeUserMusicDetailListZstd(details),
              detailsCount: 1,
              cleanupStatus: 'succeeded',
              workerMeta: create(sdgbProtoV1.WorkerMetaSchema, {
                workerId: 'azure-1',
                workerClass: 'stable',
              }),
            }),
          ),
        };
      },
    );

    const res = await rpc.executeGetMusicScore({
      jobId: 'job-99',
      qrCode: 'SGWCMAID-TEST',
      expectedCabinetUserId: 55555,
      onProgress: (ev) => {
        progressEvents.push(ev);
      },
    });

    expect(progressEvents).toHaveLength(1);
    expect(progressEvents[0]).toMatchObject({
      jobId: 'job-99',
      stage: 'get_music',
      cleanupStatus: 'pending',
      detailsFetched: 1,
    });
    expect(res.cabinetUserId).toBe(55555);
    expect(res.cleanupStatus).toBe('succeeded');
    expect(res.musicDetails).toEqual(details);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('routes cleanupSession to sticky worker first, then interactive lanes', async () => {
    const { nats, rpc } = makeMockNats();
    nats.request
      .mockRejectedValueOnce(
        new SdgbNatsNoRespondersError('sdgb.worker.azure-1.cleanup_session'),
      )
      .mockResolvedValueOnce({
        subject: '_INBOX.6',
        data: toBinary(
          sdgbProtoV1.CleanupSessionRespSchema,
          create(sdgbProtoV1.CleanupSessionRespSchema, {
            jobId: 'job-7',
            cleaned: true,
            verifiedLoggedOut: true,
            cleanupStatus: 'succeeded',
          }),
        ),
      });

    const res = await rpc.cleanupSession({
      jobId: 'job-7',
      workerId: 'azure-1',
      cabinetUserId: 12345,
      loginDateTime: 1700000000,
    });
    expect(requestCall(nats.request, 0)[0]).toBe(
      'sdgb.worker.azure-1.cleanup_session',
    );
    expect(requestCall(nats.request, 1)[0]).toBe(
      'sdgb.interactive.stable.cleanup_session',
    );
    expect(res.cleaned).toBe(true);
    expect(res.cleanupStatus).toBe('succeeded');
  });
});

describe('SdgbNatsRpcService get_music_score timeout semantics (C-R3-03)', () => {
  it('normalizes NATS timeout during executeGetMusicScore into outcomeUnknown SdgbNatsRpcError', async () => {
    const { nats, unsubscribe, rpc } = makeMockNats();
    nats.request.mockRejectedValueOnce(
      new SdgbNatsTimeoutError(
        'sdgb.interactive.stable.get_music_score',
        60_000,
      ),
    );

    await expect(
      rpc.executeGetMusicScore({
        jobId: 'job-timeout',
        qrCode: 'SGWCMAID-TIMEOUT',
        expectedCabinetUserId: 55555,
        onProgress: jest.fn(),
      }),
    ).rejects.toMatchObject({
      name: 'SdgbNatsRpcError',
      code: 'GET_MUSIC_SCORE_TIMEOUT',
      failureClass: 'timeout',
      outcomeUnknown: true,
    });
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('SdgbNatsRpcService scan_qr preview metadata', () => {
  it('passes skip_music=true in ScanQrReq and decodes preview fields (including zero values) from ScanQrResp', async () => {
    const { nats, rpc } = makeMockNats();
    const respBytes = toBinary(
      sdgbProtoV1.ScanQrRespSchema,
      create(sdgbProtoV1.ScanQrRespSchema, {
        cabinetUserId: 88888888n,
        rivalName: 'ＮＥＷＢＩＥ',
        hash: '',
        musicCount: 0,
        playerRating: 0,
        totalAwake: 0,
        lastRomVersion: '1.60.00',
        lastDataVersion: '1.60.01',
      }),
    );
    nats.request.mockResolvedValue({ data: respBytes, subject: '_INBOX.1b' });

    const res = await rpc.scanQr({
      qrCode: 'SGWCMAID-PREVIEW',
      skipMusic: true,
    });
    const sentReq = fromBinary(
      sdgbProtoV1.ScanQrReqSchema,
      requestCall(nats.request, 0)[1],
    );
    expect(sentReq.qrCode).toBe('SGWCMAID-PREVIEW');
    expect(sentReq.skipMusic).toBe(true);
    expect(res).toEqual({
      cabinetUserId: 88888888,
      rivalName: 'ＮＥＷＢＩＥ',
      hash: '',
      music: [],
      musicCount: 0,
      playerRating: 0,
      totalAwake: 0,
      lastRomVersion: '1.60.00',
      lastDataVersion: '1.60.01',
      workerMeta: undefined,
    });
  });
});
