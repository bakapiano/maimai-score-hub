import type {
  QqBotBindingItem,
  QqBotBindingsResponse,
  QqBotConsumeBindTicketBody,
  QqBotInspectBindTicketResponse,
} from "@maimai-score-hub/shared";

import { apiUrl } from "./baseUrl";

type ApiErrorShape = {
  code?: string;
  message?: string | string[] | { code?: string; message?: string };
  error?: string;
};

export class QqBotApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = "QqBotApiError";
    this.status = status;
    this.code = code;
  }
}

async function parseJsonOrNull<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function toApiError(status: number, body: ApiErrorShape | null): QqBotApiError {
  let code: string | null = body?.code ?? null;
  let message = `HTTP ${status}`;
  if (body?.message && typeof body.message === "object" && !Array.isArray(body.message)) {
    code = body.message.code ?? code;
    message = body.message.message ?? message;
  } else if (Array.isArray(body?.message) && body.message.length > 0) {
    message = body.message.join("; ");
  } else if (typeof body?.message === "string" && body.message.trim()) {
    message = body.message;
  } else if (typeof body?.error === "string" && body.error.trim()) {
    message = body.error;
  }
  return new QqBotApiError(status, message, code);
}

function authHeaders(token: string, json = false): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

export async function getQqBotBindings(
  token: string,
): Promise<QqBotBindingsResponse> {
  const res = await fetch(apiUrl("/me/qq-bot/bindings"), {
    headers: authHeaders(token),
  });
  const body = await parseJsonOrNull<QqBotBindingsResponse & ApiErrorShape>(res);
  if (!res.ok || !body) {
    throw toApiError(res.status, body);
  }
  return body;
}

export async function inspectQqBotBindTicket(
  token: string,
  ticket: string,
): Promise<QqBotInspectBindTicketResponse> {
  const res = await fetch(
    apiUrl(`/me/qq-bot/bind-ticket/${encodeURIComponent(ticket)}`),
    {
      headers: authHeaders(token),
    },
  );
  const body = await parseJsonOrNull<
    QqBotInspectBindTicketResponse & ApiErrorShape
  >(res);
  if (!res.ok || !body) {
    throw toApiError(res.status, body);
  }
  return body;
}

export async function consumeQqBotBindTicket(
  token: string,
  payload: QqBotConsumeBindTicketBody,
): Promise<{ binding: QqBotBindingItem }> {
  const res = await fetch(apiUrl("/me/qq-bot/bind-ticket"), {
    method: "POST",
    headers: authHeaders(token, true),
    body: JSON.stringify(payload),
  });
  const body = await parseJsonOrNull<
    { binding: QqBotBindingItem } & ApiErrorShape
  >(res);
  if (!res.ok || !body) {
    throw toApiError(res.status, body);
  }
  return body;
}

export async function unbindQqBot(
  token: string,
  botAppId: string,
): Promise<{ ok: true; unboundCount: number }> {
  const res = await fetch(
    apiUrl(`/me/qq-bot/bindings/${encodeURIComponent(botAppId)}`),
    {
      method: "DELETE",
      headers: authHeaders(token),
    },
  );
  const body = await parseJsonOrNull<
    { ok: true; unboundCount: number } & ApiErrorShape
  >(res);
  if (!res.ok || !body) {
    throw toApiError(res.status, body);
  }
  return body;
}
