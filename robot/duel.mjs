// Le stop suiveur est arrivé après la première nuit. Ici, chaque trade déjà fini est rejoué avec lui, sur sa vraie courbe. Ne sert qu'une fois.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { bilanVide, compter, duel } from "./regles.mjs";

/** Toutes les courbes déjà relevées. `fin` : heure jusqu'à laquelle la courbe est connue, même si plus rien ne s'échangeait. */
export function courbesRelevees(dossier, dureeH) {
  const racine = join(dossier, "courbes");
  if (!existsSync(racine)) return [];
  return readdirSync(racine).sort().flatMap((jour) => readdirSync(join(racine, jour)).sort().flatMap((f) =>
    JSON.parse(gunzipSync(readFileSync(join(racine, jour, f)))).map((c) => ({
      t: c.t, pool: c.pool, fin: c.t + dureeH * 3600 + 300, b: c.bougies.b.map(([m, ...x]) => [c.bougies.t0 + Math.round(m * 60), ...x]),
    }))));
}

/** `bougies(pool, avant)` va chercher les courbes manquantes. */
export async function comparer(etat, relevees, bougies) {
  const demandees = new Map();
  for (const { id } of etat.regles.agents) {
    const a = etat.agents[id];
    a.bilanSuiveur = bilanVide();
    for (const t of a.trades) {
      let c = relevees.find((x) => x.pool === t.pool && x.b[0]?.[0] <= t.t + 60 && x.fin >= t.fin + 60);
      const cle = `${t.pool}-${t.fin}`;
      if (!c) {
        if (!demandees.has(cle)) demandees.set(cle, await bougies(t.pool, t.fin + 120));
        c = demandees.get(cle) && { b: demandees.get(cle), fin: t.fin + 120 };
      }
      t.suiveur = c ? duel(c.b, t.t, c.fin, t.mise) : null;
      if (t.suiveur) compter(a.bilanSuiveur, (t.suiveur.gain / t.mise) * 100);
    }
  }
  const mise = etat.regles.portefeuille.depart * (etat.regles.portefeuille.misePct / 100);
  etat.marcheSuiveur = bilanVide();
  for (const c of relevees) {
    const v = duel(c.b, c.t, c.fin, mise);
    if (v) compter(etat.marcheSuiveur, (v.gain / mise) * 100);
  }
  return demandees.size;
}
