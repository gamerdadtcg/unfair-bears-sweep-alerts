import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import assert from 'node:assert/strict'; import { spawn } from 'node:child_process';
import { ptDay, addDays, classify, fmtPrice } from '../src/mints-lib.mjs';
import { aggregateMints, projectLink } from '../src/mint-sources.mjs';
import { freshEnough } from '../src/mints.mjs';

const hits = { mints: [], sweeps: 0 };
const srv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => b += d); req.on('end', () => { if (req.url.startsWith('/mints')) hits.mints.push(JSON.parse(b)); else hits.sweeps++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); }); });
await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;

const now = new Date(); const H = 36e5;
const iso = (h) => new Date(now.getTime() + h * H).toISOString();
const stage = (h, over = {}) => ({ uuid: 'u', stage_type: 'public_sale', label: 'Public', price: '10000000000000000', price_currency_address: '0x0000000000000000000000000000000000000000', start_time: iso(h), end_time: iso(h + 100), max_per_wallet: '5', ...over });
const drop = (slug, chain, active, next, extra = {}) => ({ collection_slug: slug, collection_name: extra.name || slug, chain, contract_address: '0x' + slug, drop_type: 'x', is_minting: !!active, opensea_url: `https://opensea.io/collection/${slug}`, active_stage: active, next_stage: next });
const drops = [];
const details = {};
for (let i = 0; i < 30; i++) { drops.push(drop('fresh' + i, i % 2 ? 'base' : 'ethereum', stage(-5 - i * 0.5), null, { name: i === 0 ? 'Weird @everyone -- name \u2014 x' : 'Fresh ' + i })); details['fresh' + i] = { max_supply: '1000', total_supply: String(i), stages: [stage(-5 - i * 0.5)] }; }
drops.push(drop('stale-old', 'ethereum', stage(-100), null)); details['stale-old'] = { max_supply: '10', total_supply: '10', stages: [stage(-100)] };
drops.push(drop('ended-fresh', 'robinhood', null, null)); details['ended-fresh'] = { max_supply: '3333', total_supply: '3333', stages: [stage(-30, { price: '0' })] };
drops.push(drop('ended-stale', 'robinhood', null, null)); details['ended-stale'] = { max_supply: '10', total_supply: '10', stages: [stage(-60)] };
drops.push(drop('tomorrow1', 'ethereum', null, stage(30))); details['tomorrow1'] = { max_supply: '117', total_supply: '0', stages: [stage(30)] };
drops.push(drop('nextweek', 'ethereum', null, stage(24 * 6))); details['nextweek'] = { max_supply: '5', stages: [stage(24 * 6)] };
drops.push(drop('token-priced', 'base', stage(-2, { price_currency_address: '0xabc0000000000000000000000000000000000001' }), null)); details['token-priced'] = { stages: [stage(-2)] };
// extra sources: one duplicate of an OpenSea drop (must be deduped), two activity mints, one Magic Eden style upcoming
const extra = [
  { key: 'base:0xfresh1', source: 'highlight', kind: 'live', name: 'Fresh 1 dupe', chain: 'base', chainName: 'Base', price: 'Free', status: 'LIVE', url: 'https://x.example/dupe', score: 1 },
  { key: 'bsc:0xdegen', source: 'opensea-activity', kind: 'live', name: 'Degen Frogs', chain: 'bsc', chainName: 'BNB Chain', price: 'Free (0 BNB paid)', status: 'LIVE, last mint 2m ago', url: 'https://frogs.example/', osUrl: 'https://opensea.io/collection/degen-frogs', activity: '40 mints by 20 wallets in ~16m', dyor: true, score: 200, startedAt: iso(-10) },
  { key: 'robinhood:0xrh', source: 'opensea-activity', kind: 'live', name: 'RH Punks', chain: 'robinhood', chainName: 'Robinhood Chain', price: '~0.001 ETH each', status: 'LIVE, last mint 1m ago', url: 'https://opensea.io/collection/rh-punks', activity: '9 mints by 5 wallets in ~16m', dyor: true, score: 150, startedAt: iso(-30) },
  { key: 'me:soon', source: 'magiceden-launchpad', kind: 'tomorrow', name: 'ME Soon', chain: 'solana', chainName: 'Solana', price: '1 SOL', status: 'Magic Eden launchpad', start: iso(30), url: 'https://magiceden.io/launchpad/soon', score: 1, dyor: true },
  { key: 'bsc:0xold', source: 'opensea-activity', kind: 'live', name: 'Old Degen', chain: 'bsc', chainName: 'BNB Chain', price: 'Free', status: 'LIVE', url: 'https://old.example/', startedAt: iso(-60), dyor: true, score: 300 },
  { key: 'bsc:0xunk', source: 'opensea-activity', kind: 'live', name: 'Unknown Age', chain: 'bsc', chainName: 'BNB Chain', price: 'Free', status: 'LIVE', url: 'https://unk.example/', dyor: true, score: 300 },
];
const fx = path.join(os.tmpdir(), 'mints-fixture.json'); fs.writeFileSync(fx, JSON.stringify({ drops, details, extra }));

// unit checks
assert.equal(classify(new Date(now - 49 * H), now, { freshHours: 48 }), null);
assert.equal(classify(new Date(now - 47 * H), now, { freshHours: 48 }), 'live');
assert.equal(fmtPrice({ price: '0', price_currency_address: '0x0000000000000000000000000000000000000000' }, { symbol: 'ETH' }), 'Free');
assert.equal(addDays('2026-12-31', 1), '2027-01-01');
// mint activity aggregation: spam filtered, small collections dropped, minters counted uniquely
const ev = (slug, who, tx, over = {}) => ({ chain: 'base', transfer_type: 'mint', quantity: 1, to_address: who, transaction: tx, event_timestamp: 1, nft: { collection: slug, contract: '0x' + slug, name: slug, ...(over.nft || {}) }, ...over });
const evs = [];
for (const w of ['a', 'b', 'c', 'd']) evs.push(ev('good-frogs', w, 't' + w));
for (const w of ['a', 'b', 'c', 'd']) evs.push(ev('uniswap-v3-positions', w, 'u' + w));
for (const w of ['a', 'a', 'a', 'a']) evs.push(ev('one-whale', w, 'w' + w));
for (const w of ['a', 'b', 'c']) evs.push(ev('adult-stuff', w, 'n' + w, { nft: { is_nsfw: true } }));
const agg = aggregateMints(evs, { excludeRegex: 'uniswap|position', minMinters: 3 });
assert.deepEqual(agg.map((g) => g.slug), ['good-frogs']); assert.equal(agg[0].minters.size, 4);
assert.equal(projectLink('https://twitter.com/x'), null); assert.equal(projectLink('http://insecure.example'), null); assert.equal(projectLink('https://mint.example/'), 'https://mint.example/');
const FC = { freshHours: 48 };
assert.equal(freshEnough({ kind: 'live', startedAt: +now - 47 * H }, now, FC), true);
assert.equal(freshEnough({ kind: 'live', startedAt: +now - 49 * H }, now, FC), false);
assert.equal(freshEnough({ kind: 'live' }, now, FC), false, 'unknown age dropped');
assert.equal(freshEnough({ kind: 'live', start: new Date(+now + 5 * H) }, now, FC), true, 'starts later today kept');
assert.equal(freshEnough({ kind: 'tomorrow', start: new Date(+now + 30 * H) }, now, FC), true);

const stateFile = path.join(os.tmpdir(), 'mints-state-' + Date.now() + '.json');
const run = (...a) => new Promise((res) => { const env = { ...process.env, MINTS_CAP: process.env.T_CAP || '25', MINTS_STATE: stateFile, MINTS_HOUR_PT: '0', DISCORD_MINTS_WEBHOOK_URL: `http://127.0.0.1:${port}/mints`, DISCORD_WEBHOOK_URL: `http://127.0.0.1:${port}/sweeps` };
  const p = spawn(process.execPath, ['src/mints.mjs', '--fixture', fx, ...a], { env, cwd: path.resolve('.') }); let o = ''; p.stdout.on('data', (d) => o += d); p.stderr.on('data', (d) => o += d); p.on('close', (c) => res({ code: c, out: o })); });

let r = await run(); assert.equal(r.code, 0, r.out);
assert.match(r.out, /live today: 34, starting tomorrow: 2/);
assert.ok(hits.mints.length >= 1); assert.equal(hits.sweeps, 0, 'sweeps webhook must never be used');
const total = (m) => m.embeds.reduce((a, e) => a + (e.title || '').length + (e.description || '').length + (e.footer?.text || '').length, 0);
for (const m of hits.mints) { assert.ok(total(m) < 6000, 'embed chars ' + total(m)); assert.ok(m.embeds.length <= 10); assert.deepEqual(m.allowed_mentions, { parse: [] }); }
const all = JSON.stringify(hits.mints);
const text = hits.mints.flatMap((m) => m.embeds).map((e) => (e.title || '') + (e.description || '') + (e.footer?.text || '')).join('\n').replace(/\]\(https?:[^)]*\)/g, ']');
assert.ok(!/\u2014|--/.test(text), 'dash in output');
assert.ok(!text.includes('stale-old') && !text.includes('ended-stale') && !text.includes('nextweek'), 'stale or far drops excluded');
assert.ok(text.includes('tomorrow1') && text.includes('token price, see page'));
assert.match(text, /9 more not shown/); assert.ok(text.includes('LIVE TODAY (34)'));
assert.ok(!text.includes('Old Degen') && !text.includes('Unknown Age'), 'older than 48h or unknown age dropped');
assert.ok(text.includes('Degen Frogs') && text.includes('DYOR') && text.includes('RH Punks') && text.includes('ME Soon'));
assert.ok(!text.includes('Fresh 1 dupe'), 'dupe across sources removed');
assert.ok(all.includes('https://frogs.example/'), 'mint link is in the post');
assert.ok(!text.includes('@everyone'));
// once per day: second run skips
const n = hits.mints.length; r = await run(); assert.match(r.out, /Already posted/); assert.equal(hits.mints.length, n);
// --force posts again, --dry-run posts nothing
r = await run('--dry-run'); assert.equal(hits.mints.length, n);
// morning guard
fs.rmSync(stateFile, { force: true }); const e2 = await new Promise((res) => { const p = spawn(process.execPath, ['src/mints.mjs', '--fixture', fx], { env: { ...process.env, MINTS_STATE: stateFile, MINTS_HOUR_PT: '25', DISCORD_MINTS_WEBHOOK_URL: `http://127.0.0.1:${port}/mints` }, cwd: path.resolve('.') }); let o = ''; p.stdout.on('data', (d) => o += d); p.on('close', () => res(o)); });
assert.match(e2, /Before 25:00 PT/); assert.equal(hits.mints.length, n);
// big cap: everything shows, including the ended fresh free mint
fs.rmSync(stateFile, { force: true }); process.env.T_CAP = '100'; hits.mints.length = 0; r = await run(); assert.equal(r.code, 0, r.out);
const t2 = hits.mints.flatMap((m) => m.embeds).map((e) => (e.title || '') + (e.description || '')).join('\n');
assert.ok(t2.includes('ended-fresh') && t2.includes('`Free`') && t2.includes('3,333/3,333 minted'));
for (const m of hits.mints) assert.ok(total(m) < 6000 && m.embeds.length <= 10);
console.log('messages at cap 100:', hits.mints.length);
console.log('MINTS TESTS OK'); srv.close();
