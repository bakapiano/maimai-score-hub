import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  and,
  asc,
  count,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  type SQL,
} from 'drizzle-orm';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

import { isEntityId, newEntityId } from '../../../common/pg/ids';
import { PgService, isPgUniqueViolation } from '../../../common/pg/pg.service';
import { users, type UserRow } from '../../../common/pg/schema';
import type {
  UserNetProfile,
  UserRecord,
  UserRecordWithPassword,
} from '../user.types';

const scryptAsync = promisify(scrypt);
const PASSWORD_HASH_VERSION = 'scrypt';
const PASSWORD_KEY_LENGTH = 64;
const USERNAME_RE = /^[a-z0-9_]{3,32}$/;
const FRIEND_CODE_RE = /^\d{15}$/;

type FriendListProfileRow = {
  friendCode: string;
  userName?: string | null;
  rating?: number | null;
  avatarUrl?: string | null;
  title?: string | null;
  titleColor?: string | null;
  ratingBgUrl?: string | null;
  courseRankUrl?: string | null;
  classRankUrl?: string | null;
  awakeningCount?: number | null;
  observedAt?: Date | string | null;
};

type ProfilePatch = Partial<Record<keyof UserNetProfile, string | number>>;

const FRIEND_LIST_PROFILE_FIELDS: Array<
  readonly [
    keyof Omit<FriendListProfileRow, 'observedAt'>,
    keyof UserNetProfile,
  ]
> = [
  ['avatarUrl', 'avatarUrl'],
  ['title', 'title'],
  ['titleColor', 'titleColor'],
  ['userName', 'username'],
  ['rating', 'rating'],
  ['ratingBgUrl', 'ratingBgUrl'],
  ['courseRankUrl', 'courseRankUrl'],
  ['classRankUrl', 'classRankUrl'],
  ['awakeningCount', 'awakeningCount'],
];

const EMPTY_USER_NET_PROFILE: UserNetProfile = {
  avatarUrl: null,
  title: null,
  titleColor: null,
  username: null,
  rating: null,
  ratingBgUrl: null,
  courseRankUrl: null,
  classRankUrl: null,
  awakeningCount: null,
};

function parseObservedAt(value: Date | string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function toPublicUser(row: UserRow): UserRecord {
  return {
    _id: row.id,
    id: row.id,
    friendCode: row.friendCode,
    username: row.username,
    passwordUpdatedAt: row.passwordUpdatedAt,
    divingFishImportToken: row.divingFishImportToken,
    lxnsImportToken: row.lxnsImportToken,
    profile: row.profile,
    lastActiveAt: row.lastActiveAt,
    cabinetUserId: row.cabinetUserId,
    autoUpdate: row.autoUpdate,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toUserWithPassword(row: UserRow): UserRecordWithPassword {
  return {
    ...toPublicUser(row),
    passwordHash: row.passwordHash,
  };
}

@Injectable()
export class UsersService {
  constructor(private readonly pg: PgService) {}

  async findByFriendCode(friendCode: string): Promise<UserRecord | null> {
    const [row] = await this.pg.db
      .select()
      .from(users)
      .where(eq(users.friendCode, friendCode))
      .limit(1);
    return row ? toPublicUser(row) : null;
  }

  async findByUsername(username: string): Promise<UserRecord | null> {
    const normalized = this.normalizeUsername(username);
    const [row] = await this.pg.db
      .select()
      .from(users)
      .where(eq(users.username, normalized))
      .limit(1);
    return row ? toPublicUser(row) : null;
  }

  async verifyPasswordCredentials(
    login: { friendCode?: string; username?: string },
    password: string,
  ): Promise<UserRecord | null> {
    let whereClause: SQL | null = null;
    if (login.friendCode) {
      const friendCode = login.friendCode.trim();
      whereClause = FRIEND_CODE_RE.test(friendCode)
        ? eq(users.friendCode, friendCode)
        : null;
    } else if (login.username) {
      try {
        whereClause = eq(
          users.username,
          this.normalizeUsername(login.username),
        );
      } catch {
        whereClause = null;
      }
    }
    if (!whereClause) {
      return null;
    }

    const [row] = await this.pg.db
      .select()
      .from(users)
      .where(whereClause)
      .limit(1);
    if (!row?.passwordHash) {
      return null;
    }

    const ok = await this.verifyPassword(password, row.passwordHash);
    if (!ok) {
      return null;
    }

    return toPublicUser(row);
  }

  /**
   * Look up a user by their bound cabinet (sdgb) userId. Used by the
   * QR-login flow's fast path: if the user has bound their cabinet id
   * before, we skip the addRival -> snapshot reverse-map dance and
   * sign a token immediately.
   */
  async findByCabinetUserId(cabinetUserId: number): Promise<UserRecord | null> {
    const [row] = await this.pg.db
      .select()
      .from(users)
      .where(eq(users.cabinetUserId, cabinetUserId))
      .limit(1);
    return row ? toPublicUser(row) : null;
  }

  /**
   * Hard-delete a user row. Caller (AccountDeletionService) is responsible
   * for fanning out to the join-on-friendCode tables owned by other
   * services (sync_states, user_scores, score_changes, jobs).
   */
  async deleteAccount(id: string): Promise<{
    deleted: boolean;
    friendCode: string;
  }> {
    if (!isEntityId(id)) {
      throw new NotFoundException('User not found');
    }
    const [deleted] = await this.pg.db
      .delete(users)
      .where(eq(users.id, id))
      .returning({ friendCode: users.friendCode });
    if (!deleted) {
      throw new NotFoundException('User not found');
    }
    return { deleted: true, friendCode: deleted.friendCode };
  }

  async getById(id: string): Promise<UserRecord> {
    if (!isEntityId(id)) {
      throw new NotFoundException('User not found');
    }

    const [row] = await this.pg.db
      .select()
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!row) {
      throw new NotFoundException('User not found');
    }
    return toPublicUser(row);
  }

  async getByIdWithPasswordHash(id: string): Promise<UserRecordWithPassword> {
    if (!isEntityId(id)) {
      throw new NotFoundException('User not found');
    }

    const [row] = await this.pg.db
      .select()
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!row) {
      throw new NotFoundException('User not found');
    }
    return toUserWithPassword(row);
  }

  async verifyAccountPassword(
    id: string,
    password: string,
  ): Promise<{
    hasPassword: boolean;
    valid: boolean;
    passwordUpdatedAt: Date | null;
  }> {
    if (!isEntityId(id)) {
      throw new NotFoundException('User not found');
    }
    const [row] = await this.pg.db
      .select({
        passwordHash: users.passwordHash,
        passwordUpdatedAt: users.passwordUpdatedAt,
      })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!row) {
      throw new NotFoundException('User not found');
    }
    const hasPassword = !!row.passwordHash;
    const valid = hasPassword
      ? await this.verifyPassword(password, row.passwordHash!)
      : false;
    return {
      hasPassword,
      valid,
      passwordUpdatedAt: row.passwordUpdatedAt ?? null,
    };
  }

  async create(input: {
    friendCode: string;
    username?: string | null;
    divingFishImportToken?: string | null;
    lxnsImportToken?: string | null;
    profile?: UserNetProfile | null;
    /** QR-login flow seeds this so subsequent logins hit the fast path. */
    cabinetUserId?: number | null;
  }): Promise<UserRecord> {
    const [created] = await this.pg.db
      .insert(users)
      .values({
        id: newEntityId(),
        friendCode: input.friendCode,
        username: input.username
          ? this.normalizeUsername(input.username)
          : null,
        divingFishImportToken: input.divingFishImportToken ?? null,
        lxnsImportToken: input.lxnsImportToken ?? null,
        profile: input.profile ?? null,
        cabinetUserId: input.cabinetUserId ?? null,
        lastActiveAt: new Date(),
      })
      .returning();
    return toPublicUser(created);
  }

  /**
   * Race-safe first-time user creation keyed on `users.friend_code`.
   * Uses `ON CONFLICT (friend_code) DO NOTHING` + re-select so concurrent
   * login requests never fail with `23505` (`users_friend_code_key`).
   */
  async findOrCreateByFriendCode(input: {
    friendCode: string;
    username?: string | null;
    divingFishImportToken?: string | null;
    lxnsImportToken?: string | null;
    profile?: UserNetProfile | null;
    cabinetUserId?: number | null;
  }): Promise<{ user: UserRecord; created: boolean }> {
    const [inserted] = await this.pg.db
      .insert(users)
      .values({
        id: newEntityId(),
        friendCode: input.friendCode,
        username: input.username
          ? this.normalizeUsername(input.username)
          : null,
        divingFishImportToken: input.divingFishImportToken ?? null,
        lxnsImportToken: input.lxnsImportToken ?? null,
        profile: input.profile ?? null,
        cabinetUserId: input.cabinetUserId ?? null,
        lastActiveAt: new Date(),
      })
      .onConflictDoNothing({ target: users.friendCode })
      .returning();
    if (inserted) {
      return { user: toPublicUser(inserted), created: true };
    }
    const existing = await this.findByFriendCode(input.friendCode);
    if (!existing) {
      throw new NotFoundException('User not found');
    }
    return { user: existing, created: false };
  }

  async update(
    id: string,
    input: {
      username?: string | null;
      divingFishImportToken?: string | null;
      lxnsImportToken?: string | null;
      profile?: UserNetProfile | null;
      cabinetUserId?: number | null;
      autoUpdate?: boolean;
    },
  ): Promise<UserRecord> {
    if (!isEntityId(id)) {
      throw new NotFoundException('User not found');
    }

    const updateDoc: Partial<typeof users.$inferInsert> = {};
    if ('username' in input) {
      updateDoc.username = input.username
        ? this.normalizeUsername(input.username)
        : null;
    }
    if ('divingFishImportToken' in input) {
      updateDoc.divingFishImportToken = input.divingFishImportToken ?? null;
    }
    if ('lxnsImportToken' in input) {
      updateDoc.lxnsImportToken = input.lxnsImportToken ?? null;
    }
    if ('profile' in input) {
      updateDoc.profile = input.profile ?? null;
    }
    if ('cabinetUserId' in input) {
      updateDoc.cabinetUserId = input.cabinetUserId ?? null;
    }
    if ('autoUpdate' in input) {
      updateDoc.autoUpdate = !!input.autoUpdate;
    }

    if (Object.keys(updateDoc).length === 0) {
      return this.getById(id);
    }

    let updated: UserRow | undefined;
    try {
      [updated] = await this.pg.db
        .update(users)
        .set(updateDoc)
        .where(eq(users.id, id))
        .returning();
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException('用户名已被使用');
      }
      throw error;
    }

    if (!updated) {
      throw new NotFoundException('User not found');
    }

    return toPublicUser(updated);
  }

  async bindCabinetUserIdIfUnbound(
    id: string,
    cabinetUserId: number,
  ): Promise<boolean> {
    if (!isEntityId(id)) {
      throw new NotFoundException('User not found');
    }
    const [updated] = await this.pg.db
      .update(users)
      .set({ cabinetUserId })
      .where(and(eq(users.id, id), isNull(users.cabinetUserId)))
      .returning({ id: users.id });
    if (updated) {
      return true;
    }
    const [current] = await this.pg.db
      .select({ cabinetUserId: users.cabinetUserId })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!current) {
      throw new NotFoundException('User not found');
    }
    return current.cabinetUserId === cabinetUserId;
  }

  async clearProberImportToken(
    friendCode: string,
    provider: 'divingFish' | 'lxns',
    expectedToken?: string | null,
  ): Promise<boolean> {
    const column =
      provider === 'divingFish'
        ? users.divingFishImportToken
        : users.lxnsImportToken;
    const patch =
      provider === 'divingFish'
        ? { divingFishImportToken: null }
        : { lxnsImportToken: null };
    const whereClause =
      expectedToken === undefined
        ? eq(users.friendCode, friendCode)
        : and(
            eq(users.friendCode, friendCode),
            expectedToken === null ? isNull(column) : eq(column, expectedToken),
          );
    const updated = await this.pg.db
      .update(users)
      .set(patch)
      .where(whereClause)
      .returning({ id: users.id });
    return updated.length > 0;
  }

  /**
   * Materialize the B50 derived from a committed score snapshot into profile.
   * The score version fence prevents concurrent commits from publishing an
   * older rating after a newer commit has already completed its user update.
   */
  async updateProfileRatingFromScores(input: {
    friendCode: string;
    rating: number;
    scoreVersion: number;
  }): Promise<boolean> {
    const rows = await this.pg.query<{ friend_code: string }>(
      `UPDATE users
       SET profile = $2::jsonb
         || COALESCE(
              CASE WHEN jsonb_typeof(profile) = 'object' THEN profile ELSE '{}'::jsonb END,
              '{}'::jsonb
            )
         || jsonb_build_object('rating', $3::double precision),
           profile_rating_score_version = $4,
           updated_at = now()
       WHERE friend_code = $1
         AND (profile_rating_score_version IS NULL OR profile_rating_score_version <= $4)
       RETURNING friend_code`,
      [
        input.friendCode,
        JSON.stringify(EMPTY_USER_NET_PROFILE),
        input.rating,
        input.scoreVersion,
      ],
    );
    return rows.length > 0;
  }

  async setAccountPassword(
    id: string,
    input: {
      username?: string;
      currentPassword?: string;
      newPassword?: string;
    },
  ): Promise<UserRecordWithPassword> {
    if (!isEntityId(id)) {
      throw new NotFoundException('User not found');
    }
    if (input.username === undefined && input.newPassword === undefined) {
      throw new BadRequestException('username or newPassword is required');
    }

    const [user] = await this.pg.db
      .select()
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!user) {
      throw new NotFoundException('User not found');
    }

    const updateDoc: Partial<typeof users.$inferInsert> = {};
    const normalizedUsername =
      input.username !== undefined
        ? this.normalizeUsername(input.username)
        : undefined;
    const usernameChanged =
      normalizedUsername !== undefined &&
      normalizedUsername !== (user.username ?? null);
    const passwordChanged = input.newPassword !== undefined;
    const hasPassword = !!user.passwordHash;

    if (!hasPassword && !passwordChanged) {
      throw new BadRequestException('请先设置密码');
    }

    await this.verifyCurrentPasswordIfNeeded({
      hasPassword,
      changed: usernameChanged || passwordChanged,
      currentPassword: input.currentPassword,
      storedHash: user.passwordHash,
    });

    if (usernameChanged && normalizedUsername) {
      await this.ensureUsernameAvailable(normalizedUsername, user.id);
      updateDoc.username = normalizedUsername;
    }

    if (passwordChanged) {
      updateDoc.passwordHash = await this.hashPassword(input.newPassword!);
      updateDoc.passwordUpdatedAt = new Date();
    }

    if (Object.keys(updateDoc).length === 0) {
      return toUserWithPassword(user);
    }

    let updated: UserRow | undefined;
    try {
      [updated] = await this.pg.db
        .update(users)
        .set(updateDoc)
        .where(eq(users.id, id))
        .returning();
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException('用户名已被使用');
      }
      throw error;
    }
    if (!updated) {
      throw new NotFoundException('User not found');
    }
    return toUserWithPassword(updated);
  }

  private async verifyCurrentPasswordIfNeeded(input: {
    hasPassword: boolean;
    changed: boolean;
    currentPassword?: string;
    storedHash?: string | null;
  }): Promise<void> {
    if (!input.hasPassword || !input.changed) {
      return;
    }
    if (!input.currentPassword) {
      throw new BadRequestException('请输入当前密码');
    }
    const currentPasswordOk = await this.verifyPassword(
      input.currentPassword,
      input.storedHash!,
    );
    if (!currentPasswordOk) {
      throw new BadRequestException('当前密码不正确');
    }
  }

  private async ensureUsernameAvailable(
    normalizedUsername: string,
    currentUserId: string,
  ): Promise<void> {
    const [existing] = await this.pg.db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          ne(users.id, currentUserId),
          eq(users.username, normalizedUsername),
        ),
      )
      .limit(1);
    if (existing) {
      throw new ConflictException('用户名已被使用');
    }
  }

  private normalizeUsername(username: string): string {
    const normalized = username.trim().toLowerCase();
    if (!USERNAME_RE.test(normalized)) {
      throw new BadRequestException(
        '用户名只能包含 3-32 位英文字母、数字或下划线',
      );
    }
    if (FRIEND_CODE_RE.test(normalized)) {
      throw new BadRequestException('用户名不能是 15 位纯数字好友码');
    }
    return normalized;
  }

  private async hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16).toString('hex');
    const derived = (await scryptAsync(
      password,
      salt,
      PASSWORD_KEY_LENGTH,
    )) as Buffer;
    return `${PASSWORD_HASH_VERSION}:${salt}:${derived.toString('hex')}`;
  }

  private async verifyPassword(
    password: string,
    storedHash: string,
  ): Promise<boolean> {
    const [version, salt, expectedHex] = storedHash.split(':');
    if (
      version !== PASSWORD_HASH_VERSION ||
      !salt ||
      !expectedHex ||
      expectedHex.length !== PASSWORD_KEY_LENGTH * 2
    ) {
      return false;
    }

    const expected = Buffer.from(expectedHex, 'hex');
    if (expected.length !== PASSWORD_KEY_LENGTH) {
      return false;
    }
    const actual = (await scryptAsync(
      password,
      salt,
      expected.length,
    )) as Buffer;
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  /**
   * Bulk-patch user.profile from worker-scraped friend list rows.
   *
   * Workers report bot friend snapshots on every status tick; each
   * row already carries the rich profile fields (avatar, title,
   * rating, awakening, etc) which we'd otherwise have to fetch via
   * a separate getUserProfile RPC. This is especially useful for
   * users who registered via QR login and never went through the
   * friend-search profile fetch — they'd otherwise show no profile
   * info on the website until their first manual sync.
   *
   * Behavior:
   *   - Only updates users that actually exist in our DB (other
   *     bot friends are ignored).
   *   - Only writes profile fields that are non-null in the input
   *     (preserves existing data when scrape returns null for a
   *     particular field).
   *   - Skips rows where all profile fields are null (nothing to write).
   *   - Uses a single parameterized UPDATE ... FROM unnest(...) round-trip
   *     and skips writing rows whose JSONB profile would not change.
   */
  async patchProfilesFromFriendList(
    rows: ReadonlyArray<FriendListProfileRow>,
  ): Promise<{ matched: number; modified: number }> {
    if (!rows.length) {
      return { matched: 0, modified: 0 };
    }

    const fallbackNow = new Date();
    const entryByFriendCode = new Map<
      string,
      { patch: ProfilePatch; observedAt: Date; hasExplicitTs: boolean }
    >();
    for (const r of rows) {
      const patch = this.buildFriendListProfilePatch(r);
      if (Object.keys(patch).length === 0) {
        continue;
      }
      const parsedTs = parseObservedAt(r.observedAt);
      const hasExplicitTs = parsedTs !== null;
      const observedAt = parsedTs ?? fallbackNow;
      const prev = entryByFriendCode.get(r.friendCode);
      if (!prev) {
        entryByFriendCode.set(r.friendCode, {
          patch,
          observedAt,
          hasExplicitTs,
        });
        continue;
      }
      const incomingIsNewer =
        (hasExplicitTs && !prev.hasExplicitTs) ||
        (hasExplicitTs === prev.hasExplicitTs &&
          observedAt.getTime() > prev.observedAt.getTime());
      const sameTimestamp =
        hasExplicitTs === prev.hasExplicitTs &&
        observedAt.getTime() === prev.observedAt.getTime();
      if (incomingIsNewer) {
        entryByFriendCode.set(r.friendCode, {
          patch,
          observedAt,
          hasExplicitTs,
        });
      } else if (sameTimestamp) {
        entryByFriendCode.set(r.friendCode, {
          patch: { ...prev.patch, ...patch },
          observedAt,
          hasExplicitTs,
        });
      }
    }
    if (entryByFriendCode.size === 0) {
      return { matched: 0, modified: 0 };
    }

    const friendCodes = [...entryByFriendCode.keys()].sort((a, b) =>
      a.localeCompare(b),
    );
    const patches = friendCodes.map((fc) =>
      JSON.stringify(entryByFriendCode.get(fc)!.patch),
    );
    const observedAts = friendCodes.map((fc) =>
      entryByFriendCode.get(fc)!.observedAt.toISOString(),
    );
    const updated = await this.pg.query<{ friend_code: string }>(
      `UPDATE users AS u
       SET profile = COALESCE(
             CASE WHEN jsonb_typeof(u.profile) = 'object' THEN u.profile ELSE '{}'::jsonb END,
             '{}'::jsonb
           ) || v.patch,
           friend_profile_updated_at = GREATEST(u.friend_profile_updated_at, v.observed_at),
           updated_at = now()
       FROM unnest($1::text[], $2::jsonb[], $3::timestamptz[]) AS v(friend_code, patch, observed_at)
       WHERE u.friend_code = v.friend_code
         AND (
           u.friend_profile_updated_at IS NULL
           OR v.observed_at >= u.friend_profile_updated_at
         )
         AND (
           u.friend_profile_updated_at IS NULL
           OR v.observed_at > u.friend_profile_updated_at
           OR u.profile IS NULL
           OR jsonb_typeof(u.profile) <> 'object'
           OR (u.profile || v.patch) IS DISTINCT FROM u.profile
         )
       RETURNING u.friend_code`,
      [friendCodes, patches, observedAts],
    );
    return {
      matched: updated.length,
      modified: updated.length,
    };
  }

  private buildFriendListProfilePatch(row: FriendListProfileRow): ProfilePatch {
    const patch: ProfilePatch = {};
    for (const [sourceKey, profileKey] of FRIEND_LIST_PROFILE_FIELDS) {
      const value = row[sourceKey];
      if (value !== null && value !== undefined) {
        patch[profileKey] = value;
      }
    }
    return patch;
  }

  /**
   * 更新用户最后活跃时间
   */
  async updateLastActiveAt(userId: string): Promise<void> {
    if (!isEntityId(userId)) {
      return;
    }
    await this.pg.db
      .update(users)
      .set({ lastActiveAt: new Date() })
      .where(eq(users.id, userId));
  }

  /**
   * 批量查询用户活跃度
   */
  async getActivityByFriendCodes(friendCodes: string[]): Promise<
    {
      friendCode: string;
      lastActiveAt: Date | null;
      cabinetUserId: number | null;
    }[]
  > {
    if (!friendCodes.length) {
      return [];
    }
    const rows = await this.pg.db
      .select({
        friendCode: users.friendCode,
        lastActiveAt: users.lastActiveAt,
        cabinetUserId: users.cabinetUserId,
      })
      .from(users)
      .where(inArray(users.friendCode, friendCodes));
    return rows.map((u) => ({
      friendCode: u.friendCode,
      lastActiveAt: u.lastActiveAt ?? null,
      cabinetUserId: u.cabinetUserId ?? null,
    }));
  }

  /**
   * 获取所有开启了"自动更新"且已绑定 cabinetUserId 的用户。
   * 由 auto-update scheduler 每隔 AUTO_UPDATE_CRON 扫描调用。
   */
  async getAutoUpdateUsers(): Promise<
    Array<{ friendCode: string; cabinetUserId: number }>
  > {
    const rows = await this.pg.db
      .select({
        friendCode: users.friendCode,
        cabinetUserId: users.cabinetUserId,
      })
      .from(users)
      .where(and(eq(users.autoUpdate, true), isNotNull(users.cabinetUserId)));
    return rows.filter(
      (r): r is { friendCode: string; cabinetUserId: number } =>
        r.cabinetUserId !== null,
    );
  }

  async countAutoUpdateUsers(): Promise<number> {
    const [row] = await this.pg.db
      .select({ count: count() })
      .from(users)
      .where(and(eq(users.autoUpdate, true), isNotNull(users.cabinetUserId)));
    return Number(row?.count ?? 0);
  }

  async listUsersWithProberTokens(input: {
    afterId?: string | null;
    limit: number;
  }): Promise<
    Array<{
      id: string;
      _id: string;
      friendCode: string;
      divingFishImportToken: string | null;
      lxnsImportToken: string | null;
    }>
  > {
    const tokenFilter = or(
      and(
        isNotNull(users.divingFishImportToken),
        ne(users.divingFishImportToken, ''),
      ),
      and(isNotNull(users.lxnsImportToken), ne(users.lxnsImportToken, '')),
    );
    const whereClause = input.afterId
      ? and(gt(users.id, String(input.afterId)), tokenFilter)
      : tokenFilter;

    const rows = await this.pg.db
      .select({
        id: users.id,
        friendCode: users.friendCode,
        divingFishImportToken: users.divingFishImportToken,
        lxnsImportToken: users.lxnsImportToken,
      })
      .from(users)
      .where(whereClause)
      .orderBy(asc(users.id))
      .limit(Math.max(1, Math.min(1000, input.limit)));

    return rows.map((row) => ({
      ...row,
      _id: row.id,
    }));
  }
}
