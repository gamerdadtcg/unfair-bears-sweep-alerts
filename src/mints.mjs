#!/usr/bin/env node
// Daily mint list. OpenSea drops + live mint activity + Highlight + Magic Eden launchpad, all chains, to a Discord webhook.
//   node src/mints.mjs              post (once per PT day; state in $MINTS_STATE)
//   node src/mints.mjs --dry-run    build and print the messages, post nothing
//   node src/mints.mjs --force      ignore the once per day guard and the morning hour guard
//   node src/mints.mjs --fixture f  use saved {drops,details} JSON instead of the API
import fs from 'node:fs';
import path from 'node:path';
import { loadChains, ROOT } from './lib.mjs';
import { osGet } from './opensea.mjs';
import { initKey } from './keymgr.mjs';
import { ptDay, ptHour, firstStart, classify, buildMessages, dropToItem } from './mints-lib.mjs';
import { activityItems, highlightItems, magicEdenItems } from './mint-sources.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'mints-config.json'), 'utf8'));
if (process.env.MINTS_HOUR_PT) cfg.postAfterHourPT = Number(process.env.MINTS_HOUR_PT);
if (process.env.MINTS_CAP) cfg.capPerSection = cfg.capLive = Number(process.env.MINTS_CAP);
const STATE = process.env.MINTS_STATE || path.join(ROOT, 'state', 'mints-state.json');
// Mints webhook only. Deliberately never falls back to the sweeps webhook. Read fresh at send time, never logged.
function readMintsWebhook() {
  if (process.env.DISCORD_MINTS_WEBHOOK_URL) return process.env.DISCORD_MINTS_WEBHOOK_URL.trim();
  const f = process.env.MINTS_WEBHOOK_FILE || '/workspace/unfair-bears/discord-mints-webhook.url';
  return fs.readFileSync(f, 'utf8').trim();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = console.log;

async function listDrops(type, pages = 1) {
  const out = []; let cursor;
  for (let i = 0; i < pages; i++) {
    const d = await osGet('/drops', { type, limit: 100, cursor });
    out.push(...(d.drops || [])); cursor = d.next; if (!cursor) break; await sleep(1200);
  }
  return out;
}
const getDetail = (slug) => osGet(`/drops/${encodeURIComponent(slug)}`).catch(() => null);

export async function gather(now) {
  const seen = new Map(); const items = [];
  const consider = async (drop, needDetail) => {
    if (seen.has(drop.collection_slug)) return 'dup'; seen.set(drop.collection_slug, 1);
    if (cfg.chains.length && !cfg.chains.includes(drop.chain)) return 'skip';
    if (cfg.excludeChains.includes(drop.chain)) return 'skip';
    // an active stage that began more than freshHours ago means the drop itself is older: no detail call needed
    const quick = firstStart(drop, null);
    if (drop.active_stage && quick && (now - quick) / 36e5 > cfg.freshHours) return 'stale';
    let detail = null;
    if (needDetail || !quick || drop.active_stage) { detail = await getDetail(drop.collection_slug); await sleep(cfg.detailThrottleMs); }
    const start = firstStart(drop, detail);
    const kind = classify(start, now, cfg);
    if (!kind) return 'stale';
    items.push(dropToItem(drop, detail, start, kind, loadChains())); return 'ok';
  };
  for (const type of ['upcoming', 'featured']) for (const d of await listDrops(type, 3)) await consider(d, true);
  let streak = 0;
  const recent = await listDrops('recently_minted', 1);
  for (const d of recent.slice(0, cfg.recentScanLimit)) {
    const r = await consider(d, true);
    streak = r === 'stale' ? streak + 1 : r === 'ok' ? 0 : streak;
    if (streak >= cfg.staleStreakStop) break;
  }
  return items;
}

/** Merge all sources: dedupe by chain+contract (OpenSea drops win, then Highlight, then activity), then rank. */
/** Hard rule: a live entry must have a known mint start within cfg.freshHours (48h). Unknown age is dropped. Upcoming ('tomorrow') entries are not affected. */
export function freshEnough(it, now, cfg) {
  if (it.kind !== 'live') return true;
  const t = it.startedAt ?? (it.start ? +new Date(it.start) : NaN);
  if (!Number.isFinite(t)) return false;
  return now - t <= (cfg.freshHours || 48) * 36e5;
}

export function mergeItems(lists) {
  const seen = new Set(); const out = [];
  for (const it of lists.flat()) {
    const names = [it.key, `n:${String(it.name).toLowerCase().replace(/[^a-z0-9]/g, '')}:${it.chain}`];
    if (names.some((k) => seen.has(k))) continue;
    names.forEach((k) => seen.add(k)); out.push(it);
  }
  return out;
}
function rank(items) {
  const byScore = (a, b) => (b.score - a.score) || ((b.start || 0) - (a.start || 0));
  return {
    live: items.filter((i) => i.kind === 'live').sort(byScore),
    tomorrow: items.filter((i) => i.kind === 'tomorrow').sort((a, b) => a.start - b.start),
  };
}

async function main() {
  const now = new Date();
  const today = ptDay(now);
  let state = {}; try { state = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch {}
  if (!flag('--force') && !flag('--dry-run')) {
    if (state.lastPostedDay === today) { log(`Already posted for ${today}, skipping.`); return; }
    if (ptHour(now) < cfg.postAfterHourPT) { log(`Before ${cfg.postAfterHourPT}:00 PT, skipping.`); return; }
  }
  let items;
  const fixture = val('--fixture');
  const chains = loadChains();
  if (fixture) {
    const f = JSON.parse(fs.readFileSync(fixture, 'utf8'));
    const lists = [[]];
    for (const d of f.drops) { const detail = f.details?.[d.collection_slug] || null; const start = firstStart(d, detail); const kind = classify(start, now, cfg); if (kind) lists[0].push(dropToItem(d, detail, start, kind, chains)); }
    if (f.extra) lists.push(f.extra.map((x) => ({ ...x, start: x.start ? new Date(x.start) : null, startedAt: x.startedAt ? +new Date(x.startedAt) : x.startedAt })));
    items = mergeItems(lists);
  } else {
    const k = await initKey(); log(`OpenSea key source: ${k.source}`);
    const lists = [await gather(now)]; const report = [`opensea-drops: ${lists[0].length}`];
    const sources = [['highlight', () => highlightItems(cfg, chains, now.getTime())], ['magiceden-launchpad', async () => (await magicEdenItems(cfg, chains, now)).map((x) => ({ ...x, kind: classify(x.start, now, cfg) })).filter((x) => x.kind)], ['opensea-activity', () => activityItems(cfg, chains, now.getTime(), log)]];
    for (const [name, fn] of sources) {
      try { const r = await fn(); lists.push(r); report.push(`${name}: ${r.length}`); } catch (e) { log(`source ${name} failed: ${e.message}`); report.push(`${name}: FAILED`); }
    }
    log(`sources: ${report.join(', ')}`);
    items = mergeItems(lists);
  }
  const before = items.filter((i) => i.kind === 'live').length;
  items = items.filter((i) => freshEnough(i, now.getTime(), cfg));
  log(`age filter (${cfg.freshHours}h): live ${before} -> ${items.filter((i) => i.kind === 'live').length}`);
  const { live, tomorrow } = rank(items);
  const cap = cfg.capLive || cfg.capPerSection;
  const msgs = buildMessages({ live: live.slice(0, cap), tomorrow: tomorrow.slice(0, cfg.capPerSection), moreLive: Math.max(0, live.length - cap), moreTomorrow: Math.max(0, tomorrow.length - cfg.capPerSection), chains, now, cfg });
  log(`live today: ${live.length}, starting tomorrow: ${tomorrow.length}, messages: ${msgs.length}`);
  if (live.length + tomorrow.length === 0 && !cfg.postWhenEmpty) { log('Nothing to post.'); return; }
  if (flag('--dry-run')) { log(JSON.stringify(msgs, null, 1)); return; }
  const url = readMintsWebhook();
  for (const m of msgs) {
    for (let t = 0; t < 4; t++) {
      const r = await fetch(url + (url.includes('?') ? '&' : '?') + 'wait=true', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(m) });
      if (r.ok) break;
      if (r.status === 429) { const j = await r.json().catch(() => ({})); await sleep(((j.retry_after || 2) + 0.5) * 1000); continue; }
      throw new Error(`Discord webhook returned ${r.status}`);
    }
    await sleep(1200);
  }
  state.lastPostedDay = today; fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(state));
  log(`Posted ${msgs.length} message(s) for ${today}.`);
}
main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
