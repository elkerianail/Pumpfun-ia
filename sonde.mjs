// Essai ponctuel : quelles pages montrent les tokens tout juste diplômés ?
import { gecko, officielles, relire, reserve, usage } from "./sources.mjs";
const fin = Date.now() + 9 * 60_000, now = Date.now() / 1000;
const vus = new Map();
const pages = [];
const lire = async (nom, path) => {
  const r = await gecko(path, fin);
  const L = r?.data ?? [], x = L.map(reserve).filter(Boolean);
  const ages = L.map((p) => (now - Date.parse(p.attributes.pool_created_at) / 1000) / 60);
  const dex = {}; for (const p of L) dex[p.relationships.dex.data.id] = (dex[p.relationships.dex.data.id] ?? 0) + 1;
  const jeunes = x.filter((y) => y.dex === "pumpswap" && y.mint.endsWith("pump") && now - y.ne < 2 * 3600);
  let neufs = 0;
  for (const y of jeunes) if (!vus.has(y.mint)) (vus.set(y.mint, { ...y, page: nom }), neufs++);
  pages.push([nom, L.length, Math.min(...ages).toFixed(1), Math.max(...ages).toFixed(1), JSON.stringify(dex), `jeunes ${jeunes.length}`, `neufs ${neufs}`].join(" | "));
};
for (let p = 1; p <= 10; p++) await lire(`5m-${p}`, `/trending_pools?duration=5m&page=${p}`);
for (let p = 1; p <= 6; p++) await lire(`1h-${p}`, `/trending_pools?duration=1h&page=${p}`);
for (let p = 1; p <= 6; p++) await lire(`new-${p}`, `/new_pools?page=${p}`);
for (const s of ["h24_volume_usd_desc", "h24_tx_count_desc"]) for (let p = 1; p <= 3; p++) await lire(`${s.slice(0, 8)}-${p}`, `/dexes/pumpswap/pools?sort=${s}&page=${p}`);
console.log(pages.join("\n"));
const mints = [...vus.keys()], off = await officielles(mints, fin), frais = await relire([...off.values()].filter(Boolean), fin);
for (const y of frais.sort((a, b) => b.ne - a.ne)) {
  const t = y.tx[1] ?? [0, 0, 0, 0], u = y.tx[3] ?? [0, 0, 0, 0];
  console.log("JEUNE", vus.get(y.mint).page.padEnd(10), y.nom.padEnd(14), "âge", Math.round((now - y.ne) / 60), "min capi", Math.round(y.capi / y.sol), "vol15", Math.round(y.vol[1] ?? 0), "ach15", t[2], "v/a15", (t[3] / Math.max(1, t[2])).toFixed(2), "v/a1h", (u[3] / Math.max(1, u[2])).toFixed(2), "$/trade", ((y.vol[1] ?? 0) / Math.max(1, t[0] + t[1])).toFixed(1));
}
console.log("usage", JSON.stringify(usage));
