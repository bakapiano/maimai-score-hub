import { fetchWithRetry } from '../platform/qq-client.js';
import type { CatalogChart, CatalogMusic } from './types.js';

export type PlatePlan = 'jiang' | 'ji' | 'wuwu' | 'shen';

const VERSION_ALIAS_MAP: Record<string, string> = {
  真: 'maimai',
  真代: 'maimai',
  超: 'green',
  超代: 'green',
  檄: 'green+',
  檄代: 'green+',
  橙: 'orange',
  橙代: 'orange',
  晓: 'orange+',
  暁: 'orange+',
  晓代: 'orange+',
  桃: 'pink',
  桃代: 'pink',
  樱: 'pink+',
  櫻: 'pink+',
  樱代: 'pink+',
  紫: 'murasaki',
  紫代: 'murasaki',
  堇: 'murasaki+',
  菫: 'murasaki+',
  堇代: 'murasaki+',
  白: 'milk',
  白代: 'milk',
  雪: 'milk+',
  雪代: 'milk+',
  辉: 'finale',
  輝: 'finale',
  辉代: 'finale',
  熊: '舞萌DX',
  华: '舞萌DX',
  華: '舞萌DX',
  熊华: '舞萌DX',
  熊華: '舞萌DX',
  爽: '舞萌DX 2021',
  煌: '舞萌DX 2021',
  爽煌: '舞萌DX 2021',
  宙: '舞萌DX 2022',
  星: '舞萌DX 2022',
  宙星: '舞萌DX 2022',
  祭: '舞萌DX 2023',
  祝: '舞萌DX 2023',
  祭祝: '舞萌DX 2023',
  双: '舞萌DX 2024',
  宴: '舞萌DX 2024',
  双宴: '舞萌DX 2024',
  镜: '舞萌DX 2025',
  鏡: '舞萌DX 2025',
  彩: '舞萌DX 2025',
  镜彩: '舞萌DX 2025',
  舞: '__mai__',
  舞代: '__mai__',
  '2021': '舞萌DX 2021',
  '2022': '舞萌DX 2022',
  '2023': '舞萌DX 2023',
  '2024': '舞萌DX 2024',
  '2025': '舞萌DX 2025',
  '2026': '舞萌DX 2026',
  '2027': '舞萌DX 2027',
};

const PLAN_ALIAS_MAP: Record<string, PlatePlan> = {
  将: 'jiang',
  將: 'jiang',
  极: 'ji',
  極: 'ji',
  舞舞: 'wuwu',
  神: 'shen',
};

export const PLATE_DISPLAY_PLAN: Record<PlatePlan, string> = {
  jiang: '将',
  ji: '极',
  wuwu: '舞舞',
  shen: '神',
};

export function parsePlateQuery(raw: string): {
  version: string;
  plan: PlatePlan;
  label: string;
} | null {
  const cleaned = raw.trim().replace(/(完成表|进度|牌子)$/u, '').trim();
  if (!cleaned) {return null;}

  if (cleaned === '霸者' || cleaned === '覇者' || cleaned === '霸') {
    return { version: '__mai__', plan: 'jiang', label: '霸者' };
  }

  for (const planSuffix of ['舞舞', '将', '將', '极', '極', '神']) {
    if (cleaned.endsWith(planSuffix)) {
      const verPart = cleaned.slice(0, -planSuffix.length).trim();
      const version = VERSION_ALIAS_MAP[verPart] ?? verPart;
      if (!version) {return null;}
      const plan = PLAN_ALIAS_MAP[planSuffix];
      return {
        version,
        plan,
        label: `${verPart || version}${PLATE_DISPLAY_PLAN[plan]}`,
      };
    }
  }

  // Only version given, default to 将
  if (VERSION_ALIAS_MAP[cleaned]) {
    return {
      version: VERSION_ALIAS_MAP[cleaned],
      plan: 'jiang',
      label: `${cleaned}将`,
    };
  }

  return null;
}

export const DIFF_LABELS = ['BAS', 'ADV', 'EXP', 'MAS', 'Re:MAS'] as const;

export function parseDifficultyChar(raw: string): number | null {
  const c = raw.trim().toLowerCase();
  if (c === '绿' || c === 'bas' || c === 'basic') {return 0;}
  if (c === '黄' || c === 'adv' || c === 'advanced') {return 1;}
  if (c === '红' || c === 'exp' || c === 'expert') {return 2;}
  if (c === '紫' || c === 'mas' || c === 'master') {return 3;}
  if (c === '白' || c === 'rem' || c === 're:mas' || c === 'remaster') {return 4;}
  return null;
}

export type ConstantChartMatch = {
  music: CatalogMusic;
  chartIndex: number;
  chart: CatalogChart;
  detailLevel: number;
};

export class MusicCatalog {
  private readonly apiBase: string;
  private loadedAt = 0;
  private musics: CatalogMusic[] = [];
  private byId = new Map<string, CatalogMusic>();
  private aliasesById = new Map<string, string[]>();

  constructor(apiBase: string) {
    this.apiBase = apiBase.replace(/\/+$/, '');
  }

  /** Used in tests to inject deterministic catalog data without HTTP calls. */
  loadStatic(
    musics: CatalogMusic[],
    aliases: Array<{ musicId: string; aliases: string[] }> = [],
  ): void {
    this.musics = musics;
    this.byId = new Map(musics.map((m) => [String(m.id), m]));
    this.aliasesById = new Map(
      aliases.map((a) => [String(a.musicId), a.aliases]),
    );
    this.loadedAt = Date.now();
  }

  async ensureLoaded(maxAgeMs = 10 * 60_000): Promise<void> {
    if (this.musics.length > 0 && Date.now() - this.loadedAt < maxAgeMs) {
      return;
    }
    const musicRes = await fetchWithRetry(`${this.apiBase}/api/v1/catalog/music`);
    if (!musicRes.ok) {
      throw new Error(`Failed to fetch music catalog (${musicRes.status})`);
    }
    const musics = (await musicRes.json()) as CatalogMusic[];
    const aliasesList: Array<{ musicId: string; aliases: string[] }> = [];
    try {
      const aliasRes = await fetchWithRetry(
        `${this.apiBase}/api/v1/catalog/music/aliases`,
      );
      if (aliasRes.ok) {
        const json = (await aliasRes.json()) as
          | Array<{ musicId: string; aliases: string[] }>
          | { aliases?: Array<{ musicId: string; aliases: string[] }> };
        const arr = Array.isArray(json) ? json : (json.aliases ?? []);
        for (const row of arr) {
          if (row?.musicId && Array.isArray(row.aliases)) {
            aliasesList.push(row);
          }
        }
      }
    } catch {
      // Keep running with title search if alias endpoint temporarily fails
    }
    this.loadStatic(musics, aliasesList);
  }

  getAll(): CatalogMusic[] {
    return this.musics;
  }

  getById(id: string): CatalogMusic | undefined {
    return this.byId.get(String(id));
  }

  getAliases(id: string): string[] {
    return this.aliasesById.get(String(id)) ?? [];
  }

  search(rawQuery: string, limit = 5): CatalogMusic[] {
    const q = rawQuery.trim().toLowerCase();
    if (!q) {return [];}
    const exact = this.byId.get(q);
    if (exact) {return [exact];}

    const scored: Array<{ music: CatalogMusic; score: number }> = [];
    for (const music of this.musics) {
      const title = String(music.title ?? '').toLowerCase();
      const aliases = this.getAliases(music.id).map((a) => a.toLowerCase());
      let score = 0;
      if (title === q) {score = 100;}
      else if (aliases.includes(q)) {score = 95;}
      else if (title.startsWith(q)) {score = 80;}
      else if (title.includes(q)) {score = 60;}
      else if (aliases.some((a) => a.includes(q))) {score = 50;}
      if (score > 0) {
        scored.push({ music, score });
      }
    }
    scored.sort(
      (a, b) => b.score - a.score || Number(b.music.id) - Number(a.music.id),
    );
    return scored.slice(0, limit).map((x) => x.music);
  }

  findByConstantRange(
    minDs: number,
    maxDs: number,
  ): ConstantChartMatch[] {
    const low = Math.min(minDs, maxDs) - 1e-6;
    const high = Math.max(minDs, maxDs) + 1e-6;
    const matches: ConstantChartMatch[] = [];
    for (const music of this.musics) {
      if (music.type === 'utage') {continue;}
      const charts = music.charts ?? [];
      charts.forEach((chart, idx) => {
        const ds = Number(chart.detailLevel);
        if (Number.isFinite(ds) && ds >= low && ds <= high) {
          matches.push({ music, chartIndex: idx, chart, detailLevel: ds });
        }
      });
    }
    matches.sort(
      (a, b) =>
        b.detailLevel - a.detailLevel ||
        Number(b.music.id) - Number(a.music.id),
    );
    return matches;
  }

  randomSong(rawFilter = ''): { music: CatalogMusic; chartIndex?: number } | null {
    const filter = rawFilter.trim();
    const candidates = this.musics.filter((m) => m.type !== 'utage');
    if (candidates.length === 0) {return null;}

    if (!filter) {
      return { music: candidates[Math.floor(Math.random() * candidates.length)] };
    }

    const diffMatch = filter.match(/^([绿黄红紫白])?\s*(\d{1,2}(?:\.\d|\+)?)$/);
    if (diffMatch) {
      const targetDiff = diffMatch[1] ? parseDifficultyChar(diffMatch[1]) : null;
      const targetLevel = diffMatch[2];
      const matches: Array<{ music: CatalogMusic; chartIndex: number }> = [];
      for (const m of candidates) {
        (m.charts ?? []).forEach((c, idx) => {
          if (targetDiff !== null && idx !== targetDiff) {return;}
          if (targetLevel.includes('.')) {
            const ds = Number(targetLevel);
            if (Math.abs(Number(c.detailLevel) - ds) < 1e-6) {
              matches.push({ music: m, chartIndex: idx });
            }
          } else if (String(c.level ?? '') === targetLevel) {
            matches.push({ music: m, chartIndex: idx });
          }
        });
      }
      if (matches.length === 0) {return null;}
      return matches[Math.floor(Math.random() * matches.length)];
    }

    return { music: candidates[Math.floor(Math.random() * candidates.length)] };
  }
}
