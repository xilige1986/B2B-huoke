import { IndustryProfile, getIndustry } from '../../core/industry';

export interface RuleScore {
  score: number;
  signals: string[];
  skip: boolean;
  isPriceInquiry: boolean;
}

const DEFAULT_PRICE_PATTERNS = [
  '\\bprice\\b', 'how much', 'how many', 'what.s the (cost|price)', 'quotation',
  '\\bquote\\b', 'price ?list', 'pricelist', '\\bMOQ\\b', 'minimum order',
  'per unit', 'per piece', 'per ton', 'per kg', 'cost of',
  'what (is|are) the price', 'tender', 'procurement', 'RFQ', 'request for quotation',
];

// 平台/电商类通用过滤，所有行业生效
const UNIVERSAL_SKIP: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /alibaba\.com|made-in-china\.com|global\.sources|indiamart\.com/i, reason: '供应商平台' },
  { pattern: /add to cart|buy now|product catalog|product catalogue/i, reason: '电商产品页面' },
  { pattern: /FOB price|CIF price|factory direct|ex.?works|EXW price/i, reason: '工厂报价页面' },
];

export function isPriceInquiry(text: string, industry?: IndustryProfile): boolean {
  const patterns = industry?.priceInquiryPatterns?.length ? industry.priceInquiryPatterns : DEFAULT_PRICE_PATTERNS;
  return new RegExp(patterns.join('|'), 'i').test(text);
}

export function applyRules(text: string, industry?: IndustryProfile): RuleScore {
  const profile = industry || getIndustry();
  const skipPatterns = [
    ...(profile.supplierSkipPatterns || []).map(p => ({
      pattern: new RegExp(p.pattern, 'i'),
      reason: p.reason,
    })),
    ...UNIVERSAL_SKIP,
  ];

  for (const { pattern, reason } of skipPatterns) {
    if (pattern.test(text)) {
      return { score: 0, signals: [reason], skip: true, isPriceInquiry: false };
    }
  }

  if (isPriceInquiry(text, profile)) {
    return { score: 7, signals: ['价格/采购询问'], skip: false, isPriceInquiry: true };
  }

  return { score: 5, signals: [], skip: false, isPriceInquiry: false };
}
