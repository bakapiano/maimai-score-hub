import {
  buildKeyboard,
  callbackButton,
  cmdEnter,
  cmdInput,
  linkButton,
} from '../platform/ui.js';
import type { MessageContext } from '../platform/types.js';
import { sendUnboundGuideCard } from './bind.js';
import type { BotRuntimeDeps } from './context.js';

export async function handleCardCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
): Promise<void> {
  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  if (!session) {
    await sendUnboundGuideCard(deps, ctx);
    return;
  }
  const [me, latest] = await Promise.all([
    deps.scoreHub.getMe(ctx.userOpenId),
    deps.scoreHub.getLatestSync(ctx.userOpenId).catch(() => null),
  ]);
  const p = me.profile ?? {};
  const name = p.userName ?? me.username ?? session.user.displayName;
  const lastSyncRaw = latest?.lastSyncedAt ?? latest?.updatedAt ?? null;
  const lastSync = lastSyncRaw
    ? new Date(lastSyncRaw).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    : '暂无记录';

  const lines = [
    `## 🎮 ${name}`,
    `> Rating **${p.rating ?? '-'}** · 好友码 \`${me.friendCode}\``,
    '',
    `- 称号：${p.trophyName ?? '-'}`,
    `- 段位 / 阶级：${p.courseRank ?? '-'} / ${p.classRank ?? '-'}`,
    `- 自动更新：**${me.autoUpdate ? '已开启 ✅' : '未开启'}**`,
    `- 上次同步：${lastSync}`,
    '',
    '---',
    `快捷：${cmdEnter('/b50')} · ${cmdEnter('/level 14')} · ${cmdEnter('/history')} · ${cmdEnter('/push')}`,
  ];
  await deps.qq.replyMarkdown(ctx, lines.join('\n'));
}

export async function handleSettingsCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
): Promise<void> {
  if (ctx.scene === 'group') {
    await deps.qq.replyText(
      ctx,
      '个人设置涉及敏感配置，请**私聊**我发送 `/settings` 操作。',
    );
    return;
  }
  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  if (!session) {
    await sendUnboundGuideCard(deps, ctx);
    return;
  }
  const me = await deps.scoreHub.getMe(ctx.userOpenId);
  const autoNext = !me.autoUpdate;

  const md = [
    '### ⚙️ 个人轻设置',
    `> 账号：**${session.user.displayName}**（\`${me.friendCode}\`）`,
    '',
    `- 机台二维码：${me.hasCabinetUserId ? '**已绑定 ✅**' : '未绑定（私聊直接发二维码图即可绑定）'}`,
    `- 自动更新：${me.autoUpdate ? '**已开启 ✅**' : '未开启'}`,
    `- 水鱼导入 Token：${me.hasDivingFishImportToken ? '**已配置 ✅**' : '未配置'}`,
    `- 落雪导入 Token：${me.hasLxnsImportToken ? '**已配置 ✅**' : '未配置'}`,
    '',
    `手动配置：${cmdInput('/token df ', '填入水鱼 Token')} · ${cmdInput('/token lxns ', '填入落雪 Token')}`,
  ].join('\n');

  await deps.qq.replyMarkdown(
    ctx,
    md,
    buildKeyboard([
      [
        callbackButton(
          'btn_toggle_auto',
          autoNext ? '🔁 开启自动更新' : '⏸ 关闭自动更新',
          `settings_auto:${autoNext ? '1' : '0'}`,
          { style: 1 },
        ),
        linkButton(
          'btn_more_settings',
          '🌐 主站更多设置',
          `${deps.scoreHub.webBase}/app/settings`,
          0,
        ),
      ],
      [
        callbackButton('btn_go_unbind', '🔓 解绑 QQ', 'settings_unbind', {
          style: 0,
        }),
      ],
    ]),
  );
}

export async function handleToggleAutoUpdateCallback(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  enable: boolean,
): Promise<void> {
  await deps.scoreHub.patchMe(ctx.userOpenId, { autoUpdate: enable });
  await handleSettingsCommand(deps, ctx);
}

export async function handleTokenCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
): Promise<void> {
  if (ctx.scene === 'group') {
    await deps.qq.replyText(
      ctx,
      '⚠️ 导分 Token 属于个人凭证，请立即撤回群聊消息并改在**私聊**中发送！',
    );
    return;
  }
  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  if (!session) {
    await sendUnboundGuideCard(deps, ctx);
    return;
  }

  const m = arg.trim().match(/^(df|diving-fish|lxns)\s+(\S+)$/i);
  if (!m) {
    await deps.qq.replyMarkdown(
      ctx,
      '用法：\n- `/token df <水鱼导入Token>`\n- `/token lxns <落雪个人密钥>`',
    );
    return;
  }

  const isDf = m[1].toLowerCase() === 'df' || m[1].toLowerCase() === 'diving-fish';
  const tokenVal = m[2];
  await deps.scoreHub.patchMe(
    ctx.userOpenId,
    isDf ? { divingFishImportToken: tokenVal } : { lxnsImportToken: tokenVal },
  );
  await deps.qq.replyText(
    ctx,
    `✅ 已更新${isDf ? '水鱼' : '落雪'}导入 Token！现在可以发 /sync 一键导分了。`,
  );
}
