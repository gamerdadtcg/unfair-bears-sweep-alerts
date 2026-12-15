// Minimal OpenSea API v2 client with retry/backoff. Key comes from env only and is never logged.
const BASE = process.env.OPENSEA_API_BASE || 'https://api.opensea.io/api/v2';
const MAX_WAIT_MS = Number(process.env.OPENSEA_MAX_WAIT_MS || 30000);
import { renewAfterAuthFailure } from './keymgr.mjs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function osGet(path, params = {}, { retries = 4 } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  let authRetried = false;
  for (let i = 0; ; i++) {
    let res;
    try { res = await fetch(url, { headers: { 'x-api-key': process.env.OPENSEA_API_KEY || '', accept: 'application/json' } }); }
    catch (e) { if (i >= retries) throw new Error(`network error on ${path}`); await sleep(1000 * 2 ** i); continue; }
    if (res.ok) return res.json();
    if ((res.status === 401 || res.status === 403) && !authRetried && process.env.OPENSEA_AUTO_RENEW !== 'false') {
      authRetried = true;
      if (await renewAfterAuthFailure()) continue;
    }
    if ((res.status === 429 || res.status >= 500) && i < retries) {
      // Hourly quota resets can be far away; never sleep more than maxWaitMs per retry.
      const now = Date.now() / 1000;
      const reset = Number(res.headers.get('x-resource-ratelimit-reset') || res.headers.get('x-ratelimit-reset')) || 0;
      const wait = Math.max(Number(res.headers.get('retry-after')) || 0, reset > now ? reset - now : 0, 2 ** i);
      if (wait * 1000 > MAX_WAIT_MS) throw new Error(`OpenSea ${res.status} rate limited on ${path}; quota resets in ${Math.round(wait / 60)} min`);
      await sleep(wait * 1000);
      continue;
    }
    throw new Error(`OpenSea ${res.status} on ${path}`);
  }
}

/**
 * Recent sale events, newest first, WITHOUT the after/before params: on the free key, time filtered
 * /events queries return 429 while the plain newest first listing works. Pages back with the cursor
 * until the events are older than `stopAt` (unix seconds) or maxPages is hit.
 */
export async function fetchSales({ stopAt = 0, pageSize = 200, maxPages = 40, throttleMs = 250, eventType = 'sale' }) {
  const out = []; let next; let pages = 0; let capped = false;
  do {
    let d;
    try { d = await osGet('/events', { event_type: eventType, limit: pageSize, next }); }
    catch (e) {
      // Free key throttles pagination hard. If we already have some pages, work with them instead of failing the run.
      if (pages > 0 && /429/.test(e.message)) { capped = true; break; }
      throw e;
    }
    const evs = d.asset_events || [];
    out.push(...evs);
    next = d.next; pages++;
    const oldest = evs.length ? Math.min(...evs.map((e) => e.event_timestamp || 0)) : 0;
    if (!evs.length || oldest <= stopAt) break;
    if (next && pages >= maxPages) { capped = true; break; }
    if (next) await sleep(throttleMs);
  } while (next);
  return { events: out, pages, capped };
}

export const getCollection = (slug) => osGet(`/collections/${encodeURIComponent(slug)}`).catch(() => null);
export const getAccount = (addr) => osGet(`/accounts/${encodeURIComponent(addr)}`).catch(() => null);
export const getChains = () => osGet('/chains').catch(() => null);

// Free USD spot prices from Coinbase's public API (no key). Unknown symbols are simply skipped.
export async function getPrices(symbols) {
  const out = {};
  await Promise.all([...symbols].map(async (s) => {
    try {
      const r = await fetch(`https://api.coinbase.com/v2/prices/${encodeURIComponent(s)}-USD/spot`);
      if (r.ok) out[s] = Number((await r.json()).data.amount);
    } catch {}
  }));
  return out;
}
