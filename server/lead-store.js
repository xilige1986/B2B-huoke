/**
 * SQLite 线索存储（基于 Node 22 内置 node:sqlite，零额外依赖）
 * 由 CLI 工作流（src/skills/db/leads-db.ts）与本地面板服务共用。
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const DB_FILE = path.join(ROOT, 'data', 'leads.sqlite');
const LEGACY_JSON = path.join(ROOT, 'data', 'leads.db.json');

const LEAD_STATUSES = ['new', 'contacted', 'replied', 'quoted', 'invalid'];
const DEFAULT_CATEGORIES = ['未分类', '重点客户', '招标项目', '经销商', '待报价', '已归档'];

const COLUMNS = [
  'id', 'firstSeen', 'lastSeen', 'seenCount', 'keywords', 'markets',
  'status', 'statusUpdatedAt', 'note', 'category', 'tags',
  'ruleScore', 'aiScore', 'isPriceInquiry', 'source', 'title', 'url', 'domain',
  'snippet', 'companyName', 'companyType', 'country', 'language', 'sentiment',
  'productMatch', 'needsIdentified', 'suggestedApproach', 'intentReason',
  'emails', 'phones', 'whatsapp', 'wechat', 'website',
  'emailSubject', 'emailBody', 'emailLanguage', 'fullTextPreview', 'timestamp',
];

const JSON_COLS = new Set(['keywords', 'markets', 'tags']);
const BOOL_COLS = new Set(['isPriceInquiry']);
const NUM_COLS = new Set(['seenCount', 'ruleScore', 'aiScore']);

let db = null;

function nowIso() {
  return new Date().toISOString();
}

function toStr(v, max) {
  const s = String(v == null ? '' : v);
  return max ? s.slice(0, max) : s;
}

function toJson(v) {
  return JSON.stringify(Array.isArray(v) ? v : []);
}

function parseJson(v) {
  try {
    const parsed = JSON.parse(v || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapRow(row) {
  if (!row) return null;
  const out = { ...row };
  for (const col of JSON_COLS) out[col] = parseJson(out[col]);
  for (const col of BOOL_COLS) out[col] = !!out[col];
  for (const col of NUM_COLS) out[col] = Number(out[col]) || 0;
  return out;
}

function initDb() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY,
      firstSeen TEXT NOT NULL,
      lastSeen TEXT NOT NULL,
      seenCount INTEGER NOT NULL DEFAULT 1,
      keywords TEXT NOT NULL DEFAULT '[]',
      markets TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'new',
      statusUpdatedAt TEXT,
      note TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '未分类',
      tags TEXT NOT NULL DEFAULT '[]',
      ruleScore REAL NOT NULL DEFAULT 0,
      aiScore REAL NOT NULL DEFAULT 0,
      isPriceInquiry INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      domain TEXT NOT NULL DEFAULT '',
      snippet TEXT NOT NULL DEFAULT '',
      companyName TEXT NOT NULL DEFAULT '',
      companyType TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT '',
      sentiment TEXT NOT NULL DEFAULT '',
      productMatch TEXT NOT NULL DEFAULT '',
      needsIdentified TEXT NOT NULL DEFAULT '',
      suggestedApproach TEXT NOT NULL DEFAULT '',
      intentReason TEXT NOT NULL DEFAULT '',
      emails TEXT NOT NULL DEFAULT '',
      phones TEXT NOT NULL DEFAULT '',
      whatsapp TEXT NOT NULL DEFAULT '',
      wechat TEXT NOT NULL DEFAULT '',
      website TEXT NOT NULL DEFAULT '',
      emailSubject TEXT NOT NULL DEFAULT '',
      emailBody TEXT NOT NULL DEFAULT '',
      emailLanguage TEXT NOT NULL DEFAULT '',
      fullTextPreview TEXT NOT NULL DEFAULT '',
      timestamp TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
    CREATE INDEX IF NOT EXISTS idx_leads_category ON leads(category);
    CREATE INDEX IF NOT EXISTS idx_leads_aiScore ON leads(aiScore DESC);
    CREATE TABLE IF NOT EXISTS categories (
      name TEXT PRIMARY KEY,
      createdAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const catCount = db.prepare('SELECT COUNT(*) AS c FROM categories').get().c;
  if (!catCount) {
    const stmt = db.prepare('INSERT OR IGNORE INTO categories(name, createdAt) VALUES (?, ?)');
    for (const name of DEFAULT_CATEGORIES) stmt.run(name, nowIso());
  }
  migrateLegacy();
  return db;
}

function getMeta(key) {
  initDb();
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setMeta(key, value) {
  initDb();
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

function normalizeLegacy(r) {
  return {
    id: String(r.id || ''),
    firstSeen: r.firstSeen || r.timestamp || nowIso(),
    lastSeen: r.lastSeen || nowIso(),
    seenCount: Number(r.seenCount) || 1,
    keywords: Array.isArray(r.keywords) ? r.keywords : [],
    markets: Array.isArray(r.markets) ? r.markets : [],
    status: LEAD_STATUSES.includes(r.status) ? r.status : 'new',
    statusUpdatedAt: r.statusUpdatedAt || null,
    note: r.note || '',
    category: r.category || '未分类',
    tags: Array.isArray(r.tags) ? r.tags : [],
    ruleScore: Number(r.ruleScore) || 0,
    aiScore: Number(r.aiScore) || 0,
    isPriceInquiry: !!r.isPriceInquiry,
    source: r.source || '',
    title: r.title || '',
    url: r.url || '',
    domain: r.domain || '',
    snippet: r.snippet || '',
    companyName: r.companyName || '',
    companyType: r.companyType || '',
    country: r.country || '',
    language: r.language || '',
    sentiment: r.sentiment || '',
    productMatch: r.productMatch || '',
    needsIdentified: r.needsIdentified || '',
    suggestedApproach: r.suggestedApproach || '',
    intentReason: r.intentReason || '',
    emails: r.emails || '',
    phones: r.phones || '',
    whatsapp: r.whatsapp || '',
    wechat: r.wechat || '',
    website: r.website || '',
    emailSubject: r.emailSubject || '',
    emailBody: r.emailBody || '',
    emailLanguage: r.emailLanguage || '',
    fullTextPreview: r.fullTextPreview || '',
    timestamp: r.timestamp || nowIso(),
  };
}

/** 首次启动时把旧 JSON 线索库一次性导入 SQLite；原 JSON 保留作备份 */
function migrateLegacy() {
  if (getMeta('migratedFromJson') === '1') return 0;
  let count = 0;
  if (fs.existsSync(LEGACY_JSON)) {
    try {
      const raw = JSON.parse(fs.readFileSync(LEGACY_JSON, 'utf-8'));
      const records = Object.values(raw.leads || {});
      const insert = db.prepare(
        `INSERT OR IGNORE INTO leads(${COLUMNS.join(',')}) VALUES (${COLUMNS.map(() => '?').join(',')})`
      );
      for (const rec of records) {
        const row = normalizeLegacy(rec);
        if (!row.id) continue;
        if (!listCategories().includes(row.category)) row.category = '未分类';
        insert.run(...COLUMNS.map(c => {
          const v = row[c];
          if (JSON_COLS.has(c)) return toJson(v);
          if (BOOL_COLS.has(c)) return v ? 1 : 0;
          return v == null ? '' : v;
        }));
        count++;
      }
    } catch (err) {
      console.error('[lead-store] Legacy JSON migration failed:', err.message);
    }
  }
  setMeta('migratedFromJson', '1');
  setMeta('lastUpdated', nowIso());
  if (count) console.log(`[lead-store] Migrated ${count} leads from leads.db.json to SQLite`);
  return count;
}

function getLead(id) {
  initDb();
  return mapRow(db.prepare('SELECT * FROM leads WHERE id = ?').get(String(id)));
}

function getLeads() {
  initDb();
  return db.prepare('SELECT * FROM leads').all().map(mapRow);
}

function upsertLead(lead) {
  initDb();
  const conn = db;
  const id = String(lead.url || lead.id || '');
  if (!id) return null;
  const now = nowIso();
  const existing = getLead(id);

  if (existing) {
    const keywords = [...new Set([...existing.keywords, ...(lead.keyword ? [lead.keyword] : [])])];
    const markets = [...new Set([...existing.markets, ...(lead.market ? [lead.market] : [])])];
    conn.prepare(`
      UPDATE leads SET
        lastSeen = ?, seenCount = ?, keywords = ?, markets = ?,
        aiScore = MAX(aiScore, ?), ruleScore = MAX(ruleScore, ?),
        isPriceInquiry = CASE WHEN ? THEN 1 ELSE isPriceInquiry END,
        emails = ?, phones = ?, whatsapp = ?, wechat = ?, website = ?,
        emailSubject = ?, emailBody = ?, emailLanguage = ?,
        title = ?, snippet = ?, companyName = ?, companyType = ?, country = ?,
        language = ?, sentiment = ?, productMatch = ?, needsIdentified = ?,
        suggestedApproach = ?, intentReason = ?, fullTextPreview = ?, timestamp = ?
      WHERE id = ?
    `).run(
      now, existing.seenCount + 1, toJson(keywords), toJson(markets),
      Number(lead.score?.buyerIntentScore ?? 0), Number(lead.ruleScore ?? 0),
      lead.isPriceInquiry ? 1 : 0,
      toStr(lead.contacts?.emails?.join('; ')),
      toStr(lead.contacts?.phones?.join('; ')),
      toStr(lead.contacts?.whatsapp?.join('; ')),
      toStr(lead.contacts?.wechat?.join('; ')),
      toStr(lead.contacts?.website),
      lead.emailDraft ? toStr(lead.emailDraft.subject) : existing.emailSubject,
      lead.emailDraft ? toStr(lead.emailDraft.bodyText) : existing.emailBody,
      lead.emailDraft ? toStr(lead.emailDraft.language) : existing.emailLanguage,
      toStr(lead.title), toStr(lead.snippet, 300),
      toStr(lead.score?.companyName || lead.companyName),
      toStr(lead.score?.companyType), toStr(lead.score?.country || lead.country),
      toStr(lead.score?.language), toStr(lead.score?.sentiment),
      toStr(lead.score?.productMatch),
      toStr((lead.score?.needsIdentified || []).join('; ')),
      toStr(lead.score?.suggestedApproach), toStr(lead.score?.buyerIntentReason),
      toStr((lead.fullText || '').replace(/\n/g, ' '), 300),
      toStr(lead.timestamp || now),
      id
    );
    setMeta('lastUpdated', now);
    return getLead(id);
  }

  const row = normalizeLegacy({
    id,
    firstSeen: now,
    lastSeen: now,
    seenCount: 1,
    keywords: lead.keyword ? [lead.keyword] : [],
    markets: lead.market ? [lead.market] : [],
    status: 'new',
    statusUpdatedAt: now,
    note: '',
    category: '未分类',
    tags: [],
    ruleScore: lead.ruleScore ?? 0,
    aiScore: lead.score?.buyerIntentScore ?? 0,
    isPriceInquiry: lead.isPriceInquiry ?? false,
    source: lead.source || '',
    title: lead.title || '',
    url: lead.url,
    domain: lead.domain || '',
    snippet: (lead.snippet || '').slice(0, 300),
    companyName: lead.score?.companyName || lead.companyName || '',
    companyType: lead.score?.companyType ?? '',
    country: lead.score?.country || lead.country || '',
    language: lead.score?.language ?? '',
    sentiment: lead.score?.sentiment ?? '',
    productMatch: lead.score?.productMatch ?? '',
    needsIdentified: (lead.score?.needsIdentified ?? []).join('; '),
    suggestedApproach: lead.score?.suggestedApproach ?? '',
    intentReason: lead.score?.buyerIntentReason ?? '',
    emails: (lead.contacts?.emails || []).join('; '),
    phones: (lead.contacts?.phones || []).join('; '),
    whatsapp: (lead.contacts?.whatsapp || []).join('; '),
    wechat: (lead.contacts?.wechat || []).join('; '),
    website: lead.contacts?.website || '',
    emailSubject: lead.emailDraft?.subject || '',
    emailBody: lead.emailDraft?.bodyText || '',
    emailLanguage: lead.emailDraft?.language || '',
    fullTextPreview: (lead.fullText || '').slice(0, 300).replace(/\n/g, ' '),
    timestamp: lead.timestamp || now,
  });

  conn.prepare(
    `INSERT OR IGNORE INTO leads(${COLUMNS.join(',')}) VALUES (${COLUMNS.map(() => '?').join(',')})`
  ).run(...COLUMNS.map(c => {
    const v = row[c];
    if (JSON_COLS.has(c)) return toJson(v);
    if (BOOL_COLS.has(c)) return v ? 1 : 0;
    return v == null ? '' : v;
  }));
  setMeta('lastUpdated', now);
  return getLead(id);
}

const UPDATABLE_FIELDS = new Set(['status', 'note', 'category', 'tags']);

function updateLeadFields(id, patch) {
  initDb();
  const existing = getLead(id);
  if (!existing) return null;
  const sets = [];
  const values = [];
  for (const [key, val] of Object.entries(patch || {})) {
    if (!UPDATABLE_FIELDS.has(key)) continue;
    if (key === 'status' && !LEAD_STATUSES.includes(val)) continue;
    if (key === 'category' && !listCategories().includes(val)) continue;
    if (key === 'note') sets.push('note = ?'), values.push(toStr(val, 2000));
    else if (key === 'tags') sets.push('tags = ?'), values.push(toJson(val));
    else sets.push(`${key} = ?`), values.push(String(val));
  }
  if (!sets.length) return existing;
  const now = nowIso();
  sets.push('statusUpdatedAt = ?');
  values.push(now);
  values.push(String(id));
  db.prepare(`UPDATE leads SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  setMeta('lastUpdated', now);
  return getLead(id);
}

function bulkUpdate(ids, patch) {
  initDb();
  const list = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean);
  let updated = 0;
  db.exec('BEGIN');
  try {
    for (const id of list) {
      if (updateLeadFields(id, patch)) updated++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return updated;
}

function deleteLead(id) {
  initDb();
  const res = db.prepare('DELETE FROM leads WHERE id = ?').run(String(id));
  if (res.changes) setMeta('lastUpdated', nowIso());
  return Number(res.changes);
}

function deleteLeads(ids) {
  initDb();
  const list = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean);
  if (!list.length) return 0;
  let removed = 0;
  db.exec('BEGIN');
  try {
    const stmt = db.prepare('DELETE FROM leads WHERE id = ?');
    for (const id of list) removed += Number(stmt.run(id).changes);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  if (removed) setMeta('lastUpdated', nowIso());
  return removed;
}

function listCategories() {
  initDb();
  return db.prepare('SELECT name FROM categories ORDER BY rowid').all().map(r => r.name);
}

function addCategory(name) {
  initDb();
  const clean = toStr(name, 30).trim();
  if (!clean || clean === '未分类') return null;
  const exists = db.prepare('SELECT 1 FROM categories WHERE name = ?').get(clean);
  if (exists) return clean;
  db.prepare('INSERT INTO categories(name, createdAt) VALUES (?, ?)').run(clean, nowIso());
  return clean;
}

function deleteCategory(name) {
  initDb();
  const clean = toStr(name, 30).trim();
  if (!clean || clean === '未分类' || clean === '已归档') return 0;
  const res = db.prepare('DELETE FROM categories WHERE name = ?').run(clean);
  if (!res.changes) return 0;
  const reassigned = db.prepare("UPDATE leads SET category = '未分类' WHERE category = ?").run(clean);
  setMeta('lastUpdated', nowIso());
  return Number(reassigned.changes);
}

/** 卖家产品资料：SQLite meta 优先，未保存过时回退 .env 的 SELLER_PRODUCTS */
function getSellerProducts() {
  const saved = getMeta('sellerProducts');
  if (saved !== null && saved !== undefined) return String(saved).trim();
  return toStr(process.env.SELLER_PRODUCTS || '', 600).trim();
}

function getSellerProductsUpdatedAt() {
  return getMeta('sellerProductsUpdatedAt');
}

function getSellerProductPresets() {
  const raw = getMeta('sellerProductPresets');
  let list = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed.map(x => toStr(x, 600).trim()).filter(Boolean);
    } catch {
      list = [];
    }
  }
  const current = getSellerProducts();
  if (!list.length && current) list = [current];
  if (current && !list.includes(current)) list = [current, ...list];
  return list.slice(0, 12);
}

function setSellerProducts(products) {
  const clean = toStr(products, 600).replace(/[\r\n]+/g, ' ').trim();
  setMeta('sellerProducts', clean);
  setMeta('sellerProductsUpdatedAt', nowIso());
  if (clean) {
    const list = getSellerProductPresets().filter(x => x !== clean);
    setMeta('sellerProductPresets', JSON.stringify([clean, ...list].slice(0, 12)));
  }
  return clean;
}

/** 产品组合对应的 AI 关键词建议：与产品资料一起持久化，切换产品时直接恢复，无需重生成 */
function getSavedKeywordSets() {
  const raw = getMeta('savedKeywordSets');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(x => x && typeof x === 'object' && x.products && Array.isArray(x.keywords));
  } catch {
    return [];
  }
}

function saveKeywordSet(data) {
  const products = toStr(data?.products, 600).replace(/[\r\n]+/g, ' ').trim();
  const keywords = Array.isArray(data?.keywords)
    ? data.keywords.slice(0, 30).map(k => ({
        q: toStr(k?.q, 300).trim(),
        intent: toStr(k?.intent, 20).trim(),
        bucket: toStr(k?.bucket, 20).trim(),
        pageType: toStr(k?.pageType, 30).trim(),
        lang: toStr(k?.lang, 20).trim(),
      })).filter(k => k.q)
    : [];
  if (!products || !keywords.length) return null;
  const entry = {
    products,
    lang: toStr(data?.lang, 20).trim() || 'en',
    gl: toStr(data?.gl, 10).trim().toUpperCase(),
    hl: toStr(data?.hl, 20).trim(),
    language: toStr(data?.language, 60).trim(),
    source: toStr(data?.source, 20).trim() || 'products',
    keywords,
    generatedAt: toStr(data?.generatedAt, 40).trim() || nowIso(),
  };
  const list = getSavedKeywordSets()
    .filter(x => !(x.products === products && (x.lang || 'en') === entry.lang));
  list.unshift(entry);
  setMeta('savedKeywordSets', JSON.stringify(list.slice(0, 24)));
  return entry;
}

function findSavedKeywordSet(products, lang) {
  const clean = toStr(products, 600).replace(/[\r\n]+/g, ' ').trim();
  if (!clean) return null;
  const list = getSavedKeywordSets().filter(x => x.products === clean);
  if (!list.length) return null;
  const wanted = toStr(lang, 20).trim() || 'en';
  return list.find(x => (x.lang || 'en') === wanted) || list[0] || null;
}

module.exports = {
  DB_FILE,
  LEGACY_JSON,
  LEAD_STATUSES,
  DEFAULT_CATEGORIES,
  initDb,
  getDb: () => initDb(),
  getLead,
  getLeads,
  upsertLead,
  updateLeadFields,
  bulkUpdate,
  deleteLead,
  deleteLeads,
  listCategories,
  addCategory,
  deleteCategory,
  getMeta,
  setMeta,
  getSellerProducts,
  getSellerProductsUpdatedAt,
  getSellerProductPresets,
  setSellerProducts,
  getSavedKeywordSets,
  saveKeywordSet,
  findSavedKeywordSet,
};
