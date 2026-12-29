import type { KeyboardButton, KeyboardPayload, KeyboardRow } from './types.js';

export function cmdEnter(commandText: string): string {
  return `<qqbot-cmd-enter text="${encodeURIComponent(commandText)}" />`;
}

export function cmdInput(commandText: string, showText = commandText): string {
  return `<qqbot-cmd-input text="${encodeURIComponent(commandText)}" show="${escapeAttr(showText)}" />`;
}

function escapeAttr(value: string): string {
  return value.replace(/"/g, '&quot;');
}

export function linkButton(
  id: string,
  label: string,
  url: string,
  style: 0 | 1 = 1,
): KeyboardButton {
  return {
    id,
    render_data: { label, visited_label: label, style },
    action: { type: 0, permission: { type: 2 }, data: url },
  };
}

export function callbackButton(
  id: string,
  label: string,
  data: string,
  options: { visitedLabel?: string; style?: 0 | 1 } = {},
): KeyboardButton {
  return {
    id,
    render_data: {
      label,
      visited_label: options.visitedLabel ?? label,
      style: options.style ?? 1,
    },
    action: { type: 1, permission: { type: 2 }, data },
  };
}

export function commandButton(
  id: string,
  label: string,
  data: string,
  options: { enter?: boolean; visitedLabel?: string; style?: 0 | 1 } = {},
): KeyboardButton {
  return {
    id,
    render_data: {
      label,
      visited_label: options.visitedLabel ?? label,
      style: options.style ?? 0,
    },
    action: {
      type: 2,
      permission: { type: 2 },
      data,
      enter: options.enter ?? true,
    },
  };
}

export function buildKeyboard(rows: KeyboardButton[][]): KeyboardPayload {
  const limitedRows: KeyboardRow[] = rows
    .filter((r) => r.length > 0)
    .slice(0, 5)
    .map((buttons) => ({ buttons: buttons.slice(0, 5) }));
  return {
    content: { rows: limitedRows },
  };
}
