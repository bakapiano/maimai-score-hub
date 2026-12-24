import type {
  CreateSavedScoreViewRequest,
  CustomViewExportRequest,
  ParseScoreViewResponse,
  SavedScoreView,
  UpdateSavedScoreViewRequest,
} from "@maimai-score-hub/shared";

import { apiUrl } from "./baseUrl";
import { refreshSessionTokens } from "../utils/authSession";
import { downloadBlob } from "../utils/downloadBlob";

const LOCAL_SAVED_VIEWS_KEY = "msh_saved_score_views_v1";

async function authedJsonFetch<T>(
  path: string,
  token: string,
  init: RequestInit = {},
): Promise<T> {
  const exec = async (authToken: string) =>
    fetch(apiUrl(path), {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
        ...(init.headers ?? {}),
      },
    });

  let res = await exec(token);
  if (res.status === 401) {
    const nextToken = await refreshSessionTokens();
    if (nextToken) {
      res = await exec(nextToken);
    }
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const msg =
      parsed && typeof parsed === "object" && "message" in parsed
        ? String((parsed as { message?: unknown }).message ?? `HTTP ${res.status}`)
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return parsed as T;
}

export async function parseScoreViewNaturalLanguage(
  token: string,
  query: string,
): Promise<ParseScoreViewResponse> {
  return authedJsonFetch<ParseScoreViewResponse>("/me/score-views/parse", token, {
    method: "POST",
    body: JSON.stringify({ query }),
  });
}

export function readLocalSavedViews(): SavedScoreView[] {
  try {
    const raw = localStorage.getItem(LOCAL_SAVED_VIEWS_KEY);
    if (!raw) {return [];}
    const parsed = JSON.parse(raw) as SavedScoreView[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeLocalSavedViews(views: SavedScoreView[]): void {
  try {
    localStorage.setItem(LOCAL_SAVED_VIEWS_KEY, JSON.stringify(views));
  } catch {
    // Ignore quota errors
  }
}

export async function listSavedScoreViews(token: string): Promise<SavedScoreView[]> {
  const data = await authedJsonFetch<{ views: SavedScoreView[] }>(
    "/me/score-views",
    token,
    { method: "GET" },
  );
  writeLocalSavedViews(data.views);
  return data.views;
}

export async function createSavedScoreView(
  token: string,
  body: CreateSavedScoreViewRequest,
): Promise<SavedScoreView> {
  return authedJsonFetch<SavedScoreView>("/me/score-views", token, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateSavedScoreView(
  token: string,
  id: string,
  body: UpdateSavedScoreViewRequest,
): Promise<SavedScoreView> {
  return authedJsonFetch<SavedScoreView>(
    `/me/score-views/${encodeURIComponent(id)}`,
    token,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
  );
}

export async function deleteSavedScoreView(
  token: string,
  id: string,
): Promise<void> {
  await authedJsonFetch<{ ok: true }>(
    `/me/score-views/${encodeURIComponent(id)}`,
    token,
    { method: "DELETE" },
  );
}

export async function exportCustomViewImage(
  token: string,
  body: CustomViewExportRequest,
): Promise<void> {
  const exec = async (authToken: string) =>
    fetch(apiUrl("/me/score-exports/custom-view?delivery=url"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ ...body, delivery: "url" }),
    });

  let res = await exec(token);
  if (res.status === 401) {
    const nextToken = await refreshSessionTokens();
    if (nextToken) {
      res = await exec(nextToken);
    }
  }

  if (!res.ok) {
    let msg = `导出失败 (HTTP ${res.status})`;
    try {
      const errJson = (await res.json()) as { message?: string };
      if (errJson?.message) {msg = errJson.message;}
    } catch {
      // Ignore parse failure
    }
    throw new Error(msg);
  }

  const contentType = res.headers.get("content-type") ?? "";
  const ext = body.format === "png" ? "png" : "jpg";
  const fallbackName = `custom-view.${ext}`;

  if (contentType.includes("application/json")) {
    const data = (await res.json()) as { url: string; filename?: string };
    const imgRes = await fetch(data.url);
    if (!imgRes.ok) {
      throw new Error(`下载导出图片失败 (HTTP ${imgRes.status})`);
    }
    const blob = await imgRes.blob();
    await downloadBlob(blob, data.filename || fallbackName);
    return;
  }

  const blob = await res.blob();
  await downloadBlob(blob, fallbackName);
}
