import { ContactInfo } from './skills/extractors/contact';
import { EmailDraft } from './skills/email/composer';

export type { ContactInfo, EmailDraft };

export interface LeadScore {
  buyerIntentScore: number;
  buyerIntentReason: string;
  needsIdentified: string[];
  sentiment: 'positive' | 'neutral' | 'negative';
  language: string;
  country?: string;
  companyType: string;
  productMatch: string;
  suggestedApproach: string;
  companyName?: string;
  /** AI 从页面候选联系方式中复核后确认属于该买家的联系方式（不额外消耗搜索额度） */
  contacts?: Partial<ContactInfo>;
}

export interface TradeLead {
  keyword: string;
  market: string;
  source: 'google' | 'tender' | 'project';
  title: string;
  url: string;
  domain: string;
  snippet: string;
  fullText?: string;
  companyName?: string;
  country?: string;
  contacts: ContactInfo;
  score?: LeadScore;
  ruleScore?: number;
  isPriceInquiry?: boolean;
  emailDraft?: EmailDraft;
  timestamp: string;
}

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface HuntingOptions {
  keywords?: string[];
  markets?: string[];
  maxResults?: number;
  minScore?: number;
  exportCsv?: boolean;
  /** Google 标准参数：gl 国家码（如 DE），指定后进入标准 URL 模式 */
  gl?: string;
  /** Google 标准参数：hl 界面语言（如 en） */
  hl?: string;
  /** Google 标准参数：num 结果条数（1-100） */
  num?: number;
}
