import { buildKeyboard, commandButton } from '../platform/ui.js';
import type { MessageContext } from '../platform/types.js';
import { parsePlateQuery } from '../scorehub/catalog.js';
import { ScoreHubApiError } from '../scorehub/client.js';
import { sendUnboundGuideCard } from './bind.js';
import type { BotRuntimeDeps } from './context.js';

function todayShanghaiDate(): string {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(new Date());
}

async function sendExportImage(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  endpointPath: string,
  fallbackFileName: string,
  caption: string,
): Promise<void> {
  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  if (!session) {
    await sendUnboundGuideCard(deps, ctx);
    return;
  }

  const cooldownMs = deps.exportCooldownMs ?? 8000;
  const remainMs = deps.state.checkAndMarkExportCooldown(
    ctx.userOpenId,
    cooldownMs,
  );
  if (remainMs > 0) {
    await deps.qq.replyText(
      ctx,
      `出图冷却中，请 ${Math.ceil(remainMs / 1000)} 秒后再试。`,
    );
    return;
  }

  const lockKey = `export:${ctx.userOpenId}`;
  if (!deps.state.tryAcquireTask(lockKey)) {
    await deps.qq.replyText(ctx, '上一张图片还在生成中，请稍候...');
    return;
  }

  try {
    const exp = await deps.scoreHub.getScoreExport(ctx.userOpenId, endpointPath);
    // Clean single image message (no trailing button bubble per spec!)
    if (exp.mode === 'buffer') {
      await deps.qq.replyImageByBuffer(
        ctx,
        exp.buffer,
        exp.filename || fallbackFileName,
        caption,
      );
    } else {
      await deps.qq.replyImageWithFallback(
        ctx,
        exp.url,
        exp.filename || fallbackFileName,
        caption,
      );
    }
  } catch (err) {
    if (err instanceof ScoreHubApiError && err.status === 404) {
      await deps.qq.replyText(
        ctx,
        err.message || '暂无可导出的成绩数据，请先同步成绩。',
      );
      return;
    }
    throw err;
  } finally {
    deps.state.releaseTask(lockKey);
  }
}

export async function handleB50Command(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
): Promise<void> {
  await sendExportImage(
    deps,
    ctx,
    '/api/v1/me/score-exports/best50',
    'best50.jpg',
    'Best 50',
  );
}

export async function handleLevelCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  const level = arg.trim().replace(/(完成表|进度)$/u, '').trim();
  if (!level) {
    await deps.qq.replyMarkdown(
      ctx,
      '### 📈 请选择要导出的等级完成表',
      buildKeyboard([
        [
          commandButton('lv_12p', '12+', '/level 12+', { style: 0 }),
          commandButton('lv_13', '13', '/level 13', { style: 0 }),
          commandButton('lv_13p', '13+', '/level 13+', { style: 0 }),
        ],
        [
          commandButton('lv_14', '14', '/level 14', { style: 1 }),
          commandButton('lv_14p', '14+', '/level 14+', { style: 1 }),
          commandButton('lv_15', '15', '/level 15', { style: 0 }),
        ],
      ]),
    );
    return;
  }
  await sendExportImage(
    deps,
    ctx,
    `/api/v1/me/score-exports/level?level=${encodeURIComponent(level)}`,
    `level-${level}.jpg`,
    `Lv.${level} 完成表`,
  );
}

export async function handlePlateCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  const parsed = parsePlateQuery(arg);
  if (!parsed) {
    await deps.qq.replyMarkdown(
      ctx,
      [
        '### 🏅 牌子 / 版本完成表',
        '> 支持直接发送中文牌子名，例如：`真极`、`舞将`、`霸者`、`煌舞舞`、`祝神`',
      ].join('\n'),
      buildKeyboard([
        [
          commandButton('pl_zhenji', '真极', '/plate 真极', { style: 1 }),
          commandButton('pl_bazhe', '霸者', '/plate 霸者', { style: 1 }),
          commandButton('pl_zhuji', '祝极', '/plate 祝极', { style: 0 }),
        ],
      ]),
    );
    return;
  }
  await sendExportImage(
    deps,
    ctx,
    `/api/v1/me/score-exports/version?version=${encodeURIComponent(parsed.version)}&plan=${encodeURIComponent(parsed.plan)}`,
    `plate-${parsed.version}-${parsed.plan}.jpg`,
    `${parsed.label} 完成表`,
  );
}

export async function handleHistoryCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(arg.trim())
    ? arg.trim()
    : todayShanghaiDate();
  const qs = `date=${encodeURIComponent(date)}&timeZone=${encodeURIComponent('Asia/Shanghai')}`;
  await sendExportImage(
    deps,
    ctx,
    `/api/v1/me/score-exports/history?${qs}`,
    `history-${date}.jpg`,
    `${date} 历史成绩`,
  );
}
