// GET de JSON com cache em SQLite, nova tentativa em 429/503 e cópia vencida quando a rede falha.
import { db } from './db.js';
import { USER_AGENT } from './version.js';

const RETRY_STATUSES = new Set([429, 503]);
const RETRY_DELAYS_MS = [250, 600];
const inFlight = new Map();

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function retryDelayMs(res, attempt) {
  const header = res.headers?.get?.('retry-after');
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(2000, Math.max(50, Math.round(secs * 1000)));
  }
  return RETRY_DELAYS_MS[attempt] ?? 600;
}

export async function fetchJson(url, ttlMs, { timeoutMs = 12_000, retries = RETRY_DELAYS_MS.length, beforeFetch } = {}) {
  const cached = db.prepare('SELECT value, expires_at FROM api_cache WHERE key = ?').get(url);
  if (cached && cached.expires_at > Date.now()) return JSON.parse(cached.value);
  if (inFlight.has(url)) return inFlight.get(url);

  const task = (async () => {
    try {
      await beforeFetch?.(); // só quando a resposta não está no cache
      let res;
      for (let attempt = 0; ; attempt++) {
        res = await globalThis.fetch(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (RETRY_STATUSES.has(res.status) && attempt < retries) {
          await sleep(retryDelayMs(res, attempt));
          continue;
        }
        break;
      }
      if (res.status === 404) return null;
      if (!res.ok) throw Object.assign(new Error(`${res.status} em ${new URL(url).pathname}`), { httpStatus: res.status });
      const data = await res.json();
      db.prepare(`INSERT INTO api_cache (key, value, expires_at) VALUES (?, ?, ?)
                  ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
        .run(url, JSON.stringify(data), Date.now() + ttlMs);
      return data;
    } catch (err) {
      if (cached) return JSON.parse(cached.value); // antes velho do que nada
      err.upstream = true;
      throw err;
    } finally {
      inFlight.delete(url);
    }
  })();

  inFlight.set(url, task);
  return task;
}
