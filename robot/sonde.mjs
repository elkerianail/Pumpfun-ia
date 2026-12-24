// Premier essai : quelles sources publiques répondent depuis GitHub, à quel rythme, et avec quoi dedans ?
import { writeFileSync } from "node:fs";
const out = [];
const GT = "https://api.geckoterminal.com/api/v2";
const DS = "https://api.dexscreener.com";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, keep = 1) {
  const at = Date.now();
  try {
    const r = await fetch(url, { headers: { accept: "application/json", "user-agent": "Pumpfun-ia (simulation, github.com/elkerianail/Pumpfun-ia)" }, signal: AbortSignal.timeout(20_000) });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    const list = Array.isArray(body) ? body : Array.isArray(body?.data) ? body.data : null;
    out.push({ url, status: r.status, ms: Date.now() - at, limites: Object.fromEntries([...r.headers].filter(([k]) => /ratelimit|retry/i.test(k))), taille: text.length, n: list?.length ?? null, exemple: list ? list.slice(0, keep) : (body ?? text.slice(0, 300)) });
    return { status: r.status, body, list };
  } catch (e) {
    out.push({ url, erreur: String(e?.cause ?? e) });
    return { status: 0 };
  } finally {
    writeFileSync(`${process.argv[2]}/sonde.json`, JSON.stringify(out, null, 1));
    await sleep(2100);
  }
}
const t5 = await get(`${GT}/networks/solana/trending_pools?duration=5m&page=1`, 2);
const t1 = await get(`${GT}/networks/solana/trending_pools?duration=1h&page=1`);
await get(`${GT}/networks/solana/dexes?page=1`, 60);
const pf = await get(`${GT}/networks/solana/dexes/pump-fun/pools?sort=h24_volume_usd_desc&page=1`, 2);
const ps = await get(`${GT}/networks/solana/dexes/pumpswap/pools?sort=h24_tx_count_desc&page=1`, 2);
await get(`${GT}/networks/solana/new_pools?page=1`);
const all = [t5, t1, pf, ps].flatMap((x) => x.list ?? []);
const pump = all.find((p) => p.id && /pump$/.test(p.relationships?.base_token?.data?.id ?? ""));
if (pump) {
  const pool = pump.attributes.address, mint = pump.relationships.base_token.data.id.replace("solana_", "");
  await get(`${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=30&currency=token`);
  await get(`${GT}/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=1000&currency=usd`);
  await get(`${GT}/networks/solana/tokens/${mint}/pools?page=1`, 3);
  await get(`${DS}/tokens/v1/solana/${mint}`, 2);
}
await get(`${DS}/token-profiles/latest/v1`);
await get(`${DS}/token-boosts/latest/v1`);
// Rythme : combien de demandes de suite avant un refus ?
const codes = [];
for (let page = 2; page <= 10; page++) codes.push((await get(`${GT}/networks/solana/trending_pools?duration=5m&page=${page}`, 0)).status);
for (let page = 2; page <= 6; page++) codes.push((await get(`${GT}/networks/solana/dexes/pump-fun/pools?sort=h24_volume_usd_desc&page=${page}`, 0)).status);
console.log(codes.join(" "));
// Ce qu'on voit d'utile : tokens en « pump », âge et activité.
const seen = new Map();
for (const p of all) seen.set(p.id, p);
console.log(JSON.stringify([...seen.values()].map((p) => ({ nom: p.attributes.name, dex: p.relationships?.dex?.data?.id, age: Math.round((Date.now() - Date.parse(p.attributes.pool_created_at)) / 60000), fdv: p.attributes.fdv_usd })), null, 0));
