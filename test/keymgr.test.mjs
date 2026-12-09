import http from 'node:http';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-'));
const KEYFILE = path.join(dir, 'state', 'opensea-key.json');
const st = { valid: new Set(['secret-key-aaaa']), minted: 0, events401: 0, posts: 0 };
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const send = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
  if (u.pathname.startsWith('/hook')) { st.posts++; return send(200, {}); }
  if (u.pathname.endsWith('/auth/keys') && req.method === 'POST') { st.minted++; const k = 'minted-key-' + st.minted + '-bbbb'; st.valid.add(k); return send(201, { api_key: k, expires_at: new Date(Date.now() + 7 * 864e5).toISOString() }); }
  if (!st.valid.has(req.headers['x-api-key'])) { st.events401++; return send(401, { errors: ['bad key'] }); }
  if (u.pathname.endsWith('/events')) return send(200, { asset_events: [], next: null });
  if (u.pathname.endsWith('/chains')) return send(200, { chains: [] });
  send(404, {});
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;
const run = (extra = {}) => new Promise((res) => {
  const env = { ...process.env, GITHUB_ACTIONS: 'true', OPENSEA_API_BASE: `http://127.0.0.1:${port}/api/v2`, SWEEP_STATE: path.join(dir, 'state', 'state.json'),
    DISCORD_WEBHOOK_URL: `http://127.0.0.1:${port}/hook`, OPENSEA_MAX_WAIT_MS: '2000', ...extra };
  const p = spawn(process.execPath, ['src/run.mjs'], { env, cwd: path.resolve('.') }); let o = ''; p.stdout.on('data', (d) => o += d); p.stderr.on('data', (d) => o += d);
  p.on('close', (c) => res({ code: c, out: o }));
});
const cached = () => { try { return JSON.parse(fs.readFileSync(KEYFILE, 'utf8')); } catch { return null; } };
const noLeak = (out, ...keys) => { for (const k of keys) { const lines = out.split('\n').filter((l) => l.includes(k) && !l.startsWith('::add-mask::')); assert.equal(lines.length, 0, 'key leaked in log'); } };

// 1. good secret, no cache -> uses secret, no mint
let r = await run({ OPENSEA_API_KEY: 'secret-key-aaaa' });
assert.equal(r.code, 0, r.out); assert.match(r.out, /key source: secret/); assert.equal(st.minted, 0); assert.match(r.out, /::add-mask::secret-key-aaaa/); noLeak(r.out, 'secret-key-aaaa');

// 2. secret expired (401) -> mint fresh, cache it, retry succeeds
st.valid.delete('secret-key-aaaa');
r = await run({ OPENSEA_API_KEY: 'secret-key-aaaa' });
assert.equal(r.code, 0, r.out); assert.equal(st.minted, 1); assert.equal(cached().key, 'minted-key-1-bbbb');
assert.match(r.out, /::add-mask::minted-key-1-bbbb/); noLeak(r.out, 'secret-key-aaaa', 'minted-key-1-bbbb');

// 3. next run: cached renewed key is preferred over the (dead) secret
r = await run({ OPENSEA_API_KEY: 'secret-key-aaaa' });
assert.equal(r.code, 0, r.out); assert.match(r.out, /key source: cache/); assert.equal(st.minted, 1);

// 4. cached key near expiry -> proactive renewal
fs.writeFileSync(KEYFILE, JSON.stringify({ key: 'minted-key-1-bbbb', expiresAt: new Date(Date.now() + 3600e3).toISOString() }));
r = await run({ OPENSEA_API_KEY: 'secret-key-aaaa' });
assert.equal(r.code, 0, r.out); assert.equal(st.minted, 2); assert.equal(cached().key, 'minted-key-2-bbbb'); noLeak(r.out, 'minted-key-2-bbbb', 'minted-key-1-bbbb');

// 5. cached key far from expiry -> no renewal
r = await run({ OPENSEA_API_KEY: 'secret-key-aaaa' });
assert.equal(r.code, 0, r.out); assert.equal(st.minted, 2);

// 6. cached key revoked by server -> renew on 401
st.valid.delete('minted-key-2-bbbb');
r = await run({ OPENSEA_API_KEY: 'secret-key-aaaa' });
assert.equal(r.code, 0, r.out); assert.equal(st.minted, 3);

assert.equal(st.posts, 0, 'nothing posted to Discord');
console.log('KEYMGR TESTS OK'); srv.close();
