import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import { musics, syncStates, users } from '../../../common/pg/schema';
import { CoverService } from '../../cover/services/cover.service';
import type { AdminStats } from './admin.types';

@Injectable()
export class AdminSummaryService {
  constructor(
    private readonly pg: PgService,
    private readonly coverService: CoverService,
  ) {}

  async getStats(): Promise<AdminStats> {
    const [userRows, musicRows, syncRows, coverCount] = await Promise.all([
      this.pg.db.select({ count: sql<number>`count(*)::int` }).from(users),
      this.pg.db.select({ count: sql<number>`count(*)::int` }).from(musics),
      this.pg.db.select({ count: sql<number>`count(*)::int` }).from(syncStates),
      this.coverService.getCoverCount(),
    ]);

    return {
      userCount: Number(userRows[0]?.count ?? 0),
      musicCount: Number(musicRows[0]?.count ?? 0),
      syncCount: Number(syncRows[0]?.count ?? 0),
      coverCount,
    };
  }
}
