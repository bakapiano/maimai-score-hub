import { buildKeyboard, callbackButton } from '../platform/ui.js';
import type { MessageContext } from '../platform/types.js';
import { sendUnboundGuideCard } from './bind.js';
import type { BotRuntimeDeps } from './context.js';
import { isWaitingFriend, stageLabel } from './sync-helpers.js';

export {
  handlePrivateQrInput,
  handleQrConfirmCallback,
} from './sync-cabinet.js';
export {
  handleDxnetVerifyCallback,
  handleProberExport,
  runDxnetFullSyncFlow,
} from './sync-dxnet.js';

export async function handleSyncCommand(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
): Promise<void> {
  if (ctx.scene === 'group') {
    await deps.qq.replyText(
      ctx,
      '同步与更新仅支持在**私聊**中操作，请私聊我发送 `/sync` 或直接发舞萌二维码截图。',
    );
    return;
  }

  const session = await deps.scoreHub.tryGetSession(ctx.userOpenId);
  if (!session) {
    await sendUnboundGuideCard(deps, ctx);
    return;
  }

  const [activeCab, activeDx, me] = await Promise.all([
    deps.scoreHub.getActiveCabinetScoreJob(ctx.userOpenId).catch(() => null),
    deps.scoreHub.getActiveDxnetJob(ctx.userOpenId).catch(() => null),
    deps.scoreHub.getMe(ctx.userOpenId),
  ]);

  if (activeDx) {
    const waiting = isWaitingFriend(activeDx.stage, activeDx.status);
    const botCode = activeDx.botFriendCode ?? activeDx.botUserFriendCode ?? null;
    await deps.qq.replyMarkdown(
      ctx,
      [
        '### ⏳ 当前有进行中的 DXNet 更新任务',
        `> 状态：${stageLabel(activeDx.stage, activeDx.status)}`,
        waiting && botCode
          ? `\n请前往「舞萌丨中二」公众号同意机器人好友申请（好友码：\`${botCode}\`），同意后点下方按钮继续：`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
      waiting
        ? buildKeyboard([
            [
              callbackButton(
                'btn_dx_verify',
                '✅ 我已同意好友，立即继续',
                `dxnet_verify:${activeDx.id}`,
                { style: 1 },
              ),
            ],
          ])
        : undefined,
    );
    return;
  }

  if (activeCab) {
    await deps.qq.replyMarkdown(
      ctx,
      `### ⏳ 当前有进行中的机台同步任务\n> 状态：${stageLabel(activeCab.stage, activeCab.status)}`,
    );
    return;
  }

  const lines = [
    '### 🔄 成绩同步与导分面板',
    `> 玩家：**${session.user.displayName}**`,
    '',
    `- 机台二维码：${me.hasCabinetUserId ? '**已绑定 ✅**' : '未绑定（私聊发二维码即可绑定）'}`,
    `- 自动更新：${me.autoUpdate ? '**已开启 ✅**' : '未开启'}`,
    `- 导分配置：水鱼 ${me.hasDivingFishImportToken ? '✅' : '未配'} · 落雪 ${me.hasLxnsImportToken ? '✅' : '未配'}`,
    '',
    '💡 想用机台二维码秒更？直接把舞萌二维码截图发给我就行！',
  ];

  await deps.qq.replyMarkdown(
    ctx,
    lines.join('\n'),
    buildKeyboard([
      [
        callbackButton('btn_dx_start', '🔄 DXNet 全量更新', 'dxnet_start', {
          style: 1,
        }),
      ],
      [
        callbackButton('btn_exp_df', '🚀 导分水鱼', 'export_prober:diving-fish', {
          style: 0,
        }),
        callbackButton('btn_exp_lxns', '🚀 导分落雪', 'export_prober:lxns', {
          style: 0,
        }),
      ],
    ]),
  );
}
