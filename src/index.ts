import dotenv from 'dotenv';
dotenv.config();

// eslint-disable-next-line @typescript-eslint/no-var-requires
const license = require('../server/license') as { assertLicense: () => { license: any } };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const usageStore = require('../server/usage-store') as {
  recordUsage: (entry: Record<string, unknown>) => void;
};

import { runHuntingWorkflow } from './workflows/hunting';
import { logger } from './core/logger';
import { getSerpUsage, getCacheCounters } from './core/cache';
import { getIndustry } from './core/industry';
import {
  buildGoogleSearchUrl,
  isValidGl,
  isValidHl,
  marketNameForCode,
  normalizeNum,
  parseGoogleSearchUrl,
} from './core/google-params';

// 从命令行参数解析
const args = process.argv.slice(2);

function parseArgs() {
  const opts: {
    keywords?: string[];
    markets?: string[];
    minScore?: number;
    industry?: string;
    gl?: string;
    hl?: string;
    num?: number;
    url?: string;
  } = {};

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--keyword' && args[i + 1]) {
      opts.keywords = [args[i + 1]];
      i++;
    }
    if (args[i] === '--market' && args[i + 1]) {
      opts.markets = args[i + 1].split(',').map(s => s.trim()).filter(Boolean);
      i++;
    }
    if (args[i] === '--score' && args[i + 1]) {
      opts.minScore = Number(args[i + 1]);
      i++;
    }
    if (args[i] === '--industry' && args[i + 1]) {
      opts.industry = args[i + 1];
      i++;
    }
    if (args[i] === '--gl' && args[i + 1]) {
      opts.gl = args[i + 1];
      i++;
    }
    if (args[i] === '--hl' && args[i + 1]) {
      opts.hl = args[i + 1];
      i++;
    }
    if (args[i] === '--num' && args[i + 1]) {
      opts.num = normalizeNum(args[i + 1], 10);
      i++;
    }
    if (args[i] === '--url' && args[i + 1]) {
      opts.url = args[i + 1];
      i++;
    }
  }

  return opts;
}

async function main() {
  try {
    license.assertLicense();
  } catch (err: any) {
    logger.error(String(err?.message || err));
    process.exit(1);
  }
  const cliOpts = parseArgs();
  if (cliOpts.industry) process.env.INDUSTRY = cliOpts.industry;
  const industry = getIndustry();

  logger.info('B2B Buyer Discovery');
  logger.info(`Industry: ${industry.id} (${industry.name})`);
  logger.info('Model: DeepSeek AI');

  if (!process.env.DEEPSEEK_API_KEY) {
    logger.error('DEEPSEEK_API_KEY not found. Please copy .env.example to .env and fill in your key.');
    process.exit(1);
  }

  // 默认关键词取当前行业模板前 5 个，可用 INDUSTRY_KEYWORDS 覆盖（分号或逗号分隔）
  const customKeywords = (process.env.INDUSTRY_KEYWORDS || '')
    .split(/[;\n]/).map(s => s.trim()).filter(Boolean);
  const defaultKeywords = customKeywords.length ? customKeywords : industry.keywords.slice(0, 5);
  const defaultMarkets = process.env.TARGET_MARKETS
    ? process.env.TARGET_MARKETS.split(',').map(s => s.trim()).filter(Boolean)
    : industry.defaultMarkets;

  // Google 标准 URL 模式：--url 直接解析 q/gl/hl/num，或分别指定
  const urlParams = cliOpts.url ? parseGoogleSearchUrl(cliOpts.url) : null;
  if (cliOpts.url && !urlParams) {
    logger.error(`Invalid Google search URL: ${cliOpts.url}`);
    process.exit(1);
  }
  const rawGl = (urlParams?.gl || cliOpts.gl || process.env.GOOGLE_GL || '').trim().toUpperCase();
  const rawHl = (urlParams?.hl || cliOpts.hl || process.env.GOOGLE_HL || '').trim();
  const gl = rawGl && rawGl !== 'AUTO' && isValidGl(rawGl) ? rawGl : undefined;
  const hl = rawHl && rawHl.toLowerCase() !== 'auto' && isValidHl(rawHl) ? rawHl : undefined;
  const num = urlParams?.num ?? cliOpts.num ?? (process.env.GOOGLE_NUM ? normalizeNum(process.env.GOOGLE_NUM, 10) : undefined);

  const keywords = urlParams?.q ? [urlParams.q] : (cliOpts.keywords || defaultKeywords);
  const markets = gl
    ? [marketNameForCode(gl) || gl]
    : (cliOpts.markets || defaultMarkets);
  const opts = {
    keywords,
    markets,
    maxResults: num ?? (Number(process.env.MAX_RESULTS_PER_KEYWORD) || 10),
    minScore: cliOpts.minScore ?? (Number(process.env.MIN_SCORE) || 5),
    exportCsv: args.includes('--csv'),
    gl,
    hl,
    num,
  };

  logger.info('Google URL:', buildGoogleSearchUrl({ q: keywords[0], gl, hl, num: opts.maxResults }));
  logger.info('Config:', opts);

  try {
    const leads = await runHuntingWorkflow(opts);
    const serp = getSerpUsage();
    const cache = getCacheCounters();
    usageStore.recordUsage({
      type: 'run',
      provider: 'local',
      units: 1,
      cacheSaved: Math.max(0, cache.misses - serp.serpCalls),
      detail: JSON.stringify({
        keyword: keywords[0], gl: gl || '', hl: hl || '', num: opts.maxResults,
        qualifiedLeads: leads.length, serpCalls: serp.serpCalls,
      }).slice(0, 900),
    });
    logger.info(`Done. ${leads.length} qualified leads found.`);
  } catch (err: any) {
    logger.error('Workflow failed', { error: err.message });
    process.exit(1);
  }
}

main();
