import { buildKeyboard, callbackButton, commandButton } from '../platform/ui.js';
import type { MessageContext } from '../platform/types.js';
import {
  decodeMaimaiQrFromUrl,
  normalizeMaimaiQr,
} from '../scorehub/qr-decoder.js';
import type { CabinetScoreJobResponse } from '../scorehub/types.js';
import { runQrAuthBindFlow } from './bind.js';
import type { BotRuntimeDeps, PendingQrAction } from './context.js';
import { stageLabel } from './sync-helpers.js';

type QrPurpose = 'auth_bind' | 'cabinet_bind' | 'cabinet_sync';

function buildQrConfirmPrompt(purpose: QrPurpose, displayName?: string): {
  markdown: string;
  okLabel: string;
} {
  if (purpose === 'auth_bind') {
    return {
      markdown:
        '### 📱 检测到舞萌二维码 · 确认绑定\n> 确认使用该二维码登录/注册并绑定当前 QQ？\n\n（确认卡片 3 分钟内有效）',
      okLabel: '✅ 确认绑定',
    };
  }
  if (purpose === 'cabinet_bind') {
    return {
      markdown: `### 📱 检测到舞萌二维码 · 确认绑定机台\n> 确认将该机台二维码绑定到 **${displayName}**？\n\n（确认卡片 3 分钟内有效）`,
      okLabel: '✅ 确认绑定机台',
    };
  }
  return {
    markdown: `### 📱 检测到舞萌二维码 · 确认更新成绩\n> 确认立即为 **${displayName}** 触发机台成绩同步？\n\n（确认卡片 3 分钟内有效）`,
    okLabel: '✅ 确认更新成绩',
  };
}

export async function handlePrivateQrInput(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  options: { rawText?: string; imageUrl?: string },
): Promise<boolean> {
  if (ctx.scene === 'group') {
    const hasQrText = options.rawText && normalizeMaimaiQr(options.rawText);
    if (hasQrText || options.imageUrl) {
      await deps.qq.replyText(
        ctx,
        '⚠️ 为了保护您的账号安全，群聊不支持识别二维码，请立即撤回并改在**私聊**中发送！',
      );
      return true;
    }
    return false;
  }

  let qrCode: string | null = options.rawText
    ? normalizeMaimaiQr(options.rawText)
    : null;
  if (!qrCode && options.imageUrl) {
    qrCode = await decodeMaimaiQrFromUrl(options.imageUrl);
    if (!qrCode) {
      await deps.qq.replyText(
        ctx,
        '未识别到舞萌二维码，如需更新请发送微信公众号里的舞萌二维码截图。',
      );
      return true;
    }
  }
  if (!qrCode) {
    return false;
  }

  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  const purpose: QrPurpose = !session
    ? 'auth_bind'
    : session.user.hasCabinetUserId
      ? 'cabinet_sync'
      : 'cabinet_bind';
  const pending = deps.state.createPendingQr(
    ctx.userOpenId,
    purpose,
    qrCode,
    ctx.msgId,
  );
  const prompt = buildQrConfirmPrompt(purpose, session?.user.displayName);

  await deps.qq.replyMarkdown(
    ctx,
    prompt.markdown,
    buildKeyboard([
      [
        callbackButton(
          'btn_qr_confirm',
          prompt.okLabel,
          `qr_confirm:${pending.id}`,
          { style: 1 },
        ),
        callbackButton('btn_qr_cancel', '❌ 取消', `qr_cancel:${pending.id}`, {
          style: 0,
        }),
      ],
    ]),
  );
  return true;
}

export async function handleQrConfirmCallback(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  pendingId: string,
): Promise<void> {
  const action: PendingQrAction | null = deps.state.consumePendingQr(
    pendingId,
    ctx.userOpenId,
  );
  if (!action) {
    await deps.qq.replyText(
      ctx,
      '该确认卡片已过期或已处理，请重新发送舞萌二维码。',
    );
    return;
  }

  // Reuse original user message msg_id to stay inside passive reply quota
  const targetCtx: MessageContext = {
    ...ctx,
    msgId: action.msgId || ctx.msgId,
  };

  if (action.purpose === 'auth_bind') {
    await runQrAuthBindFlow(deps, targetCtx, action.qrCode);
    return;
  }
  if (action.purpose === 'cabinet_bind') {
    await runCabinetBindFlow(deps, targetCtx, action.qrCode);
    return;
  }
  await runCabinetSyncFlow(deps, targetCtx, action.qrCode);
}

async function waitForCabinetBindAttempt(
  deps: BotRuntimeDeps,
  userOpenId: string,
  attemptId: string,
): Promise<void> {
  const pollMs = deps.pollIntervalMs ?? 1500;
  const deadline = Date.now() + (deps.cabinetMaxWaitMs ?? 120_000);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    const poll = await deps.scoreHub.pollCabinetBindAttempt(
      userOpenId,
      attemptId,
    );
    if (poll.ok || poll.status === 'matched' || poll.status === 'completed') {
      return;
    }
    if (poll.status === 'failed') {
      throw new Error(poll.error ?? '机台二维码绑定失败');
    }
  }
  throw new Error('机台绑定超时，请稍后重试');
}

async function runCabinetBindFlow(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  qrCode: string,
): Promise<void> {
  const lockKey = `sync:${ctx.userOpenId}`;
  if (!deps.state.tryAcquireTask(lockKey)) {
    await deps.qq.replyText(ctx, '当前已有进行中的同步/绑定任务，请稍候。');
    return;
  }
  const stream = deps.qq.createStreamSession(ctx);
  try {
    await stream.update('### ⏳ 正在绑定机台二维码…');
    const init = await deps.scoreHub.bindCabinetByQr(ctx.userOpenId, qrCode);
    if (init.pending && init.attemptId) {
      await waitForCabinetBindAttempt(deps, ctx.userOpenId, init.attemptId);
    }
    deps.scoreHub.evictUser(ctx.userOpenId);
    await stream.finish(
      '### ✅ 机台二维码绑定成功！\n> 下次直接发舞萌二维码即可秒更成绩，也可在 `/settings` 开启自动更新。',
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await stream.finish(`### ❌ 机台绑定失败\n> ${msg}`);
  } finally {
    deps.state.releaseTask(lockKey);
  }
}

async function pollCabinetJob(
  deps: BotRuntimeDeps,
  userOpenId: string,
  initialJob: CabinetScoreJobResponse,
  onStage: (label: string, jobId: string) => Promise<void>,
): Promise<CabinetScoreJobResponse> {
  let job = initialJob;
  const pollMs = deps.pollIntervalMs ?? 1500;
  const deadline = Date.now() + (deps.cabinetMaxWaitMs ?? 120_000);
  let lastStage = stageLabel(job.stage, job.status);
  await onStage(lastStage, job.id);

  while (Date.now() < deadline) {
    if (job.status === 'completed' || job.status === 'succeeded') {
      return job;
    }
    if (job.status === 'failed' || job.status === 'cancelled') {
      throw new Error(
        job.errorMessage ?? job.message ?? job.errorCode ?? '机台同步失败',
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
    job = await deps.scoreHub.getCabinetScoreJob(userOpenId, job.id);
    const nextStage = stageLabel(job.stage, job.status);
    if (nextStage !== lastStage) {
      lastStage = nextStage;
      await onStage(lastStage, job.id);
    }
  }
  return job;
}

function formatRatingLine(
  beforeRating: number | null,
  afterRating: number | null,
): string {
  if (afterRating !== null && beforeRating !== null) {
    const delta = afterRating - beforeRating;
    return `**${afterRating}** (${delta >= 0 ? '+' : ''}${delta})`;
  }
  return afterRating !== null ? `**${afterRating}**` : '-';
}

async function runCabinetSyncFlow(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  qrCode: string,
): Promise<void> {
  const lockKey = `sync:${ctx.userOpenId}`;
  if (!deps.state.tryAcquireTask(lockKey)) {
    await deps.qq.replyText(ctx, '当前已有进行中的同步任务，请稍候。');
    return;
  }

  const stream = deps.qq.createStreamSession(ctx);
  try {
    const beforeMe = await deps.scoreHub.getMe(ctx.userOpenId).catch(() => null);
    const beforeRating = beforeMe?.profile?.rating ?? null;

    await stream.update('### ⏳ 正在提交机台成绩同步任务…');
    const initialJob = await deps.scoreHub.createCabinetScoreJob(
      ctx.userOpenId,
      qrCode,
    );
    const job = await pollCabinetJob(
      deps,
      ctx.userOpenId,
      initialJob,
      async (label, jobId) => {
        await stream.update(`### ${label}\n> 任务 ID: \`${jobId}\``);
      },
    );

    if (job.status !== 'completed' && job.status !== 'succeeded') {
      await stream.finish(
        '### ⏳ 任务仍在后台处理\n> 已等待 2 分钟，稍后可发送 `/sync` 查看最新状态。',
      );
      return;
    }

    deps.scoreHub.invalidateScoreCache(ctx.userOpenId);
    const afterMe = await deps.scoreHub.getMe(ctx.userOpenId).catch(() => null);
    const ratingLine = formatRatingLine(
      beforeRating,
      afterMe?.profile?.rating ?? null,
    );
    const exportHint =
      afterMe?.hasDivingFishImportToken || afterMe?.hasLxnsImportToken
        ? '\n- 已自动排队导分至已配置的水鱼 / 落雪查分器'
        : '';

    await stream.finish(
      ['### ✅ 机台成绩同步完成！', `> Rating：${ratingLine}${exportHint}`].join(
        '\n',
      ),
    );
    await deps.qq.replyMarkdown(
      ctx,
      '接下来想看什么？',
      buildKeyboard([
        [
          commandButton('btn_sync_done_b50', '📊 查看最新 B50', '/b50', {
            style: 1,
          }),
          callbackButton('btn_sync_done_dx', '🔄 DXNet 全量更新', 'dxnet_start', {
            style: 0,
          }),
        ],
      ]),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await stream.finish(`### ❌ 机台同步失败\n> ${msg}`);
  } finally {
    deps.state.releaseTask(lockKey);
  }
}
