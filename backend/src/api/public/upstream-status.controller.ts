import { Controller, Get } from '@nestjs/common';

import { UpstreamCircuitService } from '../../common/upstream-circuit';

@Controller('system')
export class UpstreamStatusController {
  constructor(private readonly upstreamCircuit: UpstreamCircuitService) {}

  @Get('upstream-status')
  getUpstreamStatus() {
    return this.upstreamCircuit.getPublicStatus();
  }
}
