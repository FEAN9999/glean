import { ProxyAgent, type Dispatcher } from 'undici';
import { cfg, onSharedConfigChange } from './config.ts';
import { mainSite, withSite } from './site.ts';
import { emit, Ev } from './events.ts';

interface ProxyState {
  line: string;
  agent: ProxyAgent;
  alive: boolean;
  failures: number;
  lastCheckedAt?: string;
}

let proxies: ProxyState[] = [];
let rr = 0;

function buildProxies() {
  for (const p of proxies) p.agent.close().catch(() => {});
  proxies = [];
  const c = cfg().proxy;
  if (!c.enabled) return;
  for (const line of c.list) {
    const [host, port, user, pass] = line.trim().split(':');
    if (!host || !port) continue;
    const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass ?? '')}@` : '';
    proxies.push({ line, agent: new ProxyAgent(`http://${auth}${host}:${port}`), alive: true, failures: 0 });
  }
}

export function initNet() {
  buildProxies();
  onSharedConfigChange((c, prev) => {
    if (JSON.stringify(c.proxy) !== JSON.stringify(prev.proxy)) buildProxies();
  });
  setInterval(() => void checkProxies(), 60_000).unref();
}

function pickProxy(): ProxyState | undefined {
  const alive = proxies.filter((p) => p.alive);
  const pool = alive.length ? alive : proxies;
  if (!pool.length) return undefined;
  return pool[rr++ % pool.length];
}

export class HttpError extends Error {
  constructor(
    public status: number,
    public url: string,
  ) {
    super(`HTTP ${status} — ${url}`);
  }
}

export interface FetchOpts {
  timeoutMs?: number;
  retries?: number;
  /** Page the resource is embedded in, sent as Referer like a browser would. */
  referer?: string;
}

/** fetch through a rotating proxy (when enabled), with timeout and retry on network errors / 5xx. */
export function fetchRaw(url: string, opts: FetchOpts = {}): Promise<Response> {
  return fetchWith(url, opts, async (res) => res);
}

export interface FetchedPage {
  status: number;
  ok: boolean;
  /** Final URL after redirects. */
  url: string;
  text: string;
}

/**
 * Like fetchRaw, but reads the body inside the retry loop: the timeout covers the body too,
 * so a page whose body stalls is fetched again instead of failing outright.
 */
export function fetchPage(url: string, opts: FetchOpts = {}): Promise<FetchedPage> {
  return fetchWith(url, opts, async (res) => ({ status: res.status, ok: res.ok, url: res.url, text: await res.text() }));
}

/** When each host may be asked again, after it answered 429 (Too Many Requests). */
const pausedUntil = new Map<string, number>();
/** How long one request waits out 429 answers in all before it gives up and returns the 429. */
const RATE_LIMIT_PATIENCE_MS = 5 * 60_000;

/**
 * The wait a 429 asks for: its Retry-After in seconds or as a date, 10 s without one, kept
 * between 1 s and 2 minutes. rphang.land sends Retry-After: 10 (measured on 2026-11-28).
 */
export function retryAfterMs(header: string | null, nowMs = Date.now()): number {
  const h = header?.trim() ?? '';
  const ms = /^\d+$/.test(h) ? Number(h) * 1000 : h ? Date.parse(h) - nowMs : NaN;
  return Number.isFinite(ms) ? Math.min(120_000, Math.max(1000, ms)) : 10_000;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Waits while the host is paused; returns how long it waited. */
async function waitForHost(host: string) {
  const ms = (pausedUntil.get(host) ?? 0) - Date.now();
  if (ms <= 0) return 0;
  await sleep(ms);
  return ms;
}

async function fetchWith<T>(url: string, opts: FetchOpts, read: (res: Response) => Promise<T>): Promise<T> {
  const retries = opts.retries ?? 2;
  const host = hostOf(url);
  let waited = 0;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    waited += await waitForHost(host);
    const proxy = pickProxy();
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': cfg().source.userAgent, accept: '*/*', ...(opts.referer ? { referer: opts.referer } : {}) },
        signal: AbortSignal.timeout(opts.timeoutMs ?? cfg().source.requestTimeoutMs),
        redirect: 'follow',
        // @ts-expect-error undici dispatcher is accepted by Node's fetch
        dispatcher: proxy?.agent as Dispatcher | undefined,
      });
      if (res.status === 429 && waited < RATE_LIMIT_PATIENCE_MS) {
        // The host asks every request to wait, not just this one: pause them all, then read the same
        // page again. Waiting is not a failed try, so it does not use up a retry.
        if (proxy) proxy.failures = 0;
        await res.body?.cancel();
        pausedUntil.set(host, Math.max(pausedUntil.get(host) ?? 0, Date.now() + retryAfterMs(res.headers.get('retry-after'))));
        attempt--;
        continue;
      }
      if (res.status >= 500 && attempt < retries) {
        if (proxy) proxy.failures = 0;
        lastErr = new HttpError(res.status, url);
        await sleep(300 * (attempt + 1));
        continue;
      }
      const out = await read(res);
      if (proxy) proxy.failures = 0;
      return out;
    } catch (e) {
      lastErr = e;
      if (proxy) {
        proxy.failures++;
        if (proxy.failures >= 3 && proxy.alive) {
          proxy.alive = false;
          emit(Ev.ProxyStatus, proxyStatus());
        }
      }
      await sleep(300 * (attempt + 1));
    }
  }
  throw lastErr;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function proxyStatus() {
  const c = cfg().proxy;
  const alive = proxies.filter((p) => p.alive).length;
  return {
    enabled: c.enabled,
    total: proxies.length,
    alive,
    healthy: !c.enabled || proxies.length === 0 || alive > 0,
    proxies: proxies.map((p) => ({
      host: p.line.split(':').slice(0, 2).join(':'),
      alive: p.alive,
      lastCheckedAt: p.lastCheckedAt ?? null,
    })),
  };
}

export async function checkProxies() {
  if (!proxies.length) return proxyStatus();
  const target = cfg().proxy.healthCheckUrl || withSite(mainSite(), () => cfg().source.baseUrl);
  const before = proxies.map((p) => p.alive).join();
  await Promise.all(
    proxies.map(async (p) => {
      try {
        const res = await fetch(target, {
          signal: AbortSignal.timeout(8000),
          // @ts-expect-error undici dispatcher
          dispatcher: p.agent,
        });
        p.alive = res.status < 500;
      } catch {
        p.alive = false;
      }
      p.failures = 0;
      p.lastCheckedAt = new Date().toISOString();
    }),
  );
  if (before !== proxies.map((p) => p.alive).join()) emit(Ev.ProxyStatus, proxyStatus());
  return proxyStatus();
}

/** Run `fn` over items with at most `limit` in flight. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
