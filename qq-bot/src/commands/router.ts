import { cmdEnter, cmdInput } from '../platform/ui.js';
import type {
  InboundEventHandler,
  InteractionContext,
  MessageContext,
} from '../platform/types.js';
import {
  handleBindCommand,
  handleFriendAuthVerifyCallback,
  handleUnbindCommand,
  handleUnbindConfirmCallback,
} from './bind.js';
import { makeSyntheticCtx, type BotRuntimeDeps } from './context.js';
import {
  handleB50Command,
  handleHistoryCommand,
  handleLevelCommand,
  handlePlateCommand,
} from './export.js';
import {
  handleCardCommand,
  handleSettingsCommand,
  handleToggleAutoUpdateCallback,
  handleTokenCommand,
} from './settings.js';
import {
  handleConstantSearchCommand,
  handlePushCommand,
  handleRandomCommand,
  handleScoreLineCommand,
  handleSongCommand,
} from './song.js';
import {
  handleDxnetVerifyCallback,
  handlePrivateQrInput,
  handleProberExport,
  handleQrConfirmCallback,
  handleSyncCommand,
  runDxnetFullSyncFlow,
} from './sync.js';

export type ParsedCommand = {
  name: string;
  arg: string;
};

const COMMAND_ALIASES: Record<string, string> = {
  help: 'help',
  帮助: 'help',
  ping: 'ping',
  bind: 'bind',
  绑定: 'bind',
  unbind: 'unbind',
  解绑: 'unbind',
  sync: 'sync',
  同步: 'sync',
  更新: 'sync',
  b50: 'b50',
  level: 'level',
  lv: 'level',
  plate: 'plate',
  version: 'plate',
  牌子: 'plate',
  history: 'history',
  today: 'history',
  今日成绩: 'history',
  今天打了啥: 'history',
  card: 'card',
  me: 'card',
  我的: 'card',
  settings: 'settings',
  setting: 'settings',
  设置: 'settings',
  token: 'token',
  song: 'song',
  查歌: 'song',
  minfo: 'song',
  line: 'line',
  分数线: 'line',
  ds: 'ds',
  定数查歌: 'ds',
  rand: 'rand',
  随个: 'rand',
  push: 'push',
  推分: 'push',
  上分: 'push',
  打什么上分: 'push',
};

const PLATE_SHORTHAND_RE =
  /^(?:霸者|覇者|(?:真|超|檄|橙|晓|暁|桃|樱|櫻|紫|堇|菫|白|雪|辉|輝|熊|华|華|爽|煌|宙|星|祭|祝|双|宴|镜|鏡|彩|舞)(?:将|將|极|極|舞舞|神))(?:完成表|进度|牌子)?$/;

/**
 * Dual-syntax parser supporting both `/` slash commands and popular Chinese
 * maimai community shorthands (e.g. `b50`, `14+完成表`, `真极`, `分数线`, `随个 14+`).
 */
export function parseCommand(rawContent: string): ParsedCommand {
  const text = rawContent.trim().replace(/^\/+/, '/');
  if (!text) {
    return { name: 'help', arg: '' };
  }
  const lvMatch = text.match(/^(\d{1,2}\+?)\s*(?:完成表|进度)$/);
  if (lvMatch) {
    return { name: 'level', arg: lvMatch[1] };
  }
  const idMatch = text.match(/^id\s*(\d+)$/i);
  if (idMatch) {
    return { name: 'song', arg: idMatch[1] };
  }
  const whatSong = text.match(/^(.+?)是什么歌[?？]?$/);
  if (whatSong) {
    return { name: 'song', arg: whatSong[1].trim() };
  }
  if (PLATE_SHORTHAND_RE.test(text)) {
    return { name: 'plate', arg: text };
  }

  const parts = text.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const head = (parts?.[1] ?? '').toLowerCase();
  const arg = (parts?.[2] ?? '').trim();
  const stripped = head.startsWith('/') ? head.slice(1) : head;
  const mapped = COMMAND_ALIASES[stripped];
  return mapped ? { name: mapped, arg } : { name: 'unknown', arg: text };
}

async function handleHelp(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
): Promise<void> {
  const lines = [
    '### 🎵 MaiScoreHub Bot 指令指南',
    '> 带下划线指令可直接点击触发',
    '',
    '**查分出图（群聊 / 私聊）**',
    `- ${cmdEnter('/b50')} · ${cmdEnter('/level 14')} · ${cmdEnter('/plate 真极')} · ${cmdEnter('/history')} · ${cmdEnter('/card')}`,
    '',
    '**查歌与工具（免绑定）**',
    `- ${cmdInput('/song ', '查歌 / 别名 / 单曲成绩')} · ${cmdInput('/line ', '分数线')} · ${cmdEnter('/ds 14.4')} · ${cmdEnter('/rand 14+')} · ${cmdEnter('/push')}`,
    '',
    '**账号与同步（仅限私聊）**',
    `- ${cmdEnter('/bind')} — 二维码 / 好友码 / 网页一键绑定`,
    `- ${cmdEnter('/sync')} — 同步面板、DXNet 全量更新、导分水鱼/落雪`,
    `- ${cmdEnter('/settings')} — 自动更新开关与导分 Token`,
  ];
  await deps.qq.replyMarkdown(ctx, lines.join('\n'));
}

type CommandHandler = (
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  arg: string,
) => Promise<void>;

const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  help: (deps, ctx) => handleHelp(deps, ctx),
  ping: (deps, ctx) =>
    deps.qq
      .replyText(
        ctx,
        `pong!\nscene=${ctx.scene}\nopenid=${ctx.userOpenId}${ctx.groupOpenId ? `\ngroup=${ctx.groupOpenId}` : ''}`,
      )
      .then(() => undefined),
  bind: handleBindCommand,
  unbind: (deps, ctx) => handleUnbindCommand(deps, ctx),
  sync: (deps, ctx) => handleSyncCommand(deps, ctx),
  b50: (deps, ctx) => handleB50Command(deps, ctx),
  level: handleLevelCommand,
  plate: handlePlateCommand,
  history: handleHistoryCommand,
  card: (deps, ctx) => handleCardCommand(deps, ctx),
  settings: (deps, ctx) => handleSettingsCommand(deps, ctx),
  token: handleTokenCommand,
  song: handleSongCommand,
  line: handleScoreLineCommand,
  ds: handleConstantSearchCommand,
  rand: handleRandomCommand,
  push: (deps, ctx) => handlePushCommand(deps, ctx),
};

export const REGISTERED_COMMANDS = Object.keys(
  COMMAND_HANDLERS,
) as readonly string[];

async function dispatchCallback(
  deps: BotRuntimeDeps,
  ctx: MessageContext,
  data: string,
): Promise<void> {
  if (data.startsWith('qr_confirm:')) {
    await handleQrConfirmCallback(deps, ctx, data.slice('qr_confirm:'.length));
    return;
  }
  if (data.startsWith('qr_cancel:')) {
    deps.state.cancelPendingQr(data.slice('qr_cancel:'.length), ctx.userOpenId);
    await deps.qq.replyText(ctx, '已取消本次二维码操作。');
    return;
  }
  if (data.startsWith('auth_verify:')) {
    await handleFriendAuthVerifyCallback(
      deps,
      ctx,
      data.slice('auth_verify:'.length),
    );
    return;
  }
  if (data.startsWith('unbind_confirm:')) {
    await handleUnbindConfirmCallback(
      deps,
      ctx,
      data.slice('unbind_confirm:'.length),
    );
    return;
  }
  if (data.startsWith('unbind_cancel:')) {
    deps.state.consumePendingUnbind(
      ctx.userOpenId,
      data.slice('unbind_cancel:'.length),
    );
    await deps.qq.replyText(ctx, '已取消解绑。');
    return;
  }
  if (data === 'dxnet_start') {
    await runDxnetFullSyncFlow(deps, ctx);
    return;
  }
  if (data.startsWith('dxnet_verify:')) {
    await handleDxnetVerifyCallback(
      deps,
      ctx,
      data.slice('dxnet_verify:'.length),
    );
    return;
  }
  if (data === 'export_prober:diving-fish' || data === 'export_prober:lxns') {
    await handleProberExport(
      deps,
      ctx,
      data.endsWith('diving-fish') ? 'diving-fish' : 'lxns',
    );
    return;
  }
  if (data === 'settings_auto:1' || data === 'settings_auto:0') {
    await handleToggleAutoUpdateCallback(deps, ctx, data.endsWith(':1'));
    return;
  }
  if (data === 'settings_unbind') {
    await handleUnbindCommand(deps, ctx);
  }
}

export function createEventHandler(deps: BotRuntimeDeps): InboundEventHandler {
  return {
    async onMessage(ctx: MessageContext): Promise<void> {
      try {
        const imageAttachment = ctx.attachments.find(
          (a) => a.url && String(a.content_type ?? '').startsWith('image/'),
        );
        const rawTrimmed = ctx.content.trim();
        if (imageAttachment?.url || /^SGWCMAID/i.test(rawTrimmed)) {
          const handled = await handlePrivateQrInput(deps, ctx, {
            rawText: rawTrimmed,
            imageUrl: imageAttachment?.url,
          });
          if (handled) {
            return;
          }
        }
        const parsed = parseCommand(rawTrimmed);
        const handler = COMMAND_HANDLERS[parsed.name];
        if (handler) {
          await handler(deps, ctx, parsed.arg);
          return;
        }
        await deps.qq.replyText(
          ctx,
          `未识别指令：${rawTrimmed}\n发送 /help 查看可用指令。`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[BOT] command error:', err);
        await deps.qq.replyText(ctx, `操作失败：${msg}`).catch(() => undefined);
      }
    },

    async onInteraction(ix: InteractionContext): Promise<void> {
      await deps.qq.ackInteraction(ix.interactionId, 0).catch((err) => {
        console.error('[BOT] ackInteraction failed:', err);
      });
      const ctx = makeSyntheticCtx(ix);
      try {
        await dispatchCallback(deps, ctx, ix.buttonData);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[BOT] interaction error:', err);
        await deps.qq.replyText(ctx, `操作失败：${msg}`).catch(() => undefined);
      }
    },

    onSystemEvent(eventType, data) {
      console.log(`[EVENT] ${eventType}`, JSON.stringify(data).slice(0, 160));
    },
  };
}
