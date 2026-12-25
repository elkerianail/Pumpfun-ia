// Correction du 25 décembre 2026. Jusqu'à la version 3, un stop était compté pile à −35 %. Ici, chaque trade fini est recalculé avec sa
// vraie courbe et la règle de la version 4 : le stop est vendu au plus bas prix de sa minute. Ne sert qu'une fois.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { bilanVide, compter, resultat, suivre, VERSION } from "./regles.mjs";

/** Toutes les courbes déjà relevées. `fin` : heure jusqu'à laquelle la courbe est connue, même si plus rien ne s'échangeait. */
export function courbesRelevees(dossier, dureeH) {
  const racine = join(dossier, "courbes");
  if (!existsSync(racine)) return [];
  return readdirSync(racine).sort().flatMap((jour) => readdirSync(join(racine, jour)).sort().flatMap((f) =>
    JSON.parse(gunzipSync(readFileSync(join(racine, jour, f)))).map((c) => ({
      t: c.t, pool: c.pool, fin: c.t + dureeH * 3600 + 300, b: c.bougies.b.map(([m, ...x]) => [c.bougies.t0 + Math.round(m * 60), ...x]),
    }))));
}

/** `bougies(pool, avant)` va chercher les courbes manquantes. Un trade dont la courbe reste introuvable est écarté, et c'est dit. */
export async function corriger(etat, relevees, bougies) {
  const { portefeuille, sortie: regle, agents } = etat.regles;
  const demandees = new Map();
  const courbeDe = async (t) => {
    const c = relevees.find((x) => x.pool === t.pool && x.b[0]?.[0] <= t.t + 60 && x.fin >= t.fin + 60);
    if (c) return c;
    const cle = `${t.pool}-${t.fin}`;
    if (!demandees.has(cle)) demandees.set(cle, await bougies(t.pool, t.fin + 120));
    return demandees.get(cle) && { b: demandees.get(cle), fin: t.fin + 120 };
  };
  for (const [i, { id }] of agents.entries()) {
    const a = etat.agents[id];
    const avant = a.trades;
    Object.assign(a, { trades: [], bilan: bilanVide(), solde: portefeuille.depart });
    for (const t of avant) {
      const c = await courbeDe(t);
      const s = c && suivre(c.b, t.t, c.fin);
      const gain = s?.sortie ? resultat(t.mise, s.entree, s.sortie.prix, s.sortie.raison) : 0;
      // La valeur passée du portefeuille change à partir de la vente corrigée.
      etat.courbe = etat.courbe.map((p) => (p[0] < t.fin ? p : p.map((v, k) => (k === i + 1 ? Number((v + gain - t.gain).toFixed(5)) : v))));
      if (!s?.sortie) {
        a.ecartes++;
        continue;
      }
      a.solde += gain;
      compter(a.bilan, (gain / t.mise) * 100);
      a.trades.push({ ...t, fin: s.sortie.t, entree: s.entree, sortie: s.sortie.prix, raison: s.sortie.raison, gain, haut: s.plusHaut / s.entree });
    }
  }
  const mise = portefeuille.depart * (portefeuille.misePct / 100);
  etat.marche = { ...bilanVide(), ecartes: etat.marche.ecartes };
  for (const c of relevees) {
    const s = suivre(c.b, c.t, c.fin, regle);
    if (s?.sortie) compter(etat.marche, (resultat(mise, s.entree, s.sortie.prix, s.sortie.raison) / mise) * 100);
  }
  return Object.assign(etat, { version: VERSION, corrige: demandees.size });
}
