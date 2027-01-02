import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { UpstreamCircuitService } from '../../../common/upstream-circuit';
import { MetricsService } from '../../observability/services/metrics.service';
import {
  SdgbNatsRpcService,
  type SdgbNatsWorkerClass,
} from './sdgb-nats-rpc.service';

const POLL_INTERVAL_MS = 30_000;
const INITIAL_DELAY_MS = 5_000;
const PING_TIMEOUT_MS = 5_000;
const WORKER_CLASSES: readonly SdgbNatsWorkerClass[] = [
  'stable',
  'recoverable',
];

@Injectable()
export class SdgbWorkerHealthMonitorService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(SdgbWorkerHealthMonitorService.name);
  private readonly enabled: boolean;
  private readonly lastWorkerIdByClass = new Map<SdgbNatsWorkerClass, string>();
  private initialTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly natsRpc: SdgbNatsRpcService,
    config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {
    const isTest = config.get<string>('NODE_ENV') === 'test';
    const disabled =
      config.get<string>('SDGB_HEALTH_MONITOR_DISABLED') === 'true';
    this.enabled = !isTest && !disabled;
  }

  onModuleInit(): void {
    if (!this.enabled || !this.natsRpc.isEnabled()) {
      return;
    }
    this.initialTimer = setTimeout(() => {
      void this.pollAll();
    }, INITIAL_DELAY_MS);
    this.initialTimer.unref?.();

    this.pollTimer = setInterval(() => {
      void this.pollAll();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pollAll(): Promise<void> {
    if (!this.natsRpc.isEnabled()) {
      return;
    }
    await Promise.all(
      WORKER_CLASSES.map((workerClass) => this.pollClass(workerClass)),
    );
  }

  private async pollClass(workerClass: SdgbNatsWorkerClass): Promise<void> {
    try {
      const res = await this.natsRpc.ping({
        workerClass,
        timeoutMs: PING_TIMEOUT_MS,
      });
      const worker =
        res.workerMeta?.workerId ||
        this.lastWorkerIdByClass.get(workerClass) ||
        `sdgb-${workerClass}`;
      this.lastWorkerIdByClass.set(workerClass, worker);
      const circuitOpen = res.circuitState.trim().toLowerCase() === 'open';
      this.metrics?.setSdgbWorkerHealth(
        worker,
        workerClass,
        Boolean(res.ok),
        circuitOpen,
      );
      await this.upstreamCircuit
        ?.recordSdgbWorkerHealth({
          workerClass,
          ok: Boolean(res.ok),
          circuitOpen,
          reason: circuitOpen ? 'sdgb_worker_circuit_open' : null,
        })
        .catch(() => {});
    } catch (err) {
      const worker =
        this.lastWorkerIdByClass.get(workerClass) || `sdgb-${workerClass}`;
      this.metrics?.setSdgbWorkerHealth(worker, workerClass, false, false);
      await this.upstreamCircuit
        ?.recordSdgbWorkerHealth({
          workerClass,
          ok: false,
          circuitOpen: false,
          reason: 'sdgb_worker_ping_failed',
        })
        .catch(() => {});
      this.logger.debug(
        `SDGB health ping failed for class=${workerClass}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
