#!/usr/bin/env node
// Large sweep alerts: poll OpenSea sale events, group by tx + buyer, post groups >= threshold to a Discord webhook.
//   node src/run.mjs                 live run (state in $SWEEP_STATE or ./state/state.json)
//   node src/run.mjs --dry-run       build embeds, print them, post nothing
//   node src/run.mjs --test          post ONE clearly labeled TEST alert from the most recent real sweep
//   node src/run.mjs --estimate 24   count how many alerts the last N hours would have produced (no posting)
//   node src/run.mjs --fixture f.json  use saved events instead of the API (implies no state writes)
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, loadStyle, loadChains, groupSales, passesFilters, buildPayload, usdValue, priceSymbol, ROOT } from './lib.mjs';
import { fetchSales, getCollection, getAccount, getChains, getPrices } from './opensea.mjs';
import { postWebhook } from './discord.mjs';
import { initKey } from './keymgr.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const now = () => Math.floor(Date.now() / 1000);
const log = (...a) => console.log(...a);

const cfg = loadConfig(), style = loadStyle();
const STATE = process.env.SWEEP_STATE || path.join(ROOT, 'state', 'state.json');
const loadState = () => { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return { lastTs: 0, sent: {} }; } };
const saveState = (s) => { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s)); };

async function chainsInfo() {
  const base = loadChains();
  const live = await getChains().catch(() => null);
  for (const c of live?.chains || []) base[c.chain] = { ...(base[c.chain] || {}), name: base[c.chain]?.name || c.name, symbol: c.symbol, explorer: (c.block_explorer_url || '').replace(/\/$/, '') };
  return base;
}

async function enrich(g, usdOn) {
  const info = {};
  const c = await getCollection(g.topCollection);
  if (c) { info.collectionName = c.name; info.collectionUrl = c.opensea_url; info.collectionImage = c.image_url; }
  if (cfg.lookupBuyerUsername) { const a = await getAccount(g.buyer); if (a?.username) info.username = a.username; }
  return info;
}

async function usdFor(groups) {
  if (!cfg.showUsd && !(cfg.minTotalUsd > 0)) return {};
  const syms = new Set(groups.flatMap((g) => [...g.totals.keys()].map(priceSymbol)));
  return getPrices(syms);
}

async function main() {
  const fixtureFirst = val('--fixture');
  if (!fixtureFirst) { const k = await initKey(); console.log(`OpenSea key source: ${k.source}${k.expiresAt ? ', expires ' + k.expiresAt : ''}`); }
  if (flag('--estimate')) return estimate(Number(val('--estimate') || 24));
  const state = loadState();
  const t = now();
  const fixture = val('--fixture');
  let events;
  if (fixture) events = JSON.parse(fs.readFileSync(fixture, 'utf8')).asset_events;
  else {
    const stopAt = state.lastTs ? state.lastTs - cfg.overlapSeconds : t - cfg.bootstrapLookbackMinutes * 60;
    const r = await fetchSales({ stopAt, pageSize: cfg.pageSize, maxPages: cfg.maxPages, throttleMs: cfg.pageThrottleMs ?? 4000 });
    events = r.events;
    log(`fetched ${events.length} sale events in ${r.pages} pages${r.capped ? ' (HIT PAGE CAP, raise maxPages)' : ''}`);
  }
  const groups = groupSales(events, cfg);
  const prices = await usdFor(groups.filter((g) => g.count >= cfg.minNfts));
  const cand = groups.filter((g) => g.count >= cfg.minNfts).map((g) => ({ g, usd: usdValue(g.totals, prices) }));

  if (flag('--test')) {
    const pick = cand.filter(({ g, usd }) => passesFilters(g, cfg, usd)).sort((a, b) => b.g.ts - a.g.ts)[0];
    if (!pick) { log('no recent sweep found in the fetched window'); return; }
    const chains = await chainsInfo();
    const payload = buildPayload(pick.g, { style, cfg, chains, info: await enrich(pick.g), usd: pick.usd, test: true });
    await postWebhook(payload);
    log('TEST alert sent');
    return;
  }

  let fresh = cand.filter(({ g, usd }) => !state.sent[g.key] && passesFilters(g, cfg, usd));
  fresh.sort((a, b) => b.g.count - a.g.count || b.g.ts - a.g.ts);
  const toSend = fresh.slice(0, cfg.maxAlertsPerRun), skipped = fresh.length - toSend.length;
  log(`${groups.length} tx groups, ${cand.length} at ${cfg.minNfts}+, ${fresh.length} new qualifying, sending ${toSend.length}`);
  const chains = await chainsInfo();
  for (const { g, usd } of toSend.reverse()) { // oldest first so the channel reads in order
    const payload = buildPayload(g, { style, cfg, chains, info: await enrich(g), usd });
    if (flag('--dry-run') || fixture && !flag('--send')) log(JSON.stringify(payload, null, 1));
    else { await postWebhook(payload); await new Promise((r) => setTimeout(r, 1200)); }
    state.sent[g.key] = g.ts;
  }
  if (skipped > 0 && cfg.postOverflowNote && !flag('--dry-run') && !(fixture && !flag('--send'))) {
    await postWebhook({ content: style.overflowNote.replace('{n}', skipped), allowed_mentions: { parse: [] } });
  }
  for (const { g } of fresh.slice(cfg.maxAlertsPerRun)) state.sent[g.key] = g.ts; // skipped ones are not re-queued
  if (!flag('--dry-run') && !fixture) {
    const maxTs = events.reduce((m, e) => Math.max(m, e.event_timestamp || 0), 0);
    state.lastTs = Math.max(state.lastTs || 0, maxTs) || t - cfg.overlapSeconds;
    for (const k of Object.keys(state.sent)) if (state.sent[k] < t - 86400) delete state.sent[k];
    saveState(state);
  }
}

async function estimate(hours) {
  const t = now(), start = t - hours * 3600;
  const r = await fetchSales({ stopAt: start, pageSize: 200, maxPages: Number(val('--max-pages') || 60), throttleMs: cfg.pageThrottleMs ?? 4000 });
  let events = r.events.filter((e) => e.event_timestamp > start);
  const ts = events.map((e) => e.event_timestamp);
  const spanH = ts.length ? (t - Math.min(...ts)) / 3600 : 0;
  const groups = groupSales(events, cfg);
  const big = groups.filter((g) => g.count >= cfg.minNfts);
  const prices = await usdFor(big);
  const rows = big.map((g) => ({ g, usd: usdValue(g.totals, prices) }));
  const pass = rows.filter(({ g, usd }) => passesFilters(g, cfg, usd));
  const f = spanH > 0 ? 24 / spanH : 0;
  const perChain = {};
  for (const { g } of pass) perChain[g.chain] = (perChain[g.chain] || 0) + 1;
  log(JSON.stringify({ requestedHours: hours, sampledHours: +spanH.toFixed(2), reachedFullWindow: !r.capped && spanH >= hours * 0.98,
    saleEvents: events.length, pages: r.pages, minNfts: cfg.minNfts, minTotalUsd: cfg.minTotalUsd,
    sweeps5plus_sampled: big.length, passing_filter_sampled: pass.length,
    perDay_5plus: Math.round(big.length * f), perDay_passing_filter: Math.round(pass.length * f), passing_by_chain: perChain }, null, 1));
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
