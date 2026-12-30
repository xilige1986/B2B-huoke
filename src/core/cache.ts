/** 基于本地文件的轻量缓存，避免重复消耗搜索额度与 AI 费用 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { logger } from './logger';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const usageStore = require('../../server/usage-store') as {
  recordUsage: (entry: Record<string, unknown>) => void;
};

export type CacheNamespace = 'search' | 'page' | 'score' | 'email' | 'keyword';
export const CACHE_NAMESPACES: CacheNamespace[] = ['search', 'page', 'score', 'email', 'keyword'];

export const CACHE_ROOT = path.resolve(__dirname, '../../data/cache');

interface CacheEntry<T> {
  key: string;
  createdAt: number;
  expiresAt: number;
  value: T;
}

const counters = { hits: 0, misses: 0, writes: 0, serpCalls: 0 };

export function isCacheEnabled(): boolean {
  return process.env.CACHE_ENABLED !== 'false' && process.env.CACHE_ENABLED !== '0';
}

export function cacheTtlMs(): number {
  const hours = Number(process.env.CACHE_TTL_HOURS);
  return (Number.isFinite(hours) && hours >= 0 ? hours : 72) * 3600 * 1000;
}

/** 统计真正发往 Google SERP 提供商的付费查询次数（缓存命中不计） */
export function recordSerpCall(provider: string): void {
  counters.serpCalls++;
  usageStore.recordUsage({ type: 'serp', provider, units: 1, detail: 'Google SERP query' });
  logger.debug('SERP call', { provider, total: counters.serpCalls });
}

export function getSerpUsage(): { serpCalls: number; hits: number; misses: number } {
  return { serpCalls: counters.serpCalls, hits: counters.hits, misses: counters.misses };
}

export function cacheKey(...parts: Array<string | number | undefined | null>): string {
  return crypto.createHash('sha256')
    .update(parts.map(p => String(p ?? '')).join('\u001f'))
    .digest('hex')
    .slice(0, 32);
}

function nsDir(ns: CacheNamespace): string {
  return path.join(CACHE_ROOT, ns);
}

function entryPath(ns: CacheNamespace, key: string): string {
  return path.join(nsDir(ns), `${key}.json`);
}

function readEntry<T>(ns: CacheNamespace, key: string): T | undefined {
  const file = entryPath(ns, key);
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const entry = JSON.parse(raw) as CacheEntry<T>;
    if (!entry || typeof entry.expiresAt !== 'number') return undefined;
    if (entry.expiresAt <= Date.now()) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      return undefined;
    }
    return entry.value;
  } catch {
    return undefined;
  }
}

function writeEntry<T>(ns: CacheNamespace, key: string, value: T, ttlMs: number): void {
  if (ttlMs <= 0) return;
  try {
    const dir = nsDir(ns);
    fs.mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const entry: CacheEntry<T> = { key, createdAt: now, expiresAt: now + ttlMs, value };
    const target = entryPath(ns, key);
    const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entry), 'utf-8');
    fs.renameSync(tmp, target);
    counters.writes++;
  } catch (err: any) {
    logger.debug('Cache write skipped', { namespace: ns, error: err.message });
  }
}

export interface CacheOptions<T> {
  ttlMs?: number;
  shouldCache?: (value: T) => boolean;
  refresh?: boolean;
}

export async function withCache<T>(
  ns: CacheNamespace,
  key: string,
  producer: () => Promise<T>,
  options: CacheOptions<T> = {}
): Promise<T> {
  if (!isCacheEnabled() || options.refresh) return producer();

  const cached = readEntry<T>(ns, key);
  if (cached !== undefined) {
    counters.hits++;
    return cached;
  }
  counters.misses++;
  const value = await producer();
  const shouldCache = options.shouldCache ?? (() => value !== undefined && value !== null);
  if (shouldCache(value)) {
    writeEntry(ns, key, value, options.ttlMs ?? cacheTtlMs());
  }
  return value;
}

export function getCacheCounters() {
  return { ...counters };
}

export function logCacheSummary(): void {
  const { hits, misses, writes, serpCalls } = counters;
  const saved = Math.max(0, misses - serpCalls);
  if (hits + misses > 0) {
    logger.info(`Cache: ${hits} hit(s), ${misses} miss(es), ${writes} written (TTL ${cacheTtlMs() / 3600000}h)`);
    logger.info(`SERP quota used this run: ${serpCalls} call(s)${saved ? ` (${saved} saved by cache)` : ''}`);
  }
}

export interface CacheStats {
  enabled: boolean;
  ttlHours: number;
  dir: string;
  namespaces: Record<string, { files: number; valid: number; bytes: number }>;
  totalFiles: number;
  totalBytes: number;
}

export function getCacheStats(): CacheStats {
  const namespaces: Record<string, { files: number; valid: number; bytes: number }> = {};
  let totalFiles = 0;
  let totalBytes = 0;
  const now = Date.now();

  for (const ns of CACHE_NAMESPACES) {
    const dir = nsDir(ns);
    let files = 0, valid = 0, bytes = 0;
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        const full = path.join(dir, f);
        try {
          const stat = fs.statSync(full);
          files++;
          bytes += stat.size;
          const entry = JSON.parse(fs.readFileSync(full, 'utf-8'));
          if (typeof entry?.expiresAt === 'number' && entry.expiresAt > now) valid++;
        } catch { /* ignore broken files */ }
      }
    }
    namespaces[ns] = { files, valid, bytes };
    totalFiles += files;
    totalBytes += bytes;
  }

  return {
    enabled: isCacheEnabled(),
    ttlHours: cacheTtlMs() / 3600000,
    dir: CACHE_ROOT,
    namespaces,
    totalFiles,
    totalBytes,
  };
}

export function clearCache(ns?: string): number {
  const targets = ns && CACHE_NAMESPACES.includes(ns as CacheNamespace)
    ? [ns as CacheNamespace]
    : CACHE_NAMESPACES;
  let removed = 0;
  for (const name of targets) {
    const dir = nsDir(name);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try { fs.unlinkSync(path.join(dir, f)); removed++; } catch { /* ignore */ }
    }
  }
  return removed;
}
