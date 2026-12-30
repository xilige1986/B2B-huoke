/**
 * 本地用量统计（与线索库共用 SQLite，node:sqlite 零额外依赖）
 * 记录真实发生的第三方调用与本地任务，缓存命中不产生事件。
 */
const store = require('./lead-store');

const VALID_TYPES = new Set(['run', 'serp', 'ai', 'keyword', 'export']);

function init() {
  const db = store.getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      type TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT '',
      units REAL NOT NULL DEFAULT 1,
      promptTokens INTEGER NOT NULL DEFAULT 0,
      completionTokens INTEGER NOT NULL DEFAULT 0,
      cacheSaved INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_usage_at ON usage_events(at);
    CREATE INDEX IF NOT EXISTS idx_usage_type ON usage_events(type);
  `);
  return db;
}

function recordUsage(entry) {
  const type = String(entry?.type || '');
  if (!VALID_TYPES.has(type)) return null;
  const db = init();
  const at = entry.at || new Date().toISOString();
  const units = Number(entry.units);
  const row = {
    at: String(at).slice(0, 40),
    type,
    provider: String(entry.provider || '').slice(0, 30),
    units: Number.isFinite(units) ? Math.max(0, units) : 1,
    promptTokens: Math.max(0, Math.round(Number(entry.promptTokens) || 0)),
    completionTokens: Math.max(0, Math.round(Number(entry.completionTokens) || 0)),
    cacheSaved: Math.max(0, Math.round(Number(entry.cacheSaved) || 0)),
    detail: String(entry.detail || '').slice(0, 1000),
  };
  db.prepare(`INSERT INTO usage_events(at, type, provider, units, promptTokens, completionTokens, cacheSaved, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    row.at, row.type, row.provider, row.units,
    row.promptTokens, row.completionTokens, row.cacheSaved, row.detail
  );
  return row.id;
}

function countUsage(type) {
  const db = init();
  if (type) {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM usage_events WHERE type = ?').get(type).c);
  }
  return Number(db.prepare('SELECT COUNT(*) AS c FROM usage_events').get().c);
}

function getUsageEvents({ limit = 100, type = '', days = 0 } = {}) {
  const db = init();
  const cap = Math.max(1, Math.min(1000, Number(limit) || 100));
  const where = [];
  const params = [];
  if (type && VALID_TYPES.has(type)) {
    where.push('type = ?');
    params.push(type);
  }
  if (Number(days) > 0) {
    const since = new Date(Date.now() - Number(days) * 86400000).toISOString();
    where.push('at >= ?');
    params.push(since);
  }
  const sql = `SELECT id, at, type, provider, units, promptTokens, completionTokens, cacheSaved, detail
    FROM usage_events ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY id DESC LIMIT ?`;
  params.push(cap);
  return db.prepare(sql).all(...params);
}

function ratePerSerpUsd() {
  const v = Number(process.env.SERP_UNIT_COST_USD);
  return Number.isFinite(v) && v >= 0 ? v : 0.001;
}
function rateInputPerMtokUsd() {
  const v = Number(process.env.DEEPSEEK_INPUT_COST_PER_MTOK_USD);
  return Number.isFinite(v) && v >= 0 ? v : 0.15;
}
function rateOutputPerMtokUsd() {
  const v = Number(process.env.DEEPSEEK_OUTPUT_COST_PER_MTOK_USD);
  return Number.isFinite(v) && v >= 0 ? v : 0.6;
}

function summarize(rows) {
  const byType = { run: 0, serp: 0, ai: 0, keyword: 0, export: 0 };
  const byProvider = {};
  let promptTokens = 0, completionTokens = 0, cacheSaved = 0, exportedLeads = 0;
  for (const r of rows) {
    byType[r.type] = (byType[r.type] || 0) + 1;
    const p = r.provider || 'local';
    byProvider[p] = (byProvider[p] || 0) + 1;
    promptTokens += Number(r.promptTokens) || 0;
    completionTokens += Number(r.completionTokens) || 0;
    cacheSaved += Number(r.cacheSaved) || 0;
    if (r.type === 'export') exportedLeads += Number(r.units) || 0;
  }
  const serpCalls = byType.serp || 0;
  const estimatedCostUsd =
    serpCalls * ratePerSerpUsd() +
    (promptTokens / 1e6) * rateInputPerMtokUsd() +
    (completionTokens / 1e6) * rateOutputPerMtokUsd();
  return {
    events: rows.length,
    byType,
    byProvider,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cacheSaved,
    exportedLeads,
    estimatedCostUsd: Math.round(estimatedCostUsd * 10000) / 10000,
  };
}

function getUsageSummary({ days = 30 } = {}) {
  const db = init();
  const all = db.prepare('SELECT * FROM usage_events').all();
  const dayCount = Math.max(1, Math.min(365, Number(days) || 30));
  const since = new Date(Date.now() - dayCount * 86400000).toISOString();
  const today = new Date().toISOString().slice(0, 10);
  const recent = all.filter(r => r.at >= since);
  const dailyMap = new Map();
  for (const r of all) {
    const day = String(r.at).slice(0, 10);
    if (!dailyMap.has(day)) dailyMap.set(day, []);
    dailyMap.get(day).push(r);
  }
  const daily = [...dailyMap.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .slice(0, dayCount)
    .map(([date, rows]) => ({ date, ...summarize(rows) }));
  return {
    total: summarize(all),
    last30Days: summarize(recent),
    today: summarize(all.filter(r => String(r.at).startsWith(today))),
    daily,
    rates: {
      serpUsd: ratePerSerpUsd(),
      deepseekInputPerMtokUsd: rateInputPerMtokUsd(),
      deepseekOutputPerMtokUsd: rateOutputPerMtokUsd(),
      note: '按公开单价估算，仅作成本参考，非实际账单',
    },
    firstEventAt: all.length ? all[0].at : null,
    lastEventAt: all.length ? all[all.length - 1].at : null,
  };
}

function csvCell(v) {
  return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}

function buildUsageReportCsv({ days = 30 } = {}) {
  const events = getUsageEvents({ limit: 1000, days });
  const headers = ['时间', '类型', '服务商', '数量', '输入Token', '输出Token', '缓存节省次数', '明细'];
  const typeZh = { run: '挖掘任务', serp: 'SERP 查询', ai: 'AI 调用', keyword: '关键词生成', export: 'CSV 导出' };
  const lines = [headers.map(csvCell).join(',')];
  for (const e of events) {
    lines.push([
      e.at, typeZh[e.type] || e.type, e.provider, e.units,
      e.promptTokens, e.completionTokens, e.cacheSaved, e.detail,
    ].map(csvCell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

module.exports = {
  recordUsage,
  countUsage,
  getUsageEvents,
  getUsageSummary,
  buildUsageReportCsv,
  VALID_TYPES,
};
