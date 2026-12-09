// Local fake OpenSea API + fake Discord webhook for offline tests. Never talks to the real services.
import http from 'node:http';
const now = Math.floor(Date.now() / 1000);
const nft = (coll, id, extra = {}) => ({ collection: coll, contract: '0x' + coll.padEnd(40, 'a').slice(0, 40), identifier: String(id), is_nsfw: false, display_image_url: `https://img.example/${coll}/${id}.png`, ...extra });
const sale = (tx, buyer, coll, id, price, chain = 'ethereum', i = 0, ts = now - 60) => ({
  event_type: 'sale', chain, transaction: tx, buyer, seller: '0xseller', quantity: 1, event_timestamp: ts, order_hash: `${tx}-${coll}-${id}`,
  nft: nft(coll, id), payment: { quantity: String(price), decimals: 18, symbol: 'ETH', token_address: '0x0' } });
const E = [];
for (let i = 0; i < 6; i++) E.push(sale('0xtxbig', '0xBuyerBig0000000000000000000000000000001', 'cool-bears', i, 2e16));          // 6 sweep, 0.12 ETH
for (let i = 0; i < 12; i++) E.push(sale('0xtxrh', '0xBuyerRH00000000000000000000000000000002', 'robin-apes', i, 1e15, 'robinhood')); // 12 on Robinhood
for (let i = 0; i < 4; i++) E.push(sale('0xtxsmall', '0xBuyerSm00000000000000000000000000000003', 'meh', i, 1e16));           // 4 (below)
for (let i = 0; i < 25; i++) E.push(sale('0xtxwhale', '0xWhale000000000000000000000000000000004', 'weird@everyone -- name \u2014 x', i, 5e17, 'base')); // 25 whale
for (let i = 0; i < 5; i++) E.push(sale('0xtxfree', '0xFree000000000000000000000000000000005', 'free-stuff', i, 0));          // zero value
// bundle: one order, 5 NFTs, price repeated on each event => must count once
for (let i = 0; i < 5; i++) E.push({ ...sale('0xtxbundle', '0xBundle00000000000000000000000000000006', 'bundle-coll', i, 1e18), order_hash: 'same-order' });
for (let i = 0; i < 300; i++) E.push(sale('0xnoise' + i, '0xN' + i, 'noise', i, 1e15));
export const EVENTS = E;
let flaky = true;
export function start(port = 0) {
  const received = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x'); const send = (c, b) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (u.pathname.startsWith('/hook')) { let b = ''; req.on('data', (d) => b += d); req.on('end', () => { received.push(JSON.parse(b)); send(200, {}); }); return; }
    if (req.headers['x-api-key'] !== 'test-key') return send(401, { errors: ['Missing an API Key'] });
    if (u.pathname.endsWith('/events')) {
      if (flaky) { flaky = false; res.writeHead(429, { 'retry-after': '1' }); return res.end('{}'); }
      const lim = Number(u.searchParams.get('limit') || 50), off = Number(u.searchParams.get('next') || 0);
      const after = Number(u.searchParams.get('after') || 0);
      const all = E.filter((e) => e.event_timestamp > after);
      const page = all.slice(off, off + lim);
      return send(200, { asset_events: page, next: off + lim < all.length ? String(off + lim) : null });
    }
    if (u.pathname.includes('/collections/')) { const s = decodeURIComponent(u.pathname.split('/').pop()); return send(200, { name: s === 'cool-bears' ? 'Cool Bears' : s, opensea_url: `https://opensea.io/collection/${s}`, image_url: 'https://img.example/c.png' }); }
    if (u.pathname.includes('/accounts/')) return send(200, { username: 'degenlord' });
    if (u.pathname.endsWith('/chains')) return send(200, { chains: [{ chain: 'ethereum', name: 'Ethereum', symbol: 'ETH', block_explorer_url: 'https://etherscan.io' }, { chain: 'robinhood', name: 'Robinhood Chain', symbol: 'ETH', block_explorer_url: 'https://robin.etherscan.io' }, { chain: 'base', name: 'Base', symbol: 'ETH', block_explorer_url: 'https://basescan.org' }] });
    send(404, {});
  });
  return new Promise((r) => srv.listen(port, '127.0.0.1', () => r({ srv, received, port: srv.address().port })));
}
