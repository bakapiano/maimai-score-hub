import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';

import { isProcessDraining } from './common/lifecycle/shutdown-state';

@Controller('health')
export class AppController {
  @Get()
  getHealth() {
    if (isProcessDraining()) {
      throw new ServiceUnavailableException({ status: 'draining' });
    }
    return { status: 'ok' };
  }
}
