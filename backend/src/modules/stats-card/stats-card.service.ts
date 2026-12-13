import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  StatsCardState,
  StatsCardTheme,
  StatsCardDisplayPatch,
  StatsCardDisplay,
} from '@maimai-score-hub/shared';
import {
  DEFAULT_STATS_CARD_DISPLAY,
  StatsCardDisplaySchema,
} from '@maimai-score-hub/shared';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';

import { isEntityId, newEntityId } from '../../common/pg/ids';
import { isPgUniqueViolation, PgService } from '../../common/pg/pg.service';
import {
  statsCardArtifacts,
  statsCardShares,
  users,
  type StatsCardShareRow,
} from '../../common/pg/schema';
import { ByteLru } from './byte-lru';
import { StatsCardAssets } from './stats-card.assets';
import type { CardAssets } from './stats-card.assets';
import {
  publicStatsProfile,
  statsHash,
  visibleStatsProfile,
} from './stats-card.profile';
import type { PublicStatsProfile } from './stats-card.profile';
import { StatsCardRenderer } from './stats-card.renderer';

const compress = promisify(gzip);
type Share = StatsCardShareRow;
export type StatsCardImage = { gzip: Buffer; etag: string };

@Injectable()
export class StatsCardService {
  private readonly cache = new ByteLru<StatsCardImage>(32 * 1024 * 1024, 1024);
  private readonly pending = new Map<string, Promise<StatsCardImage>>();

  constructor(
    private readonly pg: PgService,
    private readonly assets: StatsCardAssets,
    private readonly renderer: StatsCardRenderer,
  ) {}

  async state(userId: string): Promise<StatsCardState> {
    await this.profile(userId);
    const [share] = await this.pg.db
      .select()
      .from(statsCardShares)
      .where(eq(statsCardShares.userId, userId))
      .limit(1);
    return stateOf(share ?? null);
  }

  async enable(userId: string): Promise<StatsCardState> {
    await this.profile(userId);
    await this.ensureShare(userId);
    const [changed] = await this.pg.db
      .update(statsCardShares)
      .set({
        enabled: true,
        code: randomBytes(24).toString('base64url'),
        generation: sql`${statsCardShares.generation} + 1`,
      })
      .where(
        and(
          eq(statsCardShares.userId, userId),
          eq(statsCardShares.enabled, false),
        ),
      )
      .returning();
    let share: Share | null = changed ?? null;
    if (!share) {
      const [existing] = await this.pg.db
        .select()
        .from(statsCardShares)
        .where(eq(statsCardShares.userId, userId))
        .limit(1);
      share = existing ?? null;
    }
    await this.checkAccountAfterMutation(userId);
    return stateOf(share);
  }

  async updateDisplay(
    userId: string,
    patch: StatsCardDisplayPatch,
  ): Promise<StatsCardState> {
    await this.profile(userId);
    await this.ensureShare(userId);
    const patchJson = JSON.stringify(patch);
    const [share] = await this.pg.db
      .update(statsCardShares)
      .set({
        display: sql`COALESCE(${statsCardShares.display}, '{}'::jsonb) || ${patchJson}::jsonb`,
        generation: sql`${statsCardShares.generation} + 1`,
      })
      .where(eq(statsCardShares.userId, userId))
      .returning();
    if (!share) {
      throw unavailable();
    }
    await this.invalidate(share);
    this.cache.deletePrefix('preview:' + userId + ':');
    await this.checkAccountAfterMutation(userId);
    return stateOf(share);
  }

  private async ensureShare(userId: string): Promise<void> {
    await this.pg.db
      .insert(statsCardShares)
      .values({
        id: newEntityId(),
        userId,
        code: null,
        enabled: false,
        generation: 0,
        display: { ...DEFAULT_STATS_CARD_DISPLAY },
      })
      .onConflictDoNothing({ target: statsCardShares.userId });
  }

  async rotate(userId: string): Promise<StatsCardState> {
    await this.profile(userId);
    const [share] = await this.pg.db
      .update(statsCardShares)
      .set({
        code: randomBytes(24).toString('base64url'),
        generation: sql`${statsCardShares.generation} + 1`,
      })
      .where(
        and(
          eq(statsCardShares.userId, userId),
          eq(statsCardShares.enabled, true),
        ),
      )
      .returning();
    if (!share) {
      throw new NotFoundException('请先生成分享链接');
    }
    await this.invalidate(share);
    await this.checkAccountAfterMutation(userId);
    return stateOf(share);
  }

  async disable(userId: string): Promise<StatsCardState> {
    await this.profile(userId);
    const [share] = await this.pg.db
      .update(statsCardShares)
      .set({
        enabled: false,
        code: null,
        generation: sql`${statsCardShares.generation} + 1`,
      })
      .where(
        and(
          eq(statsCardShares.userId, userId),
          eq(statsCardShares.enabled, true),
        ),
      )
      .returning();
    if (share) {
      await this.invalidate(share);
      return stateOf(share);
    }
    const [existing] = await this.pg.db
      .select()
      .from(statsCardShares)
      .where(eq(statsCardShares.userId, userId))
      .limit(1);
    return stateOf(existing ?? null);
  }

  evictCachedArtifacts(userId: string, shareId?: string | null): void {
    if (shareId) {
      this.cache.deletePrefix(shareId + ':');
    }
    this.cache.deletePrefix('preview:' + userId + ':');
  }

  /** The caller first deletes the user. Subsequent public reads then fail closed. */
  async deleteForUser(userId: string): Promise<void> {
    const [share] = await this.pg.db
      .select({ id: statsCardShares.id })
      .from(statsCardShares)
      .where(eq(statsCardShares.userId, userId))
      .limit(1);
    this.evictCachedArtifacts(userId, share?.id);
    await Promise.all([
      this.pg.db
        .delete(statsCardShares)
        .where(eq(statsCardShares.userId, userId)),
      this.pg.db
        .delete(statsCardArtifacts)
        .where(eq(statsCardArtifacts.userId, userId)),
    ]);
  }

  async preview(
    userId: string,
    theme: StatsCardTheme,
  ): Promise<StatsCardImage> {
    const [share] = await this.pg.db
      .select()
      .from(statsCardShares)
      .where(eq(statsCardShares.userId, userId))
      .limit(1);
    const profile = visibleStatsProfile(
      await this.profile(userId),
      displayOf(share ?? null),
    );
    const assets = await this.assets.prepare(profile);
    const hash = this.contentHash(profile, assets, theme);
    const key = 'preview:' + userId + ':' + hash;
    const image =
      this.cache.get(key) ??
      (await this.renderOnce(key, async () => {
        const result = await this.render(profile, assets, theme);
        this.cache.set(key, result, result.gzip.length);
        return result;
      }));
    const [current] = await this.pg.db
      .select()
      .from(statsCardShares)
      .where(eq(statsCardShares.userId, userId))
      .limit(1);
    const currentProfile = visibleStatsProfile(
      await this.profile(userId),
      displayOf(current ?? null),
    );
    if (
      (current?.generation ?? 0) !== (share?.generation ?? 0) ||
      statsHash(currentProfile) !== statsHash(profile)
    ) {
      throw new ServiceUnavailableException('资料或展示设置已更新，请重试');
    }
    return image;
  }

  async publicImage(
    code: string,
    theme: StatsCardTheme,
  ): Promise<StatsCardImage> {
    // Never consult the byte cache before checking the current authoritative share.
    const [share] = await this.pg.db
      .select()
      .from(statsCardShares)
      .where(
        and(eq(statsCardShares.code, code), eq(statsCardShares.enabled, true)),
      )
      .limit(1);
    if (!share) {
      throw unavailable();
    }
    const profile = visibleStatsProfile(
      await this.profile(share.userId),
      displayOf(share),
    );
    const assets = await this.assets.prepare(profile);
    const contentHash = this.contentHash(profile, assets, theme);
    const key = share.id + ':' + share.generation + ':' + contentHash;
    let image = this.cache.get(key);
    if (!image) {
      image = await this.renderOnce(key, () =>
        this.loadOrRender(share, profile, assets, theme, contentHash),
      );
      this.cache.set(key, image, image.gzip.length);
    }
    // Also applies to cached images and conditional/HEAD requests.
    await this.assertCurrent(share, profile);
    return image;
  }

  private async loadOrRender(
    share: Share,
    profile: PublicStatsProfile,
    assets: CardAssets,
    theme: StatsCardTheme,
    contentHash: string,
  ): Promise<StatsCardImage> {
    const shareId = share.id;
    const [previous] = await this.pg.db
      .select()
      .from(statsCardArtifacts)
      .where(
        and(
          eq(statsCardArtifacts.shareId, shareId),
          eq(statsCardArtifacts.theme, theme),
        ),
      )
      .limit(1);
    if (
      previous?.generation === share.generation &&
      previous.contentHash === contentHash &&
      previous.rendererVersion === this.renderer.version
    ) {
      return { gzip: Buffer.from(previous.svgGzip), etag: previous.etag };
    }
    const image = await this.render(profile, assets, theme);
    await this.assertCurrent(share, profile);
    const revision = randomUUID();
    const data = {
      shareId,
      userId: share.userId,
      theme,
      generation: share.generation,
      contentHash,
      rendererVersion: this.renderer.version,
      revision,
      svgGzip: image.gzip,
      etag: image.etag,
      generatedAt: new Date(),
    };
    if (previous) {
      await this.pg.db
        .update(statsCardArtifacts)
        .set(data)
        .where(
          and(
            eq(statsCardArtifacts.id, previous.id),
            eq(statsCardArtifacts.revision, previous.revision),
          ),
        )
        .returning({ id: statsCardArtifacts.id });
    } else {
      try {
        await this.pg.db.insert(statsCardArtifacts).values({
          id: newEntityId(),
          ...data,
        });
      } catch (error) {
        if (!isPgUniqueViolation(error)) {
          throw error;
        }
      }
    }
    try {
      await this.assertCurrent(share, profile);
    } catch (error) {
      // Clean only this render, never a newer concurrent writer's artifact.
      await this.pg.db
        .delete(statsCardArtifacts)
        .where(
          and(
            eq(statsCardArtifacts.shareId, shareId),
            eq(statsCardArtifacts.theme, theme),
            eq(statsCardArtifacts.revision, revision),
          ),
        );
      throw error;
    }
    return image;
  }

  private async render(
    profile: PublicStatsProfile,
    assets: CardAssets,
    theme: StatsCardTheme,
  ) {
    const svg = this.renderer.render(profile, assets, theme);
    return {
      gzip: await compress(svg, { level: 6 }),
      etag: 'W/"' + createHash('sha256').update(svg).digest('hex') + '"',
    };
  }

  private async renderOnce(
    key: string,
    work: () => Promise<StatsCardImage>,
  ): Promise<StatsCardImage> {
    const pending = this.pending.get(key);
    if (pending) {
      return pending;
    }
    if (this.pending.size >= 4) {
      throw new ServiceUnavailableException('卡片生成繁忙，请稍后重试');
    }
    const promise = work().finally(() => {
      this.pending.delete(key);
    });
    this.pending.set(key, promise);
    return promise;
  }

  private contentHash(
    profile: PublicStatsProfile,
    assets: CardAssets,
    theme: StatsCardTheme,
  ) {
    return statsHash([this.renderer.version, profile, assets.signature, theme]);
  }

  private async profile(userId: string): Promise<PublicStatsProfile> {
    if (!isEntityId(userId)) {
      throw unavailable();
    }
    const [user] = await this.pg.db
      .select({ profile: users.profile })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) {
      throw unavailable();
    }
    return publicStatsProfile(user.profile);
  }

  private async assertCurrent(share: Share, profile: PublicStatsProfile) {
    const [existingShares, currentProfile] = await Promise.all([
      this.pg.db
        .select({ id: statsCardShares.id })
        .from(statsCardShares)
        .where(
          and(
            eq(statsCardShares.id, share.id),
            share.code === null
              ? isNull(statsCardShares.code)
              : eq(statsCardShares.code, share.code),
            eq(statsCardShares.generation, share.generation),
            eq(statsCardShares.enabled, true),
          ),
        )
        .limit(1),
      this.profile(share.userId),
    ]);
    if (existingShares.length === 0) {
      throw unavailable();
    }
    if (
      statsHash(visibleStatsProfile(currentProfile, displayOf(share))) !==
      statsHash(profile)
    ) {
      throw new ServiceUnavailableException('资料已更新，请重试');
    }
  }

  private async checkAccountAfterMutation(userId: string) {
    try {
      await this.profile(userId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        await this.deleteForUser(userId);
      }
      throw error;
    }
  }

  private async invalidate(share: Share) {
    this.cache.deletePrefix(share.id + ':');
    await this.pg.db
      .delete(statsCardArtifacts)
      .where(
        and(
          eq(statsCardArtifacts.shareId, share.id),
          lt(statsCardArtifacts.generation, share.generation),
        ),
      );
  }
}

function stateOf(share: Share | null): StatsCardState {
  return {
    enabled: share?.enabled ?? false,
    code: share?.enabled ? share.code : null,
    updatedAt: share?.updatedAt?.toISOString() ?? null,
    display: displayOf(share),
  };
}
function displayOf(share: Share | null): StatsCardDisplay {
  // Pre-feature rows have no display object; preserve their original appearance.
  return StatsCardDisplaySchema.parse(
    Object.fromEntries(
      Object.entries(DEFAULT_STATS_CARD_DISPLAY).map(([key, value]) => [
        key,
        share?.display?.[key as keyof StatsCardDisplay] ?? value,
      ]),
    ),
  );
}
function unavailable() {
  return new NotFoundException('分享卡片不存在或已关闭');
}
