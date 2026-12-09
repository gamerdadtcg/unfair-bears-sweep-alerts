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
  if (flag('--estimate')) return estimate(Number(val('--estimate') || 24));
  const state = loadState();
  const t = now();
  const fixture = val('--fixture');
  let events;
  if (fixture) events = JSON.parse(fs.readFileSync(fixture, 'utf8')).asset_events;
  else {
    const after = state.lastTs ? state.lastTs - cfg.overlapSeconds : t - cfg.bootstrapLookbackMinutes * 60;
    const r = await fetchSales({ after, pageSize: cfg.pageSize, maxPages: cfg.maxPages });
    events = r.events;
    log(`fetched ${events.length} sale events in ${r.pages} pages${r.capped ? ' (HIT PAGE CAP, raise maxPages)' : ''}`);
  }
  const groups = groupSales(events, cfg);
  const prices = await usdFor(groups.filter((g) => g.count >= cfg.minNfts));
  const cand = groups.filter((g) => g.count >= cfg.minNfts).map((g) => ({ g, usd: usdValue(g.totals, prices) }));

  if (flag('--test')) {
    const pick = cand.filter(({ g }) => passesFilters(g, { ...cfg, minTotalUsd: 0 }, null)).sort((a, b) => b.g.ts - a.g.ts)[0];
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
  const cache = process.env.SWEEP_ESTIMATE_CACHE;
  const t = now(), start = t - hours * 3600;
  let r;
  if (cache && fs.existsSync(cache)) r = JSON.parse(fs.readFileSync(cache, 'utf8'));
  else {
    r = await fetchSales({ after: start, before: t, pageSize: 200, maxPages: Number(val('--max-pages') || 2000), throttleMs: Number(process.env.SWEEP_THROTTLE_MS || 300) });
    if (cache) fs.writeFileSync(cache, JSON.stringify(r));
  }
  const groups = groupSales(r.events, cfg);
  const big = groups.filter((g) => g.count >= cfg.minNfts);
  const prices = await usdFor(big);
  const rows = big.map((g) => ({ g, usd: usdValue(g.totals, prices) }));
  const out = { hours, saleEvents: r.events.length, capped: r.capped, pages: r.pages, minNfts: cfg.minNfts, minTotalUsd: cfg.minTotalUsd,
    chainsFilter: cfg.chains, excludedChains: cfg.excludeChains };
  for (const n of [3, 5, 10, 20]) out[`sweeps_${n}plus`] = groups.filter((g) => g.count >= n).length;
  const pass = rows.filter(({ g, usd }) => passesFilters(g, cfg, usd));
  out.passing_filter = pass.length;
  out.passing_filter_10plus_nfts = pass.filter(({ g }) => g.count >= 10).length;
  out.passing_filter_20plus_nfts = pass.filter(({ g }) => g.count >= 20).length;
  out.usd_unknown = rows.filter(({ usd }) => usd == null).map(({ g }) => [...g.totals.keys()].join('+')).reduce((m, k) => ((m[k] = (m[k] || 0) + 1), m), {});
  const perChain = {};
  for (const { g } of pass) perChain[g.chain] = (perChain[g.chain] || 0) + 1;
  out.passing_by_chain = perChain;
  log(JSON.stringify(out, null, 1));
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
