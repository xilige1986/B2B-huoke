// Google 标准搜索 URL 参数：https://www.google.com/search?q=...&gl=DE&hl=en&num=10
import fs from 'fs';
import path from 'path';

export interface GoogleSearchParams {
  q: string;
  gl?: string;
  hl?: string;
  num?: number;
}

export interface GoogleCountry {
  code: string;
  zh: string;
  en: string;
}

/** 与面板服务端共用同一份国家配置：config/google-countries.json */
export const GOOGLE_COUNTRIES: GoogleCountry[] = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../config/google-countries.json'), 'utf-8')
);

export const GOOGLE_LANGUAGES: Array<{ code: string; name: string }> = [
  { code: 'en', name: '英语 (en)' },
  { code: 'es', name: '西班牙语 (es)' },
  { code: 'de', name: '德语 (de)' },
  { code: 'fr', name: '法语 (fr)' },
  { code: 'pt', name: '葡萄牙语 (pt)' },
  { code: 'it', name: '意大利语 (it)' },
  { code: 'id', name: '印尼语 (id)' },
  { code: 'nl', name: '荷兰语 (nl)' },
  { code: 'tr', name: '土耳其语 (tr)' },
  { code: 'vi', name: '越南语 (vi)' },
  { code: 'zh-CN', name: '简体中文 (zh-CN)' },
  { code: 'ja', name: '日语 (ja)' },
  { code: 'ko', name: '韩语 (ko)' },
  { code: 'ar', name: '阿拉伯语 (ar)' },
  { code: 'ru', name: '俄语 (ru)' },
];

export const NUM_OPTIONS = [10, 20, 30, 50, 100];

const MARKET_ALIASES: Record<string, string> = {
  'united states': 'US', usa: 'US', us: 'US',
  'united kingdom': 'GB', uk: 'GB', britain: 'GB',
  'united arab emirates': 'AE', uae: 'AE',
  'south africa': 'ZA', 'south korea': 'KR', korea: 'KR',
  'viet nam': 'VN', espana: 'ES', Deutschland: 'DE',
  'saudi': 'SA', holland: 'NL', '印尼': 'ID',
};

const MARKET_TO_GL: Record<string, string> = {};
for (const c of GOOGLE_COUNTRIES) {
  MARKET_TO_GL[c.code.toLowerCase()] = c.code;
  MARKET_TO_GL[c.en.toLowerCase()] = c.code;
  MARKET_TO_GL[c.zh.toLowerCase()] = c.code;
}
for (const [alias, code] of Object.entries(MARKET_ALIASES)) {
  MARKET_TO_GL[alias.toLowerCase()] = code;
}

const GL_TO_EN_NAME: Record<string, string> = Object.fromEntries(
  GOOGLE_COUNTRIES.map(c => [c.code, c.en])
);

const GL_TO_ZH_NAME: Record<string, string> = Object.fromEntries(
  GOOGLE_COUNTRIES.map(c => [c.code, c.zh])
);

const GL_TO_LANGUAGE: Record<string, string> = {
  US: 'en', GB: 'en', AU: 'en', CA: 'en', IN: 'en', ZA: 'en', NG: 'en', KE: 'en', GH: 'en',
  DE: 'de', AT: 'de', CH: 'de',
  FR: 'fr', BE: 'fr',
  ES: 'es', MX: 'es', PE: 'es', CL: 'es', CO: 'es', AR: 'es', BO: 'es', EC: 'es', VE: 'es',
  IT: 'it', NL: 'nl', PL: 'pl', SE: 'sv',
  BR: 'pt', PT: 'pt',
  ID: 'id', TR: 'tr', VN: 'vi', PH: 'en', EG: 'ar', MY: 'en', AE: 'ar', SA: 'ar',
  JP: 'ja', KR: 'ko', CN: 'zh-CN',
};

/** 国家名 / 市场名 / ISO 码 → ISO 3166-1 alpha-2 大写码；未知返回 undefined */
export function countryCodeForMarket(market?: string): string | undefined {
  if (!market) return undefined;
  return MARKET_TO_GL[market.trim().toLowerCase()];
}

/** gl → 英文市场名（供西语判定、CSV 标签、国家识别使用） */
export function marketNameForCode(gl?: string): string | undefined {
  return gl ? GL_TO_EN_NAME[gl.toUpperCase()] : undefined;
}

/** gl → 中文国家名（供面板展示） */
export function marketZhNameForCode(gl?: string): string | undefined {
  return gl ? GL_TO_ZH_NAME[gl.toUpperCase()] : undefined;
}

export function languageForGl(gl?: string): string {
  return (gl && GL_TO_LANGUAGE[gl.toUpperCase()]) || 'en';
}

export function isValidGl(gl: string): boolean {
  return /^[A-Za-z]{2}$/.test(gl);
}

export function isValidHl(hl: string): boolean {
  return /^[A-Za-z]{2}(-[A-Za-z]{2})?$/.test(hl);
}

export function normalizeNum(num: unknown, fallback = 10): number {
  const n = Number(num);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(100, Math.round(n)));
}

/** 解析 Google 标准搜索 URL，支持 www.google.com / google.xxx/search?q=... */
export function parseGoogleSearchUrl(raw: string): GoogleSearchParams | null {
  const text = String(raw || '').trim();
  if (!text) return null;
  const withProtocol = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  try {
    const u = new URL(withProtocol);
    if (!/(^|\.)google\.[a-z.]+$/i.test(u.hostname)) return null;
    if (u.pathname !== '/' && !/\/search\/?$/i.test(u.pathname)) return null;
    const q = u.searchParams.get('q')?.trim();
    if (!q) return null;
    const gl = u.searchParams.get('gl')?.trim().toUpperCase();
    const hl = u.searchParams.get('hl')?.trim();
    const num = u.searchParams.get('num');
    return {
      q,
      ...(gl && isValidGl(gl) ? { gl } : {}),
      ...(hl && isValidHl(hl) ? { hl } : {}),
      ...(num ? { num: normalizeNum(num, 10) } : {}),
    };
  } catch {
    return null;
  }
}

export function buildGoogleSearchUrl(params: GoogleSearchParams): string {
  const u = new URL('https://www.google.com/search');
  u.searchParams.set('q', params.q);
  if (params.gl) u.searchParams.set('gl', params.gl.toUpperCase());
  if (params.hl) u.searchParams.set('hl', params.hl);
  if (params.num) u.searchParams.set('num', String(normalizeNum(params.num, 10)));
  // Google 标准 URL 用 + 连接空格
  return u.toString().replace(/%20/g, '+');
}
