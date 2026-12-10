#!/usr/bin/env node
// Daily OpenSea mint list. Posts "live today" and "starting tomorrow" drops (all chains) to a Discord webhook.
//   node src/mints.mjs              post (once per PT day; state in $MINTS_STATE)
//   node src/mints.mjs --dry-run    build and print the messages, post nothing
//   node src/mints.mjs --force      ignore the once per day guard and the morning hour guard
//   node src/mints.mjs --fixture f  use saved {drops,details} JSON instead of the API
import fs from 'node:fs';
import path from 'node:path';
import { loadChains, ROOT } from './lib.mjs';
import { osGet } from './opensea.mjs';
import { initKey } from './keymgr.mjs';
import { ptDay, ptHour, firstStart, classify, buildMessages } from './mints-lib.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'mints-config.json'), 'utf8'));
if (process.env.MINTS_HOUR_PT) cfg.postAfterHourPT = Number(process.env.MINTS_HOUR_PT);
if (process.env.MINTS_CAP) cfg.capPerSection = Number(process.env.MINTS_CAP);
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
    items.push({ kind, drop, detail, start }); return 'ok';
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

function rank(items) {
  // live first by recency of start (newest first), tomorrow by start time (soonest first)
  return {
    live: items.filter((i) => i.kind === 'live').sort((a, b) => (b.drop.is_minting - a.drop.is_minting) || (b.start - a.start)),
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
  if (fixture) {
    const f = JSON.parse(fs.readFileSync(fixture, 'utf8'));
    items = [];
    for (const d of f.drops) { const detail = f.details?.[d.collection_slug] || null; const start = firstStart(d, detail); const kind = classify(start, now, cfg); if (kind) items.push({ kind, drop: d, detail, start }); }
  } else {
    const k = await initKey(); log(`OpenSea key source: ${k.source}`);
    items = await gather(now);
  }
  const { live, tomorrow } = rank(items);
  const cap = cfg.capPerSection;
  const msgs = buildMessages({ live: live.slice(0, cap), tomorrow: tomorrow.slice(0, cap), moreLive: Math.max(0, live.length - cap), moreTomorrow: Math.max(0, tomorrow.length - cap), chains: loadChains(), now, cfg });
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
