export const MAX_ERROR_MESSAGE_LENGTH = 300;
export const MAX_ERROR_STACK_LENGTH = 1500;

const CHUNK_LOAD_ERROR_PATTERN =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading chunk .* failed/i;

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  return "name" in err && (err as { name?: unknown }).name === "AbortError";
}

export function isChunkLoadError(err: unknown): boolean {
  if (!err) {
    return false;
  }
  if (typeof err === "object" && "name" in err) {
    if ((err as { name?: unknown }).name === "ChunkLoadError") {
      return true;
    }
  }
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "object" && "message" in err
        ? String((err as { message?: unknown }).message ?? "")
        : String(err);
  return CHUNK_LOAD_ERROR_PATTERN.test(message);
}

export function isOpaqueCrossOriginScriptError(event: ErrorEvent): boolean {
  return (
    !event.error &&
    !event.filename &&
    !event.lineno &&
    !event.colno &&
    /^Script error\.?$/i.test((event.message || "").trim())
  );
}

export function truncateText(value: string, maxLength: number): string {
  if (!value) {
    return "";
  }
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

export function hashString(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(16);
}

function safeStringify(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "";
  }
}

export function extractErrorDetails(
  err: unknown,
  fallbackName: string,
): { name: string; message: string; stack: string } {
  if (err instanceof Error) {
    return {
      name: err.name || fallbackName,
      message: err.message || "",
      stack: err.stack || "",
    };
  }
  if (err && typeof err === "object") {
    const record = err as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
    };
    return {
      name:
        typeof record.name === "string" && record.name
          ? record.name
          : fallbackName,
      message:
        typeof record.message === "string"
          ? record.message
          : safeStringify(err),
      stack: typeof record.stack === "string" ? record.stack : "",
    };
  }
  return {
    name: fallbackName,
    message: err === undefined || err === null ? "" : String(err),
    stack: "",
  };
}
