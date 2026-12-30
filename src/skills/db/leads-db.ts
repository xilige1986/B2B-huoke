/** SQLite 线索库的类型化入口，底层实现见 server/lead-store.js */
import path from 'path';
import fs from 'fs';
import { TradeLead } from '../../types';
import { logger } from '../../core/logger';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const store = require('../../../server/lead-store');

export const LEAD_STATUSES = ['new', 'contacted', 'replied', 'quoted', 'invalid'] as const;
export type LeadStatus = typeof LEAD_STATUSES[number];

export interface LeadRecord {
  id: string;
  firstSeen: string;
  lastSeen: string;
  seenCount: number;
  keywords: string[];
  markets: string[];
  status: LeadStatus;
  statusUpdatedAt: string;
  note: string;
  category: string;
  tags: string[];
  ruleScore: number;
  aiScore: number;
  isPriceInquiry: boolean;
  source: string;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  companyName: string;
  companyType: string;
  country: string;
  language: string;
  sentiment: string;
  productMatch: string;
  needsIdentified: string;
  suggestedApproach: string;
  intentReason: string;
  emails: string;
  phones: string;
  whatsapp: string;
  wechat: string;
  website: string;
  emailSubject: string;
  emailBody: string;
  emailLanguage: string;
  fullTextPreview: string;
  timestamp: string;
}

export function upsertLead(lead: TradeLead): LeadRecord {
  return store.upsertLead(lead) as LeadRecord;
}

export function getAllLeads(): LeadRecord[] {
  return store.getLeads() as LeadRecord[];
}

export function getLead(id: string): LeadRecord | null {
  return store.getLead(id) as LeadRecord | null;
}

export function updateLeadStatus(id: string, status: LeadStatus): LeadRecord | null {
  if (!LEAD_STATUSES.includes(status)) return null;
  return store.updateLeadFields(id, { status }) as LeadRecord | null;
}

export function updateLeadNote(id: string, note: string): LeadRecord | null {
  return store.updateLeadFields(id, { note: String(note || '').slice(0, 2000) }) as LeadRecord | null;
}

export function updateLeadCategory(id: string, category: string): LeadRecord | null {
  return store.updateLeadFields(id, { category }) as LeadRecord | null;
}

export function addLeadTag(id: string, tag: string): LeadRecord | null {
  const lead = store.getLead(id);
  if (!lead) return null;
  const clean = String(tag || '').trim().slice(0, 30);
  if (!clean || lead.tags.includes(clean)) return lead;
  return store.updateLeadFields(id, { tags: [...lead.tags, clean] }) as LeadRecord;
}

export function removeLeadTag(id: string, tag: string): LeadRecord | null {
  const lead = store.getLead(id);
  if (!lead) return null;
  return store.updateLeadFields(id, { tags: lead.tags.filter((t: string) => t !== tag) }) as LeadRecord;
}

export function bulkUpdateLeads(ids: string[], patch: Partial<Pick<LeadRecord, 'status' | 'note' | 'category' | 'tags'>>): number {
  return Number(store.bulkUpdate(ids, patch));
}

export function deleteLead(id: string): number {
  return Number(store.deleteLead(id));
}

export function deleteLeads(ids: string[]): number {
  return Number(store.deleteLeads(ids));
}

export function listCategories(): string[] {
  return store.listCategories() as string[];
}

export function addCategory(name: string): string | null {
  return store.addCategory(name) as string | null;
}

export function deleteCategory(name: string): number {
  return Number(store.deleteCategory(name));
}

export function getStats() {
  const leads = getAllLeads();
  const byCountry: Record<string, number> = {};
  leads.forEach(l => {
    byCountry[l.country || '未知'] = (byCountry[l.country || '未知'] || 0) + 1;
  });
  return {
    total: leads.length,
    highIntent: leads.filter(l => l.aiScore >= 7).length,
    withContact: leads.filter(l => l.whatsapp || l.phones || l.emails).length,
    priceInquiry: leads.filter(l => l.isPriceInquiry).length,
    byCountry,
    lastUpdated: store.getMeta('lastUpdated'),
  };
}

export function getTopLeads(limit = 50): LeadRecord[] {
  return getAllLeads()
    .sort((a, b) => {
      const scoreA = a.aiScore * 0.6 + a.ruleScore * 0.2 + Math.min(a.seenCount, 5) * 0.2 + (a.isPriceInquiry ? 1 : 0);
      const scoreB = b.aiScore * 0.6 + b.ruleScore * 0.2 + Math.min(b.seenCount, 5) * 0.2 + (b.isPriceInquiry ? 1 : 0);
      return scoreB - scoreA;
    })
    .slice(0, limit);
}

export function exportTopLeadsCsv(limit = 50): void {
  const top = getTopLeads(limit);
  const dir = path.resolve('./exports');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const outPath = path.join(dir, `top_leads_${new Date().toISOString().slice(0, 10)}.csv`);
  const header = [
    'AI Score', 'Rule Score', 'Price Inquiry', 'Seen Count', 'Status', 'Category',
    'Company Name', 'Company Type', 'Country', 'Language', 'Sentiment',
    'Emails', 'Phones', 'WhatsApp', 'WeChat', 'Website',
    'Product Match', 'Needs Identified', 'Suggested Approach', 'Intent Reason',
    'Source', 'All Keywords', 'All Markets', 'Title', 'URL', 'Domain', 'Snippet',
    'First Seen', 'Last Seen', 'Timestamp',
  ];
  const lines = [header.join(',')];
  for (const l of top) {
    const cols = [
      l.aiScore, l.ruleScore, l.isPriceInquiry ? 'YES' : '', l.seenCount, l.status, l.category,
      l.companyName, l.companyType, l.country, l.language, l.sentiment,
      l.emails, l.phones, l.whatsapp, l.wechat, l.website,
      l.productMatch, l.needsIdentified, l.suggestedApproach, l.intentReason,
      l.source, l.keywords.join('|'), l.markets.join('|'), l.title, l.url, l.domain, l.snippet,
      l.firstSeen, l.lastSeen, l.timestamp,
    ];
    lines.push(cols.map(v => JSON.stringify(String(v ?? ''))).join(','));
  }
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  logger.info(`Top ${top.length} leads exported to ${outPath}`);
}
