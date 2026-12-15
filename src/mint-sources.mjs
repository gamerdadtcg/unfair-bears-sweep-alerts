// Extra "what is minting right now" sources. Every source returns normalized items:
// { key, source, kind: 'live'|'tomorrow', name, chain, chainName, price, status, start (Date|null), url, osUrl,
//   supply, activity, verified, dyor, score, image }
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, toNative, fmtNum } from './lib.mjs';
import { osGet, fetchSales } from './opensea.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const RPCS = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'rpcs.json'), 'utf8'));
const ID_TO_CHAIN = Object.fromEntries(Object.entries(RPCS).map(([k, v]) => [v.id, k]));
const httpsOnly = (u) => (typeof u === 'string' && /^https:\/\//.test(u) ? u : null);
const BAD_HOSTS = /(^|\.)((opensea|twitter|x|discord|t|telegram|instagram|youtube|linktr|linktree)\.(io|com|gg|me|ee|tv)|discord\.gg)$/i;
export function projectLink(u) {
  const s = httpsOnly(u); if (!s) return null;
  try { const h = new URL(s).hostname; return BAD_HOSTS.test(h) ? null : s; } catch { return null; }
}

/* ---------- 1. OpenSea mint activity (all chains) ---------- */
export function aggregateMints(events, cfg) {
  const re = new RegExp(cfg.excludeRegex || '$^', 'i');
  const groups = new Map();
  for (const e of events) {
    if (e.transfer_type && e.transfer_type !== 'mint') continue;
    const n = e.nft; if (!n) continue;
    const slug = n.collection || n.contract;
    const key = `${e.chain}:${String(n.contract || slug).toLowerCase()}`;
    let g = groups.get(key);
    if (!g) { g = { key, chain: e.chain, slug, contract: n.contract, name: n.name, minters: new Set(), mints: 0, lastTs: 0, firstTs: Infinity, tx: new Map(), sample: n, nsfw: false }; groups.set(key, g); }
    const q = Number(e.quantity || 1);
    g.mints += q; g.minters.add(String(e.to_address).toLowerCase());
    g.lastTs = Math.max(g.lastTs, e.event_timestamp); g.firstTs = Math.min(g.firstTs, e.event_timestamp);
    g.tx.set(e.transaction, (g.tx.get(e.transaction) || 0) + q);
    if (n.is_nsfw) g.nsfw = true;
  }
  return [...groups.values()].filter((g) => !g.nsfw && g.minters.size >= cfg.minMinters && !re.test(`${g.slug} ${g.sample?.description || ''}`)).sort((a, b) => b.minters.size - a.minters.size || b.mints - a.mints);
}

async function rpc(chain, method, params) {
  const c = RPCS[chain]; if (!c) return null;
  try {
    const r = await fetch(c.rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10000) });
    const j = await r.json(); return j.result ?? null;
  } catch { return null; }
}
/** Price per mint paid in native token, from a real mint transaction. Returns text or null. */
export async function onchainPrice(chain, txHash, qty) {
  if (!RPCS[chain] || !qty) return null;
  const tx = await rpc(chain, 'eth_getTransactionByHash', [txHash]);
  if (!tx || tx.value === undefined) return null;
  const per = toNative(BigInt(tx.value).toString(), 18) / qty;
  if (per === 0) return `Free (0 ${RPCS[chain].symbol} paid)`;
  return `~${fmtNum(per)} ${RPCS[chain].symbol} each`;
}

const NAMES = { bsc: 'BNB Chain', ape_chain: 'ApeChain', bera_chain: 'Berachain', robinhood: 'Robinhood Chain', hyperevm: 'HyperEVM', avalanche: 'Avalanche', ronin: 'Ronin', soneium: 'Soneium', ink: 'Ink', abstract: 'Abstract', monad: 'Monad', zora: 'Zora', shape: 'Shape', base: 'Base', arbitrum: 'Arbitrum', optimism: 'Optimism', polygon: 'Polygon', ethereum: 'Ethereum', solana: 'Solana' };
export const chainName = (chains, c) => chains[c]?.name || NAMES[c] || c;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const ago = (ts, now) => { const m = Math.max(0, Math.round((now / 1000 - ts) / 60)); return m < 1 ? 'just now' : m < 120 ? `${m}m ago` : `${Math.round(m / 60)}h ago`; };

export async function activityItems(cfg, chains, now = Date.now(), log = () => {}) {
  const a = cfg.activity; if (!a?.enabled) return [];
  const r = await fetchSales({ eventType: 'mint', stopAt: 0, pageSize: 200, maxPages: a.maxPages, throttleMs: a.throttleMs });
  const ts = r.events.map((e) => e.event_timestamp); const spanMin = ts.length ? Math.max(1, Math.round((Math.max(...ts) - Math.min(...ts)) / 60)) : 0;
  log(`mint activity: ${r.events.length} mint events over ${spanMin} min (${r.pages} pages${r.capped ? ', stopped early' : ''})`);
  const groups = aggregateMints(r.events, a).slice(0, a.enrichTop);
  const items = []; const maxAgeMs = (cfg.freshHours || 48) * 36e5; let old = 0, unknown = 0;
  for (const g of groups) {
    if (items.length >= a.keepTop) break;
    const c = await osGet(`/collections/${encodeURIComponent(g.slug)}`).catch(() => null); await sleep(500);
    if (c && (c.is_disabled || c.is_nsfw)) continue;
    if (c && Number(c.total_supply) > a.maxTotalSupply) continue;
    // Hard rule: the mint must have started within the last freshHours. OpenSea created_date is the proxy; unknown age is dropped.
    const created = c?.created_date ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(c.created_date) ? c.created_date : c.created_date + 'Z') : NaN;
    if (!Number.isFinite(created)) { unknown++; continue; }
    const age = (now - created) / 864e5;
    if (now - created > maxAgeMs) { old++; continue; }
    const name = c?.name || g.name || g.slug;
    const osUrl = `https://opensea.io/collection/${encodeURIComponent(g.slug)}`;
    const site = projectLink(c?.project_url);
    const [topTx, topQty] = [...g.tx.entries()].sort((x, y) => y[1] - x[1])[0];
    const price = cfg.rpcPrice ? await onchainPrice(g.chain, topTx, topQty) : null;
    const verified = c?.safelist_status === 'verified';
    items.push({
      key: g.key, source: 'opensea-activity', kind: 'live', name, chain: g.chain, chainName: chainName(chains, g.chain),
      price: price || 'see mint page', status: `LIVE, last mint ${ago(g.lastTs, now)}`, start: null, startedAt: created,
      url: site || osUrl, osUrl, siteLink: !!site,
      supply: c?.total_supply ? `${Number(c.total_supply).toLocaleString('en-US')} minted so far` : null,
      activity: `${plural(g.mints, 'mint')} by ${plural(g.minters.size, 'wallet')} in ~${spanMin}m` + `, created ${age < 1 ? Math.max(1, Math.round(age * 24)) + 'h ago' : Math.round(age) + 'd ago'}`,
      verified, dyor: !verified, score: g.minters.size, image: c?.image_url || g.sample?.image_url || null,
    });
  }
  log(`mint activity age filter: kept ${items.length}, dropped ${old} older than ${cfg.freshHours || 48}h, ${unknown} with unknown age`);
  return items.sort((x, y) => y.score - x.score).slice(0, a.keepTop);
}

/* ---------- 2. Highlight (keyless public API). Uses the "recent" discover feed (newest collections first), then reads each
   collection's createdAt and mint sales. Kept only if the collection was created within freshHours and a mint sale is live. ---------- */
export async function highlightItems(cfg, chains, now = Date.now()) {
  const h = cfg.highlight; if (!h?.enabled) return [];
  const r = await fetch(`https://api.highlight.xyz/collection/discover?sort=recent&limit=${h.limit}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Highlight ${r.status}`);
  const d = await r.json();
  const maxAgeMs = (cfg.freshHours || 48) * 36e5; const out = [];
  for (const it of d.items || []) {
    if (Number(it.mintCount || 0) < (h.minMints ?? 1)) continue;
    const det = await fetch(`https://api.highlight.xyz/collection/${encodeURIComponent(it.highlightId)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    await sleep(250);
    if (!det || det.status !== 'Live') continue;
    const created = Date.parse(det.createdAt || '');
    if (!Number.isFinite(created) || now - created > maxAgeMs) continue;
    const sales = (det.sales || []).filter((s) => s.status === 'Live' && (!s.endAt || Date.parse(s.endAt) > now) && (!s.startAt || Date.parse(s.startAt) <= now));
    if (!sales.length) continue;
    const chain = ID_TO_CHAIN[it.chainId] || String(it.chainId);
    const [, contract] = String(it.collectionId || '').split(':');
    const sym = it.currency?.symbol || RPCS[chain]?.symbol || 'ETH';
    const p = Number(it.price);
    const ageH = (now - created) / 36e5;
    out.push({ key: `${chain}:${String(contract).toLowerCase()}`, source: 'highlight', kind: 'live', name: it.name || 'Highlight mint', chain, chainName: chainName(chains, chain),
      price: p === 0 ? 'Free' : `${fmtNum(p)} ${sym}`, status: 'LIVE on Highlight', start: null, startedAt: created,
      url: `https://highlight.xyz/mint/${it.highlightId}`, osUrl: null, supply: null,
      activity: `${plural(Number(it.mintCount), 'mint')}, created ${ageH < 1 ? 'under 1h ago' : Math.round(ageH) + 'h ago'}`,
      verified: false, dyor: true, score: 0.5 + Number(it.mintCount || 0) / 100, image: null });
  }
  return out;
}

/* ---------- 3. Magic Eden launchpad (Solana + EVM calendar). Often empty: ME has stopped launching new drops. ---------- */
export async function magicEdenItems(cfg, chains, now = new Date()) {
  const m = cfg.magicEdenLaunchpad; if (!m?.enabled) return [];
  const r = await fetch(`https://api-mainnet.magiceden.dev/v2/launchpad/collections?offset=0&limit=${m.limit}`, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Magic Eden ${r.status}`);
  const list = await r.json();
  return list.map((c) => ({ c, start: new Date(c.launchDatetime) })).filter(({ start }) => Number.isFinite(+start)).map(({ c, start }) => {
    const chain = c.chainId === 'solana' ? 'solana' : c.chainId || 'ethereum';
    return { key: `me:${c.symbol}`, source: 'magiceden-launchpad', kind: null, name: c.name, chain, chainName: chainName(chains, chain),
      price: Number(c.price) === 0 ? 'Free' : `${fmtNum(Number(c.price))} ${chain === 'solana' ? 'SOL' : (RPCS[chain]?.symbol || 'ETH')}`,
      status: 'Magic Eden launchpad', start, url: `https://magiceden.io/launchpad/${encodeURIComponent(c.symbol)}`, osUrl: null,
      supply: c.size && c.size < 1e9 ? `${Number(c.size).toLocaleString('en-US')} supply` : null, activity: null, verified: false, dyor: true, score: 1, image: c.image || null };
  });
}
