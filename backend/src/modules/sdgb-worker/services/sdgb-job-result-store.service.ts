import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { SdgbJobPatchBody } from '@maimai-score-hub/shared';

import { RedisService } from '../../../common/redis/redis.service';
import type { SdgbJobEntity } from '../schemas/sdgb-job.schema';

type StoredJobResult = Pick<
  SdgbJobEntity,
  'id' | 'result' | 'resultStorage' | 'resultRef'
>;

@Injectable()
export class SdgbJobResultStore {
  private readonly logger = new Logger(SdgbJobResultStore.name);

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  async offload(job: SdgbJobEntity, body: SdgbJobPatchBody) {
    const enabled = this.config.get<string | boolean>(
      'SDGB_REDIS_RESULT_ENABLED',
      false,
    );
    if (
      (enabled !== true && enabled !== 'true') ||
      body.status !== 'completed' ||
      body.result === null ||
      body.result === undefined ||
      !['get_rival_hash', 'get_user_map', 'scan_qr'].includes(job.jobType)
    ) {
      return null;
    }
    const resultRef = randomUUID();
    const result = body.result;
    const resultSummary: Record<string, unknown> =
      job.jobType === 'get_user_map'
        ? { mapCount: Array.isArray(result.maps) ? result.maps.length : 0 }
        : {
            ...(job.jobType === 'scan_qr'
              ? { cabinetUserId: result.cabinetUserId }
              : {}),
            hash: result.hash,
            musicCount: Array.isArray(result.music) ? result.music.length : 0,
          };
    try {
      await this.redis.setJson(this.key(job.id, resultRef), result, {
        ttlSeconds: 300,
      });
      return {
        result: null,
        resultStorage: 'redis' as const,
        resultRef,
        resultSummary,
      };
    } catch (error) {
      this.logger.warn(
        `Redis result write failed for sdgb job ${job.id}; storing inline: ${String(error)}`,
      );
      return null;
    }
  }

  async consumeResult(
    job: StoredJobResult,
    options: { deleteAfterRead: boolean },
  ): Promise<Record<string, unknown> | null> {
    if (job.resultStorage !== 'redis') {
      return job.result;
    }
    if (!job.resultRef) {
      throw new SdgbJobResultExpiredError(job.id);
    }
    const key = this.key(job.id, job.resultRef);
    const result = options.deleteAfterRead
      ? await this.redis.getDelJson<Record<string, unknown>>(key)
      : await this.redis.getJson<Record<string, unknown>>(key);
    if (result === null) {
      throw new SdgbJobResultExpiredError(job.id);
    }
    return result;
  }

  async discard(jobId: string, resultRef: string): Promise<void> {
    try {
      await this.redis.del(this.key(jobId, resultRef));
    } catch (error) {
      this.logger.warn(
        `Redis orphan result cleanup failed for sdgb job ${jobId}: ${String(error)}`,
      );
    }
  }

  private key(jobId: string, resultRef: string): string {
    return this.redis.key(`sdgb:job-result:${jobId}:${resultRef}`);
  }
}

export class SdgbJobResultExpiredError extends Error {
  readonly code = 'SDGB_RESULT_EXPIRED';
  readonly jobId: string;

  constructor(jobId: string) {
    super(`SDGB_RESULT_EXPIRED: result for sdgb job ${jobId} has expired`);
    this.name = 'SdgbJobResultExpiredError';
    this.jobId = jobId;
  }
}
