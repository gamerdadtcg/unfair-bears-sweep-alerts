// Minimal OpenSea API v2 client with retry/backoff. Key comes from env only and is never logged.
const BASE = process.env.OPENSEA_API_BASE || 'https://api.opensea.io/api/v2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function osGet(path, params = {}, { retries = 4 } = {}) {
  const key = process.env.OPENSEA_API_KEY;
  if (!key) throw new Error('OPENSEA_API_KEY is not set');
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  for (let i = 0; ; i++) {
    let res;
    try { res = await fetch(url, { headers: { 'x-api-key': key, accept: 'application/json' } }); }
    catch (e) { if (i >= retries) throw new Error(`network error on ${path}`); await sleep(1000 * 2 ** i); continue; }
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && i < retries) {
      const ra = Number(res.headers.get('retry-after')) || 0;
      await sleep(Math.max(ra * 1000, 1000 * 2 ** i));
      continue;
    }
    throw new Error(`OpenSea ${res.status} on ${path}`);
  }
}

/** All sale events with event_timestamp > after (and optionally < before), following pagination. */
export async function fetchSales({ after, before, pageSize = 200, maxPages = 40, throttleMs = 250 }) {
  const out = []; let next; let pages = 0; let capped = false;
  do {
    const d = await osGet('/events', { event_type: 'sale', after, before, limit: pageSize, next });
    out.push(...(d.asset_events || []));
    next = d.next; pages++;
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
