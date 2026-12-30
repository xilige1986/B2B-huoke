export interface ContactInfo {
  emails: string[];
  phones: string[];
  whatsapp: string[];
  wechat: string[];
  website?: string;
}

// 通用/无效邮箱前缀与平台域名，不作为业务联系人
const BLOCKED_EMAIL_PREFIXES = [
  'webmaster', 'noreply', 'no-reply', 'postmaster', 'abuse',
  'mailer-daemon', 'admin', 'administrator', 'hostmaster', 'help',
];
const BLOCKED_EMAIL_DOMAINS = [
  'example.com', 'example.org', 'example.net', 'sentry.io', 'wixpress.com',
  'googleapis.com', 'gstatic.com', 'schema.org', 'w3.org', 'jquery.com',
  'cloudflare.com', 'wordpress.org', 'shopify.com', 'facebook.com',
  'twitter.com', 'linkedin.com', 'youtube.com', 'alibaba.com',
  'made-in-china.com', 'indiamart.com', 'tradekey.com', 'domainsbyproxy.com',
  'sec.gov', 'unicef.org', 'epa.gov', 'ungm.org', 'worldbank.org', 'scdot.org', 'azdeq.gov',
];
const GENERIC_LOCAL_PARTS = new Set([
  'info', 'contact', 'support', 'service', 'services', 'office', 'mail',
  'enquiries', 'inquiries', 'general', 'hello', 'team', 'feedback',
]);

function isBlockedEmail(email: string): boolean {
  const lower = email.toLowerCase();
  const [local, domain] = lower.split('@');
  if (!local || !domain) return true;
  if (BLOCKED_EMAIL_PREFIXES.some(p => local === p || local.startsWith(p + '.') || local.startsWith(p + '-'))) return true;
  if (BLOCKED_EMAIL_DOMAINS.some(d => domain === d || domain.endsWith('.' + d))) return true;
  if (/\.(png|jpe?g|gif|svg|webp|css|js)$/i.test(lower)) return true;
  // 政府/教育/国际组织域名：仅保留明确的采购/招标类邮箱
  if (/\.(gov|edu|org)(\.[a-z]{2})?$/.test(domain) || /\.(gov|edu)\.[a-z]{2}$/.test(domain)) {
    if (!/(procurement|tender|bid|purchasing|compras|licitacion|supply|contract)/i.test(local)) return true;
  }
  if (GENERIC_LOCAL_PARTS.has(local) && /\.(org|net|gov|edu|int)(\.[a-z]{2})?$/.test(domain)) return true;
  return false;
}

function normalizePhone(raw: string): string | null {
  const hasPlus = raw.trim().startsWith('+');
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  // 排除明显的 8 位日期（YYYYMMDD）和无国家码的年份开头编号
  if (!hasPlus && /^(19|20)\d{6}$/.test(digits)) return null;
  if (!hasPlus && /^(19|20)\d{2}$/.test(digits.slice(0, 4)) && digits.length === 8) return null;
  // E.164 不含国内长途前缀 0（例如 +49 (0) 821/2594548 → +498212594548）
  if (hasPlus) return `+${digits.replace(/^(\d{1,3})0(\d{7,})$/, '$1$2')}`;
  return digits;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

/** 还原欧洲 B2B 站点常见的防垃圾邮箱写法：name(at)domain.tld / name [at] domain [dot] tld */
function deobfuscateEmails(text: string): string {
  return text
    .replace(
      /([a-zA-Z0-9._%+\-]+)\s*(?:\[at\]|\(at\)|\{at\}|@\s*(?:\[at\]|\(at\)))\s*([a-zA-Z0-9.\-]+)\s*(?:\[dot\]|\(dot\)|\{dot\}|\.)\s*([a-zA-Z]{2,})/gi,
      '$1@$2.$3'
    )
    .replace(
      /([a-zA-Z0-9._%+\-]+)\s*(?:\[at\]|\(at\)|\{at\}|\bat\b)\s*([a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/gi,
      '$1@$2'
    );
}

function cleanTextForContacts(text: string): string {
  return deobfuscateEmails(decodeHtmlEntities(text))
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ');
}

export function extractContacts(text: string, domain?: string): ContactInfo {
  const cleaned = cleanTextForContacts(text);

  const emailSet = new Set<string>();
  for (const m of cleaned.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g) || []) {
    const email = m.toLowerCase().replace(/^[^a-z0-9]+/, '');
    if (!isBlockedEmail(email)) emailSet.add(email);
  }
  // 与线索同域名的邮箱优先展示
  const emails = [...emailSet].sort((a, b) => {
    const aMatch = domain && a.endsWith('@' + domain) ? 0 : 1;
    const bMatch = domain && b.endsWith('@' + domain) ? 0 : 1;
    return aMatch - bMatch || a.localeCompare(b);
  });

  const phoneSet = new Set<string>();
  for (const m of cleaned.match(/(?:\+\s*\d{1,3}[\s./\-]*(?:\(0\)|\(00\))?[\s./\-]*)?(?:\(?\d{2,4}\)?[\s./\-]*)\d{3,4}[\s./\-]*\d{3,4}(?:[\s./\-]*\d{1,4})?/g) || []) {
    const normalized = normalizePhone(m);
    if (normalized) phoneSet.add(normalized);
  }
  const phones = [...phoneSet];

  const whatsappSet = new Set<string>();
  const waPattern = /(?:whatsapp|wa\.me|api\.whatsapp\.com|whatsapp\.com)[:\s/]*(?:\+?[\d\s().\-]{8,20})/gi;
  for (const m of cleaned.match(waPattern) || []) {
    const digits = m.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) whatsappSet.add(`+${digits}`);
  }
  // 直接从 wa.me/<digits> 链接提取
  for (const m of cleaned.match(/wa\.me\/(\d{8,15})/gi) || []) {
    const digits = m.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 15) whatsappSet.add(`+${digits}`);
  }
  const whatsapp = [...whatsappSet].filter(wa => {
    const digits = wa.replace(/\D/g, '');
    // 避免把日期串当 WhatsApp 号码
    return !/^(19|20)\d{6}$/.test(digits);
  });

  const wechat = [...new Set(
    (text.match(/(?:wechat|weixin|wx)[:\s#@]*([a-zA-Z0-9_\-]{4,20})/gi) || [])
      .map(w => w.replace(/(?:wechat|weixin|wx)[:\s#@]*/i, '').trim())
      .filter(w => w.length >= 4)
  )];

  const urlMatch = text.match(/(?:www\.|https?:\/\/)[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}(?:\/[^\s]*)*/);
  const website = urlMatch ? urlMatch[0] : undefined;

  return { emails, phones, whatsapp, wechat, website };
}

export function extractCompanyName(text: string, title: string, aiName?: string): string {
  if (aiName && aiName.trim() && aiName.trim().toLowerCase() !== 'unknown') {
    return aiName.trim().slice(0, 80);
  }
  const base = title.split(/\s[-|–—:]\s/)[0].trim();
  // 去掉无信息量的开头通用词
  const cleaned = base.replace(/^(?:company|corp|corporation|ltd|inc|about|home|welcome to|need to buy|buy)\s+/i, '').trim();
  if (cleaned.length >= 3 && cleaned.length <= 80 && !/^(?:unknown|n\/a|bid document|tenders?)$/i.test(cleaned)) {
    return cleaned;
  }
  const match = (title + ' ' + text).match(/\b[A-Z][A-Za-z0-9&.\s]{3,40}\b(?:S\.?A\.?C\.?|S\.?A\.?|LTD|INC|CORP|MINING|QUARRY)\b/);
  return match ? match[0].trim().slice(0, 80) : '';
}

export function detectCountry(text: string, fallback: string): string {
  // 搜索时指定的目标市场是可信基线，避免西语/英语文本中的别国词汇误判
  if (fallback && fallback.trim() && fallback.trim().toLowerCase() !== 'unknown') {
    return fallback.trim();
  }
  const countryMap: Record<string, string[]> = {
    'Peru': ['peru', 'perú', 'lima', 'arequipa', '.pe'],
    'Indonesia': ['indonesia', 'jakarta', 'surabaya', '.id'],
    'Ghana': ['ghana', 'accra', '.gh'],
    'Mexico': ['mexico', 'méxico', 'cdmx', '.mx'],
    'Chile': ['chile', 'santiago', '.cl'],
    'Nigeria': ['nigeria', 'lagos', 'abuja', '.ng'],
    'South Africa': ['south africa', 'johannesburg', 'cape town', '.za'],
    'Philippines': ['philippines', 'manila', '.ph'],
    'Vietnam': ['vietnam', 'hanoi', 'ho chi minh', '.vn'],
    'Colombia': ['colombia', 'bogota', 'bogotá', '.co'],
  };
  const lower = text.toLowerCase();
  for (const [country, keywords] of Object.entries(countryMap)) {
    if (keywords.some(k => lower.includes(k))) return country;
  }
  return 'Unknown';
}
