import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { start } from './mock.mjs';
import { groupSales, loadConfig } from '../src/lib.mjs';
import { EVENTS } from './mock.mjs';

const { srv, received, port } = await start();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
const env = { ...process.env, OPENSEA_API_KEY: 'test-key', OPENSEA_API_BASE: `http://127.0.0.1:${port}/api/v2`,
  DISCORD_WEBHOOK_URL: `http://127.0.0.1:${port}/hook/x`, SWEEP_STATE: path.join(dir, 's.json'), SWEEP_MAX_ALERTS: '3' };
const run = (...a) => new Promise((res) => { const p = spawn(process.execPath, ['src/run.mjs', ...a], { env, cwd: path.resolve('.') }); let o = '', e = ''; p.stdout.on('data', (d) => o += d); p.stderr.on('data', (d) => e += d); p.on('close', (c) => res({ status: c, stdout: o, stderr: e })); });

// grouping unit checks
const g = groupSales(EVENTS, { ...loadConfig(), minNfts: 1 });
const bundle = g.find((x) => x.tx === '0xtxbundle');
assert.equal(bundle.count, 5); assert.equal([...bundle.totals.values()][0], 1, 'bundle price counted once');
assert.equal(g.find((x) => x.tx === '0xtxsmall').count, 4);

// live run #1: 4 qualifying (whale, rh, big, bundle; free skipped), cap 3 => 3 alerts + overflow note
let r = await run(); assert.equal(r.status, 0, r.stderr + r.stdout);
const embeds = received.filter((p) => p.embeds);
assert.equal(embeds.length, 3, 'cap respected');
assert.ok(received.some((p) => p.content && /\+1 more/.test(p.content)), 'overflow note');
const all = JSON.stringify(received);
for (const p of received) for (const e of (p.embeds || [])) { const txt = JSON.stringify({ ...e, url: 0, thumbnail: 0 }).replace(/\]\(https?:[^)]*\)/g, ']'); assert.ok(!/\u2014|--/.test(txt), 'dash in ' + txt); }
assert.ok(embeds.every((p) => !p.embeds[0].description.includes('@everyone') && p.allowed_mentions.parse.length === 0), 'no raw @everyone');
assert.ok(embeds.every((p) => !p.username && !p.avatar_url), 'webhook name/avatar not overridden');
const whale = embeds.find((p) => /WHALE/.test(p.embeds[0].title)); assert.ok(whale); assert.equal(whale.embeds[0].color, 0xFF2D2D);
console.log(JSON.stringify(whale, null, 1).slice(0, 1800));
// live run #2: nothing new (state dedupe)
const before = received.length; r = await run(); assert.equal(r.status, 0, r.stderr); assert.equal(received.length, before, 'no duplicates on rerun');
// chain filter
fs.rmSync(env.SWEEP_STATE); env.SWEEP_CHAINS = 'robinhood'; received.length = 0; r = await run();
assert.equal(received.filter((p) => p.embeds).length, 1); assert.match(received[0].embeds[0].fields.map((f) => f.value).join(' '), /Robinhood Chain/);
// test mode
delete env.SWEEP_CHAINS; received.length = 0; r = await run('--test'); assert.equal(r.status, 0, r.stderr);
assert.match(received[0].embeds[0].title, /TEST/);
console.log('ALL OK'); srv.close();
