import { apiUrl } from "../api/baseUrl";
import { downloadBlob } from "./downloadBlob";

export async function downloadScoreExport(input: {
  path: string;
  token: string;
  fallbackFilename: string;
}): Promise<void> {
  const separator = input.path.includes("?") ? "&" : "?";
  const requestUrl = apiUrl(`${input.path}${separator}delivery=url`);
  const res = await fetch(requestUrl, {
    headers: { Authorization: `Bearer ${input.token}` },
  });
  if (!res.ok) {
    throw new Error(`导出失败 (HTTP ${res.status})`);
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    const data = (await res.json()) as { url?: unknown; filename?: unknown };
    if (typeof data.url !== "string" || !data.url) {
      throw new Error("导出链接格式错误");
    }
    const cdnRes = await fetch(data.url, { mode: "cors" });
    if (!cdnRes.ok) {
      throw new Error(`导出图片下载失败 (HTTP ${cdnRes.status})`);
    }
    const blob = await cdnRes.blob();
    const resolvedName =
      typeof data.filename === "string" && data.filename
        ? data.filename
        : input.fallbackFilename;
    await downloadBlob(blob, resolvedName);
    return;
  }

  const blob = await res.blob();
  await downloadBlob(blob, input.fallbackFilename);
}
