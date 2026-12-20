/**
 * 成绩聚合服务
 * 负责获取和聚合 Friend VS 成绩数据
 */

import type {
  AggregatedScoreResult,
  ParsedScoreResult,
  UpdateScoreResult,
} from "../../../../../common/types.ts";
import type { ScoreFetchTarget } from "@maimai-score-hub/shared";
import { DIFFICULTIES } from "../../../../../common/maimai/constants.ts";
import { WORKER_DEFAULTS } from "../../../../../common/config.ts";
import { MaimaiClient } from "../../../../../common/maimai/client.ts";
import { FriendVsFriendshipUnconfirmedError } from "../../../../../common/maimai/score-api.ts";
import { TargetedScoreFetcher } from "./targeted-score-fetcher.ts";

export interface ScoreFetchOptions {
  /** Job ID（用于缓存恢复） */
  jobId?: string;
  /** 并发数 */
  concurrency?: number;
  /** 指定要抓取的难度；为空则抓取默认全部难度 */
  difficulties?: readonly number[];
  /** Chart-specific targets. Present switches to genre/level planning. */
  targets?: readonly ScoreFetchTarget[];
  /** Merge FC/FS from one score type while omitting score fields. */
  fcfsOnly?: boolean;
  /** 难度完成回调（每完成一个难度的两种类型时调用） */
  onDiffCompleted?: (diff: number) => Promise<void>;
  /**
   * Optimistic cabinet friendship confirmation for whole-diff fcfsOnly jobs:
   * run the first difficulty sequentially with these retry delays (ms) when
   * FriendVsFriendshipUnconfirmedError is thrown before launching the remaining
   * difficulties concurrently.
   */
  firstDiffUnconfirmedRetryDelaysMs?: readonly number[];
  /** Sleep implementation for retry backoff. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * 成绩聚合器
 */
export class ScoreAggregator {
  private client: MaimaiClient;

  constructor(client: MaimaiClient) {
    this.client = client;
  }

  /**
   * 获取并聚合所有难度的成绩
   */
  async fetchAndAggregate(
    friendCode: string,
    options: ScoreFetchOptions = {},
  ): Promise<UpdateScoreResult> {
    const {
      jobId,
      concurrency = WORKER_DEFAULTS.friendVSConcurrency,
      difficulties = DIFFICULTIES,
      targets = [],
      fcfsOnly = false,
      onDiffCompleted,
      firstDiffUnconfirmedRetryDelaysMs,
      sleep = defaultSleep,
    } = options;

    if (targets.length) {
      return new TargetedScoreFetcher(this.client).fetch(friendCode, targets, {
        jobId,
        concurrency,
        fcfsOnly,
      });
    }

    const notifyDiffCompleted = async (diff: number) => {
      if (onDiffCompleted) {
        await onDiffCompleted(diff);
      }
    };

    const tasks: Array<() => Promise<ParsedScoreResult>> = [];

    const buildTask =
      (scoreType: 1 | 2, diff: number) =>
      async (): Promise<ParsedScoreResult> => {
        const songs = await this.client.scores.getFriendVS(
          friendCode,
          scoreType,
          diff,
          undefined,
          { jobId },
        );
        const parsed = { diff, type: scoreType, songs };
        await notifyDiffCompleted(diff);
        return parsed;
      };

    const scoreTypes: Array<1 | 2> = fcfsOnly ? [2] : [1, 2];
    for (const diff of difficulties) {
      for (const scoreType of scoreTypes)
        tasks.push(buildTask(scoreType, diff));
    }

    if (
      fcfsOnly &&
      firstDiffUnconfirmedRetryDelaysMs &&
      firstDiffUnconfirmedRetryDelaysMs.length > 0 &&
      tasks.length > 0
    ) {
      const [firstTask, ...remainingTasks] = tasks;
      const firstResult = await runTaskWithUnconfirmedRetry(
        firstTask,
        firstDiffUnconfirmedRetryDelaysMs,
        sleep,
      );
      const remainingResults =
        remainingTasks.length > 0
          ? await runWithConcurrency(remainingTasks, concurrency)
          : [];
      return this.aggregateResults(
        [firstResult, ...remainingResults],
        fcfsOnly,
      );
    }

    const scores = await runWithConcurrency(tasks, concurrency);
    return this.aggregateResults(scores, fcfsOnly);
  }

  /**
   * 聚合多个难度的成绩结果
   */
  private aggregateResults(
    results: ParsedScoreResult[],
    fcfsOnly: boolean,
  ): AggregatedScoreResult {
    const aggregated: AggregatedScoreResult = {};

    for (const result of results) {
      for (const song of result.songs) {
        const category = song.category ?? "unknown";
        const type = song.type;

        if (!aggregated[category]) {
          aggregated[category] = {};
        }

        if (!aggregated[category][type]) {
          aggregated[category][type] = {};
        }

        const songsByType = aggregated[category][type]!;

        if (!songsByType[song.name]) {
          songsByType[song.name] = {};
        }

        if (!songsByType[song.name][result.diff]) {
          songsByType[song.name][result.diff] = {
            level: song.level,
          };
        }

        const entry = songsByType[song.name][result.diff];
        if (!fcfsOnly && result.type === 1) {
          entry.dxScore = song.score ?? null;
        } else if (!fcfsOnly && result.type === 2) {
          entry.score = song.score ?? null;
        }

        if (song.fs !== undefined) entry.fs = song.fs;
        if (song.fc !== undefined) entry.fc = song.fc;
      }
    }

    return aggregated;
  }
}

/**
 * 带并发限制的任务执行器
 */
async function runWithConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;

  const workers = new Array(Math.min(limit, tasks.length))
    .fill(null)
    .map(async () => {
      while (next < tasks.length) {
        const current = next++;
        results[current] = await tasks[current]();
      }
    });

  await Promise.all(workers);
  return results;
}

async function runTaskWithUnconfirmedRetry<T>(
  task: () => Promise<T>,
  retryDelaysMs: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  let lastError: FriendVsFriendshipUnconfirmedError | null = null;
  for (const delayMs of retryDelaysMs) {
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    try {
      return await task();
    } catch (error) {
      if (error instanceof FriendVsFriendshipUnconfirmedError) {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new FriendVsFriendshipUnconfirmedError();
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
