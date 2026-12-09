// Rough, keyless estimate of 24h sweep counts from Seaport OrderFulfilled logs (OpenSea's contract) on one EVM chain.
// Counts txs where one recipient received 5+ distinct fulfilled orders. Only a ballpark; the real bot uses OpenSea events.
const [rpc, hoursStr = '24', step = '500'] = process.argv.slice(2);
const SEAPORT = ['0x0000000000000068F116a894984e2DB1123eB395', '0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC'];
const T0 = '0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31'; // OrderFulfilled
const call = async (m, p) => { const r = await fetch(rpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }) }); const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result; };
const head = parseInt(await call('eth_blockNumber', []), 16);
const b0 = parseInt(await call('eth_getBlockByNumber', ['0x' + head.toString(16), false]).then((b) => b.timestamp), 16);
const bPrev = parseInt(await call('eth_getBlockByNumber', ['0x' + (head - 1000).toString(16), false]).then((b) => b.timestamp), 16);
const secPerBlock = (b0 - bPrev) / 1000; const blocks = Math.round(Number(hoursStr) * 3600 / secPerBlock);
const txs = new Map(); let events = 0;
for (let from = head - blocks; from <= head; from += Number(step)) {
  const to = Math.min(from + Number(step) - 1, head);
  const logs = await call('eth_getLogs', [{ fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16), address: SEAPORT, topics: [T0] }]);
  for (const l of logs) { events++; const rec = l.data.slice(66, 130); const k = l.transactionHash + rec; if (!txs.has(k)) txs.set(k, new Set()); txs.get(k).add(l.data.slice(0, 66)); }
}
const c = (n) => [...txs.values()].filter((s) => s.size >= n).length;
console.log(JSON.stringify({ rpc: new URL(rpc).host, hours: Number(hoursStr), blocks, seaportFills: events, sweeps3plus: c(3), sweeps5plus: c(5), sweeps10plus: c(10), sweeps20plus: c(20) }));
