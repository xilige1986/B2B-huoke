/**
 * 根据卖家产品与目标市场，用 AI 生成「买家自述型网页」的 Google 搜索词。
 *
 * 核心视角：Google 匹配的是网页文本，不是搜索者的意图日志。
 * 因此关键词不应模拟「买家在搜索框敲什么」（那会被卖家 SEO 页对冲），
 * 而应模拟「买家/贸易商在公开网页上怎么描述自己的采购需求或业务身份」。
 */
import axios from 'axios';
import { withCache, cacheKey } from '../../core/cache';
import { withRetry } from '../../core/concurrency';
import { loadIndustry, IndustryProfile } from '../../core/industry';
import { marketNameForCode } from '../../core/google-params';
import { getSellerProducts } from '../../core/seller-profile';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const usageStore = require('../../../server/usage-store') as {
  recordUsage: (entry: Record<string, unknown>) => void;
};

export type KeywordBucket = 'reseller' | 'purchase' | 'enduser';

export interface SuggestedKeyword {
  q: string;
  intent: string;
  bucket: KeywordBucket;
  pageType: string;
  lang: string;
}

export interface KeywordSuggestion {
  keywords: SuggestedKeyword[];
  language: string;
  market: string;
  source: 'products' | 'industry';
}

export interface KeywordSuggestParams {
  products?: string;
  industry?: string;
  gl?: string;
  hl?: string;
  /** 建议词的输出语言：ISO 语言代码（默认 en），或 auto 按 gl/hl 自动推导 */
  lang?: string;
  refresh?: boolean;
}

export const BUCKET_LABELS: Record<KeywordBucket, string> = {
  reseller: '贸易商 / 进口商自述',
  purchase: '明确采购 / 招标文书',
  enduser: '终端使用 / 选型讨论',
};

const LANG_BY_GL: Record<string, string> = {
  PE: 'Spanish', CL: 'Spanish', CO: 'Spanish', MX: 'Spanish', AR: 'Spanish',
  BO: 'Spanish', EC: 'Spanish', VE: 'Spanish', ES: 'Spanish',
  BR: 'Portuguese', PT: 'Portuguese',
  DE: 'German', AT: 'German', CH: 'German',
  FR: 'French', BE: 'French',
  IT: 'Italian', NL: 'Dutch', PL: 'Polish', SE: 'Swedish',
  ID: 'Indonesian', VN: 'Vietnamese', TH: 'Thai', TR: 'Turkish',
  JP: 'Japanese', KR: 'Korean', CN: 'Chinese',
  AE: 'Arabic and English', SA: 'Arabic and English', EG: 'Arabic and English',
  US: 'English', GB: 'English', CA: 'English', AU: 'English',
  GH: 'English', NG: 'English', ZA: 'English', KE: 'English',
  IN: 'English', PH: 'English', MY: 'English',
};

const LANG_NAME_BY_HL: Record<string, string> = {
  en: 'English', es: 'Spanish', de: 'German', fr: 'French', pt: 'Portuguese',
  it: 'Italian', nl: 'Dutch', tr: 'Turkish', vi: 'Vietnamese', id: 'Indonesian',
  pl: 'Polish', ar: 'Arabic', ja: 'Japanese', ko: 'Korean', zh: 'Chinese',
  ru: 'Russian', sv: 'Swedish', th: 'Thai',
};

function primaryLanguage(gl?: string, hl?: string): string {
  const fromHl = hl ? LANG_NAME_BY_HL[hl.split('-')[0].toLowerCase()] : '';
  if (fromHl) return fromHl;
  if (gl && LANG_BY_GL[gl.toUpperCase()]) return LANG_BY_GL[gl.toUpperCase()];
  return 'English and Spanish';
}

function resolveOutputLanguage(lang?: string, gl?: string, hl?: string): { name: string; iso: string } {
  const code = String(lang || 'en').trim().toLowerCase();
  if (code === 'auto') return { name: primaryLanguage(gl, hl), iso: (hl || '').split('-')[0].toLowerCase() };
  const iso = code.split('-')[0];
  const name = LANG_NAME_BY_HL[iso] || code;
  return { name, iso };
}

async function callDeepSeek(prompt: string): Promise<string> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY not set in .env');
  const res = await withRetry(() => axios.post(
    'https://api.deepseek.com/chat/completions',
    {
      model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.45,
      max_tokens: 1400,
      thinking: { type: 'disabled' },
    },
    {
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      timeout: 30000,
    }
  ));
  usageStore.recordUsage({
    type: 'ai',
    provider: 'deepseek',
    units: 1,
    promptTokens: res.data?.usage?.prompt_tokens || 0,
    completionTokens: res.data?.usage?.completion_tokens || 0,
    detail: 'keyword-suggest',
  });
  return res.data.choices?.[0]?.message?.content || '';
}

function normalizeBucket(value: any, index: number): KeywordBucket {
  const s = String(value || '').toLowerCase();
  if (s === 'reseller' || s === 'purchase' || s === 'enduser') return s;
  return index < 4 ? 'reseller' : index < 8 ? 'purchase' : 'enduser';
}

const DEFAULT_PAGE_TYPE: Record<KeywordBucket, string> = {
  reseller: '贸易商 / 进口商简介页',
  purchase: '招标 / 求购公告页',
  enduser: '技术讨论页面',
};

function extractKeywords(raw: string, outputIso = ''): SuggestedKeyword[] {
  const cleaned = raw.replace(/```json|```/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI 未返回有效 JSON');
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!Array.isArray(parsed?.keywords)) throw new Error('AI 返回缺少 keywords 数组');
  return parsed.keywords
    .map((item: any, index: number) => {
      const bucket = normalizeBucket(item?.bucket, index);
      const pageType = String(item?.pageType || '').trim().slice(0, 20);
      const intent = String(item?.intent || '').trim().slice(0, 16);
      return {
        q: String(item?.q || '').trim().replace(/\s+/g, ' '),
        intent: /[\u4e00-\u9fa5]/.test(intent) ? intent : '买家自述',
        bucket,
        pageType: /[\u4e00-\u9fa5]/.test(pageType) ? pageType : DEFAULT_PAGE_TYPE[bucket],
        lang: outputIso || String(item?.lang || '').trim().slice(0, 12),
      };
    })
    .filter((k: SuggestedKeyword) =>
      k.q.length >= 6 && k.q.length <= 160 && !/-site:|site:/i.test(k.q)
    )
    .slice(0, 12);
}

export async function suggestBuyerKeywords(params: KeywordSuggestParams = {}): Promise<KeywordSuggestion> {
  const industry: IndustryProfile = loadIndustry(params.industry);
  const products = (params.products || '').trim() || getSellerProducts();
  const source: 'products' | 'industry' = products ? 'products' : 'industry';
  const productDesc = products || industry.aiProductExamples || industry.description;
  const gl = (params.gl || '').trim().toUpperCase();
  const hl = (params.hl || '').trim();
  const market = gl ? (marketNameForCode(gl) || gl) : '';
  const output = resolveOutputLanguage(params.lang, gl, hl);
  const language = output.name;
  const model = process.env.DEEPSEEK_MODEL || 'deepseek-flash';

  // v2：买家自述型网页口径，与旧「搜索框语言」缓存隔离；输出语言纳入缓存键
  const key = cacheKey('buyer-keywords-v2', productDesc, gl, hl, language, model);
  return withCache('keyword', key, async () => {
    const langExamples = output.iso === 'en'
      ? `\nEnglish phrasing examples (follow this language exactly): "importer of crushing equipment", "distributor of ball mills", "tender for supply of jaw crusher", "jaw crusher capacity hard rock quarry".\n`
      : output.iso === 'zh'
        ? `\n中文措辞示例（"q" 必须为中文）："颚式破碎机进口商"、"球磨机经销商"、"圆锥破碎机采购招标"、"颚式破碎机产能选型"。\n`
        : '';
    const prompt = `You are a B2B export prospecting specialist who knows how Google indexes pages.

A supplier sells: ${productDesc}. (This may be written in Chinese; translate the product terms into the OUTPUT LANGUAGE.)
HARD REQUIREMENT — OUTPUT LANGUAGE FOR ALL 12 "q" STRINGS: ${language}.
Do NOT switch to the target country's native language. The Google gl parameter only filters which country's pages are searched; it does NOT change the query language. ${output.iso === 'en' ? 'Even for Peru, Brazil or Germany, all queries must be in English.' : ''}${output.iso === 'zh' ? 'Even for Peru, Brazil or Germany, all queries must be in Chinese.' : ''}
${market ? `Target market: ${market} (set via gl; NEVER put the country name in a query).` : 'Global market.'}${langExamples}
CRITICAL PREMISE: Google matches webpage TEXT, not what a buyer types into a search box.
If you write queries a buyer would type (e.g. "need jaw crusher supplier", "RFQ ball mill"), search engines mostly return supplier SEO landing pages that optimized for those exact queries — useless for buyer discovery.
Instead, write phrases that REAL BUYER / TRADER PAGES THEMSELVES contain in their titles or body text, so Google surfaces those pages.

Generate exactly 12 Google queries in 3 buckets (4 per bucket), ordered bucket by bucket:

1. bucket "reseller" (MOST IMPORTANT, list first): phrases an IMPORTER, DISTRIBUTOR, DEALER or TRADING COMPANY uses to describe THEIR OWN business in a company profile / About page / catalog introduction.
   Localized equivalents of: "importer of crushing equipment", "distributor of ball mills", "we import and distribute mining machinery", "trading company for mineral processing equipment".
   These pages declare buyer-side identity without being manufacturer ads.

2. bucket "purchase": phrases that appear in TENDER NOTICES, PROCUREMENT DOCUMENTS, WANTED-TO-BUY POSTS or RFQ announcements written by the buyer.
   Localized equivalents of: "tender for supply of jaw crusher", "purchase requirement for ball mill", "we are looking to buy crusher spare parts", "request for quotation mining equipment".

3. bucket "enduser": phrases mine owners, quarry operators, contractors and engineers use in TECHNICAL DISCUSSIONS, selection guides or operational questions about this equipment.
   Localized equivalents of: "jaw crusher capacity for hard rock", "ball mill liner wear life", "which crusher for granite quarry".

Rules:
- Product terms MUST be industry-accurate IN THE OUTPUT LANGUAGE (${language}) — use real trade terminology such as "jaw crusher / ball mill" in English, "trituradora de mandíbula / molino de bolas" in Spanish, "britador de mandíbula / moinho de bolas" in Portuguese, "颚式破碎机 / 球磨机" in Chinese; never literal Chinese translations or the target country's language when it differs from ${language}. Include specific models or sub-products from the seller's list when relevant.
- NEVER write seller promotional phrases: "for sale", "factory direct", "cheap price", "we manufacture", "in stock", "product catalog", "leading supplier".
- NEVER include a country name in the query, and NEVER use "-site:" or "site:" operators.
- 3-9 words per query (Chinese: 6-18 characters), natural and specific. EVERY "q" must be in ${language} (only product model numbers and proper nouns may stay as-is); NEVER mix languages. For "English and Spanish", write 8 English and 4 Spanish queries.
- "intent" and "pageType" MUST ALWAYS be short Chinese labels (intent <= 6 chars, pageType <= 12 chars), regardless of the output language. pageType describes the kind of webpage expected to contain this phrase.

Return ONLY a JSON object (no markdown, no explanation):
{
  "keywords": [
    {"q": "<query>", "intent": "<中文意图标签>", "bucket": "reseller|purchase|enduser", "pageType": "<预期召回的页面类型>", "lang": "<ISO 639-1 code>"}
  ]
}`;

    const raw = await callDeepSeek(prompt);
    const keywords = extractKeywords(raw, output.iso);
    if (!keywords.length) throw new Error('AI 未生成有效关键词，请重试');
    usageStore.recordUsage({
      type: 'keyword',
      provider: 'deepseek',
      units: keywords.length,
      detail: `language=${language}; gl=${gl || '-'}; keywords=${keywords.length}`,
    });
    return { keywords, language, market, source };
  }, { refresh: params.refresh, shouldCache: r => r.keywords.length > 0 });
}
