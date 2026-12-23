// Réglages. Les Jeux A et B sont ceux de la note Mission. Argent fictif uniquement.

export interface Entry {
  minScore: number;
  minPressure: number;
  minBuys20: number;
  maxCurvePct: number;
  /** Fenêtre d'achat, en secondes depuis la création. */
  fromS: number;
  untilS: number;
}

export interface Exit {
  /** Vente totale si le prix perd autant par rapport à l'achat. */
  stopPct: number;
  /** Stop qui suit le plus haut, dès que la position est positive. 0 = sans. */
  reflexPct: number;
  /** Vente partielle à ce gain. 0 = sans. */
  partialAtPct: number;
  partialShare: number;
  /** Durée maximale. 0 = sans. */
  maxHoldS: number;
}

export interface Costs {
  /** Frais pump.fun, à l'achat et à la vente. */
  feePct: number;
  /** Payés à chaque transaction, même ratée. */
  prioritySol: number;
  /** Temps entre la décision et l'exécution. */
  delayMs: number;
  /** La transaction échoue si le prix bouge davantage pendant ce temps. */
  slippagePct: number;
  /** Échecs au hasard, en plus. */
  failPct: number;
  /** Dépôt du compte de tokens, bloqué puis rendu à la clôture. */
  depositSol: number;
}

export interface Rules {
  id: string;
  label: string;
  stakePct: number;
  maxPositions: number;
  dailyStopPct: number;
  entry: Entry;
  exit: Exit;
  costs: Costs;
}

export const ENTRY: Entry = { minScore: 64, minPressure: 0.55, minBuys20: 3, maxCurvePct: 62, fromS: 12, untilS: 50 };
export const COSTS: Costs = { feePct: 1.25, prioritySol: 0.001, delayMs: 1500, slippagePct: 10, failPct: 10, depositSol: 0.002039 };
const COMMON = { stakePct: 5, maxPositions: 3, dailyStopPct: 5, entry: ENTRY, costs: COSTS };

export const RULES_B: Rules = {
  id: "B", label: "Jeu B", ...COMMON,
  exit: { stopPct: 20, reflexPct: 0, partialAtPct: 50, partialShare: 0.5, maxHoldS: 300 },
};
export const RULES_A: Rules = {
  id: "A", label: "Jeu A", ...COMMON,
  exit: { stopPct: 10, reflexPct: 2, partialAtPct: 0, partialShare: 0, maxHoldS: 0 },
};

/** Empreinte courte d'un réglage : deux mesures ne se comparent que si elle est identique. */
export function fingerprint(r: Rules): string {
  const { entry: e, exit: x, costs: c } = r;
  return [
    r.id, `mise${r.stakePct}`, `max${r.maxPositions}`, `jour${r.dailyStopPct}`,
    `score${e.minScore}`, `press${e.minPressure}`, `achats${e.minBuys20}`, `courbe${e.maxCurvePct}`, `${e.fromS}-${e.untilS}s`,
    `stop${x.stopPct}`, `reflexe${x.reflexPct}`, `moitie${x.partialAtPct}x${x.partialShare}`, `duree${x.maxHoldS}`,
    `frais${c.feePct}`, `prio${c.prioritySol}`, `delai${c.delayMs}`, `gliss${c.slippagePct}`, `echec${c.failPct}`,
  ].join("|");
}
