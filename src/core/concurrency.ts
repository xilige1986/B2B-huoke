/** 并发限流与瞬时错误重试工具 */

export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const size = Math.max(1, Math.floor(limit) || 1);
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function run(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }

  const workers = Array.from({ length: Math.min(size, items.length) }, () => run());
  await Promise.all(workers);
  return results;
}

export function envConcurrency(key: string, fallback: number, max = 16): number {
  const raw = process.env[key];
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(max, Math.floor(value));
}

export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  shouldRetry?: (err: any) => boolean;
}

export function isTransientError(err: any): boolean {
  const status = err?.response?.status;
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) return true;
  if (!status && (err?.code === 'ECONNRESET' || err?.code === 'ETIMEDOUT' || err?.code === 'EAI_AGAIN')) return true;
  return false;
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const retries = options.retries ?? 2;
  const baseDelay = options.baseDelayMs ?? 600;
  const shouldRetry = options.shouldRetry ?? isTransientError;
  let lastErr: any;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || !shouldRetry(err)) break;
      await new Promise(r => setTimeout(r, baseDelay * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}
