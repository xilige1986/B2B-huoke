import axios from 'axios';
import { SearchResult } from '../../types';
import { logger } from '../../core/logger';
import { withRetry, isTransientError } from '../../core/concurrency';
import { withCache, cacheKey, recordSerpCall } from '../../core/cache';
import { loadIndustry, getBlockedDomains, IndustryProfile } from '../../core/industry';

// 兼容旧入口：默认导出矿业模板常量
const defaultIndustry = loadIndustry('mining');
export const MINING_KEYWORDS = defaultIndustry.keywords;
export const BLOCKED_DOMAINS = getBlockedDomains(defaultIndustry);
export const TARGET_MARKETS = defaultIndustry.markets;

function hasRealKey(key?: string): boolean {
  return !!key && !key.startsWith('your-') && !key.includes('xxxx');
}

// 一旦 Serper 提示额度/限流，本进程后续查询直接走 SerpApi，避免反复撞墙浪费时间
let serperUnavailable = false;

function searchProviderName(): string {
  if (!serperUnavailable && hasRealKey(process.env.SERPER_API_KEY)) return 'serper';
  return 'serpapi';
}

export interface SearchParams {
  /** Google gl 参数（ISO 国家码，如 DE） */
  gl?: string;
  /** Google hl 参数（界面语言，如 en） */
  hl?: string;
  /** 标准 URL 模式：q 即用户原词，不追加市场名与 -site: 排除 */
  standardUrl?: boolean;
}

function isQuotaError(err: any): boolean {
  const status = err?.response?.status;
  const body = typeof err?.response?.data === 'string'
    ? err.response.data
    : JSON.stringify(err?.response?.data || '');
  return status === 429 || status === 403 || /quota|credit|limit|exhaust|billing/i.test(`${err?.message || ''} ${body}`);
}

function shouldRetrySerp(err: any): boolean {
  // 429 / 403 多为额度耗尽，重试只会继续消耗，直接交给回退通道
  return !isQuotaError(err) && isTransientError(err);
}

async function callSerper(query: string, num: number, hl: string, gl?: string): Promise<SearchResult[]> {
  const key = process.env.SERPER_API_KEY!;
  const res = await withRetry(() => {
    recordSerpCall('serper');
    return axios.post(
      'https://google.serper.dev/search',
      { q: query, num, hl, ...(gl ? { gl } : {}) },
      { headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' }, timeout: 15000 }
    );
  }, { retries: 1, baseDelayMs: 600, shouldRetry: shouldRetrySerp });
  return (res.data.organic || []).map((item: any) => ({
    title: item.title || '',
    url: item.link || '',
    snippet: item.snippet || '',
  }));
}

async function callSerpApi(query: string, num: number, hl: string, gl?: string): Promise<SearchResult[]> {
  const key = process.env.SERPAPI_KEY!;
  const res = await withRetry(() => {
    recordSerpCall('serpapi');
    return axios.get('https://serpapi.com/search', {
      params: { api_key: key, engine: 'google', q: query, num, hl, ...(gl ? { gl } : {}) },
      timeout: 15000,
    });
  }, { retries: 1, baseDelayMs: 600, shouldRetry: shouldRetrySerp });
  return (res.data.organic_results || []).map((item: any) => ({
    title: item.title || '',
    url: item.link || '',
    snippet: item.snippet || '',
  }));
}

// 统一 Google 搜索入口：优先 Serper，额度耗尽自动切 SerpApi
async function searchSerp(
  query: string,
  num: number,
  hl: string,
  gl?: string
): Promise<SearchResult[]> {
  if (!serperUnavailable && hasRealKey(process.env.SERPER_API_KEY)) {
    try {
      return await callSerper(query, num, hl, gl);
    } catch (err: any) {
      if (!hasRealKey(process.env.SERPAPI_KEY) || !isQuotaError(err)) throw err;
      serperUnavailable = true;
      logger.warn('Serper quota/rate limited, switching to SerpApi', { reason: err.message });
      return callSerpApi(query, num, hl, gl);
    }
  }

  if (hasRealKey(process.env.SERPAPI_KEY)) {
    return callSerpApi(query, num, hl, gl);
  }

  throw new Error('No available search API key. Set SERPER_API_KEY or SERPAPI_KEY in .env');
}

/** 可选的深度联系方式补全：每次仅 1 次定向查询（默认不使用，由 AI 复核已抓正文代替） */
export async function searchCompanyContact(
  companyName: string,
  domain?: string
): Promise<string> {
  return withCache('search', cacheKey('contact', companyName, domain, searchProviderName()), async () => {
    const query = domain
      ? `site:${domain} contact email phone`
      : `"${companyName}" email contact phone`;
    const results = await searchSerp(query, 5, 'en', domain ? undefined : 'us').catch(() => []);
    return results.map(item => `${item.snippet || ''} ${item.title || ''}`).join(' ');
  }, { shouldCache: text => text.length > 0 });
}

export async function searchGoogle(
  keyword: string,
  market: string,
  maxResults: number = 10,
  industry?: IndustryProfile,
  params: SearchParams = {}
): Promise<SearchResult[]> {
  const { gl, hl, standardUrl } = params;
  const effectiveGl = (gl || (standardUrl ? undefined : 'us')).toUpperCase() || undefined;
  const effectiveHl = hl || (standardUrl ? 'en' : 'es');

  let query: string;
  if (standardUrl) {
    query = keyword.trim();
  } else {
    // Serper 免费账户在 num>10 且带 -site: 时返回 400；此时改由本地 blockedDomains 过滤
    const useExclusion = !(searchProviderName() === 'serper' && maxResults > 10);
    const exclusion = useExclusion
      ? getBlockedDomains(industry).map(d => `-site:${d}`).join(' ')
      : '';
    query = [keyword.trim(), market.trim(), exclusion].filter(Boolean).join(' ');
  }

  logger.info(`Searching`, {
    keyword, market, q: query, gl: effectiveGl, hl: effectiveHl, num: maxResults,
    mode: standardUrl ? 'google-url' : 'market',
  });

  const cacheK = cacheKey('google', query, effectiveGl, effectiveHl, maxResults, searchProviderName());

  try {
    const results = await withCache('search', cacheK, () =>
      searchSerp(query, maxResults, effectiveHl, effectiveGl),
      { shouldCache: r => r.length > 0 }
    );
    logger.info(`Results`, { keyword, market, count: results.length });
    return results;
  } catch (err: any) {
    logger.warn(`Search failed`, { keyword, market, error: err.message });
    return [];
  }
}
