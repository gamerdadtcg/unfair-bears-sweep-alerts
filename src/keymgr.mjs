// OpenSea API key manager with auto renewal. The key is NEVER printed; in GitHub Actions it is masked with ::add-mask::.
// Sources, in priority order: cached renewed key (state/opensea-key.json) > repo secret (OPENSEA_API_KEY).
import fs from 'node:fs';
import path from 'node:path';

const BASE = () => process.env.OPENSEA_API_BASE || 'https://api.opensea.io/api/v2';
export const RENEW_BEFORE_MS = Number(process.env.OPENSEA_RENEW_BEFORE_HOURS || 24) * 3600 * 1000;
const inActions = () => process.env.GITHUB_ACTIONS === 'true';
export const mask = (v) => { if (inActions() && v) console.log(`::add-mask::${v}`); };
const log = (...a) => console.log(...a);

export function keyFilePath() {
  if (process.env.OPENSEA_KEY_FILE) return process.env.OPENSEA_KEY_FILE;
  const state = process.env.SWEEP_STATE || path.resolve('state/state.json');
  return path.join(path.dirname(state), 'opensea-key.json');
}
function readCached() {
  try { const j = JSON.parse(fs.readFileSync(keyFilePath(), 'utf8')); return j && j.key ? j : null; } catch { return null; }
}
function writeCached(rec) {
  const f = keyFilePath(); fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(rec), { mode: 0o600 });
}
export const isNearExpiry = (expiresAt, now = Date.now()) => {
  if (!expiresAt) return false; // unknown expiry: rely on 401/403
  const t = Date.parse(expiresAt); return Number.isFinite(t) && t - now < RENEW_BEFORE_MS;
};

/** Mint a fresh free key. Returns { key, expiresAt } or throws (never includes response bodies that could carry secrets). */
export async function mintKey() {
  const r = await fetch(BASE() + '/auth/keys', { method: 'POST', headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`OpenSea key mint failed with status ${r.status}`);
  const d = await r.json();
  const key = d.api_key || d.key;
  if (!key) throw new Error('OpenSea key mint returned no key');
  mask(key);
  return { key, expiresAt: d.expires_at || d.expiresAt || null };
}

const status = { source: null, renewed: false, renewals: 0 };
export const keyStatus = () => ({ ...status });

/** Pick the key to use: cached renewed key if present, else the secret. Renews if near expiry. */
export async function initKey() {
  const cached = readCached();
  const secret = process.env.OPENSEA_API_KEY || '';
  let rec = cached ? { ...cached, source: 'cache' } : (secret ? { key: secret, expiresAt: process.env.OPENSEA_API_KEY_EXPIRES_AT || null, source: 'secret' } : null);
  if (rec) mask(rec.key);
  if (!rec || isNearExpiry(rec.expiresAt)) {
    try {
      const fresh = await mintKey();
      writeCached({ ...fresh, mintedAt: new Date().toISOString() });
      rec = { ...fresh, source: 'minted' }; status.renewed = true; status.renewals++;
      log(`OpenSea key ${rec.key ? 'renewed' : ''} (minted a fresh free key${fresh.expiresAt ? ', expires ' + fresh.expiresAt : ''})`);
    } catch (e) {
      if (!rec) throw e;
      log(`OpenSea key renewal skipped: ${e.message}`);
    }
  }
  if (!rec) throw new Error('No OpenSea API key available');
  process.env.OPENSEA_API_KEY = rec.key;
  status.source = rec.source;
  return rec;
}

/** Called when the API answers 401/403: mint a new key once. Returns true if a new key is active. */
export async function renewAfterAuthFailure() {
  if (status.renewals >= 2) return false;
  try {
    const fresh = await mintKey();
    writeCached({ ...fresh, mintedAt: new Date().toISOString() });
    process.env.OPENSEA_API_KEY = fresh.key;
    status.renewed = true; status.renewals++; status.source = 'minted';
    log('OpenSea key rejected (401/403), minted a fresh free key');
    return true;
  } catch (e) { log(`OpenSea key renewal failed: ${e.message}`); return false; }
}
