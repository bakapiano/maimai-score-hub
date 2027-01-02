import { Global, Module } from '@nestjs/common';

import { UpstreamCircuitService } from './upstream-circuit.service';

@Global()
@Module({
  providers: [UpstreamCircuitService],
  exports: [UpstreamCircuitService],
})
export class UpstreamCircuitModule {}
