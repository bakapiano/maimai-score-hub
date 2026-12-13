import { Injectable } from '@nestjs/common';
import { desc } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import { users } from '../../../common/pg/schema';

@Injectable()
export class AdminUsersService {
  constructor(private readonly pg: PgService) {}

  async getAllUsers() {
    const rows = await this.pg.db
      .select({
        id: users.id,
        friendCode: users.friendCode,
        profile: users.profile,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .orderBy(desc(users.createdAt));

    return rows.map((u) => ({
      id: u.id,
      friendCode: u.friendCode,
      username: u.profile?.username ?? null,
      rating: u.profile?.rating ?? null,
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
    }));
  }
}
