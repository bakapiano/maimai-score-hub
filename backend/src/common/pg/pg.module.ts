import { Global, Module } from '@nestjs/common';

import { PgRetentionService } from './pg-retention.service';
import { PgService } from './pg.service';

/**
 * Global PostgreSQL module. Import once in the root module; inject
 * `PgService` anywhere (`constructor(private readonly pg: PgService)`).
 */
@Global()
@Module({
  providers: [PgService, PgRetentionService],
  exports: [PgService, PgRetentionService],
})
export class PgModule {}
