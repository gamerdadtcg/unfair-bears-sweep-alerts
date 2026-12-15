// Pure helpers for the daily mint list. No network, no secrets.
import { clean, fmtNum } from './lib.mjs';

const PT = 'America/Los_Angeles';
export const ptDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: PT, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); // YYYY-MM-DD
export const ptHour = (d) => Number(new Intl.DateTimeFormat('en-US', { timeZone: PT, hour: 'numeric', hour12: false }).format(d)) % 24;
export const fmtPT = (d) => new Intl.DateTimeFormat('en-US', { timeZone: PT, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d).replace(',', '') + ' PT';
export const addDays = (isoDay, n) => { const d = new Date(isoDay + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

const ZERO = '0x0000000000000000000000000000000000000000';
export function fmtPrice(stage, chainInfo) {
  if (!stage) return 'TBA';
  const p = stage.price;
  if (p === undefined || p === null) return 'TBA';
  if ((stage.price_currency_address || ZERO).toLowerCase() !== ZERO) return 'token price, see page';
  let n; try { n = Number(BigInt(p)) / 1e18; } catch { return 'TBA'; }
  if (n === 0) return 'Free';
  return `${fmtNum(n)} ${chainInfo?.symbol || 'ETH'}`;
}
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
export function fmtSupply(detail) {
  const max = num(detail?.max_supply), tot = num(detail?.total_supply);
  if (max === null || max <= 0 || max > 1e9) return null; // huge/open editions are not interesting
  return tot !== null && tot > 0 ? `${tot.toLocaleString('en-US')}/${max.toLocaleString('en-US')} minted` : `${max.toLocaleString('en-US')} supply`;
}

/** Earliest stage start of a drop: from detail.stages if present, else active/next stage. Returns Date or null. */
export function firstStart(drop, detail) {
  const stages = detail?.stages?.length ? detail.stages : [drop.active_stage, drop.next_stage].filter(Boolean);
  const ts = stages.map((s) => Date.parse(s.start_time)).filter(Number.isFinite);
  return ts.length ? new Date(Math.min(...ts)) : null;
}
/** The stage to describe: active stage if live, else the next one, else earliest. */
export function headlineStage(drop, detail) {
  if (drop.active_stage) return drop.active_stage;
  if (drop.next_stage) return drop.next_stage;
  const s = (detail?.stages || []).slice().sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));
  return s[0] || null;
}

/**
 * Classify: 'live' = first stage started within freshHours (up to now), or starts later today (PT).
 * 'tomorrow' = first stage starts tomorrow (PT). Everything else is dropped.
 */
export function classify(start, now, cfg) {
  if (!start) return null;
  const ageH = (now - start) / 36e5;
  if (start <= now) return ageH <= cfg.freshHours ? 'live' : null;
  const today = ptDay(now), sDay = ptDay(start);
  if (sDay === today) return 'live';
  if (sDay === addDays(today, 1)) return 'tomorrow';
  return null;
}

/** Turn an OpenSea drops-API entry into the shared item shape. */
export function dropToItem(drop, detail, start, kind, chains) {
  const ci = chains[drop.chain] || { name: drop.chain, symbol: 'ETH' };
  const stage = headlineStage(drop, detail);
  const url = drop.opensea_url && /^https:\/\//.test(drop.opensea_url) ? drop.opensea_url : `https://opensea.io/collection/${encodeURIComponent(drop.collection_slug)}`;
  const live = drop.is_minting;
  const stageName = stage?.label && stage.stage_type !== 'public_sale' ? clean(stage.label, 28) : null;
  return {
    key: `${drop.chain}:${String(drop.contract_address || drop.collection_slug).toLowerCase()}`, source: 'opensea-drops', kind,
    name: drop.collection_name || drop.collection_slug, chain: drop.chain, chainName: ci.name, price: fmtPrice(stage, ci),
    status: live ? `LIVE since ${fmtPT(start)}` : (kind === 'live' ? `Started ${fmtPT(start)}` : null), start, url, osUrl: url,
    supply: fmtSupply(detail), activity: stageName ? `Stage: ${stageName}` : null, verified: true, dyor: false, score: 100, isLive: live,
  };
}

export function mintLine(item, L) {
  const code = (s) => '`' + String(s).replace(/`/g, "'") + '`';
  const name = clean(item.name, 60);
  const live = item.kind === 'live';
  const lines = [`${live ? '🟢' : '🕒'} **[${name}](${item.url})**`, `${L.chain} ${code(clean(item.chainName, 30).replace(/\\/g, ''))}`, `${L.price} ${code(item.price || 'see mint page')}`];
  const when = item.start && !live ? fmtPT(item.start) : (item.status || (item.start ? fmtPT(item.start) : null));
  if (item.kind === 'tomorrow' && item.start) lines.push(`${L.start} ${code(fmtPT(item.start))}`);
  else if (when) lines.push(`${L.start} ${code(when)}`);
  if (item.supply) lines.push(`${L.supply} ${code(item.supply)}`);
  if (item.activity) lines.push(`${L.activity} ${code(clean(item.activity, 80).replace(/\\/g, ''))}`);
  const links = [`[Mint page](${item.url})`]; if (item.osUrl && item.osUrl !== item.url) links.push(`[OpenSea](${item.osUrl})`);
  lines.push(`${L.link} ${links.join(' | ')}`);
  lines.push(item.dyor ? `${L.tag} \`⚠️ DYOR, unvetted\`` : `${L.tag} \`✅ ${item.source === 'opensea-drops' ? 'OpenSea drop' : 'Verified'}\``);
  return lines.join('\n');
}

/** Split lines into embed descriptions under Discord's 4096 limit, keeping each mint block whole. */
export function chunkBlocks(blocks, max = 3600) {
  const out = []; let cur = '';
  for (const b of blocks) {
    if (cur && (cur + '\n\n' + b).length > max) { out.push(cur); cur = b; } else cur = cur ? cur + '\n\n' + b : b;
  }
  if (cur) out.push(cur);
  return out;
}
const hexToInt = (h) => parseInt(String(h).replace('#', ''), 16);

/** Build webhook payloads (each under Discord's 6000 char embed total). */
export function buildMessages({ live, tomorrow, moreLive = 0, moreTomorrow = 0, chains, now, cfg }) {
  const st = cfg.style, color = hexToInt(st.color);
  const labelled = (arr) => arr.map((it) => mintLine(it, st.labels));
  const date = new Intl.DateTimeFormat('en-US', { timeZone: PT, weekday: 'short', month: 'short', day: 'numeric' }).format(now);
  const embeds = [];
  const total = live.length + tomorrow.length;
  const intro = total === 0 ? st.emptyIntro : st.intro.replace('{live}', live.length + moreLive).replace('{tomorrow}', tomorrow.length + moreTomorrow);
  embeds.push({ title: st.title.replace('{date}', date), description: intro, color });
  const section = (key, items, more) => {
    const s = st.sections[key];
    const blocks = labelled(items);
    if (!blocks.length) { embeds.push({ title: s.title + ' (0)', description: s.emptyLine, color }); return; }
    const chunks = chunkBlocks(blocks);
    chunks.forEach((c, i) => embeds.push({ title: i === 0 ? `${s.title} (${items.length + more})` : `${s.title} (cont.)`, description: c + (i === chunks.length - 1 && more > 0 ? '\n\n' + st.moreLine.replace('{n}', more) : ''), color }));
  };
  section('live', live, moreLive); section('tomorrow', tomorrow, moreTomorrow);
  embeds[embeds.length - 1].footer = { text: st.footer }; embeds[embeds.length - 1].timestamp = now.toISOString();
  // pack into messages by total size and the 10 embed limit
  const msgs = []; let cur = [], size = 0;
  for (const e of embeds) {
    const sz = (e.title || '').length + (e.description || '').length + 200;
    if (cur.length && (size + sz > 5200 || cur.length >= 10)) { msgs.push(cur); cur = []; size = 0; }
    cur.push(e); size += sz;
  }
  if (cur.length) msgs.push(cur);
  return msgs.map((es) => ({ embeds: es, allowed_mentions: { parse: [] } }));
}
