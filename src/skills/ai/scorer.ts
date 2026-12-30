import axios from 'axios';
import { ContactInfo, LeadScore } from '../../types';
import { applyRules } from './rules';
import { logger } from '../../core/logger';
import { withCache, cacheKey } from '../../core/cache';
import { mapWithLimit, envConcurrency, withRetry } from '../../core/concurrency';
import { getIndustry, IndustryProfile } from '../../core/industry';
import { getSellerProducts } from '../../core/seller-profile';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const usageStore = require('../../../server/usage-store') as {
  recordUsage: (entry: Record<string, unknown>) => void;
};

const DEEPSEEK_API = 'https://api.deepseek.com/chat/completions';

async function callDeepSeek(prompt: string): Promise<string> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('DEEPSEEK_API_KEY not set in .env');

  const res = await withRetry(() => axios.post(
    DEEPSEEK_API,
    {
      model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.1,
      max_tokens: 800,
      thinking: { type: 'disabled' },
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    }
  ));

  usageStore.recordUsage({
    type: 'ai',
    provider: 'deepseek',
    units: 1,
    promptTokens: res.data?.usage?.prompt_tokens || 0,
    completionTokens: res.data?.usage?.completion_tokens || 0,
    detail: 'lead-scoring',
  });
  return res.data.choices?.[0]?.message?.content || '';
}

export async function scoreLead(
  title: string,
  snippet: string,
  fullText: string,
  keyword: string,
  market: string,
  industry?: IndustryProfile,
  candidateContacts?: ContactInfo
): Promise<LeadScore> {
  const profile = industry || getIndustry();
  const textHead = fullText.slice(0, 1200);
  const sellerProducts = getSellerProducts();
  const productContext = sellerProducts || profile.aiProductExamples || profile.aiContext;
  const contactDigest = candidateContacts
    ? [candidateContacts.emails, candidateContacts.phones, candidateContacts.whatsapp].flat().join('|')
    : '';
  const cacheK = cacheKey('score', 'v2', profile.id, process.env.DEEPSEEK_MODEL || 'deepseek-flash',
    productContext, title, snippet, textHead, keyword, market, contactDigest);

  return withCache('score', cacheK, async () => {
    const candidateBlock = candidateContacts
      ? `\nCandidate contact details extracted from this page (copy ALL genuine ones belonging to this buyer into the contacts field; NEVER invent new values):\n- Emails: ${(candidateContacts.emails || []).join(', ') || 'none'}\n- Phones: ${(candidateContacts.phones || []).join(', ') || 'none'}\n- WhatsApp: ${(candidateContacts.whatsapp || []).join(', ') || 'none'}\nOnly exclude obvious third-party, example, platform, or unrelated contact details; when uncertain, keep the candidate.`
      : '';
    const prompt = `You are a filter that removes supplier pages. Analyze this Google search result for buyers of: ${productContext}.

ONLY return score 0 if this is CLEARLY a supplier/seller page:
- Manufacturer advertising their own equipment or products
- Factory or trading company promoting services
- Alibaba / product catalog / ecommerce pages
- Price lists from a seller perspective

IMPORTANT — distributors, dealers, and resellers are HIGH-VALUE procurement buyers:
- They buy in volume to resell or import → score 7-9
- Do NOT lower their score just because they are not an end-user buyer
- Keywords like "distribuidor", "dealer", "reseller", "importador", "mayorista", "trading" signal B2B procurement demand

For EVERYTHING ELSE return score 5-10:
- End users (mines, plants, factories, farms, contractors) looking to purchase → 8-10
- EPC/contractor with procurement need → 7-9
- Government or project tender → 8-10
- Distributor / dealer / reseller / importer seeking stock → 7-9
- Used equipment buyer inquiry → 7-8
- General industry discussion → 5-6
- ANY doubt → score 5

Keyword: "${keyword}"
Target market: ${market}
Title: ${title}
Snippet: ${snippet}
Full text (first 1200 chars): ${textHead}${candidateBlock}

Return ONLY a JSON object (no markdown, no explanation):
{
  "buyerIntentScore": <0-10>,
  "buyerIntentReason": "<one sentence why this score>",
  "needsIdentified": ["<need 1>", "<need 2>"],
  "suggestedApproach": "<one sentence on how to contact>",
  "language": "<ISO 639-1 code>",
  "sentiment": "<positive | neutral | negative>",
  "country": "<country name in English inferred from content, language, URL, or location mentions. Use Unknown if unclear>",
  "companyType": "<quarry | mining | epc | distributor | dealer | reseller | trader | contractor | manufacturer | unknown>",
  "productMatch": "<specific product they need, e.g. ${productContext}>",
  "companyName": "<company or organization name if mentioned, or Unknown>",
  "contacts": {"emails": ["<confirmed buyer emails from candidates>"], "phones": ["<confirmed buyer phones from candidates>"], "whatsapp": ["<confirmed buyer WhatsApp from candidates>"]}
}`;

    try {
      const raw = await callDeepSeek(prompt);
      const cleaned = raw.replace(/```json|```/g, '').trim();
      return JSON.parse(cleaned) as LeadScore;
    } catch (err: any) {
      logger.warn('AI scoring failed, using defaults', { error: err.message });
      return {
        buyerIntentScore: 0,
        buyerIntentReason: 'Scoring unavailable',
        needsIdentified: [],
        suggestedApproach: 'Review manually',
        language: 'unknown',
        sentiment: 'neutral',
        country: 'Unknown',
        companyType: 'unknown',
        productMatch: keyword,
        companyName: 'Unknown',
        contacts: { emails: [], phones: [], whatsapp: [] },
      };
    }
  }, { shouldCache: s => s.buyerIntentScore > 0 });
}

export async function scoreLeadsBatch(
  leads: Array<{
    title: string;
    snippet: string;
    fullText: string;
    keyword: string;
    market: string;
    candidateContacts?: ContactInfo;
  }>,
  minScore: number = 4,
  industry?: IndustryProfile
): Promise<Array<{ index: number; score: LeadScore; ruleScore: number; isPriceInquiry: boolean }>> {
  const profile = industry || getIndustry();
  const concurrency = envConcurrency('AI_CONCURRENCY', 4);
  const delay = Number(process.env.AI_DELAY_MS ?? 200) || 0;

  // 第一层：规则引擎快速预筛（本地，无网络开销）
  const candidates = leads
    .map((lead, index) => ({ index, lead, ruleResult: applyRules(
      lead.title + ' ' + lead.snippet + ' ' + lead.fullText, profile
    ) }))
    .filter(item => {
      if (item.ruleResult.skip) {
        logger.debug(`Rule skip: ${item.ruleResult.signals[0]}`, { title: item.lead.title.slice(0, 40) });
        return false;
      }
      return true;
    });

  logger.info(`Rule engine kept ${candidates.length}/${leads.length} candidates, AI scoring at concurrency ${concurrency}`);

  // 第二层：AI 并发精评
  const scored = await mapWithLimit(candidates, concurrency, async ({ index, lead, ruleResult }) => {
    if (delay) await new Promise(r => setTimeout(r, delay));
    logger.debug(`Scoring ${index + 1}/${leads.length}: ${lead.title.slice(0, 50)}`);
    const score = await scoreLead(lead.title, lead.snippet, lead.fullText, lead.keyword, lead.market, profile, lead.candidateContacts);
    if (score.buyerIntentScore >= minScore) {
      logger.info(`✓ Score ${score.buyerIntentScore}/10 - ${score.companyType}`, { title: lead.title.slice(0, 40) });
      return { index, score, ruleScore: ruleResult.score, isPriceInquiry: ruleResult.isPriceInquiry };
    }
    logger.info(`✗ Score ${score.buyerIntentScore}/10 - filtered`);
    return null;
  });

  return scored.filter(Boolean) as Array<{ index: number; score: LeadScore; ruleScore: number; isPriceInquiry: boolean }>;
}
