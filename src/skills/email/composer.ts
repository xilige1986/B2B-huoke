import axios from 'axios';
import { logger } from '../../core/logger';
import { withCache, cacheKey } from '../../core/cache';
import { withRetry } from '../../core/concurrency';
import { getIndustry, IndustryProfile } from '../../core/industry';
import { getSellerProducts } from '../../core/seller-profile';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const usageStore = require('../../../server/usage-store') as {
  recordUsage: (entry: Record<string, unknown>) => void;
};

export interface EmailDraft {
  to: string;
  subject: string;
  bodyText: string;
  language: 'es' | 'en';
}

export interface LeadEmailContext {
  companyName: string;
  market: string;
  productMatch: string;
  needsIdentified: string;
  intentScore: number;
  intentReason?: string;
}

export interface SellerProfile {
  company: string;
  name: string;
  products: string;
  advantages: string;
  whatsapp: string;
  website: string;
}

export function getSellerProfile(): SellerProfile {
  return {
    company: (process.env.SELLER_COMPANY || '').trim(),
    name: (process.env.SELLER_NAME || '').trim(),
    products: getSellerProducts(),
    advantages: (process.env.SELLER_ADVANTAGES || '').trim(),
    whatsapp: (process.env.SELLER_WHATSAPP || process.env.MAIL_WHATSAPP || '').trim(),
    website: (process.env.SELLER_WEBSITE || process.env.MAIL_WEBSITE || '').trim(),
  };
}

export function detectLanguage(market: string, industry?: IndustryProfile): 'es' | 'en' {
  const spanish = new Set(industry?.spanishMarkets || getIndustry().spanishMarkets);
  return spanish.has(market) ? 'es' : 'en';
}

function buildSignature(lang: 'es' | 'en'): string {
  const s = getSellerProfile();
  const name = s.name || (lang === 'es' ? 'Equipo de Ventas' : 'Sales Team');
  const lines = [name];
  if (s.company) lines.push(s.company);
  if (s.whatsapp) lines.push(`WhatsApp: ${s.whatsapp}`);
  if (s.website) lines.push(`Web: ${s.website}`);
  return lines.join('\n');
}

function productText(lang: 'es' | 'en', industry?: IndustryProfile): string {
  const s = getSellerProfile();
  const profile = industry || getIndustry();
  const fallback = profile.emailProductFallback[lang] || (lang === 'es' ? 'nuestros productos' : 'our products');
  if (!s.products) return fallback;
  const list = s.products.split(/[;\n]/).map(x => x.trim()).filter(Boolean);
  return list.length ? list.join(', ') : fallback;
}

function advantageText(lang: 'es' | 'en'): string {
  const s = getSellerProfile();
  if (s.advantages) return s.advantages.split(/[;\n]/).map(x => x.trim()).filter(Boolean).join('. ') + '.';
  return lang === 'es'
    ? 'Podemos ofrecer precios competitivos, documentación técnica y soporte posterior a la venta.'
    : 'We can offer competitive pricing, technical documentation and after-sales support.';
}

// 模板降级版：仅使用 .env 中的卖家资料，不含写死的公司/库存文案
export function composeEmail(ctx: LeadEmailContext, toEmail: string, industry?: IndustryProfile): EmailDraft {
  const lang = detectLanguage(ctx.market, industry);
  const seller = getSellerProfile();
  const company = ctx.companyName && ctx.companyName !== 'Unknown' ? ctx.companyName : '';
  const product = productText(lang, industry);
  const needs = ctx.needsIdentified || ctx.productMatch || product;
  const signature = buildSignature(lang);
  const advantages = advantageText(lang);

  if (lang === 'es') {
    const subject = `Consulta sobre ${product.slice(0, 60)} – ${seller.company || 'propuesta comercial'}`;
    const greeting = company ? `Estimado equipo de ${company},` : 'Estimado equipo,';
    const intro = company
      ? `Hemos visto que ${company} opera en ${ctx.market} y podría estar evaluando ${needs}.`
      : `Hemos identificado una consulta relacionada con ${needs} en ${ctx.market}.`;
    return {
      to: toEmail,
      subject,
      language: lang,
      bodyText: `${greeting}\n\n${intro} Desde ${seller.company || 'nuestra empresa'} queremos compartir nuestra propuesta sobre ${product}.\n\n${advantages}\n\n¿Le gustaría recibir una cotización detallada o las fichas técnicas? Quedo a su disposición para conversar esta semana.\n\nSaludos cordiales,\n${signature}`,
    };
  }

  const subject = `Inquiry regarding ${product.slice(0, 60)}${seller.company ? ' – ' + seller.company : ''}`;
  const greeting = company ? `Dear ${company} team,` : 'Dear Sir / Madam,';
  const intro = company
    ? `We noticed that ${company} is active in ${ctx.market} and may be evaluating ${needs}.`
    : `We came across an inquiry related to ${needs} in ${ctx.market}.`;
  return {
    to: toEmail,
    subject,
    language: lang,
    bodyText: `${greeting}\n\n${intro} I'm reaching out from ${seller.company || 'our company'} regarding ${product}.\n\n${advantages}\n\nWould you like a detailed quotation or technical datasheets? I'd be happy to schedule a short call this week.\n\nBest regards,\n${signature}`,
  };
}

// AI 个性化开发信：按客户实际需求与卖家资料生成，失败自动降级模板
export async function composeEmailWithAI(
  ctx: LeadEmailContext,
  toEmail: string = '',
  industry?: IndustryProfile
): Promise<EmailDraft> {
  const profile = industry || getIndustry();
  const lang = detectLanguage(ctx.market, profile);
  const seller = getSellerProfile();
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return composeEmail(ctx, toEmail, profile);

  const cacheK = cacheKey('email', profile.id, lang,
    ctx.companyName, ctx.market, ctx.productMatch, ctx.needsIdentified,
    ctx.intentScore, ctx.intentReason, seller.company, seller.name,
    seller.products, seller.advantages, seller.whatsapp, seller.website);

  const prompt = `You are a B2B export sales copywriter in the ${profile.aiContext} industry. Write ONE short, personalized cold email (90-130 words) in ${lang === 'es' ? 'Spanish' : 'English'} for a potential buyer.

PROSPECT:
- Company: ${ctx.companyName && ctx.companyName !== 'Unknown' ? ctx.companyName : 'not identified'}
- Market: ${ctx.market}
- Detected need / product: ${[ctx.productMatch, ctx.needsIdentified].filter(Boolean).join(' | ') || 'not specified'}
- Why we think they are a buyer: ${ctx.intentReason || 'procurement interest'}
- Source page summary: ${(ctx.needsIdentified || '').slice(0, 200)}

SELLER (use ONLY these facts, never invent anything):
- Company: ${seller.company || 'not provided — use "our company" generically'}
- Contact name: ${seller.name || 'not provided'}
- Products / stock: ${seller.products || 'not provided — do NOT mention specific models or stock'}
- Advantages: ${seller.advantages || 'not provided — keep advantages generic'}
- WhatsApp: ${seller.whatsapp || 'not provided'}
- Website: ${seller.website || 'not provided'}

RULES:
1. Mention the prospect's company and specific need naturally; never sound like a generic blast.
2. NEVER fabricate product models, prices, certifications, inventory, delivery times, or client references.
3. If seller products are not provided, focus on understanding their requirement and offering a quotation once specs are confirmed.
4. end with ONE clear question inviting a reply.
5. Sign with the seller contact name / company / WhatsApp / website when provided.
6. Return ONLY valid JSON with keys "subject" and "bodyText" (no markdown, no explanation).`;

  try {
    return await withCache('email', cacheK, async () => {
      const res = await withRetry(() => axios.post(
        'https://api.deepseek.com/chat/completions',
        {
          model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.4,
          max_tokens: 800,
          thinking: { type: 'disabled' },
          response_format: { type: 'json_object' },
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
        detail: 'email-draft',
      });
      const raw = res.data.choices?.[0]?.message?.content || '';
      const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
      if (!parsed.subject || !parsed.bodyText) throw new Error('Incomplete email draft');
      return {
        to: toEmail,
        subject: String(parsed.subject).trim(),
        bodyText: String(parsed.bodyText).trim(),
        language: lang,
      };
    });
  } catch (err: any) {
    logger.warn('AI email draft failed, using template', { error: err.message });
    return composeEmail(ctx, toEmail, profile);
  }
}

export function composeEmailsForLeads(
  leads: LeadEmailContext[],
  emails: string[],
  minScore: number = 7,
  industry?: IndustryProfile
): EmailDraft[] {
  return leads
    .map((lead, i) => ({ lead, email: emails[i] }))
    .filter(({ lead, email }) => lead.intentScore >= minScore && !!email)
    .map(({ lead, email }) => composeEmail(lead, email, industry));
}
