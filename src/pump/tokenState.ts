// État d'un token reconstruit à partir de ses trades, sans appel RPC supplémentaire.
//
// Idée clé : chaque TradeEvent donne les réserves APRÈS le trade. On en déduit les réserves AVANT.
// Si l'« avant » d'un trade n'est pas l'« après » du précédent, il manque un trade. Le contrôle est
// gratuit. Il ne voit pas l'absence simultanée d'un achat et d'une vente du même montant exact :
// la liste getSignaturesForAddress reste donc nécessaire (voir feed.ts).
import { MAYHEM_AGENT, ZERO, type CreateEvent, type TradeEvent } from "./events";

/** 1 milliard de tokens à 6 décimales. */
export const STANDARD_SUPPLY = BigInt(1_000_000_000_000_000);
/** Réserve virtuelle de tokens au lancement d'un token standard. */
export const INITIAL_VIRTUAL_TOKENS = BigInt(1_073_000_000_000_000);

export interface FeedTrade extends TradeEvent {
  /** Unique, et identique que le trade vienne des logs ou de la transaction complète. */
  key: string;
  signature: string;
  slot: number;
}

export interface Chain {
  /** Trades dans l'ordre réel, y compris à l'intérieur d'un même slot. */
  ordered: FeedTrade[];
  /** Nombre de ruptures certaines. Chacune prouve au moins un trade manquant de plus. */
  gaps: number;
  /** Slots entre lesquels chercher le trade manquant de chaque rupture, bornes comprises. */
  breaks: { from: number; to: number }[];
  complete: boolean;
}

export function reserveBefore(t: TradeEvent): bigint {
  return t.isBuy ? t.virtualTokenReserves + t.tokenAmount : t.virtualTokenReserves - t.tokenAmount;
}

export function chainTrades(trades: readonly FeedTrade[], initial = INITIAL_VIRTUAL_TOKENS): Chain {
  const bySlot = new Map<number, FeedTrade[]>();
  for (const t of trades) {
    const group = bySlot.get(t.slot);
    if (group) group.push(t);
    else bySlot.set(t.slot, [t]);
  }
  const ordered: FeedTrade[] = [];
  const breaks: Chain["breaks"] = [];
  let previous = 0;
  /** Réserve attendue au prochain trade. null : inconnue après une rupture. */
  let state: bigint | null = initial;
  for (const slot of [...bySlot.keys()].sort((a, b) => a - b)) {
    const group = bySlot.get(slot)!;
    const from = previous;
    previous = slot;
    const expected: FeedTrade[] | null = state === null ? null : fullTrail(group, state);
    if (expected) {
      ordered.push(...expected);
      state = expected[expected.length - 1]!.virtualTokenReserves;
      continue;
    }
    // Le slot ne suit pas le précédent. S'enchaîne-t-il au moins tout seul ?
    const start = naturalStart(group);
    const alone = fullTrail(group, start.reserve);
    if (state !== null || !alone) breaks.push({ from, to: slot });
    ordered.push(...(alone ?? group));
    state = alone && start.certain ? alone[alone.length - 1]!.virtualTokenReserves : null;
  }
  return { ordered, gaps: breaks.length, breaks, complete: breaks.length === 0 };
}

/** Seul point de départ possible du groupe. Incertain si le groupe revient à son point de départ. */
function naturalStart(group: readonly FeedTrade[]): { reserve: bigint; certain: boolean } {
  const balance = new Map<bigint, number>();
  for (const t of group) {
    const before = reserveBefore(t);
    balance.set(before, (balance.get(before) ?? 0) + 1);
    balance.set(t.virtualTokenReserves, (balance.get(t.virtualTokenReserves) ?? 0) - 1);
  }
  for (const [reserve, n] of balance) if (n > 0) return { reserve, certain: true };
  return { reserve: reserveBefore(group[0]!), certain: false };
}

/** Ordre qui utilise tous les trades du slot en les enchaînant (algorithme de Hierholzer). */
function fullTrail(group: readonly FeedTrade[], start: bigint): FeedTrade[] | null {
  const from = new Map<bigint, FeedTrade[]>();
  for (const t of group) {
    const before = reserveBefore(t);
    const list = from.get(before);
    if (list) list.push(t);
    else from.set(before, [t]);
  }
  const stack: { node: bigint; via: FeedTrade | null }[] = [{ node: start, via: null }];
  const trail: FeedTrade[] = [];
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    const next = from.get(top.node)?.pop();
    if (next) stack.push({ node: next.virtualTokenReserves, via: next });
    else {
      stack.pop();
      if (top.via) trail.push(top.via);
    }
  }
  trail.reverse();
  if (trail.length !== group.length) return null;
  let state = start;
  for (const t of trail) {
    if (reserveBefore(t) !== state) return null;
    state = t.virtualTokenReserves;
  }
  return trail;
}

export interface TokenSnapshot {
  complete: boolean;
  gaps: number;
  breaks: Chain["breaks"];
  trades: number;
  /** Acheteurs différents, sans le dev ni le robot Mayhem. */
  uniqueBuyers: number;
  /** Part de l'offre totale, en %. */
  devPct: number;
  top10Pct: number;
  bundlePct: number;
  /** Un wallet a vendu plus qu'il n'a acheté : il a reçu des tokens par transfert. */
  transfersSeen: boolean;
  /** Volume en SOL sur la fenêtre demandée. */
  buySol: number;
  sellSol: number;
  last: FeedTrade | null;
}

export function snapshot(
  create: CreateEvent,
  creationSlot: number,
  trades: readonly FeedTrade[],
  window: { fromTimestamp: number } = { fromTimestamp: 0 },
): TokenSnapshot {
  const chain = chainTrades(trades, create.virtualTokenReserves);
  const supply = create.tokenTotalSupply > ZERO ? create.tokenTotalSupply : STANDARD_SUPPLY;
  const dev = new Set([create.user, create.creator]);
  const balances = new Map<string, bigint>();
  const buyers = new Set<string>();
  let bundle = ZERO;
  let buy = ZERO;
  let sell = ZERO;
  let transfersSeen = false;
  // Un solde négatif = tokens reçus par transfert. On ne tranche qu'à la fin de chaque slot, car
  // l'ordre exact à l'intérieur d'un slot n'est pas toujours connu.
  let slot = -1;
  const touched = new Set<string>();
  const closeSlot = () => {
    for (const wallet of touched) {
      if (balances.get(wallet)! < ZERO) {
        transfersSeen = true;
        balances.set(wallet, ZERO);
      }
    }
    touched.clear();
  };
  for (const t of chain.ordered) {
    if (t.slot !== slot) closeSlot();
    slot = t.slot;
    if (t.user === MAYHEM_AGENT) continue;
    balances.set(t.user, (balances.get(t.user) ?? ZERO) + (t.isBuy ? t.tokenAmount : -t.tokenAmount));
    touched.add(t.user);
    if (t.isBuy && !dev.has(t.user)) {
      buyers.add(t.user);
      if (t.slot === creationSlot) bundle += t.tokenAmount;
    }
    if (t.timestamp >= window.fromTimestamp) {
      if (t.isBuy) buy += t.solAmount;
      else sell += t.solAmount;
    }
  }
  closeSlot();
  const holdings = [...balances.values()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  const top10 = holdings.slice(0, 10).reduce((sum, b) => sum + b, ZERO);
  let devTokens = ZERO;
  for (const wallet of dev) devTokens += balances.get(wallet) ?? ZERO;
  return {
    complete: chain.complete,
    gaps: chain.gaps,
    breaks: chain.breaks,
    trades: chain.ordered.length,
    uniqueBuyers: buyers.size,
    devPct: percent(devTokens, supply),
    top10Pct: percent(top10, supply),
    bundlePct: percent(bundle, supply),
    transfersSeen,
    buySol: Number(buy) / 1e9,
    sellSol: Number(sell) / 1e9,
    last: chain.ordered[chain.ordered.length - 1] ?? null,
  };
}

function percent(part: bigint, total: bigint): number {
  return Number((part * BigInt(1_000_000)) / total) / 10_000;
}
