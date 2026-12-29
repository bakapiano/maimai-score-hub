import { buildKeyboard, callbackButton, commandButton } from '../platform/ui.js';
import type { MessageContext } from '../platform/types.js';
import type { DxnetJobResponse } from '../scorehub/types.js';
import type { BotRuntimeDeps } from './context.js';
import { isWaitingFriend, stageLabel } from './sync-helpers.js';

async function sendWaitingFriendCard(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  job: DxnetJobResponse,
): Promise<void> {
  const botCode = job.botFriendCode ?? job.botUserFriendCode ?? null;
  await deps.qq.replyMarkdown(
    ctx,
    [
      '### 🤝 需要先同意机器人好友申请',
      botCode
        ? `请前往微信「舞萌丨中二」公众号同意机器人好友申请（好友码：\`${botCode}\`）。`
        : '请前往微信「舞萌丨中二」公众号同意机器人好友申请。',
      '',
      '同意后点击下方按钮加速继续（不点也会自动检测）：',
    ].join('\n'),
    buildKeyboard([
      [
        callbackButton(
          'btn_dx_verify_now',
          '✅ 我已同意好友，立即继续',
          `dxnet_verify:${job.id}`,
          { style: 1 },
        ),
      ],
    ]),
  );
}

async function pollDxnetJob(
  deps: BotRuntimeDeps,
  userOpenId: string,
  initialJob: DxnetJobResponse,
  onStage: (label: string) => Promise<void>,
): Promise<{ outcome: 'completed' | 'waiting_friend' | 'timeout'; job: DxnetJobResponse }> {
  let job = initialJob;
  const pollMs = deps.pollIntervalMs ?? 2000;
  const deadline = Date.now() + (deps.dxnetMaxWaitMs ?? 15 * 60_000);
  let lastLabel = stageLabel(job.stage, job.status);
  await onStage(lastLabel);

  while (Date.now() < deadline) {
    const statusLower = job.status.toLowerCase();
    if (statusLower === 'completed' || statusLower === 'succeeded') {
      return { outcome: 'completed', job };
    }
    if (statusLower === 'failed' || statusLower === 'cancelled') {
      throw new Error(
        job.message ?? job.error ?? job.errorCode ?? 'DXNet 更新失败',
      );
    }
    if (isWaitingFriend(job.stage, job.status)) {
      return { outcome: 'waiting_friend', job };
    }
    await new Promise((r) => setTimeout(r, pollMs));
    job = await deps.scoreHub.getDxnetJob(userOpenId, job.id);
    const nextLabel = stageLabel(job.stage, job.status);
    if (nextLabel !== lastLabel) {
      lastLabel = nextLabel;
      await onStage(lastLabel);
    }
  }
  return { outcome: 'timeout', job };
}

export async function runDxnetFullSyncFlow(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  existingJobId?: string,
): Promise<void> {
  if (ctx.scene === 'group') {
    await deps.qq.replyText(ctx, 'DXNet 更新仅限私聊触发。');
    return;
  }
  const lockKey = `sync:${ctx.userOpenId}`;
  if (!deps.state.tryAcquireTask(lockKey)) {
    await deps.qq.replyText(ctx, '当前已有进行中的同步任务，请稍候。');
    return;
  }

  const stream = deps.qq.createStreamSession(ctx);
  try {
    const initialJob = existingJobId
      ? await deps.scoreHub.getDxnetJob(ctx.userOpenId, existingJobId)
      : await deps.scoreHub.createDxnetJob(ctx.userOpenId);
    const result = await pollDxnetJob(
      deps,
      ctx.userOpenId,
      initialJob,
      async (label) => {
        await stream.update(`### ${label}\n> DXNet 全量更新进行中`);
      },
    );

    if (result.outcome === 'completed') {
      deps.scoreHub.invalidateScoreCache(ctx.userOpenId);
      await stream.finish(
        '### ✅ DXNet 全量更新完成！\n> FC / FS / DX 分数已全部补齐',
      );
      await deps.qq.replyMarkdown(
        ctx,
        '快捷查看：',
        buildKeyboard([
          [commandButton('btn_dx_b50', '📊 查看最新 B50', '/b50', { style: 1 })],
        ]),
      );
      return;
    }

    if (result.outcome === 'waiting_friend') {
      await stream.finish('### ⏳ 等待同意好友申请\n> 请完成下方确认后继续');
      await sendWaitingFriendCard(deps, ctx, result.job);
      return;
    }

    await stream.finish(
      '### ⏳ DXNet 任务仍在后台执行\n> 稍后可发送 `/sync` 查看最新进度。',
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await stream.finish(`### ❌ DXNet 更新失败\n> ${msg}`);
  } finally {
    deps.state.releaseTask(lockKey);
  }
}

export async function handleDxnetVerifyCallback(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  jobId: string,
): Promise<void> {
  await deps.scoreHub.verifyDxnetJob(ctx.userOpenId, jobId);
  await runDxnetFullSyncFlow(deps, ctx, jobId);
}

async function waitForProberExport(
  deps: BotRuntimeDeps,
  userOpenId: string,
  jobId: string,
  initialStatus: string,
  initialMsg: string,
  label: string,
): Promise<'completed' | 'timeout'> {
  const pollMs = deps.pollIntervalMs ?? 1500;
  const deadline = Date.now() + 90_000;
  let status = initialStatus;
  let lastMsg = initialMsg;
  while (Date.now() < deadline) {
    if (status === 'completed' || status === 'succeeded') {
      return 'completed';
    }
    if (status === 'failed') {
      throw new Error(lastMsg || `${label}导分失败`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
    const polled = await deps.scoreHub.getProberExportJob(userOpenId, jobId);
    status = polled.status ?? status;
    lastMsg = polled.message ?? polled.error ?? lastMsg;
  }
  return 'timeout';
}

export async function handleProberExport(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  provider: 'diving-fish' | 'lxns',
): Promise<void> {
  if (ctx.scene === 'group') {
    await deps.qq.replyText(ctx, '导分操作仅限私聊触发。');
    return;
  }
  const label = provider === 'diving-fish' ? '水鱼' : '落雪';
  const me = await deps.scoreHub.getMe(ctx.userOpenId);
  const configured =
    provider === 'diving-fish'
      ? me.hasDivingFishImportToken
      : me.hasLxnsImportToken;
  if (!configured) {
    await deps.qq.replyMarkdown(
      ctx,
      `### ⚠️ 尚未配置${label}导入 Token\n> 请先私聊发送 \`/settings\` 配置后再执行导分。`,
    );
    return;
  }

  const stream = deps.qq.createStreamSession(ctx);
  try {
    await stream.update(`### ⏳ 正在导分至${label}查分器…`);
    const created = await deps.scoreHub.createProberExport(
      ctx.userOpenId,
      provider,
    );
    const jobId = created.exportJobId ?? created.id ?? '';
    if (!jobId) {
      await stream.finish(`### ✅ 已提交${label}导分任务！`);
      return;
    }

    const outcome = await waitForProberExport(
      deps,
      ctx.userOpenId,
      jobId,
      created.status ?? 'pending',
      created.message ?? created.error ?? '',
      label,
    );
    if (outcome === 'completed') {
      await stream.finish(`### ✅ 已成功导分至${label}查分器！`);
    } else {
      await stream.finish(`### ⏳ ${label}导分任务仍在后台处理中，请稍后确认。`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await stream.finish(`### ❌ ${label}导分失败\n> ${msg}`);
  }
}
