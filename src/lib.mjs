// Pure helpers: grouping, formatting, embed building. No network, no secrets.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
export const loadConfig = () => ({ ...readJson(path.join(ROOT, 'config.json')), ...envOverrides() });
export const loadStyle = () => readJson(path.join(ROOT, 'style.json'));
export const loadChains = () => readJson(path.join(ROOT, 'data', 'chains.json'));

// Any config value can be overridden from a workflow env var (SWEEP_MIN_NFTS, SWEEP_CHAINS, ...)
function envOverrides() {
  const e = process.env, o = {};
  const num = (k, name) => { if (e[k] !== undefined && e[k] !== '') o[name] = Number(e[k]); };
  const list = (k, name) => { if (e[k] !== undefined && e[k] !== '') o[name] = e[k].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean); };
  num('SWEEP_MIN_NFTS', 'minNfts'); num('SWEEP_MIN_TOTAL_USD', 'minTotalUsd'); num('SWEEP_MAX_ALERTS', 'maxAlertsPerRun');
  list('SWEEP_CHAINS', 'chains'); list('SWEEP_EXCLUDE_CHAINS', 'excludeChains'); list('SWEEP_EXCLUDE_COLLECTIONS', 'excludeCollections');
  if (e.SWEEP_COUNT_MODE) o.countMode = e.SWEEP_COUNT_MODE;
  return o;
}

// Strip things that could ping, break markdown, or contain AI-looking dashes.
export function clean(s, max = 80) {
  let t = String(s ?? '').replace(/[\u2014\u2013]/g, '-').replace(/-{2,}/g, '-');
  t = t.replace(/@/g, '@\u200b').replace(/[\r\n\t]+/g, ' ').replace(/([\\*_`~|>\[\]()])/g, '\\$1').trim();
  return t.length > max ? t.slice(0, max - 3) + '...' : t;
}
export const shortAddr = (a) => (a && a.length > 12 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a || 'unknown');

export function toNative(quantity, decimals) {
  try {
    const q = BigInt(quantity), d = Number(decimals ?? 18);
    const base = 10n ** BigInt(d);
    return Number(q / base) + Number(q % base) / Number(base);
  } catch { return 0; }
}
export function fmtNum(n) {
  if (!isFinite(n)) return '?';
  if (n >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (n >= 100) return n.toFixed(1).replace(/\.0$/, '');
  if (n >= 1) return n.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  if (n === 0) return '0';
  return n.toPrecision(3).replace(/0+$/, '').replace(/\.$/, '');
}
export const fmtUsd = (n) => '$' + (n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(2));

/**
 * Group sale events into per-transaction buys.
 * key = chain + tx hash + buyer (+ collection when sameCollectionOnly).
 * Payment is counted once per order_hash so bundle orders are not double counted.
 */
export function groupSales(events, cfg) {
  const groups = new Map();
  for (const ev of events) {
    if (ev.event_type && ev.event_type !== 'sale') continue;
    if (!ev.transaction || !ev.buyer || !ev.nft) continue;
    const coll = ev.nft.collection || ev.nft.contract || 'unknown';
    const key = [ev.chain, ev.transaction, ev.buyer.toLowerCase(), cfg.sameCollectionOnly ? coll : ''].join('|');
    let g = groups.get(key);
    if (!g) {
      g = { key, chain: ev.chain, tx: ev.transaction, buyer: ev.buyer, ts: ev.event_timestamp, items: new Map(), qty: 0,
        payments: new Map(), collections: new Map() };
      groups.set(key, g);
    }
    const tokenId = `${ev.nft.contract}:${ev.nft.identifier}`;
    const q = Number(ev.quantity || 1);
    if (!g.items.has(tokenId)) g.items.set(tokenId, { nft: ev.nft, qty: 0 });
    g.items.get(tokenId).qty += q;
    g.qty += q;
    g.ts = Math.max(g.ts, ev.event_timestamp || 0);
    g.collections.set(coll, (g.collections.get(coll) || 0) + 1);
    if (ev.payment) {
      const pk = `${ev.order_hash || tokenId + ':' + g.payments.size}|${ev.payment.token_address}`;
      if (!g.payments.has(pk)) g.payments.set(pk, ev.payment);
    }
  }
  for (const g of groups.values()) {
    g.count = cfg.countMode === 'quantity' ? g.qty : g.items.size;
    const totals = new Map(); // symbol -> native total
    for (const p of g.payments.values()) {
      const sym = String(p.symbol || '?').toUpperCase();
      totals.set(sym, (totals.get(sym) || 0) + toNative(p.quantity, p.decimals));
    }
    g.totals = totals;
    const sorted = [...g.collections.entries()].sort((a, b) => b[1] - a[1]);
    g.topCollection = sorted[0][0];
    g.otherCollections = sorted.length - 1;
    g.sampleNft = [...g.items.values()].map((i) => i.nft).find((n) => n.collection === g.topCollection) || [...g.items.values()][0].nft;
  }
  return [...groups.values()];
}

const WRAPPED = { WETH: 'ETH', WPOL: 'POL', WMATIC: 'POL', WAPE: 'APE', WAVAX: 'AVAX', WSOL: 'SOL', WHYPE: 'HYPE', WBERA: 'BERA', WMON: 'MON', WRON: 'RON', WSEI: 'SEI', WFLOW: 'FLOW', WSOMI: 'SOMI' };
const STABLE = new Set(['USDC', 'USDT', 'DAI', 'USDC.E', 'USDB', 'USDS']);
export const priceSymbol = (s) => WRAPPED[s] || s;
export function usdValue(totals, prices) {
  let usd = 0;
  for (const [sym, amt] of totals) {
    if (STABLE.has(sym)) { usd += amt; continue; }
    const p = prices[priceSymbol(sym)];
    if (p == null) return null;
    usd += amt * p;
  }
  return usd;
}

export function passesFilters(g, cfg, usd) {
  if (g.count < cfg.minNfts) return false;
  if (cfg.chains?.length && !cfg.chains.includes(g.chain)) return false;
  if (cfg.excludeChains?.includes(g.chain)) return false;
  if (cfg.excludeCollections?.includes(g.topCollection)) return false;
  const total = [...g.totals.values()].reduce((a, b) => a + b, 0);
  if (cfg.ignoreZeroValue && total <= 0) return false;
  if (cfg.minTotalUsd > 0 && (usd == null || usd < cfg.minTotalUsd)) return false;
  return true;
}

const hash = (s) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const hexToInt = (h) => parseInt(String(h).replace('#', ''), 16);
const okUrl = (u) => typeof u === 'string' && /^https:\/\//.test(u);

export function txUrl(chainInfo, tx, chain) {
  if (!chainInfo?.explorer || chain === 'hyperliquid') return null;
  return `${chainInfo.explorer}/tx/${tx}`;
}

/** Build the Discord webhook payload for one sweep. info = { collectionName, collectionUrl, collectionImage, username } */
export function buildPayload(g, { style, cfg, chains, info = {}, usd = null, test = false }) {
  const ci = chains[g.chain] || { name: g.chain, symbol: '', explorer: '' };
  const tier = style.tiers.find((t) => g.count >= t.minNfts) || style.tiers[style.tiers.length - 1];
  const color = hexToInt(tier.color || style.color);
  const collName = clean(info.collectionName || g.topCollection, 60);
  const collUrl = `https://opensea.io/collection/${encodeURIComponent(g.topCollection)}`;
  const tagline = style.taglines[hash(g.tx) % style.taglines.length];
  const multi = g.otherCollections > 0 ? style.multiNote.replace('{n}', g.otherCollections) : '';
  let desc = style.description.replace('{count}', g.count).replace('{collection}', collName).replace('{collectionUrl}', collUrl)
    .replace('{multi}', multi).replace('{tagline}', tagline);
  if (test) desc = style.testPrefix + '\n' + desc;

  const code = (s) => '`' + String(s).replace(/`/g, "'") + '`';
  const spent = [...g.totals.entries()].map(([s, a]) => `${fmtNum(a)} ${clean(s, 10).replace(/\\/g, '')}`).join(' + ') || '?';
  const usdTxt = cfg.showUsd && usd != null ? ` (~${fmtUsd(usd)})` : '';
  const buyerName = info.username ? `${String(info.username).replace(/[^\w.\- ]/g, '').slice(0, 24)} ` : '';
  const inline = !!style.inlineFields;
  const fields = [
    { name: style.labels.buyer, value: `${code(buyerName + shortAddr(g.buyer))} [profile](https://opensea.io/${g.buyer})`, inline },
    { name: style.labels.spent, value: code(spent + usdTxt), inline },
  ];
  if (g.totals.size === 1 && g.count > 0) {
    const [s, a] = [...g.totals.entries()][0];
    fields.push({ name: style.labels.avg, value: code(`${fmtNum(a / g.count)} ${s}`), inline });
  }
  fields.push({ name: style.labels.chain, value: code(ci.name), inline });
  const tu = txUrl(ci, g.tx, g.chain);
  fields.push({ name: style.labels.tx, value: tu ? `${code(shortAddr(g.tx))} [explorer](${tu})` : code(shortAddr(g.tx)), inline });

  const embed = {
    title: (test ? style.testTitlePrefix : '') + tier.title,
    description: desc,
    url: collUrl,
    color,
    fields,
    footer: { text: style.footer },
    timestamp: new Date((g.ts || Date.now() / 1000) * 1000).toISOString(),
  };
  const n = g.sampleNft;
  const thumb = (cfg.skipNsfwThumbnails && n?.is_nsfw) ? null : (n?.display_image_url || n?.image_url);
  const img = okUrl(thumb) ? thumb : (okUrl(info.collectionImage) ? info.collectionImage : null);
  if (img) embed.thumbnail = { url: img };
  const payload = { embeds: [embed], allowed_mentions: { parse: [] } };
  if (style.username) payload.username = style.username;
  if (okUrl(style.avatarUrl)) payload.avatar_url = style.avatarUrl;
  return payload;
}
