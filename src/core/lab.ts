// Labo : rejoue les tokens enregistrés avec d'autres règles, par le même code que le direct.
import { Trader, type Trade, type TraderState } from "./trader";
import type { Rules } from "./rules";
import { signalAt, type Signal, type Tick } from "./signal";
import { statsOf, type Stats } from "./stats";

/** Aucun réglage ne peut acheter plus tard : au-delà, les scores ne servent à rien. */
export const MAX_ENTRY_MS = 120_000;

export interface Recording {
  mint: string;
  symbol: string;
  name: string;
  createdAt: number;
  ticks: Tick[];
  /** Le token a passé tous les filtres de sécurité. */
  allowed: boolean;
  /** Sinon, le filtre qui l'a refusé : il est enregistré pour juger ce filtre, jamais acheté. */
  study?: string;
  /** Site qui héberge la fiche du token : il trahit souvent l'outil qui l'a créé. */
  host?: string;
  /** Transactions sans trade entendues dans le même bloc, puis aux blocs 1 à 2, 3 à 10, et ensuite. */
  robots?: number[];
}

export interface Replay {
  trades: Trade[];
  all: Stats;
  /** 70 % les plus anciens : pour chercher. */
  search: Stats;
  /** 30 % les plus récents : pour vérifier, sans y toucher pendant la recherche. */
  check: Stats;
  tokens: number;
  state: TraderState;
}

/** Scores déjà calculés : ils ne dépendent pas des règles, seulement du passé de chaque token. */
const scores = new WeakMap<Recording, Map<number, Signal>>();

function scoresOf(r: Recording): Map<number, Signal> {
  let known = scores.get(r);
  if (!known) {
    known = new Map();
    for (let i = 0; i < r.ticks.length; i++) {
      const k = r.ticks[i]!;
      // Seuls les trades déjà passés sont visibles : le labo ne connaît pas la suite.
      if (k.t <= MAX_ENTRY_MS && k.who !== -1) known.set(i, signalAt(r.ticks.slice(0, i + 1), k.t));
    }
    scores.set(r, known);
  }
  return known;
}

export function replay(recordings: readonly Recording[], rules: Rules, capital: number): Replay {
  const list = recordings.filter((r) => r.allowed && r.ticks.length > 0).sort((a, b) => a.createdAt - b.createdAt);
  const trader = new Trader(rules, capital, {}, (now) => new Date(now).toISOString().slice(0, 10));
  const { entry } = rules;
  const events: { at: number; r: Recording; i: number; buy: boolean }[] = [];
  for (const r of list) {
    let ready = false;
    const known = scoresOf(r);
    r.ticks.forEach((k, i) => {
      const s = known.get(i);
      const buy = s !== undefined && k.t >= entry.fromS * 1000 && k.t <= entry.untilS * 1000 && wants(s, rules);
      ready ||= buy; // avant le premier signal, ce token ne peut rien changer
      if (ready) events.push({ at: r.createdAt + k.t, r, i, buy });
    });
  }
  events.sort((a, b) => a.at - b.at || a.i - b.i);
  const bought = new Set<string>();
  for (const { at, r, i, buy } of events) {
    const k = r.ticks[i]!;
    trader.onPrice(r.mint, k, at);
    if (buy && !bought.has(r.mint) && trader.buy(r, k, at)) bought.add(r.mint);
  }
  const end = events.length > 0 ? events[events.length - 1]!.at : 0;
  // Après le dernier trade connu, le prix ne bouge plus : les positions vont jusqu'à leur durée maximale.
  const last = end + rules.exit.maxHoldS * 1000;
  trader.tick(last);
  for (const p of [...trader.state.positions]) trader.sell(p.mint, "temps écoulé", last);
  // Les ventes ratées sont retentées : on laisse le temps de tout clôturer.
  trader.tick(last + 120_000);
  const cut = list.length > 0 ? list[Math.min(list.length - 1, Math.floor(list.length * 0.7))]!.createdAt : 0;
  const { trades, misses } = trader.state;
  const early = (x: { at?: number; openedAt?: number }) => (x.openedAt ?? x.at!) < cut;
  return {
    trades, all: statsOf(trades, capital, misses), tokens: list.length, state: trader.state,
    search: statsOf(trades.filter(early), capital, misses.filter(early)),
    check: statsOf(trades.filter((t) => !early(t)), capital, misses.filter((m) => !early(m))),
  };
}

export function wants(s: Signal, rules: Rules): boolean {
  const e = rules.entry;
  return s.score >= e.minScore && s.pressure >= e.minPressure && s.buys20 >= e.minBuys20 && s.curvePct <= e.maxCurvePct;
}
