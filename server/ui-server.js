const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.PORT) || 3456;
const HOST = '127.0.0.1';

require('dotenv').config({ path: path.join(ROOT, '.env') });

const store = require('./lead-store');
const usage = require('./usage-store');
const LEAD_STATUSES = new Set(store.LEAD_STATUSES);
const CACHE_DIR = path.join(ROOT, 'data', 'cache');
const CACHE_NS = ['search', 'page', 'score', 'email', 'keyword'];
const GOOGLE_COUNTRIES_RAW = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'config', 'google-countries.json'), 'utf-8')
);
const GOOGLE_COUNTRIES = GOOGLE_COUNTRIES_RAW.map(c => ({
  code: c.code, zh: c.zh, en: c.en, name: `${c.zh} (${c.code})`,
}));
const GL_TO_MARKET = Object.fromEntries(GOOGLE_COUNTRIES_RAW.map(c => [c.code, c.en]));
const MARKET_TO_GL = Object.fromEntries(
  GOOGLE_COUNTRIES_RAW.flatMap(c => [[c.en.toLowerCase(), c.code], [c.zh.toLowerCase(), c.code]])
);
const GOOGLE_LANGUAGES = [
  ['en','英语'],['es','西班牙语'],['de','德语'],['fr','法语'],['pt','葡萄牙语'],
  ['it','意大利语'],['id','印尼语'],['nl','荷兰语'],['tr','土耳其语'],['vi','越南语'],
  ['zh-CN','简体中文'],['ja','日语'],['ko','韩语'],['ar','阿拉伯语'],['ru','俄语'],
].map(([code, name]) => ({ code, name: `${name} (${code})` }));
const GOOGLE_NUMS = [10, 20, 30, 50, 100];
const runs = new Map();
let currentRunId = null;

// ── GitHub 更新检查（只读检测 + 用户确认后拉取重启，不自动 stash/reset）──
const GITHUB_REPO = 'xilige1986/B2B-huoke';
const GITHUB_BRANCH = 'main';

function git(args, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: ROOT, timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim().slice(0, 400)));
      resolve(String(stdout).trim());
    });
  });
}

async function localGitInfo() {
  const out = await git(['log', '-1', '--date=iso-strict', '--format=%H|%h|%ad|%s']);
  const [sha, short, date, ...rest] = out.split('|');
  return { sha, short, date, message: rest.join('|') };
}

async function worktreeStatus() {
  const out = await git(['status', '--porcelain', '--untracked-files=no']);
  const files = out ? out.split(/\r?\n/).map(l => l.replace(/^\s*[MADRCU?!]{1,2}\s+/, '').trim()).filter(Boolean) : [];
  return { clean: files.length === 0, files };
}

async function remoteLatestCommit() {
  try {
    const r = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/commits?sha=${GITHUB_BRANCH}&per_page=1`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'b2b-huoke-local-panel' },
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const arr = await r.json();
      const c = arr && arr[0];
      if (c && c.sha) {
        return {
          source: 'github-api',
          sha: c.sha,
          short: c.sha.slice(0, 7),
          date: (c.commit && (c.commit.author?.date || c.commit.committer?.date)) || '',
          message: ((c.commit && c.commit.message) || '').split(/\r?\n/)[0],
          author: (c.author && c.author.login) || (c.commit && c.commit.author?.name) || '',
          htmlUrl: c.html_url || `https://github.com/${GITHUB_REPO}/commit/${c.sha}`,
        };
      }
    }
  } catch { /* 网络/限流时回退 git ls-remote */ }
  const out = await git(['ls-remote', 'origin', `refs/heads/${GITHUB_BRANCH}`], 10000);
  const sha = out.split(/\s+/)[0];
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error('无法读取远端提交');
  return {
    source: 'git-ls-remote', sha, short: sha.slice(0, 7),
    date: '', message: '', author: '',
    htmlUrl: `https://github.com/${GITHUB_REPO}/commit/${sha}`,
  };
}

async function checkUpdate() {
  const [local, remote, wt] = await Promise.all([
    localGitInfo().catch(e => ({ error: e.message })),
    remoteLatestCommit(),
    worktreeStatus().catch(e => ({ clean: false, files: [e.message], error: e.message })),
  ]);
  let upToDate = local.sha && remote.sha ? local.sha === remote.sha : null;
  let ahead = false;
  // GitHub API 刚推送后可能短暂返回旧缓存提交；若远端 SHA 已是本地 HEAD 的祖先，说明本地才是最新
  if (upToDate === false && local.sha && remote.sha) {
    try {
      await git(['merge-base', '--is-ancestor', remote.sha, 'HEAD'], 5000);
      upToDate = true;
      ahead = true;
    } catch { /* 不是祖先，说明远端确有本地还没有的新提交 */ }
  }
  return {
    repo: GITHUB_REPO,
    branch: GITHUB_BRANCH,
    local,
    remote,
    upToDate,
    ahead,
    clean: wt.clean,
    dirtyFiles: wt.files || [],
    checkedAt: new Date().toISOString(),
  };
}

function scheduleRestart(delayMs = 600) {
  setTimeout(() => {
    try {
      const launcherCode = `
const net=require('net'),{spawn}=require('child_process');
let tries=0;
(function tick(){
  const s=net.connect(${PORT},'127.0.0.1');
  s.on('connect',()=>{s.destroy();if(++tries<60)setTimeout(tick,150);else process.exit(1);});
  s.on('error',()=>{
    const c=spawn(process.execPath,[${JSON.stringify(path.join(__dirname, 'ui-server.js'))}],{
      cwd:${JSON.stringify(ROOT)},detached:true,stdio:'ignore',windowsHide:true,env:process.env
    });
    c.unref();process.exit(0);
  });
})();`;
      const launcher = spawn(process.execPath, ['-e', launcherCode], {
        cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
      });
      launcher.unref();
    } catch (e) { console.error('restart launcher error:', e.message); }
    try { server.closeAllConnections?.(); } catch {}
    try { server.close(); } catch {}
    setTimeout(() => process.exit(0), 250);
  }, delayMs);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    req.on('data', chunk => {
      text += chunk;
      if (text.length > 200000) reject(new Error('Request too large'));
    });
    req.on('end', () => {
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function exportDir() {
  const configured = process.env.EXPORT_DIR || path.join(os.homedir(), 'Desktop', '矿机客户线索');
  return configured.replace(/^~/, os.homedir());
}

function hasRealKey(key) {
  return !!key && !key.startsWith('your-') && !key.includes('xxxx');
}

function cacheStats() {
  const namespaces = {};
  let totalFiles = 0, totalBytes = 0;
  const now = Date.now();
  for (const ns of CACHE_NS) {
    const dir = path.join(CACHE_DIR, ns);
    let files = 0, valid = 0, bytes = 0;
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const full = path.join(dir, f);
          const stat = fs.statSync(full);
          files++;
          bytes += stat.size;
          const entry = JSON.parse(fs.readFileSync(full, 'utf-8'));
          if (typeof entry?.expiresAt === 'number' && entry.expiresAt > now) valid++;
        } catch {}
      }
    }
    namespaces[ns] = { files, valid, bytes };
    totalFiles += files;
    totalBytes += bytes;
  }
  return {
    enabled: process.env.CACHE_ENABLED !== 'false' && process.env.CACHE_ENABLED !== '0',
    ttlHours: Number(process.env.CACHE_TTL_HOURS) >= 0 ? Number(process.env.CACHE_TTL_HOURS) : 72,
    dir: CACHE_DIR,
    namespaces,
    totalFiles,
    totalBytes,
  };
}

function clearCacheFiles(ns) {
  const targets = ns && CACHE_NS.includes(ns) ? [ns] : CACHE_NS;
  let removed = 0;
  for (const name of targets) {
    const dir = path.join(CACHE_DIR, name);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try { fs.unlinkSync(path.join(dir, f)); removed++; } catch {}
    }
  }
  return removed;
}

function listCsvFiles() {
  const dir = exportDir();
  if (!fs.existsSync(dir)) return { dir, files: [] };
  const files = fs.readdirSync(dir)
    .filter(f => f.toLowerCase().endsWith('.csv'))
    .map(f => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      return { name: f, size: stat.size, mtime: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.mtime.localeCompare(a.mtime));
  return { dir, files };
}

const B_END_TYPES = new Set(['distributor', 'dealer', 'reseller', 'trader']);
const STATUS_ZH = { new: '新线索', contacted: '已联系', replied: '已回复', quoted: '报价中', invalid: '无效' };

function csvCell(v) {
  return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
}

function productLinkedinKeyword() {
  const first = store.getSellerProducts().split(/[;；\n,，、]/)[0].trim();
  return first ? first.slice(0, 60) : '';
}

function buildLeadsCsv(leads, linkedinKeyword) {
  const headers = [
    '意向分', '意向等级', '状态', '分类', '标签', '备注', '特殊标记',
    '公司名', '邮箱', '电话', 'WhatsApp链接', 'LinkedIn搜索链接', 'Google OSINT',
    '市场', '国家', '客户类型', '跟进优先级', '设备需求', '产品匹配',
    '开发建议', '意向原因', '来源关键词', 'URL', '标题', '摘要',
    '发现时间', '最近更新', '开发信主题', '开发信语言', '开发信正文',
  ];
  const rows = leads.map(l => {
    const score = Number(l.totalScore) || 0;
    const company = l.companyName || '';
    const flags = [];
    if (l.isPriceInquiry) flags.push('价格询盘');
    if (B_END_TYPES.has(l.companyType)) flags.push('经销商');
    if (l.emails) flags.push('有邮箱');
    if (l.whatsapp) flags.push('有WA');
    const waLinks = (l.whatsappLinks || []).join(' | ');
    const linkedin = company && company !== 'Unknown'
      ? `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${company} ${linkedinKeyword}`.trim())}`
      : '';
    const osint = company && company !== 'Unknown'
      ? `https://www.google.com/search?q=${encodeURIComponent(`"${company}" ${(l.markets || []).join(' ')} ${linkedinKeyword}`.trim())}`
      : '';
    const priority = B_END_TYPES.has(l.companyType) ? '经销商'
      : score >= 10 ? '极优先' : score >= 7 ? '优先' : score >= 5 ? '跟进' : '普通';
    return [
      score, l.level || '', STATUS_ZH[l.status] || l.status || '', l.category || '未分类',
      (l.tags || []).join(' | '), l.note || '', flags.join(' '),
      company, l.emails || '', l.phones || '', waLinks, linkedin, osint,
      (l.markets || []).join(' | '), l.country || '',
      B_END_TYPES.has(l.companyType) ? 'B端' : 'C端', priority,
      l.needsIdentified || '', l.productMatch || '', l.suggestedApproach || '', l.intentReason || '',
      (l.keywords || []).join(' | '), l.url || '', l.title || '', (l.snippet || '').slice(0, 300),
      l.timestamp || '', l.lastSeen || '', l.emailSubject || '', l.emailLanguage || '', l.emailBody || '',
    ].map(csvCell).join(',');
  });
  return '\uFEFF' + [headers.map(csvCell).join(','), ...rows].join('\r\n') + '\r\n';
}

function loadLeads() {
  try {
    const leads = store.getLeads().map(l => {
      const score = Math.min(12, (l.aiScore || 0) + (l.isPriceInquiry ? 2 : 0));
      return {
        ...l,
        status: l.status || 'new',
        note: l.note || '',
        category: l.category || '未分类',
        tags: l.tags || [],
        statusUpdatedAt: l.statusUpdatedAt || null,
        emailSubject: l.emailSubject || '',
        emailBody: l.emailBody || '',
        emailLanguage: l.emailLanguage || '',
        totalScore: score,
        level: score >= 10 ? '极高' : score >= 7 ? '高' : score >= 4 ? '中' : '低',
        hasContact: !!(l.emails || l.phones || l.whatsapp),
        whatsappLinks: (l.whatsapp || '')
          .split(/[;|,]/)
          .map(s => s.replace(/\D/g, ''))
          .filter(d => d.length >= 8)
          .map(d => `https://wa.me/${d}`),
      };
    }).sort((a, b) => {
      const wa = a.aiScore * 0.6 + a.ruleScore * 0.2 + Math.min(a.seenCount, 5) * 0.2 + (a.isPriceInquiry ? 1 : 0);
      const wb = b.aiScore * 0.6 + b.ruleScore * 0.2 + Math.min(b.seenCount, 5) * 0.2 + (b.isPriceInquiry ? 1 : 0);
      return wb - wa;
    });
    return { leads, lastUpdated: store.getMeta('lastUpdated') };
  } catch (e) {
    return { leads: [], lastUpdated: null, error: e.message };
  }
}

function broadcast(run, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of run.clients) {
    try {
      client.write(payload);
    } catch {
      run.clients.delete(client);
    }
  }
}

function startRun(body, res) {
  if (currentRunId && runs.get(currentRunId)?.status === 'running') {
    return sendJson(res, 409, { error: '已有任务正在运行，请等待完成' });
  }

  const keyword = String(body.keyword || '').trim();
  const score = Math.max(0, Math.min(10, Number(body.score ?? process.env.MIN_SCORE ?? 5) || 0));
  const glRaw = String(body.gl || '').trim().toUpperCase();
  const gl = glRaw && glRaw !== 'AUTO' ? glRaw : '';
  // gl 即目标市场：由 gl 推导市场名，供国家识别、CSV 标签与开发信语言判定使用
  const markets = gl
    ? [GL_TO_MARKET[gl] || gl]
    : String(body.markets || process.env.TARGET_MARKETS || '')
        .split(',').map(s => s.trim()).filter(Boolean);
  const hlRaw = String(body.hl || '').trim();
  const hl = hlRaw && hlRaw.toLowerCase() !== 'auto' ? hlRaw : '';
  const numRaw = body.num;
  const num = numRaw !== undefined && numRaw !== '' && numRaw !== null
    ? Math.max(1, Math.min(100, Math.round(Number(numRaw) || 10)))
    : undefined;
  const googleUrl = String(body.url || '').trim();

  if (gl && !/^[A-Z]{2}$/.test(gl)) {
    return sendJson(res, 400, { error: 'gl 需为两位国家代码（如 DE）' });
  }
  if (hl && !/^[A-Za-z]{2}(-[A-Za-z]{2})?$/.test(hl)) {
    return sendJson(res, 400, { error: 'hl 语言代码格式无效（如 en、zh-CN）' });
  }
  if (googleUrl && !/^https?:\/\//i.test(googleUrl)) {
    return sendJson(res, 400, { error: 'Google 搜索 URL 需以 http:// 或 https:// 开头' });
  }

  if (!keyword || keyword.length > 200) {
    return sendJson(res, 400, { error: '请填写搜索关键词（不超过 200 字符）' });
  }
  if (!markets.length || markets.length > 10 || markets.some(m => m.length > 40)) {
    return sendJson(res, 400, { error: '请填写 1-10 个目标市场，用逗号分隔' });
  }
  if (!hasRealKey(process.env.SERPER_API_KEY) && !hasRealKey(process.env.SERPAPI_KEY)) {
    return sendJson(res, 400, { error: '尚未配置搜索 API Key，请检查 .env 中的 SERPER_API_KEY' });
  }
  if (!hasRealKey(process.env.DEEPSEEK_API_KEY)) {
    return sendJson(res, 400, { error: '尚未配置 DeepSeek API Key，请检查 .env 中的 DEEPSEEK_API_KEY' });
  }

  const id = `run-${Date.now()}`;
  const run = {
    id,
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    logs: [],
    clients: new Set(),
    config: { keyword, markets, score, gl: gl || undefined, hl: hl || undefined, num, url: googleUrl || undefined },
    summary: null,
    csv: null,
    serpCalls: null,
  };
  runs.set(id, run);
  currentRunId = id;

  const args = [
    path.join(ROOT, 'node_modules', 'ts-node', 'dist', 'bin.js'),
    path.join(ROOT, 'src', 'index.ts'),
    '--keyword', keyword,
    '--market', markets.join(','),
    '--score', String(score),
  ];
  if (googleUrl) {
    args.push('--url', googleUrl);
  } else {
    if (gl) args.push('--gl', gl);
    if (hl) args.push('--hl', hl);
    if (num) args.push('--num', String(num));
  }
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env },
  });
  run.child = child;

  const pushLine = chunk => {
    const text = String(chunk);
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = { time: new Date().toISOString(), text: line };
      run.logs.push(entry);
      if (run.logs.length > 600) run.logs.shift();
      broadcast(run, 'log', entry);
      const csvMatch = line.match(/CSV exported:\s*(.+?)\s*\((\d+)\s+leads\)/);
      if (csvMatch) run.csv = { path: csvMatch[1], count: Number(csvMatch[2]) };
      const serpMatch = line.match(/SERP quota used this run:\s*(\d+)\s+call/);
      if (serpMatch) run.serpCalls = Number(serpMatch[1]);
    }
  };
  child.stdout.on('data', pushLine);
  child.stderr.on('data', pushLine);

  child.on('close', code => {
    run.status = code === 0 ? 'done' : 'failed';
    run.finishedAt = new Date().toISOString();
    run.summary = { exitCode: code, csv: run.csv, serpCalls: run.serpCalls };
    broadcast(run, 'done', {
      status: run.status,
      exitCode: code,
      csv: run.csv,
      serpCalls: run.serpCalls,
      finishedAt: run.finishedAt,
    });
    setTimeout(() => {
      for (const client of run.clients) {
        try { client.end(); } catch {}
      }
      run.clients.clear();
    }, 200);
    // 保留最近 5 次运行记录
    const keys = [...runs.keys()];
    while (keys.length > 5) runs.delete(keys.shift());
  });

  sendJson(res, 200, { runId: id, config: run.config });
}

function serveHtml(res) {
  const file = path.join(ROOT, 'ui', 'index.html');
  fs.readFile(file, (err, content) => {
    if (err) return sendJson(res, 500, { error: 'UI page not found' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = url.pathname;

  try {
    if (p === '/' || p === '/index.html') {
      return serveHtml(res);
    }

    if (p === '/favicon.svg' || p === '/favicon.ico' || p === '/favicon.png') {
      const type = p.endsWith('.svg') ? 'image/svg+xml'
        : p.endsWith('.png') ? 'image/png' : 'image/x-icon';
      const file = path.join(ROOT, 'ui', path.basename(p));
      if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(file).pipe(res);
    }

    if (p === '/api/config' && req.method === 'GET') {
      const active = currentRunId ? runs.get(currentRunId) : null;
      return sendJson(res, 200, {
        markets: process.env.TARGET_MARKETS || 'Peru,Indonesia,Ghana',
        minScore: Number(process.env.MIN_SCORE) || 5,
        exportDir: exportDir(),
        dbPath: store.DB_FILE,
        categories: store.listCategories(),
        serperReady: hasRealKey(process.env.SERPER_API_KEY),
        serpApiReady: hasRealKey(process.env.SERPAPI_KEY),
        deepseekReady: hasRealKey(process.env.DEEPSEEK_API_KEY),
        model: process.env.DEEPSEEK_MODEL || 'deepseek-flash',
        sellerProducts: store.getSellerProducts(),
        sellerProductsUpdatedAt: store.getSellerProductsUpdatedAt(),
        sellerProductPresets: store.getSellerProductPresets(),
        savedKeywordSets: store.getSavedKeywordSets(),
        googleOptions: {
          countries: GOOGLE_COUNTRIES,
          languages: GOOGLE_LANGUAGES,
          nums: GOOGLE_NUMS,
          marketToGl: MARKET_TO_GL,
          glToMarket: GL_TO_MARKET,
        },
        googleDefaults: {
          gl: String(process.env.GOOGLE_GL || '').trim().toUpperCase(),
          hl: String(process.env.GOOGLE_HL || '').trim(),
          num: Number(process.env.GOOGLE_NUM) || 30,
        },
        cache: cacheStats(),
        quota: {
          serpPerRun: 1 + Math.max(0, Math.min(10, Number(process.env.CONTACT_ENRICH_LIMIT) || 0)),
          contactEnrichLimit: Math.max(0, Math.min(10, Number(process.env.CONTACT_ENRICH_LIMIT) || 0)),
          serperFreeLimit: 2500,
          aiReviewsContacts: true,
          lastRunSerpCalls: runs.get(currentRunId)?.serpCalls ?? null,
        },
        concurrency: {
          search: Number(process.env.SEARCH_CONCURRENCY) || 3,
          fetch: Number(process.env.FETCH_CONCURRENCY) || 6,
          ai: Number(process.env.AI_CONCURRENCY) || 4,
        },
        running: active?.status === 'running' ? { runId: active.id, config: active.config } : null,
      });
    }

    if (p === '/api/cache' && req.method === 'GET') {
      return sendJson(res, 200, cacheStats());
    }

    if (p === '/api/cache/clear' && req.method === 'POST') {
      const body = await readBody(req);
      const ns = body.namespace ? String(body.namespace) : undefined;
      if (ns && !CACHE_NS.includes(ns)) return sendJson(res, 400, { error: 'Invalid cache namespace' });
      const removed = clearCacheFiles(ns);
      return sendJson(res, 200, { removed, cache: cacheStats() });
    }

    if (p === '/api/leads' && req.method === 'GET') {
      const data = loadLeads();
      const csv = listCsvFiles();
      return sendJson(res, 200, {
        ...data,
        stats: {
          total: data.leads.length,
          pending: data.leads.filter(l => (!l.status || l.status === 'new') && l.category !== '已归档').length,
          archived: data.leads.filter(l => l.category === '已归档').length,
          highIntent: data.leads.filter(l => l.aiScore >= 7).length,
          withContact: data.leads.filter(l => l.hasContact).length,
          priceInquiry: data.leads.filter(l => l.isPriceInquiry).length,
          followedUp: data.leads.filter(l => l.status && l.status !== 'new' && l.category !== '已归档').length,
          byStatus: data.leads.reduce((acc, l) => {
            const s = l.status || 'new';
            acc[s] = (acc[s] || 0) + 1;
            return acc;
          }, {}),
          byCategory: data.leads.reduce((acc, l) => {
            const c = l.category || '未分类';
            acc[c] = (acc[c] || 0) + 1;
            return acc;
          }, {}),
        },
        categories: store.listCategories(),
        exportDir: csv.dir,
        csvFiles: csv.files.slice(0, 10),
      });
    }

    if (p === '/api/leads/status' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body.id || '');
      const status = String(body.status || '');
      if (!LEAD_STATUSES.has(status)) return sendJson(res, 400, { error: 'Invalid status' });
      const updated = store.updateLeadFields(id, { status });
      if (!updated) return sendJson(res, 404, { error: 'Lead not found' });
      return sendJson(res, 200, { lead: updated });
    }

    if (p === '/api/leads/note' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body.id || '');
      const note = String(body.note || '').slice(0, 2000);
      const updated = store.updateLeadFields(id, { note });
      if (!updated) return sendJson(res, 404, { error: 'Lead not found' });
      return sendJson(res, 200, { lead: updated });
    }

    if (p === '/api/leads/category' && req.method === 'POST') {
      const body = await readBody(req);
      const id = String(body.id || '');
      const category = String(body.category || '');
      if (!store.listCategories().includes(category)) return sendJson(res, 400, { error: 'Invalid category' });
      const updated = store.updateLeadFields(id, { category });
      if (!updated) return sendJson(res, 404, { error: 'Lead not found' });
      return sendJson(res, 200, { lead: updated });
    }

    if (p === '/api/leads/delete' && req.method === 'POST') {
      const body = await readBody(req);
      const ids = body.ids !== undefined ? body.ids : (body.id ? [body.id] : []);
      if (!Array.isArray(ids) || ids.length > 500) return sendJson(res, 400, { error: 'Invalid ids' });
      const removed = store.deleteLeads(ids);
      return sendJson(res, 200, { removed });
    }

    if (p === '/api/leads/bulk' && req.method === 'POST') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      const action = String(body.action || '');
      if (!ids.length || ids.length > 500) return sendJson(res, 400, { error: '请勾选 1-500 条线索' });
      if (action === 'delete') {
        return sendJson(res, 200, { removed: store.deleteLeads(ids) });
      }
      if (action === 'category') {
        const category = String(body.value || '');
        if (!store.listCategories().includes(category)) return sendJson(res, 400, { error: 'Invalid category' });
        return sendJson(res, 200, { updated: store.bulkUpdate(ids, { category }) });
      }
      if (action === 'status') {
        const status = String(body.value || '');
        if (!LEAD_STATUSES.has(status)) return sendJson(res, 400, { error: 'Invalid status' });
        return sendJson(res, 200, { updated: store.bulkUpdate(ids, { status }) });
      }
      return sendJson(res, 400, { error: 'Unsupported action' });
    }

    if (p === '/api/categories' && req.method === 'GET') {
      return sendJson(res, 200, { categories: store.listCategories() });
    }

    if (p === '/api/categories' && req.method === 'POST') {
      const body = await readBody(req);
      const name = store.addCategory(String(body.name || ''));
      if (!name) return sendJson(res, 400, { error: '分类名称无效（1-30 字，不能与「未分类」重复）' });
      return sendJson(res, 200, { categories: store.listCategories(), name });
    }

    if (p === '/api/categories' && req.method === 'DELETE') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!store.listCategories().includes(name)) return sendJson(res, 404, { error: '分类不存在' });
      const reassigned = store.deleteCategory(name);
      return sendJson(res, 200, { categories: store.listCategories(), reassigned });
    }

    if (p === '/api/run' && req.method === 'POST') {
      return startRun(await readBody(req), res);
    }

    if (p === '/api/stream' && req.method === 'GET') {
      const id = url.searchParams.get('runId');
      const run = runs.get(id);
      if (!run) return sendJson(res, 404, { error: 'Run not found' });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: meta\ndata: ${JSON.stringify({ id: run.id, config: run.config, status: run.status })}\n\n`);
      for (const entry of run.logs) {
        res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
      }
      if (run.status !== 'running') {
        res.write(`event: done\ndata: ${JSON.stringify({ status: run.status, exitCode: run.summary?.exitCode, csv: run.csv, serpCalls: run.serpCalls })}\n\n`);
        return res.end();
      }
      run.clients.add(res);
      req.on('close', () => run.clients.delete(res));
      return;
    }

    if (p === '/api/export' && req.method === 'POST') {
      const body = await readBody(req);
      const scope = String(body.scope || 'all');
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const all = loadLeads().leads;
      let list = all;
      if (scope === 'all') {
        if (body.category && body.category !== 'all') {
          list = all.filter(l => (l.category || '未分类') === body.category);
        }
      } else {
        const wanted = new Set(ids);
        list = all.filter(l => wanted.has(l.id));
      }
      if (!list.length) return sendJson(res, 400, { error: '当前范围没有可导出的线索' });
      const csv = buildLeadsCsv(list, productLinkedinKeyword());
      usage.recordUsage({
        type: 'export', provider: 'local', units: list.length,
        detail: `scope=${scope}; category=${String(body.category || 'all')}; leads=${list.length}`,
      });
      const name = `leads-${scope}-${new Date().toISOString().slice(0, 10)}.csv`;
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'X-Export-Count': String(list.length),
      });
      return res.end(csv);
    }

    if (p === '/api/seller-products' && req.method === 'POST') {
      const body = await readBody(req);
      const saved = store.setSellerProducts(String(body.products || ''));
      let savedKeywords = null;
      if (body.keywords && Array.isArray(body.keywords.keywords) && body.keywords.keywords.length) {
        savedKeywords = store.saveKeywordSet({
          ...body.keywords,
          products: saved || body.keywords.products,
          generatedAt: body.keywords.generatedAt || new Date().toISOString(),
        });
      }
      return sendJson(res, 200, {
        sellerProducts: saved,
        updatedAt: store.getSellerProductsUpdatedAt(),
        presets: store.getSellerProductPresets(),
        savedKeywordSets: store.getSavedKeywordSets(),
        savedKeywords,
      });
    }

    if (p === '/api/keyword-suggest' && req.method === 'POST') {
      const body = await readBody(req);
      if (!hasRealKey(process.env.DEEPSEEK_API_KEY)) {
        return sendJson(res, 400, { error: '尚未配置 DeepSeek API Key，请检查 .env 中的 DEEPSEEK_API_KEY' });
      }
      const params = {
        products: String(body.products || '').trim().slice(0, 600),
        gl: String(body.gl || '').trim().toUpperCase(),
        hl: String(body.hl || '').trim(),
        lang: String(body.lang || 'en').trim(),
        refresh: !!body.refresh,
      };
      if (params.gl && !/^[A-Z]{2}$/.test(params.gl)) {
        return sendJson(res, 400, { error: 'gl 需为两位国家代码（如 DE）' });
      }
      const allowedLangs = new Set(['auto', ...GOOGLE_LANGUAGES.map(x => x.code), 'en', 'es', 'de', 'fr', 'pt', 'it', 'nl', 'tr', 'vi', 'id', 'pl', 'ar', 'ja', 'ko', 'zh', 'ru']);
      if (!allowedLangs.has(params.lang)) {
        return sendJson(res, 400, { error: '不支持的建议输出语言：' + params.lang });
      }
      const outFile = path.join(os.tmpdir(), `kw-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      try {
        await new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [
            path.join(ROOT, 'node_modules', 'ts-node', 'dist', 'bin.js'),
            path.join(ROOT, 'src', 'scripts', 'suggest-keywords.ts'),
          ], {
            cwd: ROOT,
            env: { ...process.env, OUT_FILE: outFile },
          });
          let errText = '';
          child.stderr.on('data', d => { errText += String(d); });
          child.on('error', reject);
          child.on('close', code => {
            if (code === 0) return resolve();
            const last = errText.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] || 'AI 关键词建议失败';
            reject(new Error(last));
          });
          child.stdin.end(JSON.stringify(params));
        });
        const data = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        const effectiveProducts = params.products || store.getSellerProducts();
        if (effectiveProducts && Array.isArray(data.keywords) && data.keywords.length) {
          store.saveKeywordSet({
            ...data,
            products: effectiveProducts,
            lang: params.lang,
            gl: params.gl,
            hl: params.hl,
            generatedAt: new Date().toISOString(),
          });
        }
        return sendJson(res, 200, { ...data, savedWithProducts: effectiveProducts, savedKeywordSets: store.getSavedKeywordSets() });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      } finally {
        try { fs.unlinkSync(outFile); } catch { /* ignore */ }
      }
    }

    if (p === '/api/usage' && req.method === 'GET') {
      const days = Math.max(1, Math.min(365, Number(url.searchParams.get('days')) || 30));
      return sendJson(res, 200, {
        summary: usage.getUsageSummary({ days }),
        recent: usage.getUsageEvents({ limit: 50 }),
      });
    }

    if (p === '/api/usage/report' && req.method === 'GET') {
      const days = Math.max(1, Math.min(365, Number(url.searchParams.get('days')) || 30));
      const csv = usage.buildUsageReportCsv({ days });
      const name = `usage-report-${new Date().toISOString().slice(0, 10)}.csv`;
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      });
      return res.end(csv);
    }

    if (p === '/api/update/check' && req.method === 'GET') {
      try {
        return sendJson(res, 200, await checkUpdate());
      } catch (err) {
        return sendJson(res, 502, { error: '检查更新失败：' + err.message });
      }
    }

    if (p === '/api/update/pull' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (body.confirm !== true) return sendJson(res, 400, { error: '需要确认后才可拉取更新' });
      if (currentRunId && runs.get(currentRunId)?.status === 'running') {
        return sendJson(res, 409, { error: '正在挖掘线索，请等任务结束后再更新' });
      }
      let info;
      try { info = await checkUpdate(); }
      catch (err) { return sendJson(res, 502, { error: '检查更新失败：' + err.message }); }
      if (info.upToDate === true) {
        return sendJson(res, 200, { ok: true, alreadyUpToDate: true, update: info });
      }
      if (!info.clean) {
        return sendJson(res, 409, {
          error: '本地有未提交改动，为避免覆盖请先提交或暂存',
          dirtyFiles: info.dirtyFiles,
        });
      }
      try {
        const out = await git(['pull', '--ff-only', 'origin', GITHUB_BRANCH], 30000);
        sendJson(res, 200, {
          ok: true, restarting: true,
          output: out,
          message: '已拉取最新代码，面板正在自动重启',
        });
        scheduleRestart(800);
        return;
      } catch (err) {
        return sendJson(res, 500, { error: '拉取失败：' + err.message });
      }
    }

    if (p === '/api/download' && req.method === 'GET') {
      const name = path.basename(url.searchParams.get('name') || '');
      if (!name || !name.toLowerCase().endsWith('.csv')) {
        return sendJson(res, 400, { error: 'Invalid file name' });
      }
      const full = path.join(exportDir(), name);
      if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'File not found' });
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      });
      return fs.createReadStream(full).pipe(res);
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  B2B Buyer Discovery 可视化面板已启动');
  console.log(`  请在浏览器打开: http://${HOST}:${PORT}`);
  console.log('  按 Ctrl+C 关闭面板（不影响项目数据）');
  console.log('');
});
