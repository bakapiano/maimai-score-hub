import {
  buildKeyboard,
  cmdEnter,
  commandButton,
} from '../platform/ui.js';
import type { MessageContext } from '../platform/types.js';
import {
  computePushRecommendations,
  computeScoreLine,
  getRankTitle,
  parseAchievement,
} from '../scorehub/calculator.js';
import { DIFF_LABELS, parseDifficultyChar } from '../scorehub/catalog.js';
import type { UserScoreEntry } from '../scorehub/types.js';
import { sendUnboundGuideCard } from './bind.js';
import type { BotRuntimeDeps } from './context.js';

function formatChartLine(
  chart: { detailLevel?: number | null; level?: string | null; charter?: string | null },
  idx: number,
  my: UserScoreEntry | undefined,
): string {
  const label = DIFF_LABELS[idx] ?? `Lv${idx}`;
  const ds =
    chart.detailLevel !== undefined && chart.detailLevel !== null
      ? Number(chart.detailLevel).toFixed(1)
      : (chart.level ?? '?');
  const charter =
    chart.charter && chart.charter !== '-' ? ` · 谱师 ${chart.charter}` : '';
  if (!my) {
    return `- **${label}** \`${ds}\`${charter}`;
  }
  const achv = parseAchievement(my.score);
  const rank = achv !== null ? getRankTitle(achv) : '';
  const flags = [my.fc?.toUpperCase(), my.fs?.toUpperCase()]
    .filter(Boolean)
    .join(' ');
  const achvText =
    achv !== null ? `${achv.toFixed(4)}%` : String(my.score ?? '-');
  return `- **${label}** \`${ds}\`${charter} → **${achvText}** ${rank}${flags ? ` (${flags})` : ''}${my.rating ? ` · Rt ${my.rating}` : ''}`;
}

function buildSongButtonRows(
  topId: string,
  chartCount: number,
  hits: Array<{ id: string; title: string }>,
) {
  const btnRows = [];
  const lineBtns = [];
  if (chartCount >= 4) {
    lineBtns.push(
      commandButton('ln_mas_1005', '🎯 MAS 100.5%', `/line 紫${topId} 100.5`, {
        style: 1,
      }),
      commandButton('ln_mas_1000', '🎯 MAS 100.0%', `/line 紫${topId} 100.0`, {
        style: 0,
      }),
    );
  }
  if (chartCount >= 5) {
    lineBtns.push(
      commandButton(
        'ln_rem_1005',
        '🎯 Re:MAS 100.5%',
        `/line 白${topId} 100.5`,
        { style: 1 },
      ),
    );
  }
  if (lineBtns.length > 0) {
    btnRows.push(lineBtns);
  }
  if (hits.length > 1) {
    btnRows.push(
      hits.slice(1, 5).map((m) =>
        commandButton(
          `cand_${m.id}`,
          `${m.id} ${m.title.slice(0, 8)}`,
          `/song ${m.id}`,
          { style: 0 },
        ),
      ),
    );
  }
  return btnRows;
}

export async function handleSongCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  const query = arg.trim();
  if (!query) {
    await deps.qq.replyText(
      ctx,
      '用法：`/song <歌名/别名/ID>`，例如 `/song 潘多拉` 或 `/song 11820`',
    );
    return;
  }

  await deps.catalog.ensureLoaded();
  const hits = deps.catalog.search(query, 5);
  if (hits.length === 0) {
    await deps.qq.replyMarkdown(
      ctx,
      `### 🔎 查无结果\n未找到和 **${query}** 匹配的曲目。`,
    );
    return;
  }

  const top = hits[0];
  const aliases = deps.catalog.getAliases(top.id);
  const typeTag = top.type?.toLowerCase() === 'dx' ? 'DX' : '标准';
  const charts = top.charts ?? [];

  const scoreMap = new Map<number, UserScoreEntry>();
  const session = await deps.scoreHub
    .tryGetSession(ctx.userOpenId)
    .catch(() => null);
  if (session) {
    const latest = await deps.scoreHub
      .getLatestSync(ctx.userOpenId)
      .catch(() => null);
    for (const s of latest?.scores ?? []) {
      if (String(s.musicId) === String(top.id)) {
        scoreMap.set(s.chartIndex, s);
      }
    }
  }

  const coverUrl = deps.scoreHub.coverUrl(top.id, 'thumb');
  const lines = [
    `### 🎵 [${top.id}] ${top.title} (${typeTag})`,
    `![cover #180px #180px](${coverUrl})`,
    `> 曲师：${top.artist ?? '-'} · BPM：**${top.bpm ?? '-'}**`,
    `> 分类：${top.category ?? '-'} · 版本：${top.version ?? '-'}`,
    '',
    ...charts.map((c, idx) => formatChartLine(c, idx, scoreMap.get(idx))),
  ];
  if (aliases.length > 0) {
    lines.push('', `**常用别名**：${aliases.slice(0, 8).join('、')}`);
  }

  const btnRows = buildSongButtonRows(top.id, charts.length, hits);
  await deps.qq.replyMarkdown(
    ctx,
    lines.join('\n'),
    btnRows.length > 0 ? buildKeyboard(btnRows) : undefined,
  );
}

export async function handleScoreLineCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  const m = arg
    .trim()
    .match(/^(?:([绿黄红紫白])\s*|(bas|adv|exp|mas|rem)\s+)?(.+?)(?:\s+(\d+(?:\.\d+)?))?$/i);
  if (!m) {
    await deps.qq.replyText(
      ctx,
      '用法：`/line <难度><曲目> [目标达成率]`，例如 `/line 紫11820 100.5` 或 `/line 白潘 100`',
    );
    return;
  }

  const diffToken = m[1] ?? m[2];
  const diffIndex = diffToken ? (parseDifficultyChar(diffToken) ?? 3) : 3;
  const query = m[3].trim();
  const targetRate = m[4] ? Math.min(101, Math.max(50, Number(m[4]))) : 100.5;

  await deps.catalog.ensureLoaded();
  const hits = deps.catalog.search(query, 1);
  if (hits.length === 0) {
    await deps.qq.replyText(ctx, `未找到和「${query}」匹配的曲目。`);
    return;
  }

  const song = hits[0];
  const chart = song.charts?.[diffIndex];
  const res = computeScoreLine(chart, targetRate);
  if (!res) {
    await deps.qq.replyText(
      ctx,
      `[${song.id}] ${song.title} 的 ${DIFF_LABELS[diffIndex]} 难度暂无完整物量数据。`,
    );
    return;
  }

  const n = res.notes;
  const md = [
    `### 🎯 分数线 · [${song.id}] ${song.title} [${DIFF_LABELS[diffIndex]}]`,
    `> 目标达成率：**${res.targetRate.toFixed(4)}%** · 可扣分容错：**${res.allowedLossPercent.toFixed(4)}%**`,
    '',
    `- **物量**：Tap ${n.tap} / Hold ${n.hold} / Slide ${n.slide}${n.touch > 0 ? ` / Touch ${n.touch}` : ''} / Break ${n.breakCount}`,
    `- **Tap 扣分**：Great \`-${res.tapGreatLoss.toFixed(4)}%\` · Good \`-${res.tapGoodLoss.toFixed(4)}%\` · Miss \`-${res.tapMissLoss.toFixed(4)}%\``,
    `- **Hold / Slide Great**：\`-${res.holdGreatLoss.toFixed(4)}%\` / \`-${res.slideGreatLoss.toFixed(4)}%\``,
    `- **Break 扣分**：50落 \`-${res.break50Loss.toFixed(4)}%\` · 100落 \`-${res.break100Loss.toFixed(4)}%\` · Great \`-${res.breakGreatHighLoss.toFixed(4)}%\``,
    `- **总容错折合**：最多 **${res.maxTapGreatEquivalent.toFixed(1)}** 个 Tap Great`,
  ].join('\n');
  await deps.qq.replyMarkdown(ctx, md);
}

export async function handleConstantSearchCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  const nums = arg
    .trim()
    .split(/[\s~-]+/)
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  if (nums.length === 0) {
    await deps.qq.replyText(ctx, '用法：`/ds <定数>` 或 `/ds <下限> <上限>`，例如 `/ds 14.4`');
    return;
  }
  const minDs = nums[0];
  const maxDs = nums[1] ?? nums[0];

  await deps.catalog.ensureLoaded();
  const matches = deps.catalog.findByConstantRange(minDs, maxDs);
  if (matches.length === 0) {
    await deps.qq.replyText(ctx, `未找到定数在 ${minDs}~${maxDs} 的谱面。`);
    return;
  }
  const top = matches.slice(0, 20);
  const lines = [
    `### 🎼 定数查询 ${minDs.toFixed(1)}${maxDs !== minDs ? ` ~ ${maxDs.toFixed(1)}` : ''}（共 ${matches.length} 张）`,
    ...top.map(
      (m) =>
        `- \`${m.detailLevel.toFixed(1)}\` [${m.music.id}] ${m.music.title} (${DIFF_LABELS[m.chartIndex]})`,
    ),
  ];
  if (matches.length > top.length) {
    lines.push('', `> 仅展示前 ${top.length} 条，可缩小区间筛选。`);
  }
  await deps.qq.replyMarkdown(ctx, lines.join('\n'));
}

export async function handleRandomCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  await deps.catalog.ensureLoaded();
  const pick = deps.catalog.randomSong(arg);
  if (!pick) {
    await deps.qq.replyText(ctx, `未找到符合条件「${arg}」的曲目。`);
    return;
  }
  await handleSongCommand(deps, ctx, pick.music.id);
}

export async function handlePushCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
): Promise<void> {
  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  if (!session) {
    await sendUnboundGuideCard(deps, ctx);
    return;
  }
  await deps.catalog.ensureLoaded();
  const latest = await deps.scoreHub.getLatestSync(ctx.userOpenId);
  const scores = latest.scores ?? [];
  if (scores.length === 0) {
    await deps.qq.replyText(ctx, '暂无成绩数据，请先私聊同步成绩后再查看推分建议。');
    return;
  }

  const musicMap = new Map(deps.catalog.getAll().map((m) => [String(m.id), m]));
  const rec = computePushRecommendations(scores, musicMap, 5);

  const fmtList = (list: typeof rec.b35Candidates) =>
    list.length === 0
      ? ['- 暂无接近下一档的可推分谱面']
      : list.map(
          (c) =>
            `- ${cmdEnter(`/song ${c.musicId}`)} ${c.title} (${DIFF_LABELS[c.chartIndex]} \`${c.detailLevel.toFixed(1)}\`)：${c.currentAchv.toFixed(2)}% → **${c.targetAchv.toFixed(1)}%** (**+${c.ratingGain}** Rt)`,
        );

  const md = [
    `### 🚀 推分建议 · ${session.user.displayName}`,
    `> B35 地板 **${rec.b35Floor}**（总 ${rec.b35Total}） · B15 地板 **${rec.b15Floor}**（总 ${rec.b15Total}）`,
    '',
    '**新歌 B15 推荐**',
    ...fmtList(rec.b15Candidates),
    '',
    '**旧歌 B35 推荐**',
    ...fmtList(rec.b35Candidates),
  ].join('\n');

  await deps.qq.replyMarkdown(ctx, md);
}
