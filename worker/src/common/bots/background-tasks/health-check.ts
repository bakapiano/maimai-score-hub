import type { BotManager } from "../bot-manager.ts";
import { WORKER_DEFAULTS } from "../../config.ts";
import {
  CookieExpiredError,
  DxnetMaintenanceError,
} from "../../maimai/infra/errors.ts";
import { runCleanup } from "./cleanup-friends.ts";
import {
  refreshBotFriendList,
  reportBotHeartbeat,
} from "./status-report.ts";
import type { PeriodicTask } from "./index.ts";

export function createHealthCheckTask(
  manager: BotManager,
): PeriodicTask {
  return {
    name: "BotHealthCheck",
    intervalMs: WORKER_DEFAULTS.cookieHealthCheckIntervalMs,
    run: () => checkBotHealth(manager),
    initialDelayMs: WORKER_DEFAULTS.cookieHealthCheckInitialDelayMs,
  };
}

export interface CheckBotHealthDeps {
  reportHeartbeat?: (manager: BotManager) => Promise<void>;
  triggerRecoveryCleanup?: (manager: BotManager) => Promise<void>;
  triggerRecoveryRefresh?: (manager: BotManager) => Promise<void>;
}

export async function checkBotHealth(
  manager: BotManager,
  deps: CheckBotHealthDeps = {},
): Promise<void> {
  const bot = manager.getBot();
  if (!bot) return;

  const reportHeartbeat = deps.reportHeartbeat ?? reportBotHeartbeat;
  const triggerRecoveryCleanup = deps.triggerRecoveryCleanup ?? runCleanup;
  const triggerRecoveryRefresh =
    deps.triggerRecoveryRefresh ?? refreshBotFriendList;

  try {
    // Single-point probe with 0 retries so maintenance windows do not amplify 503 traffic.
    await bot.client.sessions.verifySession({ retryCount: 1 });
    manager._markValid();
    const recoveredFromMaintenance = manager.markUpstreamHealthy();
    console.log(`[BotHealthCheck] Bot ${bot.friendCode} available`);
    if (recoveredFromMaintenance) {
      await reportHeartbeat(manager);
      // Step 0 recovery: clear stale temporary friends and sync fresh count first.
      void triggerRecoveryCleanup(manager);
      void triggerRecoveryRefresh(manager);
    }
  } catch (err) {
    if (err instanceof CookieExpiredError) {
      console.warn(`[BotHealthCheck] Bot ${bot.friendCode} expired`);
      return;
    }
    if (err instanceof DxnetMaintenanceError) {
      manager.markUpstreamMaintenance(err.reason);
      console.warn(
        `[BotHealthCheck] DXNet upstream maintenance (${err.reason}) for bot ${bot.friendCode}`,
      );
      await reportHeartbeat(manager);
      return;
    }

    manager.markUpstreamError(
      err instanceof Error ? err.message.slice(0, 100) : "dxnet_health_error",
    );
    console.error(`[BotHealthCheck] Error for bot ${bot.friendCode}:`, err);
  }
}
