import { Module } from '@nestjs/common';

import { AndroidAppReleaseService } from './services/android-app-release.service';

@Module({
  providers: [AndroidAppReleaseService],
  exports: [AndroidAppReleaseService],
})
export class AndroidAppReleaseModule {}
