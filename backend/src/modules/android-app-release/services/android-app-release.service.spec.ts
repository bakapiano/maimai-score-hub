import {
  androidAppReleasePolicies,
  androidAppReleases,
} from '../../../common/pg/schema';
import { AndroidAppReleaseService } from './android-app-release.service';

function extractParams(expr: unknown): unknown[] {
  if (Array.isArray(expr)) {
    return expr.flatMap((item) => extractParams(item));
  }
  if (!expr || typeof expr !== 'object') {
    return [];
  }
  const obj = expr as {
    encoder?: unknown;
    value?: unknown;
    queryChunks?: unknown[];
  };
  if ('encoder' in obj && 'value' in obj) {
    return [obj.value];
  }
  if (Array.isArray(obj.queryChunks)) {
    return obj.queryChunks.flatMap((chunk) => extractParams(chunk));
  }
  return [];
}

describe('AndroidAppReleaseService latest APK URL', () => {
  function createService(input?: {
    policy?: { packageName: string } | null;
    release?: { apkUrl: string } | null;
  }) {
    const policy =
      input?.policy === undefined
        ? { packageName: 'com.bakapiano.maiscorehub.android' }
        : input.policy;
    const release =
      input?.release === undefined
        ? {
            apkUrl:
              'https://api.maiscorehub.bakapiano.com/api/v1/android/app/releases/android-stable-5-example/apk',
          }
        : input.release;
    const policyWhere = jest.fn((cond: unknown) => {
      void cond;
      return {
        limit: jest.fn().mockResolvedValue(policy ? [policy] : []),
      };
    });
    const releaseOrderBy = jest.fn(() => ({
      limit: jest.fn().mockResolvedValue(release ? [release] : []),
    }));
    const releaseWhere = jest.fn((cond: unknown) => {
      void cond;
      return {
        orderBy: releaseOrderBy,
      };
    });
    const pg = {
      db: {
        select: jest.fn(() => ({
          from: jest.fn((table: unknown) => {
            if (table === androidAppReleasePolicies) {
              return { where: policyWhere };
            }
            if (table === androidAppReleases) {
              return { where: releaseWhere };
            }
            throw new Error('Unexpected table');
          }),
        })),
      },
    };
    const config = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    };
    return {
      service: new AndroidAppReleaseService(pg as never, config as never),
      policyWhere,
      releaseWhere,
      releaseOrderBy,
    };
  }

  it('resolves the newest enabled stable release URL', async () => {
    const { service, policyWhere, releaseWhere, releaseOrderBy } =
      createService();

    await expect(service.getLatestApkUrl('stable')).resolves.toBe(
      'https://api.maiscorehub.bakapiano.com/api/v1/android/app/releases/android-stable-5-example/apk',
    );
    expect(policyWhere).toHaveBeenCalledTimes(1);
    expect(extractParams(policyWhere.mock.calls[0][0])).toEqual([
      'stable',
      true,
    ]);
    expect(releaseWhere).toHaveBeenCalledTimes(1);
    expect(extractParams(releaseWhere.mock.calls[0][0])).toEqual([
      'stable',
      'com.bakapiano.maiscorehub.android',
      false,
    ]);
    expect(releaseOrderBy).toHaveBeenCalledTimes(1);
  });

  it('fails when the stable channel has no published release', async () => {
    const { service } = createService({ release: null });

    await expect(service.getLatestApkUrl('stable')).rejects.toThrow(
      'Android release not found',
    );
  });
});
