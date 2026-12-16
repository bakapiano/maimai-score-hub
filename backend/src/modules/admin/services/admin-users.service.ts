import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

import { descNullsLast } from '../../../common/pg/pg-order';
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
        username: sql<string | null>`${users.profile}->>'username'`,
        rating: sql<number | string | null>`${users.profile}->'rating'`,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      })
      .from(users)
      .orderBy(descNullsLast(users.createdAt), descNullsLast(users.id));

    return rows.map((u) => {
      const parsedRating =
        typeof u.rating === 'number'
          ? u.rating
          : typeof u.rating === 'string' && u.rating.trim().length > 0
            ? Number(u.rating)
            : null;
      return {
        id: u.id,
        friendCode: u.friendCode,
        username: u.username ?? null,
        rating:
          parsedRating !== null && Number.isFinite(parsedRating)
            ? parsedRating
            : null,
        createdAt: u.createdAt,
        updatedAt: u.updatedAt,
      };
    });
  }
}
