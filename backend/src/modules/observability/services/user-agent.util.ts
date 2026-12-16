export interface ParsedUserAgent {
  browser?: string;
  browserVersion?: string;
  chromiumVersion?: string;
  os?: string;
  osVersion?: string;
  deviceModel?: string;
  isWebView?: boolean;
  appClientVersion?: string;
  userAgent?: string;
}

const BROWSER_RULES: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'wechat', pattern: /\bMicroMessenger\/([\d.]+)/i },
  { name: 'qq', pattern: /\bQQ\/([\d.]+)/i },
  { name: 'edge', pattern: /\bEdg(?:A|iOS)?\/([\d.]+)/i },
  { name: 'huawei', pattern: /\bHuaweiBrowser\/([\d.]+)/i },
  { name: 'vivo', pattern: /\bVivoBrowser\/([\d.]+)/i },
  { name: 'oppo', pattern: /\bHeyTapBrowser\/([\d.]+)/i },
  { name: 'xiaomi', pattern: /\bMiuiBrowser\/([\d.]+)/i },
  { name: 'quark', pattern: /\bQuark\/([\d.]+)/i },
  { name: 'uc', pattern: /\bUCBrowser\/([\d.]+)/i },
  { name: 'firefox', pattern: /\b(?:Firefox|FxiOS)\/([\d.]+)/i },
  { name: 'chrome', pattern: /\b(?:Chrome|CriOS)\/([\d.]+)/i },
  { name: 'safari', pattern: /\bVersion\/([\d.]+).*\bSafari\//i },
];

export function parseUserAgent(raw?: string | null): ParsedUserAgent {
  if (typeof raw !== 'string') {
    return {};
  }
  const ua = raw.trim();
  if (!ua) {
    return {};
  }

  const parsed: ParsedUserAgent = {
    userAgent: ua.length > 512 ? ua.slice(0, 512) : ua,
  };

  for (const rule of BROWSER_RULES) {
    const match = ua.match(rule.pattern);
    if (match) {
      parsed.browser = rule.name;
      parsed.browserVersion = match[1];
      break;
    }
  }

  const chromeMatch = ua.match(/\b(?:Chrome|CriOS)\/(\d+)(?:\.[\d.]+)?/i);
  if (chromeMatch) {
    parsed.chromiumVersion = chromeMatch[1];
  }

  const appClientMatch = ua.match(/\b(MaiScoreHub(?:Android|iOS)\/[\w.-]+)/i);
  if (appClientMatch) {
    parsed.appClientVersion = appClientMatch[1];
  }

  parsed.isWebView =
    /\bwv\b/i.test(ua) ||
    /\bMicroMessenger\//i.test(ua) ||
    Boolean(parsed.appClientVersion);

  const androidMatch = ua.match(/\bAndroid\s+([\d.]+)/i);
  if (androidMatch) {
    parsed.os = 'android';
    parsed.osVersion = androidMatch[1];
    const model = extractAndroidModel(ua);
    if (model) {
      parsed.deviceModel = model;
    }
  } else {
    const iosMatch = ua.match(
      /\b(iPhone|iPad|iPod)\b[^)]*?(?:CPU (?:iPhone )?OS|OS)\s+([\d_]+)/i,
    );
    if (iosMatch) {
      parsed.os = 'ios';
      parsed.deviceModel = iosMatch[1];
      parsed.osVersion = iosMatch[2].replace(/_/g, '.');
    } else {
      const winMatch = ua.match(/\bWindows NT\s+([\d.]+)/i);
      if (winMatch) {
        parsed.os = 'windows';
        parsed.osVersion = winMatch[1];
      } else {
        const macMatch = ua.match(/\bMac OS X\s+([\d_]+)/i);
        if (macMatch) {
          parsed.os = 'macos';
          parsed.osVersion = macMatch[1].replace(/_/g, '.');
        } else if (/\bLinux\b/i.test(ua)) {
          parsed.os = 'linux';
        }
      }
    }
  }

  return parsed;
}

function extractAndroidModel(ua: string): string | undefined {
  const parenMatch = ua.match(/\(([^)]+)\)/);
  if (!parenMatch) {
    return undefined;
  }
  const parts = parenMatch[1].split(';').map((part) => part.trim());
  const androidIdx = parts.findIndex((part) => /^Android\b/i.test(part));
  if (androidIdx < 0) {
    return undefined;
  }
  for (let i = androidIdx + 1; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part || /^wv$/i.test(part) || /^HarmonyOS$/i.test(part)) {
      continue;
    }
    if (/^[a-z]{2}(?:-[a-z]{2})?$/i.test(part)) {
      continue;
    }
    const model = part.replace(/\s+Build\/.*$/i, '').trim();
    if (model && model !== 'K') {
      return model.slice(0, 64);
    }
  }
  return undefined;
}
