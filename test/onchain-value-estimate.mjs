// Keyless ballpark of 24h "5+ NFTs in one tx" sweeps AND their total value, from Seaport OrderFulfilled logs.
// OrderFulfilled(bytes32 orderHash, address indexed offerer, address indexed zone, address recipient,
//   SpentItem[] offer, ReceivedItem[] consideration)
// ERC721/1155 item types: 2,3,4,5 ; payment item types: 0 (native), 1 (erc20)
const [rpc, hoursStr = '24', stepStr = '500', nativeUsdStr = '0', label = 'chain'] = process.argv.slice(2);
const SEAPORT = process.env.SEAPORT ? [process.env.SEAPORT] : ['0x0000000000000068F116a894984e2DB1123eB395', '0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC'];
const T0 = '0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31';
const call = async (m, p) => { for (let i = 0; i < 4; i++) { try { const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; } catch (e) { if (i === 3) throw e; await new Promise((r) => setTimeout(r, 1000 * 2 ** i)); } } };
const word = (h, i) => BigInt('0x' + h.slice(i * 64, i * 64 + 64));
function parse(data) {
  const h = data.slice(2);
  const orders = new Set(); let nfts = 0; let pay = 0n;
  // data words: 0 orderHash, 1 recipient, 2 offset(offer), 3 offset(consideration), then arrays
  const readArr = (offBytes) => { const base = offBytes / 32; const n = Number(word(h, base)); const items = [];
    for (let i = 0; i < n; i++) { const b = base + 1 + i * 4; items.push({ type: Number(word(h, b)), amount: word(h, b + 3) }); } return items; };
  const offers = readArr(Number(word(h, 2))); const cons = readArr(Number(word(h, 3)));
  for (const it of [...offers, ...cons]) if ([2, 3, 4, 5].includes(it.type)) nfts += Number(it.amount);
  for (const it of [...offers, ...cons]) if ([0, 1].includes(it.type)) pay += it.amount;
  return { nfts, pay };
}
const head = parseInt(await call('eth_blockNumber', []), 16);
const ts = async (b) => parseInt((await call('eth_getBlockByNumber', ['0x' + b.toString(16), false])).timestamp, 16);
const spb = ((await ts(head)) - (await ts(head - 1000))) / 1000;
const blocks = Math.round(Number(hoursStr) * 3600 / spb);
const txs = new Map(); let fills = 0;
for (let from = head - blocks; from <= head; from += Number(stepStr)) {
  const to = Math.min(from + Number(stepStr) - 1, head);
  const logs = await call('eth_getLogs', [{ fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), address: SEAPORT, topics: [T0] }]);
  for (const l of logs) {
    fills++;
    const recipient = '0x' + l.data.slice(2 + 64 + 24, 2 + 128);
    const k = l.transactionHash + recipient;
    const { nfts, pay } = parse(l.data);
    const g = txs.get(k) || { orders: new Set(), nfts: 0, pay: 0n };
    const oh = l.data.slice(2, 66); if (!g.orders.has(oh)) { g.orders.add(oh); g.nfts += nfts; g.pay += pay; }
    txs.set(k, g);
  }
}
const nativeUsd = Number(nativeUsdStr);
const groups = [...txs.values()];
const big = groups.filter((g) => g.nfts >= 5);
const usd = (g) => (Number(g.pay) / 1e18) * nativeUsd;
const out = { label, hours: Number(hoursStr), seaportFills: fills, sweeps5plus: big.length,
  sweeps5plus_over_10usd: nativeUsd ? big.filter((g) => usd(g) >= 10).length : null,
  sweeps10plus: groups.filter((g) => g.nfts >= 10).length,
  sweeps10plus_over_10usd: nativeUsd ? groups.filter((g) => g.nfts >= 10 && usd(g) >= 10).length : null,
  nativeUsdUsed: nativeUsd || null };
console.log(JSON.stringify(out));
