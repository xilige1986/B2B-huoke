/** 行业模板加载器：配置来自 config/industries/*.json，可用 INDUSTRY / --industry 切换 */
import fs from 'fs';
import path from 'path';
import { logger } from './logger';

export interface SupplierSkipPattern {
  pattern: string;
  reason: string;
}

export interface IndustryProfile {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  markets: string[];
  defaultMarkets: string[];
  blockedDomains: string[];
  genericCompanyWords: string[];
  supplierSkipPatterns: SupplierSkipPattern[];
  priceInquiryPatterns: string[];
  aiContext: string;
  aiProductExamples: string;
  emailProductFallback: { es: string; en: string };
  linkedinKeyword: string;
  spanishMarkets: string[];
}

export const BASE_BLOCKED_DOMAINS = [
  'youtube.com', 'tiktok.com', 'alibaba.com', 'instagram.com',
  'facebook.com', 'amazon.com', 'aliexpress.com', 'made-in-china.com',
  'tradekey.com', 'twitter.com', 'linkedin.com',
];

export const INDUSTRIES_DIR = path.resolve(__dirname, '../../config/industries');
export const PROJECT_ROOT = path.resolve(__dirname, '../..');
const loaded = new Map<string, IndustryProfile>();

function normalizeProfile(raw: any, fallback: IndustryProfile): IndustryProfile {
  return {
    id: String(raw.id || fallback.id),
    name: String(raw.name || fallback.name),
    description: String(raw.description || fallback.description),
    keywords: Array.isArray(raw.keywords) && raw.keywords.length ? raw.keywords.map(String) : fallback.keywords,
    markets: Array.isArray(raw.markets) && raw.markets.length ? raw.markets.map(String) : fallback.markets,
    defaultMarkets: Array.isArray(raw.defaultMarkets) && raw.defaultMarkets.length ? raw.defaultMarkets.map(String) : fallback.defaultMarkets,
    blockedDomains: Array.isArray(raw.blockedDomains) ? raw.blockedDomains.map(String) : [],
    genericCompanyWords: Array.isArray(raw.genericCompanyWords) ? raw.genericCompanyWords.map((w: string) => w.trim().toLowerCase()).filter(Boolean) : fallback.genericCompanyWords,
    supplierSkipPatterns: Array.isArray(raw.supplierSkipPatterns) ? raw.supplierSkipPatterns : fallback.supplierSkipPatterns,
    priceInquiryPatterns: Array.isArray(raw.priceInquiryPatterns) && raw.priceInquiryPatterns.length ? raw.priceInquiryPatterns.map(String) : fallback.priceInquiryPatterns,
    aiContext: String(raw.aiContext || fallback.aiContext),
    aiProductExamples: String(raw.aiProductExamples || fallback.aiProductExamples),
    emailProductFallback: {
      es: String(raw.emailProductFallback?.es || fallback.emailProductFallback.es),
      en: String(raw.emailProductFallback?.en || fallback.emailProductFallback.en),
    },
    linkedinKeyword: String(raw.linkedinKeyword || fallback.linkedinKeyword),
    spanishMarkets: Array.isArray(raw.spanishMarkets) && raw.spanishMarkets.length ? raw.spanishMarkets.map(String) : fallback.spanishMarkets,
  };
}

function loadProfileFile(file: string, fallback: IndustryProfile): IndustryProfile {
  const cached = loaded.get(file);
  if (cached) return cached;
  const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
  const profile = normalizeProfile(raw, fallback);
  loaded.set(file, profile);
  return profile;
}

function builtInFallback(): IndustryProfile {
  const file = path.join(INDUSTRIES_DIR, 'mining.json');
  if (fs.existsSync(file)) {
    return normalizeProfile(JSON.parse(fs.readFileSync(file, 'utf-8')), {
      id: 'mining', name: '矿业设备 / 破碎机', description: '',
      keywords: [], markets: [], defaultMarkets: [], blockedDomains: [],
      genericCompanyWords: [], supplierSkipPatterns: [], priceInquiryPatterns: [],
      aiContext: 'mining/quarry equipment', aiProductExamples: '',
      emailProductFallback: { es: '', en: '' }, linkedinKeyword: '', spanishMarkets: [],
    });
  }
  throw new Error('Industry config not found: config/industries/mining.json');
}

export function listIndustries(): IndustryProfile[] {
  if (!fs.existsSync(INDUSTRIES_DIR)) return [builtInFallback()];
  return fs.readdirSync(INDUSTRIES_DIR)
    .filter(f => f.toLowerCase().endsWith('.json'))
    .sort()
    .map(f => {
      try {
        return loadProfileFile(path.join(INDUSTRIES_DIR, f), builtInFallback());
      } catch (err: any) {
        logger.warn(`Invalid industry config ${f}: ${err.message}`);
        return null;
      }
    })
    .filter(Boolean) as IndustryProfile[];
}

/** id 可以是内置行业名（如 chemicals），也可以是自定义 JSON 文件路径 */
export function loadIndustry(id?: string): IndustryProfile {
  const fallback = builtInFallback();
  const raw = (id || process.env.INDUSTRY || fallback.id).trim();
  if (!raw || raw === fallback.id) return fallback;

  const file = /[\\/]|\.json$/i.test(raw)
    ? path.resolve(PROJECT_ROOT, raw)
    : path.join(INDUSTRIES_DIR, `${raw.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);

  if (!fs.existsSync(file)) {
    logger.warn(`Industry "${raw}" not found, falling back to "${fallback.id}"`);
    return fallback;
  }
  try {
    return loadProfileFile(file, fallback);
  } catch (err: any) {
    logger.warn(`Failed to load industry "${raw}": ${err.message}`);
    return fallback;
  }
}

export function getIndustry(): IndustryProfile {
  return loadIndustry();
}

export function getBlockedDomains(industry?: IndustryProfile): string[] {
  const extra = industry?.blockedDomains || [];
  return [...new Set([...BASE_BLOCKED_DOMAINS, ...extra.map(d => d.toLowerCase().replace(/^www\./, ''))])];
}
