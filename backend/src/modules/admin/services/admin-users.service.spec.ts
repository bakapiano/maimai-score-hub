import { PgDialect } from 'drizzle-orm/pg-core';

import { users } from '../../../common/pg/schema';
import { AdminUsersService } from './admin-users.service';

describe('AdminUsersService (C13 SQL projection)', () => {
  it('projects username and rating in SQL without fetching full profile JSONB', async () => {
    const createdAt = new Date('2026-12-01T00:00:00.000Z');
    const updatedAt = new Date('2026-12-02T00:00:00.000Z');
    let capturedSelection: Record<string, unknown> | null = null;
    const rows = [
      {
        id: 'u-1',
        friendCode: '111111111111111',
        username: 'Alice',
        rating: 15234,
        createdAt,
        updatedAt,
      },
      {
        id: 'u-2',
        friendCode: '222222222222222',
        username: null,
        rating: '14000',
        createdAt,
        updatedAt,
      },
      {
        id: 'u-3',
        friendCode: '333333333333333',
        username: 'Bob',
        rating: null,
        createdAt,
        updatedAt,
      },
    ];
    const orderBy = jest.fn().mockResolvedValue(rows);
    const from = jest.fn(() => ({ orderBy }));
    const select = jest.fn((fields: Record<string, unknown>) => {
      capturedSelection = fields;
      return { from };
    });

    const service = new AdminUsersService({ db: { select } } as never);
    const result = await service.getAllUsers();

    expect(from).toHaveBeenCalledWith(users);
    expect(capturedSelection).not.toBeNull();
    expect(capturedSelection).not.toHaveProperty('profile');

    const dialect = new PgDialect();
    const usernameSql = dialect.sqlToQuery(
      capturedSelection!.username as never,
    ).sql;
    const ratingSql = dialect.sqlToQuery(
      capturedSelection!.rating as never,
    ).sql;
    expect(usernameSql).toContain(`->>'username'`);
    expect(ratingSql).toContain(`->'rating'`);

    expect(result).toEqual([
      {
        id: 'u-1',
        friendCode: '111111111111111',
        username: 'Alice',
        rating: 15234,
        createdAt,
        updatedAt,
      },
      {
        id: 'u-2',
        friendCode: '222222222222222',
        username: null,
        rating: 14000,
        createdAt,
        updatedAt,
      },
      {
        id: 'u-3',
        friendCode: '333333333333333',
        username: 'Bob',
        rating: null,
        createdAt,
        updatedAt,
      },
    ]);
  });
});
