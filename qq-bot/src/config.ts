import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const EnvSchema = z.object({
  QQ_BOT_APP_ID: z.string().trim().min(1, 'QQ_BOT_APP_ID is required'),
  QQ_BOT_APP_SECRET: z.string().trim().min(1, 'QQ_BOT_APP_SECRET is required'),
  QQ_BOT_MODE: z.enum(['ws', 'webhook']).default('ws'),
  QQ_API_BASE: z.string().url().default('https://api.bot.qq.com'),
  QQ_AUTH_URL: z
    .string()
    .url()
    .default('https://bots.qq.com/app/getAppAccessToken'),
  QQ_BOT_WEBHOOK_PORT: z.coerce.number().int().min(1).max(65535).default(3900),
  QQ_BOT_WEBHOOK_PATH: z.string().trim().min(1).default('/qq/webhook'),
  SCORE_HUB_API_BASE: z
    .string()
    .url()
    .default('https://api.maiscorehub.bakapiano.com'),
  SCORE_HUB_WEB_BASE: z
    .string()
    .url()
    .default('https://maiscorehub.bakapiano.com'),
  SCORE_HUB_CDN_BASE: z
    .string()
    .url()
    .default('https://cdn.maiscorehub.bakapiano.com'),
  QQ_BOT_INTERNAL_SECRET: z.string().trim().default(''),
  QQ_RECORD_FIXTURES: z
    .string()
    .optional()
    .transform((v) => v === '1' || v === 'true'),
  QQ_FIXTURES_DIR: z.string().trim().default('./test/fixtures/recorded'),
  QQ_ADMIN_OPENID: z.string().trim().default(''),
});

export type BotConfig = {
  appId: string;
  appSecret: string;
  mode: 'ws' | 'webhook';
  qqApiBase: string;
  qqAuthUrl: string;
  webhookPort: number;
  webhookPath: string;
  scoreHubApiBase: string;
  scoreHubWebBase: string;
  scoreHubCdnBase: string;
  internalSecret: string;
  recordFixtures: boolean;
  fixturesDir: string;
  adminOpenId: string;
};

export function loadDotEnv(filePath = path.resolve(process.cwd(), '.env')): void {
  if (!fs.existsSync(filePath)) {return;}
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {continue;}
    const eq = line.indexOf('=');
    if (eq <= 0) {continue;}
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const parsed = EnvSchema.parse(env);
  return {
    appId: parsed.QQ_BOT_APP_ID,
    appSecret: parsed.QQ_BOT_APP_SECRET,
    mode: parsed.QQ_BOT_MODE,
    qqApiBase: stripTrailingSlash(parsed.QQ_API_BASE),
    qqAuthUrl: parsed.QQ_AUTH_URL,
    webhookPort: parsed.QQ_BOT_WEBHOOK_PORT,
    webhookPath: parsed.QQ_BOT_WEBHOOK_PATH.startsWith('/')
      ? parsed.QQ_BOT_WEBHOOK_PATH
      : `/${parsed.QQ_BOT_WEBHOOK_PATH}`,
    scoreHubApiBase: stripTrailingSlash(parsed.SCORE_HUB_API_BASE),
    scoreHubWebBase: stripTrailingSlash(parsed.SCORE_HUB_WEB_BASE),
    scoreHubCdnBase: stripTrailingSlash(parsed.SCORE_HUB_CDN_BASE),
    internalSecret: parsed.QQ_BOT_INTERNAL_SECRET,
    recordFixtures: parsed.QQ_RECORD_FIXTURES,
    fixturesDir: parsed.QQ_FIXTURES_DIR,
    adminOpenId: parsed.QQ_ADMIN_OPENID,
  };
}
