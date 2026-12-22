import type { BotManager } from "../bot-manager.ts";
import {
  bindBotSaveScheduler,
  createBotPeriodicSaveTask,
  loadPersistedBot,
} from "./persistence-cookie.ts";
import { createCleanupFriendsTask } from "./cleanup-friends.ts";
import {
  bindBotStatusChangeReportScheduler,
  createBotFriendListRefreshTask,
  createBotStatusReportTask,
} from "./status-report.ts";
import { createHealthCheckTask } from "./health-check.ts";

export type StopTask = () => void;

export type PeriodicTask = {
  name: string;
  intervalMs: number;
  run: () => Promise<void>;
  runImmediately?: boolean;
  /** Optional delay before the first run on startup (takes precedence over runImmediately). */
  initialDelayMs?: number;
  shouldSkip?: () => boolean;
};

export function startBotBackgroundTasks(manager: BotManager): StopTask[] {
  loadPersistedBot(manager);

  if (process.env.BOT_BACKGROUND_TASKS_DISABLED === "true") {
    console.log(
      "[BotBackgroundTasks] Periodic health, status, snapshot and cleanup tasks disabled",
    );
    return [bindBotSaveScheduler(manager)];
  }

  const periodicTasks = [
    createBotPeriodicSaveTask(manager),
    createHealthCheckTask(manager),
    createBotStatusReportTask(manager),
    createBotFriendListRefreshTask(manager),
    createCleanupFriendsTask(manager),
  ].map(startPeriodicTask);

  return [
    bindBotSaveScheduler(manager),
    bindBotStatusChangeReportScheduler(manager),
    ...periodicTasks,
  ];
}

function startPeriodicTask(task: PeriodicTask): StopTask {
  let running = false;

  const run = (): void => {
    if (task.shouldSkip?.()) {
      return;
    }

    if (running) {
      console.log(`[${task.name}] Previous run still in progress, skipping`);
      return;
    }

    running = true;
    task
      .run()
      .catch((err) => {
        console.error(`[${task.name}] Failed:`, err);
      })
      .finally(() => {
        running = false;
      });
  };

  let initialTimeoutId: ReturnType<typeof setTimeout> | null = null;
  const initialDelayMs = task.initialDelayMs;
  if (initialDelayMs !== undefined && initialDelayMs > 0) {
    initialTimeoutId = setTimeout(() => {
      initialTimeoutId = null;
      run();
    }, initialDelayMs);
  } else if (task.runImmediately || initialDelayMs === 0) {
    run();
  }

  const intervalId = setInterval(run, task.intervalMs);
  console.log(
    `[${task.name}] Started (interval: ${task.intervalMs}ms${
      initialDelayMs !== undefined && initialDelayMs > 0
        ? `, initialDelay: ${initialDelayMs}ms`
        : ""
    })`,
  );

  return () => {
    if (initialTimeoutId) {
      clearTimeout(initialTimeoutId);
      initialTimeoutId = null;
    }
    clearInterval(intervalId);
    console.log(`[${task.name}] Stopped`);
  };
}
