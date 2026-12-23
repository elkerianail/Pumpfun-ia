// Résultats, calculés seulement sur les trades fiables, frais des achats ratés compris.
import type { Miss, Trade } from "./trader";

export interface Stats {
  count: number;
  /** Trades écartés : prix absent trop longtemps ou app fermée. */
  dropped: number;
  droppedPnl: number;
  wins: number;
  /** Trades fiables et achats ratés, tous frais déduits. */
  pnl: number;
  /** Résultat total divisé par le nombre de trades. */
  mean: number;
  /** Marge d'erreur à 95 % sur la moyenne par trade. null avec moins de 10 trades. */
  margin: number | null;
  withoutBest5: number;
  fees: number;
  misses: number;
  missedCost: number;
  /** Gains divisés par pertes. */
  factor: number | null;
  /** Plus forte baisse depuis un sommet, en SOL. */
  drawdown: number;
  curve: { at: number; value: number }[];
  reasons: { reason: string; count: number; pnl: number }[];
}

export function statsOf(all: readonly Trade[], start = 0, misses: readonly Miss[] = []): Stats {
  const trades = all.filter((t) => t.clean).sort((a, b) => a.closedAt - b.closedAt);
  const count = trades.length;
  const pnls = trades.map((t) => t.pnl);
  const missedCost = sum(misses.map((m) => m.cost));
  const pnl = sum(pnls) - missedCost;
  const mean = count > 0 ? pnl / count : 0;
  const center = count > 0 ? sum(pnls) / count : 0;
  const sd = count > 1 ? Math.sqrt(sum(pnls.map((x) => (x - center) ** 2)) / (count - 1)) : 0;
  const best5 = sum([...pnls].sort((a, b) => b - a).slice(0, 5).filter((x) => x > 0));
  const gains = sum(pnls.filter((x) => x > 0));
  const losses = missedCost - sum(pnls.filter((x) => x < 0));
  let value = start;
  let top = start;
  let drawdown = 0;
  const steps = [...trades.map((t) => ({ at: t.closedAt, change: t.pnl })), ...misses.map((m) => ({ at: m.at, change: -m.cost }))];
  const curve = steps.sort((a, b) => a.at - b.at).map(({ at, change }) => {
    value += change;
    top = Math.max(top, value);
    drawdown = Math.max(drawdown, top - value);
    return { at, value };
  });
  const reasons = new Map<string, { reason: string; count: number; pnl: number }>();
  for (const t of trades) {
    const r = reasons.get(t.reason) ?? { reason: t.reason, count: 0, pnl: 0 };
    r.count++;
    r.pnl += t.pnl;
    reasons.set(t.reason, r);
  }
  return {
    count, dropped: all.length - count, droppedPnl: sum(all.filter((t) => !t.clean).map((t) => t.pnl)), wins: pnls.filter((x) => x > 0).length, pnl, mean,
    margin: count >= 10 ? (1.96 * sd) / Math.sqrt(count) : null,
    withoutBest5: pnl - best5, fees: sum(trades.map((t) => t.fees)) + missedCost, misses: misses.length, missedCost,
    factor: losses > 0 ? gains / losses : null, drawdown, curve,
    reasons: [...reasons.values()].sort((a, b) => b.count - a.count),
  };
}

export interface Judgement {
  state: "trop tôt" | "perdant" | "pas prouvé" | "prometteur";
  text: string;
}

/** Règles de la feuille de route : 200 trades pour abandonner, 500 pour commencer à y croire. */
export function judge(s: Stats): Judgement {
  if (s.count < 200) return { state: "trop tôt", text: `${s.count} trades sur les 200 nécessaires pour un premier avis.` };
  const margin = s.margin ?? Infinity;
  if (s.mean + margin < 0) return { state: "perdant", text: "Même avec la marge d'erreur, chaque trade perd en moyenne. Ces règles sont à abandonner." };
  if (s.count >= 500 && s.mean - margin > 0 && s.withoutBest5 > 0) {
    return { state: "prometteur", text: "Gagnant sur plus de 500 trades, même sans les 5 meilleurs. C'est encore de l'argent fictif : le réel fera sans doute moins bien." };
  }
  return { state: "pas prouvé", text: "La marge d'erreur est encore plus grande que le gain : ce résultat peut venir du hasard." };
}

const sum = (list: readonly number[]): number => list.reduce((a, b) => a + b, 0);
