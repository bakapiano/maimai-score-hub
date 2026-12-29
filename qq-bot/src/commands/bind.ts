import {
  buildKeyboard,
  callbackButton,
  cmdInput,
  commandButton,
  linkButton,
} from '../platform/ui.js';
import type { MessageContext } from '../platform/types.js';
import type { BotRuntimeDeps } from './context.js';

export async function sendUnboundGuideCard(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  title = '### 🔗 尚未绑定 Score Hub 账号',
): Promise<void> {
  const rows = [
    [commandButton('btn_try_song', '🔎 免绑定试试查歌', '/song 11820', { style: 0 })],
  ];
  let webLine = '';
  try {
    const { ticket } = await deps.scoreHub.createBindTicket(ctx.userOpenId);
    const bindUrl = deps.scoreHub.buildBindUrl(ticket);
    rows.unshift([
      linkButton('btn_web_bind', '🌐 前往 Score Hub 登录/注册并自动绑定', bindUrl, 1),
    ]);
    webLine = '- **方式 C**：点下方按钮前往 Score Hub 登录或注册，完成后自动绑定当前 QQ';
  } catch (err) {
    console.warn(
      '[BIND] createBindTicket unavailable:',
      err instanceof Error ? err.message : String(err),
    );
  }

  const lines = [
    title,
    '> 绑定一次，私聊与所有群聊自动通用（不收发主站密码）。',
    '',
    '- **方式 A（最推荐）**：**私聊**直接发送舞萌二维码截图，新老用户均可一键完成绑定/注册',
    `- **方式 B**：${cmdInput('/bind ', '输入 15 位好友码绑定')}（通过加好友验证）`,
  ];
  if (webLine) {lines.push(webLine);}

  await deps.qq.replyMarkdown(ctx, lines.join('\n'), buildKeyboard(rows));
}

async function handleQrArgBind(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  trimmed: string,
): Promise<void> {
  if (ctx.scene === 'group') {
    await deps.qq.replyText(
      ctx,
      '⚠️ 为了保护您的账号安全，请立即撤回群聊中的二维码，并改在**私聊**中发送！',
    );
    return;
  }
  const existing = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  const purpose = !existing
    ? 'auth_bind'
    : existing.user.hasCabinetUserId
      ? 'cabinet_sync'
      : 'cabinet_bind';
  const pending = deps.state.createPendingQr(
    ctx.userOpenId,
    purpose,
    trimmed,
    ctx.msgId,
  );
  const label =
    purpose === 'auth_bind'
      ? '✅ 确认绑定'
      : purpose === 'cabinet_bind'
        ? '✅ 确认绑定机台'
        : '✅ 确认更新成绩';
  const desc =
    purpose === 'auth_bind'
      ? '确认使用该二维码登录/注册并绑定当前 QQ？'
      : purpose === 'cabinet_bind'
        ? '确认将该机台二维码绑定到当前账号？'
        : `确认立即为 **${existing?.user.displayName}** 触发机台成绩同步？`;
  await deps.qq.replyMarkdown(
    ctx,
    `### 📱 检测到舞萌二维码\n> ${desc}`,
    buildKeyboard([
      [
        callbackButton('btn_qr_ok', label, `qr_confirm:${pending.id}`, {
          style: 1,
        }),
        callbackButton('btn_qr_cancel', '❌ 取消', `qr_cancel:${pending.id}`, {
          style: 0,
        }),
      ],
    ]),
  );
}

async function handleFriendCodeArgBind(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  trimmed: string,
): Promise<void> {
  if (ctx.scene === 'group') {
    await deps.qq.replyText(
      ctx,
      '请前往私聊发送 `/bind <好友码>` 或直接发舞萌二维码截图完成绑定。',
    );
    return;
  }
  const req = await deps.scoreHub.createLoginRequest(
    trimmed,
    'bot_sends_request',
  );
  const jobId = req.job?.id ?? req.jobId ?? '';
  const botFriendCode =
    req.botFriendCode ?? req.job?.botUserFriendCode ?? null;
  if (!jobId) {
    throw new Error('后端未返回有效的登录验证任务 ID');
  }
  deps.state.savePendingFriendAuth(ctx.userOpenId, jobId, trimmed);
  const lines = [
    '### 🤝 已发起好友码验证绑定',
    `> 目标好友码：\`${trimmed}\``,
    '',
    botFriendCode
      ? `请前往微信「舞萌丨中二」公众号同意机器人好友申请（好友码：\`${botFriendCode}\`），完成后点击下方按钮立即验证：`
      : '请前往微信「舞萌丨中二」公众号同意机器人好友申请，完成后点击下方按钮立即验证：',
  ];
  await deps.qq.replyMarkdown(
    ctx,
    lines.join('\n'),
    buildKeyboard([
      [
        callbackButton(
          'btn_auth_verify',
          '✅ 我已同意好友，立即验证',
          `auth_verify:${jobId}`,
          { style: 1 },
        ),
      ],
    ]),
  );
}

export async function handleBindCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  const trimmed = arg.trim();
  if (!trimmed) {
    await sendUnboundGuideCard(deps, ctx, '### 🔗 绑定 Score Hub 账号');
    return;
  }
  if (/^SGWCMAID/i.test(trimmed)) {
    await handleQrArgBind(deps, ctx, trimmed);
    return;
  }
  if (/^\d{15}$/.test(trimmed)) {
    await handleFriendCodeArgBind(deps, ctx, trimmed);
    return;
  }
  await deps.qq.replyMarkdown(
    ctx,
    [
      '### ❓ 无法识别的绑定参数',
      '- 私聊直接发舞萌二维码截图即可绑定/注册',
      '- 或发送 `/bind <15位好友码>` 走加好友验证',
      '- 也可发 `/bind` 获取网页一键绑定链接',
    ].join('\n'),
  );
}

async function pollQrLoginAttempt(
  deps: BotRuntimeDeps,
  attemptId: string,
  onStatus: (msg: string) => Promise<void>,
): Promise<string> {
  const pollMs = deps.pollIntervalMs ?? 1500;
  const deadline = Date.now() + (deps.cabinetMaxWaitMs ?? 120_000);
  await onStatus(
    '### ⏳ 正在匹配账号并初始化…\n> 检测到新账号或需要反向匹配好友码，请稍候',
  );
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    const poll = await deps.scoreHub.pollQrLogin(attemptId);
    if (poll.token) {
      return poll.token;
    }
    if (poll.status === 'waiting_snapshot') {
      await onStatus('### ⏳ 正在自动拉取首次成绩…\n> 注册即将完成，请稍候');
    } else if (poll.status === 'adding_rival') {
      await onStatus('### ⏳ 正在匹配好友码并创建账号…');
    } else if (poll.status === 'failed') {
      throw new Error(poll.message ?? poll.error ?? '二维码注册/登录失败');
    }
  }
  throw new Error('二维码注册/登录等待超时，请重新获取二维码后重试');
}

export async function runQrAuthBindFlow(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  qrCode: string,
): Promise<void> {
  const lockKey = `auth:${ctx.userOpenId}`;
  if (!deps.state.tryAcquireTask(lockKey)) {
    await deps.qq.replyText(ctx, '正在为您处理登录/绑定，请稍候...');
    return;
  }

  const stream = ctx.scene === 'c2c' ? deps.qq.createStreamSession(ctx) : null;
  const replyMd = async (md: string): Promise<void> => {
    if (stream) {
      await stream.finish(md);
    } else {
      await deps.qq.replyMarkdown(ctx, md);
    }
  };
  try {
    await stream?.update('### ⏳ 正在识别舞萌二维码…\n> 正在向 Score Hub 提交认证');
    const init = await deps.scoreHub.qrLogin(qrCode);
    const userToken =
      init.token ||
      (init.attemptId
        ? await pollQrLoginAttempt(deps, init.attemptId, async (msg) => {
            await stream?.update(msg);
          })
        : '');
    if (!userToken) {
      throw new Error('未获取到有效登录凭证');
    }

    const bound = await deps.scoreHub.bindByToken(ctx.userOpenId, userToken);
    await replyMd(
      [
        '### ✅ 绑定成功！',
        `> 玩家：**${bound.user.displayName}** · 好友码 \`${bound.user.friendCode}\``,
        '',
        '绑定一次，私聊与所有群聊通用。现在可以直接查 B50 或同步成绩：',
      ].join('\n'),
    );
    await deps.qq.replyMarkdown(
      ctx,
      '快捷操作：',
      buildKeyboard([
        [
          commandButton('btn_after_bind_b50', '📊 查看 Best 50', '/b50', {
            style: 1,
          }),
          commandButton('btn_after_bind_sync', '🔄 同步面板', '/sync', {
            style: 0,
          }),
        ],
      ]),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await replyMd(`### ❌ 绑定失败\n> ${msg}`);
  } finally {
    deps.state.releaseTask(lockKey);
  }
}

export async function handleFriendAuthVerifyCallback(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  jobId: string,
): Promise<void> {
  const pending = deps.state.getPendingFriendAuth(jobId, ctx.userOpenId);
  if (!pending) {
    await deps.qq.replyText(ctx, '该验证任务已过期或不存在，请重新发送 /bind <好友码>。');
    return;
  }

  const lockKey = `auth:${ctx.userOpenId}`;
  if (!deps.state.tryAcquireTask(lockKey)) {
    await deps.qq.replyText(ctx, '正在验证中，请稍候...');
    return;
  }

  const stream = ctx.scene === 'c2c' ? deps.qq.createStreamSession(ctx) : null;
  try {
    await deps.scoreHub.verifyLoginRequest(jobId).catch(() => {});
    await stream?.update('### ⏳ 正在校验好友关系并绑定账号…');

    const pollMs = deps.pollIntervalMs ?? 2000;
    const deadline = Date.now() + 90_000;
    let userToken = '';
    while (Date.now() < deadline) {
      const poll = await deps.scoreHub.pollLoginRequest(jobId);
      if (poll.token) {
        userToken = poll.token;
        break;
      }
      const st = poll.status || poll.job?.status;
      if (st === 'failed') {
        throw new Error(poll.job?.error ?? '好友验证失败，请确认已在公众号同意申请');
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    if (!userToken) {
      throw new Error('暂未检测到好友同意，请确认同意后重新点击验证按钮');
    }

    const bound = await deps.scoreHub.bindByToken(ctx.userOpenId, userToken);
    deps.state.clearPendingFriendAuth(jobId);
    const doneMd = [
      '### ✅ 好友验证绑定成功！',
      `> 玩家：**${bound.user.displayName}** · 好友码 \`${bound.user.friendCode}\``,
      '',
      '现在可以在私聊或任何群聊使用 `/b50`、`/card`、`/level`、`/plate` 了！',
    ].join('\n');
    if (stream) {
      await stream.finish(doneMd);
    } else {
      await deps.qq.replyMarkdown(ctx, doneMd);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (stream) {
      await stream.finish(`### ⚠️ 验证未完成\n> ${msg}`);
    } else {
      await deps.qq.replyText(ctx, `验证未完成：${msg}`);
    }
  } finally {
    deps.state.releaseTask(lockKey);
  }
}

export async function handleUnbindCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
): Promise<void> {
  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  if (!session) {
    await deps.qq.replyText(ctx, '当前 QQ 尚未绑定任何 Score Hub 账号。');
    return;
  }
  const confirmId = deps.state.createPendingUnbind(ctx.userOpenId);
  await deps.qq.replyMarkdown(
    ctx,
    `### ⚠️ 确认解除绑定？\n> 当前账号：**${session.user.displayName}**（\`${session.user.friendCode}\`）\n\n解绑后，私聊与群聊里的查分/同步授权将立即失效。`,
    buildKeyboard([
      [
        callbackButton(
          'btn_unbind_ok',
          '⚠️ 确认解绑',
          `unbind_confirm:${confirmId}`,
          { style: 1 },
        ),
        callbackButton('btn_unbind_cancel', '取消', `unbind_cancel:${confirmId}`, {
          style: 0,
        }),
      ],
    ]),
  );
}

export async function handleUnbindConfirmCallback(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  confirmId: string,
): Promise<void> {
  if (!deps.state.consumePendingUnbind(ctx.userOpenId, confirmId)) {
    await deps.qq.replyText(ctx, '解绑确认已过期，请重新发送 /unbind。');
    return;
  }
  await deps.scoreHub.unbind(ctx.userOpenId);
  await deps.qq.replyText(ctx, '✅ 已解除 Score Hub 账号绑定，相关授权已立即失效。');
}
