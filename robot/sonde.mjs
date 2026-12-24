// Deuxième essai : combien de tokens pump.fun jeunes et actifs voit-on par passage, et à quel rythme ?
import { writeFileSync } from "node:fs";
import { bougies, gecko, prix, reserve, usage } from "./sources.mjs";
const debut = Date.now(), fin = debut + 8 * 60_000;
const vus = new Map(), pages = [];
for (const [nom, chemin, n] of [
  ["chaud 5 min", (p) => `/trending_pools?duration=5m&page=${p}`, 8],
  ["chaud 1 h", (p) => `/trending_pools?duration=1h&page=${p}`, 6],
  ["pumpswap", (p) => `/dexes/pumpswap/pools?sort=h24_tx_count_desc&page=${p}`, 5],
  ["pump-fun", (p) => `/dexes/pump-fun/pools?sort=h24_tx_count_desc&page=${p}`, 4],
]) {
  for (let p = 1; p <= n; p++) {
    const r = await gecko(chemin(p), fin);
    const list = (r?.data ?? []).map(reserve).filter(Boolean);
    const neufs = list.filter((x) => !vus.has(x.mint)).length;
    for (const x of list) vus.set(x.mint, { ...x, source: vus.get(x.mint)?.source ?? nom });
    pages.push({ nom, p, s: Math.round((Date.now() - debut) / 1000), n: r?.data?.length ?? null, pump: list.length, neufs });
  }
}
const list = [...vus.values()];
const ds = await prix(list.map((x) => x.mint));
const exemple = list.find((x) => x.dex === "pumpswap" && Date.now() / 1000 - x.ne < 86_400) ?? list[0];
const b = exemple ? await bougies(exemple.pool, Math.floor(Date.now() / 1000), 1000, fin + 60_000) : null;
writeFileSync(`${process.argv[2]}/sonde.json`, JSON.stringify({ usage, pages, t: Math.round(Date.now() / 1000), list: list.map((x) => ({ ...x, ds: ds.get(x.mint) ?? null })), exemple: { mint: exemple?.mint, n: b?.length, premiers: b?.slice(0, 3), derniers: b?.slice(-3) } }));
console.log(usage, pages.length);
