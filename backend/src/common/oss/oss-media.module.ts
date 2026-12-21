import { Global, Module } from '@nestjs/common';

import { OssMediaService } from './oss-media.service';

@Global()
@Module({
  providers: [OssMediaService],
  exports: [OssMediaService],
})
export class OssMediaModule {}
