import type { ConfigService } from '@nestjs/config';

import { MetricsService } from '../../observability/services/metrics.service';
import { SdgbWorkerHealthMonitorService } from './sdgb-worker-health-monitor.service';

describe('SdgbWorkerHealthMonitorService', () => {
  it('polls stable and recoverable classes and updates worker health gauges', async () => {
    const metrics = new MetricsService();
    const natsRpc = {
      isEnabled: jest.fn(() => true),
      ping: jest.fn(({ workerClass }: { workerClass: string }) => {
        if (workerClass === 'stable') {
          return Promise.resolve({
            ok: true,
            nonce: 'n1',
            workerMeta: {
              workerId: 'sdgb-azure-stable',
              workerClass: 'stable',
            },
            uptimeSec: 120,
            activeJobs: 0,
            circuitState: 'closed',
            fakeUpstream: false,
            capabilities: ['interactive', 'probe'],
          });
        }
        return Promise.reject(new Error('NO_RESPONDERS'));
      }),
    };
    const config = {
      get: jest.fn((key: string) => (key === 'NODE_ENV' ? 'test' : undefined)),
    } as unknown as ConfigService;

    const monitor = new SdgbWorkerHealthMonitorService(
      natsRpc as never,
      config,
      metrics,
    );

    await monitor.pollAll();

    const text = await metrics.getMetricsText();
    expect(text).toContain(
      'msh_sdgb_worker_up{worker="sdgb-azure-stable",worker_class="stable"} 1',
    );
    expect(text).toContain(
      'msh_sdgb_worker_circuit_open{worker="sdgb-azure-stable",worker_class="stable"} 0',
    );
    expect(text).toContain(
      'msh_sdgb_worker_up{worker="sdgb-recoverable",worker_class="recoverable"} 0',
    );
  });
});
