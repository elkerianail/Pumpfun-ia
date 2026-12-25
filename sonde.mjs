// Essai ponctuel : comment se passent les effondrements, à la seconde près ? Échanges publics d'au moins 10 $.
import { readFileSync } from "node:fs";
import { gecko, usage } from "./sources.mjs";
const fin = Date.now() + 12 * 60_000;
for (const { pool, t, prec, haut } of JSON.parse(readFileSync("rugs.json"))) {
  const r = await gecko(`/pools/${pool}/trades?trade_volume_in_usd_greater_than=10`, fin);
  if (!r?.data) { console.log("RUG", JSON.stringify({ pool, vide: true })); continue; }
  const w = new Map();
  const L = r.data.map((x) => x.attributes).map((a) => {
    const s = Math.round(Date.parse(a.block_timestamp) / 1000) - t, vente = a.kind === "sell";
    const prix = vente ? a.to_token_amount / a.from_token_amount : a.from_token_amount / a.to_token_amount;
    if (!w.has(a.tx_from_address)) w.set(a.tx_from_address, w.size);
    return [s, a.block_number, vente ? -1 : 1, Number((prix / prec).toPrecision(3)), Math.round(a.volume_in_usd), w.get(a.tx_from_address)];
  }).sort((a, b) => a[1] - b[1]);
  const dans = L.filter((x) => x[0] >= -120 && x[0] <= 120);
  console.log("RUG", JSON.stringify({ pool, haut: Number((haut / prec).toFixed(2)), n: L.length, debut: L[0]?.[0], dans }));
}
console.log("usage", JSON.stringify(usage));
