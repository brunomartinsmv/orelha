// GET de JSON com cache em SQLite, nova tentativa em 429/503 e cópia vencida quando a rede falha.
import { db } from './db.js';
import { USER_AGENT } from './version.js';

const RETRY_STATUSES = new Set([429, 503]);
const RETRY_DELAYS_MS = [250, 600];
const inFlight = new Map();

export const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function retryDelayMs(res, attempt) {
  const header = res.headers?.get?.('retry-after');
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(2000, Math.max(50, Math.round(secs * 1000)));
  }
  return RETRY_DELAYS_MS[attempt] ?? 600;
}

export async function fetchJson(url, ttlMs, {
  timeoutMs = 12_000,
  totalTimeoutMs = null, // quando definido, impõe prazo total único somando todas as tentativas
  retries = RETRY_DELAYS_MS.length,
  beforeFetch,
  cacheKey = url,
  forceRefresh = false,
  headers = {},
  fetchImpl = globalThis.fetch,
  returnNullOnError = false,
  staleMs = 0, // por quanto tempo a cópia vencida ainda serve, enquanto a nova vem em segundo plano
} = {}) {
  const cached = db.prepare('SELECT value, expires_at FROM api_cache WHERE key = ?').get(cacheKey);
  if (!forceRefresh && cached && cached.expires_at > Date.now()) return JSON.parse(cached.value);
  const usableStale = !forceRefresh && cached && cached.expires_at + staleMs > Date.now();
  const canCoalesce = fetchImpl === globalThis.fetch && !forceRefresh;
  if (canCoalesce && inFlight.has(cacheKey)) {
    const existing = inFlight.get(cacheKey);
    if (usableStale) return JSON.parse(cached.value);
    return returnNullOnError ? existing.catch(() => null) : existing;
  }

  const task = (async () => {
    try {
      await beforeFetch?.(); // só quando a resposta não está no cache
      const deadline = totalTimeoutMs !== null ? Date.now() + totalTimeoutMs : null;
      const minAttemptMs = deadline !== null ? Math.min(250, Math.floor(totalTimeoutMs / 4)) : 0;
      let res;
      for (let attempt = 0; ; attempt++) {
        let attemptTimeout = timeoutMs;
        if (deadline !== null) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          }
          attemptTimeout = Math.min(timeoutMs, remaining);
        }
        res = await fetchImpl(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...headers },
          signal: AbortSignal.timeout(attemptTimeout),
        });
        if (RETRY_STATUSES.has(res.status) && attempt < retries) {
          const delay = retryDelayMs(res, attempt);
          if (deadline !== null && Date.now() + delay + minAttemptMs >= deadline) break;
          await sleep(delay);
          continue;
        }
        break;
      }
      if (res.status === 404) return null;
      if (!res.ok) throw Object.assign(new Error(`${res.status} em ${new URL(url).pathname}`), { httpStatus: res.status });
      const data = await res.json();
      db.prepare(`INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
        .run(cacheKey, JSON.stringify(data), Date.now() + ttlMs);
      return data;
    } catch (err) {
      if (!forceRefresh && cached) return JSON.parse(cached.value); // antes velho do que nada
      err.upstream = true;
      throw err;
    } finally {
      if (canCoalesce) inFlight.delete(cacheKey);
    }
  })();

  if (canCoalesce) inFlight.set(cacheKey, task);
  if (usableStale) {
    task.catch(() => {});
    return JSON.parse(cached.value);
  }
  return returnNullOnError ? task.catch(() => null) : task;
}
