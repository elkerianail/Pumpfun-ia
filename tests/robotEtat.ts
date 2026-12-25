// Un état du robot tel que GitHub le publie, et les prix qui vont avec. Tout est inventé.
import type { RobotState } from "../src/core/robot";
import { seeded } from "../src/core/demoHistory";

const NAMES = ["Stake", "PAIR", "JUNE", "Honke", "GOAT", "<img src=x onerror=alert(1)>", "Ladder", "Elephantidae du Nord"];
export const AGENTS = [
  { id: "calme", nom: "Peu de vendeurs", texte: "Beaucoup d'acheteurs, très peu de vendeurs." },
  { id: "elan", nom: "Élan", texte: "Le token qui monte le plus vite." },
  { id: "repli", nom: "Repli", texte: "Une forte baisse, puis un prix qui repart." },
  { id: "foule", nom: "Foule", texte: "Le token qui attire le plus d'acheteurs." },
  { id: "hasard", nom: "Hasard", texte: "Un token au hasard." },
];

/** Prix inventé mais stable : même réserve, même heure, même prix. */
export const priceAt = (pool: string, s: number): number => {
  const k = Number(pool.slice(1));
  return 1e-6 * (1.5 + Math.sin(s / 2400 + k) * 0.5 + Math.sin(s / 700 + k * 3) * 0.1);
};

/** `trades` finis par agent, `gain` moyen en % de la mise, dernier passage il y a `quiet` secondes. */
export function fakeState(now: number, { trades = 12, gain = -5, quiet = 600, spread = 40 } = {}): RobotState {
  const random = seeded(7);
  const last = Math.floor(now / 1000) - quiet;
  const depuis = last - 2 * 86_400;
  const agents: RobotState["agents"] = {};
  AGENTS.forEach(({ id }, a) => {
    const list = Array.from({ length: trades }, (_, i) => {
      const pct = gain + (random() - 0.5) * 2 * spread;
      const k = (a * 7 + i) % 60;
      const t = last - 7 * 3600 - (trades - i) * 600;
      return { mint: `M${k}pump`, pool: `R${k}`, nom: NAMES[k % NAMES.length]!, t, fin: t + 5 * 3600, entree: priceAt(`R${k}`, t + 60), sortie: priceAt(`R${k}`, t + 5 * 3600), raison: pct > 0 ? "objectif" : "stop", mise: 0.05, gain: (0.05 * pct) / 100, haut: 1.2, suiveur: { t: t + 600, prix: 1e-6, raison: "stop", gain: -0.005 } };
    });
    const pcts = list.map((t) => (t.gain / t.mise) * 100);
    const solde = 1 + list.reduce((s, t) => s + t.gain, 0);
    agents[id] = {
      solde, valeur: solde, trades: list.slice(-80), ecartes: 0,
      // Au dernier passage, les deux premiers agents ont acheté le même token.
      positions: Array.from({ length: 4 }, (_, i) => {
        const k = i === 3 ? (a < 2 ? 90 : 91 + a) : 60 + a * 4 + i;
        const t = last - (3 - i) * 1800;
        return { mint: `M${k}pump`, pool: `R${k}`, nom: NAMES[k % NAMES.length]!, t, mise: solde * 0.05, prix: priceAt(`R${k}`, t), cours: priceAt(`R${k}`, last), coursLe: last };
      }),
      bilanSuiveur: { n: trades, gagnants: 0, somme: -10 * trades, carres: 100 * trades, meilleur: -10, pire: -10 },
      bilan: { n: trades, gagnants: pcts.filter((x) => x > 0).length, somme: pcts.reduce((x, y) => x + y, 0), carres: pcts.reduce((x, y) => x + y * y, 0), meilleur: trades ? Math.max(...pcts) : null, pire: trades ? Math.min(...pcts) : null },
    };
  });
  return {
    version: 2, depuis, maj: last + 60, agents, marche: { ...agents.hasard!.bilan, ecartes: 0 }, marcheSuiveur: agents.hasard!.bilanSuiveur!, releves: 40,
    courbe: Array.from({ length: 97 }, (_, i) => [depuis + i * 1800, ...AGENTS.map((_a, k) => 1 + Math.sin(i / 9 + k) * 0.05)]),
    passages: [{ t: last, s: 120, pages: 11, actifs: 20, jeu: 9 }],
    terrain: Array.from({ length: 9 }, (_, i) => ({ mint: `M${100 + i}pump`, pool: `R${100 + i}`, nom: NAMES[i % NAMES.length]!, ne: last - 3600 * (i + 1), prix: 1e-6, capi: 99_000 * (i + 1), var: [1, 5, 9, i % 2 ? -12 : 34, 5, 6], vol: 9000 - i * 500, acheteurs: 120, vendeurs: 40 })),
    regles: { sortie: { gainPct: 100, stopPct: 35, dureeMaxH: 6 }, suiveur: { gainPct: 50, suiveurPct: 20, dureeMaxH: 6 }, couts: { fraisPct: 1.25, prioriteSol: 0.0003, glissementPct: 1, glissementStopPct: 3 }, portefeuille: { depart: 1, misePct: 5, positionsMax: 10 }, agents: AGENTS },
  };
}
