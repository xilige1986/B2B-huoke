import { searchGoogle, searchCompanyContact } from '../skills/search/google';
import { extractContacts, extractCompanyName, detectCountry, ContactInfo } from '../skills/extractors/contact';
import { scoreLeadsBatch } from '../skills/ai/scorer';
import { applyRules } from '../skills/ai/rules';
import { composeEmailWithAI, LeadEmailContext, EmailDraft } from '../skills/email/composer';
import { exportToCsv } from '../skills/export/csv';
import { upsertLead, getStats } from '../skills/db/leads-db';
import { logger } from '../core/logger';
import { withCache, cacheKey, logCacheSummary } from '../core/cache';
import { mapWithLimit, envConcurrency, withRetry } from '../core/concurrency';
import { getIndustry, getBlockedDomains } from '../core/industry';
import { marketNameForCode } from '../core/google-params';
import { TradeLead, HuntingOptions } from '../types';
import axios from 'axios';

const CONTACT_PATH_PATTERN = /(contact|contacto|contatti|kontakt|about|nosotros|empresa|company|quienes-somos|impressum)/i;
const COMMON_CONTACT_PATHS = ['/contact', '/contact-us', '/kontakt', '/contacto', '/impressum'];
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,de;q=0.8,es;q=0.7,pt;q=0.6',
  'Upgrade-Insecure-Requests': '1',
};

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

async function fetchPage(url: string): Promise<{ text: string; contactLinks: string[] }> {
  return withCache('page', cacheKey('page', url), async () => {
    try {
      const res = await withRetry(() => axios.get(url, {
        timeout: 12000,
        headers: BROWSER_HEADERS,
      }), { retries: 1, baseDelayMs: 500 });
      const html = String(res.data);
      const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .slice(0, 8000);
      const host = new URL(url).hostname.replace(/^www\./, '');
      const contactLinks: string[] = [];
      const hrefRegex = /href=["']([^"']+)["']/gi;
      let m: RegExpExecArray | null;
      while ((m = hrefRegex.exec(html)) !== null && contactLinks.length < 3) {
        const href = m[1].trim();
        if (!CONTACT_PATH_PATTERN.test(href)) continue;
        try {
          const abs = new URL(href, url);
          if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
          if (abs.hostname.replace(/^www\./, '') !== host) continue;
          if (!contactLinks.includes(abs.href)) contactLinks.push(abs.href);
        } catch {
          // ignore invalid href
        }
      }
      return { text, contactLinks };
    } catch (err: any) {
      const status = err?.response?.status || err?.code || 'timeout';
      logger.debug(`Page fetch failed (${status}): ${url.slice(0, 80)}`);
      return { text: '', contactLinks: [] };
    }
  }, { shouldCache: p => p.text.length > 0 });
}

/** 首页未给出联系页链接时，尝试常见联系路径（纯直连，不消耗 SERP 额度） */
async function probeContactPaths(baseUrl: string): Promise<string> {
  if (process.env.CONTACT_PATH_PROBE === 'false') return '';
  try {
    const u = new URL(baseUrl);
    const origin = u.origin;
    for (const p of COMMON_CONTACT_PATHS.slice(0, 3)) {
      const page = await fetchPage(origin + p);
      const found = extractContacts(page.text, u.hostname.replace(/^www\./, ''));
      if (found.emails.length || found.phones.length || found.whatsapp.length) return page.text;
    }
  } catch {
    // ignore
  }
  return '';
}

function filterExtraContacts(
  extra: ContactInfo,
  companyName: string,
  domain?: string,
  genericWords?: Set<string>
): ContactInfo {
  const tokens = (companyName.toLowerCase().match(/[a-z]{4,}/g) || [])
    .filter(w => !genericWords?.has(w));
  const domainBase = domain ? domain.replace(/^www\./, '').split('.')[0] : '';
  const relevant = (value: string): boolean => {
    const lower = value.toLowerCase();
    if (domainBase && domainBase.length >= 4 && lower.includes(domainBase)) return true;
    return tokens.some(t => lower.includes(t));
  };
  return {
    emails: extra.emails.filter(e => {
      const mailDomain = e.split('@')[1] || '';
      if (domain && (mailDomain === domain || mailDomain.endsWith('.' + domain))) return true;
      return relevant(e) || relevant(mailDomain);
    }),
    phones: extra.phones.filter(relevant),
    whatsapp: extra.whatsapp.filter(relevant),
    wechat: extra.wechat.filter(relevant),
    website: extra.website,
  };
}

/**
 * AI 复核联系方式：只允许从页面正则候选中确认，杜绝 AI 编造邮箱/电话；
 * 按类别独立兜底：AI 对某一类未输出或格式不匹配时，保留正则候选，避免误删真实联系方式。
 */
function applyAiReviewedContacts(candidates: ContactInfo, aiContacts?: Partial<ContactInfo>): ContactInfo {
  const pick = (pool: string[], approved: unknown[] | undefined): string[] => {
    const allowed = new Set((approved || []).map(v => String(v).toLowerCase()));
    if (!allowed.size) return pool;
    const kept = pool.filter(v => allowed.has(v.toLowerCase()));
    return kept.length ? kept : pool;
  };
  return {
    emails: pick(candidates.emails, aiContacts?.emails),
    phones: pick(candidates.phones, aiContacts?.phones),
    whatsapp: pick(candidates.whatsapp, aiContacts?.whatsapp),
    wechat: candidates.wechat,
    website: candidates.website,
  };
}

function mergeContacts(base: ContactInfo, extra: ContactInfo): ContactInfo {
  return {
    emails:   [...new Set([...base.emails,   ...extra.emails])],
    phones:   [...new Set([...base.phones,   ...extra.phones])],
    whatsapp: [...new Set([...base.whatsapp, ...extra.whatsapp])],
    wechat:   [...new Set([...base.wechat,   ...extra.wechat])],
    website:  base.website || extra.website,
  };
}

function delayMs(key: string, fallback: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export async function runHuntingWorkflow(opts: HuntingOptions = {}): Promise<TradeLead[]> {
  const industry = getIndustry();
  const blockedDomains = getBlockedDomains(industry);
  const genericWords = new Set(industry.genericCompanyWords);

  const {
    keywords = industry.keywords.slice(0, 5),
    markets = (process.env.TARGET_MARKETS
      ? process.env.TARGET_MARKETS.split(',').map(s => s.trim()).filter(Boolean)
      : industry.defaultMarkets),
    maxResults = 10,
    minScore = Number(process.env.MIN_SCORE) || 5,
    exportCsv = false,
    gl,
    hl,
    num,
  } = opts;
  const effectiveNum = num ?? maxResults;
  // 指定 gl 即按 Google 标准 URL 模式执行：q/gl/hl/num 原样生效，不追加市场词与屏蔽语法
  const standardUrl = !!gl;
  const effectiveMarkets = standardUrl
    ? [marketNameForCode(gl) || gl!.toUpperCase()]
    : markets;

  const searchConcurrency = envConcurrency('SEARCH_CONCURRENCY', 3);
  const fetchConcurrency = envConcurrency('FETCH_CONCURRENCY', 6);
  const enrichConcurrency = envConcurrency('ENRICH_CONCURRENCY', 3);
  const emailConcurrency = envConcurrency('EMAIL_CONCURRENCY', 3);

  logger.info('=== Trade Hunting Workflow Started ===', {
    industry: `${industry.id} (${industry.name})`,
    keywords: keywords.length,
    markets: effectiveMarkets,
    googleParams: { q: keywords[0], gl, hl, num: effectiveNum, mode: standardUrl ? 'google-url' : 'market' },
    concurrency: { search: searchConcurrency, fetch: fetchConcurrency, ai: envConcurrency('AI_CONCURRENCY', 4) },
  });

  // Step 1: 并发搜索（标准 URL 模式只按 q 搜一次；常规模式按关键词 × 市场），带本地缓存
  const tasks = standardUrl
    ? [{ keyword: keywords[0], market: effectiveMarkets[0] }]
    : effectiveMarkets.flatMap(market => keywords.map(keyword => ({ keyword, market })));
  const searchDelay = delayMs('SEARCH_DELAY_MS', 300);
  const searchBatches = await mapWithLimit(tasks, searchConcurrency, async ({ keyword, market }) => {
    if (searchDelay) await new Promise(r => setTimeout(r, searchDelay));
    return searchGoogle(keyword, market, effectiveNum, industry, {
      gl: standardUrl ? gl : undefined,
      hl,
      standardUrl,
    });
  });
  // 保留每个结果对应的 keyword / market（同 URL 可能出现于不同查询）
  const taggedResults = searchBatches.flatMap((results, i) =>
    results.map(r => ({ ...r, keyword: tasks[i].keyword, market: tasks[i].market }))
  );

  logger.info(`Total results: ${taggedResults.length}`);

  // 去重 + 过滤内容平台/电商域名
  const seen = new Set<string>();
  const unique = taggedResults.filter(r => {
    if (seen.has(r.url)) return false;
    seen.add(r.url);
    const domain = extractDomain(r.url);
    if (blockedDomains.some(blocked => domain === blocked || domain.endsWith('.' + blocked))) {
      logger.debug(`Filtered blocked domain: ${domain}`);
      return false;
    }
    return true;
  });
  logger.info(`After dedup+filter: ${unique.length}`);

  // Step 1.5: 先用标题+摘要做一次本地规则预筛，减少无谓的网页抓取与 AI 输入噪音
  const prefiltered = unique.filter(r => {
    const rr = applyRules(r.title + ' ' + r.snippet, industry);
    if (rr.skip) {
      logger.debug(`Pre-fetch skip: ${rr.signals[0]}`, { title: r.title.slice(0, 40) });
      return false;
    }
    return true;
  });
  logger.info(`Pre-fetch rule filter: ${prefiltered.length}/${unique.length}`);

  // Step 2: 并发抓页面（含 Contact/About 页）+ 提取联系方式，页面文本本地缓存
  const fetchDelay = delayMs('FETCH_DELAY_MS', 150);
  const enriched = await mapWithLimit(prefiltered, fetchConcurrency, async (r, i) => {
    if (fetchDelay) await new Promise(r => setTimeout(r, fetchDelay));
    const pageDomain = extractDomain(r.url);
    logger.debug(`Fetching ${i + 1}/${prefiltered.length}: ${r.url.slice(0, 60)}`);
    const mainPage = await fetchPage(r.url);
    const subPages = mainPage.contactLinks.length
      ? await Promise.all(mainPage.contactLinks.map(link => fetchPage(link)))
      : [];
    let fullText = mainPage.text;
    for (const sub of subPages) {
      if (sub.text) fullText += ' ' + sub.text;
    }
    let contacts = extractContacts(fullText + ' ' + r.snippet, pageDomain);
    if (!contacts.emails.length && !contacts.phones.length && !contacts.whatsapp.length && mainPage.text) {
      const probed = await probeContactPaths(r.url);
      if (probed) {
        fullText += ' ' + probed;
        contacts = extractContacts(fullText + ' ' + r.snippet, pageDomain);
      }
    }
    const companyName = extractCompanyName(fullText, r.title);
    const country = detectCountry(fullText + r.url, r.market);
    return { ...r, fullText, contacts, companyName, country, domain: pageDomain };
  });
  const fetched = enriched.filter(e => e.fullText.length > 0).length;
  const withCandidates = enriched.filter(e => e.contacts.emails.length || e.contacts.phones.length || e.contacts.whatsapp.length).length;
  logger.info(`Page extraction: ${fetched}/${enriched.length} fetched, ${withCandidates} with candidate contacts`);

  // Step 3: 规则引擎 + DeepSeek AI 双层评分；同一轮 AI 顺带复核页面候选联系方式（不额外消耗 SERP）
  const scored = await scoreLeadsBatch(
    enriched.map(e => ({
      title: e.title, snippet: e.snippet, fullText: e.fullText,
      keyword: e.keyword, market: e.market, candidateContacts: e.contacts,
    })),
    minScore,
    industry
  );

  // Step 4: 组装结果
  const leads: TradeLead[] = scored
    .map(({ index, score, ruleScore, isPriceInquiry }) => ({
      keyword: enriched[index].keyword,
      market: enriched[index].market,
      source: 'google' as const,
      title: enriched[index].title,
      url: enriched[index].url,
      domain: enriched[index].domain,
      snippet: enriched[index].snippet,
      fullText: enriched[index].fullText,
      companyName: enriched[index].companyName,
      country: enriched[index].country,
      contacts: applyAiReviewedContacts(enriched[index].contacts, score.contacts),
      score,
      ruleScore,
      isPriceInquiry,
      timestamp: new Date().toISOString(),
    }))
    .sort((a, b) => (b.score?.buyerIntentScore || 0) - (a.score?.buyerIntentScore || 0));

  logger.info(`Qualified leads: ${leads.length}`);

  // Step 4.5: 可选的深度补全（默认关闭）。后期筛选与联系方式判断已交给 AI 在同一轮完成，
  // 不再对每条线索额外发 2 次 Google 查询；仅在显式开启时，为极少数高分且缺联系方式的线索补 1 次查询。
  const enrichLimit = Math.max(0, Math.min(10, Number(process.env.CONTACT_ENRICH_LIMIT) || 0));
  let enrichedLeads = leads;
  if (enrichLimit > 0) {
    const targets = leads
      .filter(l => (l.score?.buyerIntentScore || 0) >= minScore
        && !l.contacts.emails.length && !l.contacts.phones.length && !l.contacts.whatsapp.length)
      .slice(0, enrichLimit);
    logger.info(`Deep contact enrichment: ${targets.length} lead(s) (cap ${enrichLimit}, 1 SERP each)`);
    const enrichDelay = delayMs('ENRICH_DELAY_MS', 300);
    const patches = await mapWithLimit(targets, enrichConcurrency, async (lead, i): Promise<{ url: string; contacts: ContactInfo } | null> => {
      const companyName = (lead.score?.companyName || lead.companyName || '').trim();
      if (!companyName || companyName === 'Unknown') return null;
      if (enrichDelay) await new Promise(r => setTimeout(r, enrichDelay));
      logger.debug(`Contact search ${i + 1}/${targets.length}: ${companyName}`);
      const extraText = await searchCompanyContact(companyName, lead.domain || undefined);
      if (!extraText) return null;
      const rawExtra = extractContacts(extraText, lead.domain || undefined);
      const extraContacts = filterExtraContacts(rawExtra, companyName, lead.domain || undefined, genericWords);
      if (!extraContacts.emails.length && !extraContacts.phones.length) return null;
      logger.info(`  +${extraContacts.emails.length} email(s), +${extraContacts.phones.length} phone(s)`);
      return { url: lead.url, contacts: mergeContacts(lead.contacts, extraContacts) };
    });
    const patchMap = new Map<string, ContactInfo>();
    for (const p of patches) if (p) patchMap.set(p.url, p.contacts);
    enrichedLeads = leads.map(l => patchMap.has(l.url) ? { ...l, contacts: patchMap.get(l.url)! } : l);
  } else {
    logger.info('Deep contact enrichment off (CONTACT_ENRICH_LIMIT=0); AI reviews page contacts in scoring');
  }

  // Step 4.8: 并发为高意向线索生成个性化开发信（西/英）
  const mailMinScore = Number(process.env.MAIL_MIN_SCORE) || 7;
  const emailTargets = enrichedLeads.filter(l => (l.score?.buyerIntentScore || 0) >= mailMinScore);
  const emailDelay = delayMs('EMAIL_DELAY_MS', 150);
  const drafts = await mapWithLimit(emailTargets, emailConcurrency, async (lead, i) => {
    if (emailDelay) await new Promise(r => setTimeout(r, emailDelay));
    const aiScore = lead.score?.buyerIntentScore || 0;
    const ctx: LeadEmailContext = {
      companyName: lead.score?.companyName || lead.companyName || '',
      market: lead.market,
      productMatch: lead.score?.productMatch || '',
      needsIdentified: (lead.score?.needsIdentified || []).join('; '),
      intentScore: aiScore,
      intentReason: lead.score?.buyerIntentReason || '',
    };
    const draft: EmailDraft = await composeEmailWithAI(ctx, lead.contacts.emails[0] || '', industry);
    logger.debug(`Email draft ${i + 1}/${emailTargets.length}: ${ctx.companyName}`);
    return { id: lead.url, draft };
  });
  const draftMap = new Map(drafts.map(d => [d.id, d.draft]));
  const finalLeads = enrichedLeads.map(l => draftMap.has(l.url) ? { ...l, emailDraft: draftMap.get(l.url) } : l);
  logger.info(`Generated ${drafts.length} email draft(s) for leads >= ${mailMinScore}`);

  // Step 5: 存库 + 导出
  for (const lead of finalLeads) upsertLead(lead);
  if (exportCsv && finalLeads.length > 0) exportToCsv(finalLeads, effectiveMarkets.join('-'));
  logCacheSummary();

  // Step 6: 打印统计
  const stats = getStats() as any;
  logger.info(`Total: ${stats.total} | High intent(7+): ${stats.highIntent} | With contact: ${stats.withContact} | Price inquiry: ${stats.priceInquiry}`);

  finalLeads.slice(0, 5).forEach((l, i) => {
    logger.info(`#${i + 1} [AI:${l.score?.buyerIntentScore}/10 Rule:${l.ruleScore}] ${l.score?.companyName || l.companyName || l.title.slice(0, 40)}`);
    logger.info(`   ${l.score?.companyType} | ${l.score?.productMatch} | ${l.country}`);
    logger.info(`   ${l.score?.suggestedApproach}`);
    if (l.contacts.emails.length) logger.info(`   Email: ${l.contacts.emails[0]}`);
    if (l.contacts.whatsapp.length) logger.info(`   WA: ${l.contacts.whatsapp[0]}`);
  });

  logger.info('=== Done ===');
  return finalLeads;
}
