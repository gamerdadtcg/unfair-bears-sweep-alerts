import fs from 'node:fs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Read fresh on every send. Env var wins (GitHub secret), else a local file. Never logged.
export function readWebhook() {
  if (process.env.DISCORD_WEBHOOK_URL) return process.env.DISCORD_WEBHOOK_URL.trim();
  const f = process.env.SWEEP_WEBHOOK_FILE || '/workspace/unfair-bears/discord-sweeps-webhook.url';
  return fs.readFileSync(f, 'utf8').trim();
}

export async function postWebhook(payload) {
  const url = readWebhook();
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url + (url.includes('?') ? '&' : '?') + 'wait=true', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    if (res.ok) return true;
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      await sleep(((j.retry_after || 2) + 0.5) * 1000);
      continue;
    }
    throw new Error(`Discord webhook returned ${res.status}`); // never include the URL
  }
  throw new Error('Discord webhook rate limited');
}
