import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';

import { ExternalApiCompat } from './common/decorators/external-api-compat.decorator';
import { isProcessDraining } from './common/lifecycle/shutdown-state';

@Controller('health')
export class AppController {
  @ExternalApiCompat({
    consumers: ['MaiScore-QQBot/1.0', 'External health probes'],
    notes:
      'Returns 200 { status: "ok" } when healthy and 503 { status: "draining" } during graceful shutdown',
  })
  @Get()
  getHealth() {
    if (isProcessDraining()) {
      throw new ServiceUnavailableException({ status: 'draining' });
    }
    return { status: 'ok' };
  }
}
