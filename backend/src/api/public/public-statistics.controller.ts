import { Controller, Get } from '@nestjs/common';

import { ExternalApiCompat } from '../../common/decorators/external-api-compat.decorator';
import { JobService } from '../../modules/job/services/job.service';

@Controller('statistics')
export class PublicStatisticsController {
  constructor(private readonly jobs: JobService) {}

  @ExternalApiCompat({
    consumers: ['rRanker-mobile/1.0', 'python-httpx Bot'],
    notes: 'Keep { dxnetJobs } top-level payload',
  })
  @Get()
  async getStatistics() {
    return {
      dxnetJobs: await this.jobs.getRecentStats(),
    };
  }
}
