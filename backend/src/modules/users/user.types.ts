import type { UserRow } from '../../common/pg/schema';

export interface UserNetProfile {
  avatarUrl: string | null;
  title: string | null;
  titleColor: string | null;
  username: string | null;
  rating: number | null;
  ratingBgUrl: string | null;
  courseRankUrl: string | null;
  classRankUrl: string | null;
  awakeningCount: number | null;
}

/**
 * Public user record returned by `UsersService` (PG `users` row).
 *
 * `passwordHash` / `profileRatingScoreVersion` are omitted by default (the
 * former Mongoose `select: false` fields). `_id` mirrors `id` (legacy 24-hex
 * ObjectId string) so existing `String(user._id)` call sites keep working
 * unchanged after the MongoDB -> PostgreSQL migration.
 */
export type UserRecord = Omit<
  UserRow,
  'passwordHash' | 'profileRatingScoreVersion' | 'friendProfileUpdatedAt'
> & {
  _id: string;
};

/** `UserRecord` plus the credential hash (former `.select('+passwordHash')`). */
export type UserRecordWithPassword = UserRecord & {
  passwordHash: string | null;
};

/** @deprecated Legacy Mongoose entity name; use `UserRecord`. */
export type UserEntity = UserRecord;
