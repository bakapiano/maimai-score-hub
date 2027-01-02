import { NestFactory } from '@nestjs/core';
import * as dns from 'node:dns';
import { lookup as originalLookup } from 'node:dns';

import { markProcessDraining } from './common/lifecycle/shutdown-state';
import { BackendLoggerService } from './modules/observability/services/backend-logger.service';
import { SchedulerAppModule } from './scheduler.app.module';

// Ensure scheduler process guards disable non-V2 runtime workers/consumers.
process.env.PROCESS_ROLE = process.env.PROCESS_ROLE || 'scheduler';
process.env.AUTO_UPDATE_V2_SCHEDULER_PROCESS = 'true';

// Match main.ts IPv4-only DNS workaround for Docker internal DNS.
const _origLookup = originalLookup;
type DnsLookup = typeof originalLookup;
(dns as { lookup: DnsLookup }).lookup = function patchedLookup(
  hostname: string,
  options: unknown,
  callback: unknown,
) {
  if (typeof options === 'function') {
    callback = options;
    options = { family: 4 };
  } else if (typeof options === 'number') {
    options = { family: 4, hints: options };
  } else if (options && typeof options === 'object') {
    options = { ...options, family: 4 };
  } else {
    options = { family: 4 };
  }
  void _origLookup(hostname, options as never, callback as never);
} as DnsLookup;

async function bootstrap() {
  const app = await NestFactory.create(SchedulerAppModule, {
    bufferLogs: true,
  });
  app.useLogger(app.get(BackendLoggerService));
  app.setGlobalPrefix('api/v1');
  process.prependListener('SIGTERM', markProcessDraining);
  process.prependListener('SIGINT', markProcessDraining);
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 9051);
  const host = process.env.HOST ?? '0.0.0.0';
  await app.listen(port, host);
  console.log(`Auto-Update V2 scheduler listening on ${host}:${port}`);
}

void bootstrap();
