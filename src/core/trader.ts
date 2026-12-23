// Portefeuille fictif. Aucune horloge ni hasard caché : l'heure est toujours donnée, et les échecs
// « au hasard » dépendent du token. Le direct et le labo utilisent donc exactement le même code.
import { hash01, price, solFor, tokensFor, type Reserves } from "./math";
import type { Rules } from "./rules";

export type ExitReason = "stop" | "stop réflexe" | "temps écoulé" | "courbe terminée" | "vente manuelle" | "interruption";

interface Order {
  kind: "achat" | "moitié" | "vente";
  reason: ExitReason | "";
  /** Prix vu au moment de décider. */
  quote: number;
  due: number;
}

export interface Position {
  mint: string;
  symbol: string;
  name: string;
  /** null tant que l'achat n'est pas exécuté. */
  openedAt: number | null;
  stake: number;
  tokens: number;
  entryPrice: number;
  peakPrice: number;
  halfDone: boolean;
  /** SOL déjà récupérés par la vente partielle, nets de frais. */
  received: number;
  /** Frais pump.fun et frais de transaction, échecs compris. */
  fees: number;
  priority: number;
  failures: number;
  reserves: Reserves;
  order: Order | null;
  tries: number;
  /** Temps passé sans prix fiable. */
  blindMs: number;
  marks: { at: number; price: number; kind: "achat" | "moitié" | "vente" }[];
}

export interface Trade {
  mint: string;
  symbol: string;
  name: string;
  openedAt: number;
  closedAt: number;
  stake: number;
  entryPrice: number;
  exitPrice: number;
  peakPrice: number;
  pnl: number;
  pnlPct: number;
  fees: number;
  failures: number;
  half: boolean;
  reason: ExitReason;
  /** false : prix absent trop longtemps, le trade ne compte pas dans les résultats. */
  clean: boolean;
  marks: Position["marks"];
}

export interface TraderState {
  start: number;
  cash: number;
  positions: Position[];
  trades: Trade[];
  day: string;
  dayStart: number;
  halted: boolean;
  misses: Miss[];
}

/** Achat raté : aucun token, mais les frais de transaction sont perdus. */
export interface Miss {
  at: number;
  cost: number;
}

export interface TraderHooks {
  onOpen?: (p: Position) => void;
  onFail?: (p: Position, why: string) => void;
  onClose?: (t: Trade) => void;
}

const MAX_BLIND_MS = 20_000;

export class Trader {
  readonly state: TraderState;

  constructor(
    public rules: Rules,
    capital: number,
    private readonly hooks: TraderHooks = {},
    private readonly dayOf: (now: number) => string = localDay,
    saved?: TraderState,
  ) {
    this.state = saved ?? {
      start: capital, cash: capital, positions: [], trades: [], day: "", dayStart: capital, halted: false, misses: [],
    };
  }

  /** null : achat possible. Sinon, la raison. */
  blocked(now: number): string | null {
    this.newDay(now);
    const s = this.state;
    if (s.halted) return `arrêt à −${this.rules.dailyStopPct}\u00a0% sur la journée`;
    if (s.positions.length >= this.rules.maxPositions) return `${this.rules.maxPositions} positions déjà ouvertes`;
    if (this.stake() + 2 * this.rules.costs.prioritySol + this.rules.costs.depositSol > s.cash) return "plus assez de SOL fictifs";
    return null;
  }

  stake(): number {
    return (this.equity() * this.rules.stakePct) / 100;
  }

  buy(token: { mint: string; symbol: string; name: string }, reserves: Reserves, now: number): boolean {
    if (this.blocked(now) || this.find(token.mint)) return false;
    const quote = price(reserves);
    const stake = this.stake();
    this.state.positions.push({
      mint: token.mint, symbol: token.symbol, name: token.name,
      openedAt: null, stake, tokens: 0, entryPrice: 0, peakPrice: 0, halfDone: false, received: 0, fees: 0, priority: 0, failures: 0,
      reserves: { ...reserves }, tries: 0, blindMs: 0, marks: [],
      order: { kind: "achat", reason: "", quote, due: now + this.rules.costs.delayMs },
    });
    return true;
  }

  sell(mint: string, reason: ExitReason, now: number): void {
    const p = this.find(mint);
    if (p && p.openedAt !== null && p.order?.kind !== "vente") this.order(p, "vente", reason, now);
  }

  /** Nouveau prix. Les ordres arrivés à échéance avant lui passent d'abord, à l'ancien prix. */
  onPrice(mint: string, reserves: Reserves, now: number): void {
    this.tick(now);
    const p = this.find(mint);
    if (!p) return;
    p.reserves = { ...reserves };
    this.watch(p, now);
    this.checkDay();
  }

  /** À appeler régulièrement : exécute les ordres dus et les ventes à durée maximale. */
  tick(now: number): void {
    this.newDay(now);
    for (const p of [...this.state.positions]) {
      const { maxHoldS } = this.rules.exit;
      if (maxHoldS > 0 && p.openedAt !== null && p.order?.kind !== "vente" && now >= p.openedAt + maxHoldS * 1000) {
        this.order(p, "vente", "temps écoulé", p.openedAt + maxHoldS * 1000);
      }
      while (p.order && p.order.due <= now) this.execute(p, p.order);
    }
    this.checkDay();
  }

  /** Valeur si tout était vendu maintenant, frais déduits. */
  worth(p: Position): number {
    if (p.openedAt === null || p.tokens <= 0) return 0;
    return solFor(p.reserves, p.tokens) * (1 - this.rules.costs.feePct / 100) - this.rules.costs.prioritySol;
  }

  /** Gain ou perte de la position si elle était vendue maintenant. */
  gain(p: Position): number {
    if (p.openedAt === null) return -p.priority;
    return p.received + this.worth(p) - p.stake - p.priority;
  }

  equity(): number {
    const { depositSol } = this.rules.costs;
    return this.state.positions.reduce((sum, p) => sum + (p.openedAt === null ? 0 : this.worth(p) + depositSol), this.state.cash);
  }

  find(mint: string): Position | undefined {
    return this.state.positions.find((p) => p.mint === mint);
  }

  /** Le prix n'est plus fiable depuis `ms` : au-delà de 20 s, le trade ne comptera pas. */
  blind(mint: string, ms: number): void {
    const p = this.find(mint);
    if (p) p.blindMs += ms;
  }

  // ---------------------------------------------------------------- interne

  private watch(p: Position, now: number): void {
    if (p.openedAt === null) return;
    const now_ = price(p.reserves);
    p.peakPrice = Math.max(p.peakPrice, now_);
    if (p.order) return;
    const { stopPct, reflexPct, partialAtPct, partialShare } = this.rules.exit;
    const change = now_ / p.entryPrice - 1;
    if (change <= -stopPct / 100) return this.order(p, "vente", "stop", now);
    const floor = p.peakPrice * (1 - reflexPct / 100);
    if (reflexPct > 0 && p.peakPrice > p.entryPrice && now_ <= floor) return this.order(p, "vente", "stop réflexe", now);
    if (partialAtPct > 0 && partialShare > 0 && !p.halfDone && change >= partialAtPct / 100) this.order(p, "moitié", "", now);
  }

  private order(p: Position, kind: Order["kind"], reason: Order["reason"], now: number): void {
    p.order = { kind, reason, quote: price(p.reserves), due: now + this.rules.costs.delayMs };
  }

  private execute(p: Position, o: Order): void {
    const c = this.rules.costs;
    const at = o.due;
    const fee = c.feePct / 100;
    const spot = price(p.reserves);
    p.order = null;
    p.priority += c.prioritySol;
    p.fees += c.prioritySol;
    this.state.cash -= c.prioritySol;
    const drift = spot / o.quote - 1;
    const slipped = o.kind === "achat" ? drift > c.slippagePct / 100 : drift < -c.slippagePct / 100;
    const unlucky = hash01(`${p.mint}:${p.tries++}`) < c.failPct / 100;
    if (slipped || unlucky) {
      p.failures++;
      const why = slipped ? "prix parti pendant l'exécution" : "transaction ratée";
      this.hooks.onFail?.(p, why);
      if (o.kind === "achat") {
        this.state.misses.push({ at, cost: c.prioritySol });
        this.remove(p);
      } else if (o.kind === "vente") this.order(p, "vente", o.reason, at); // on retente aussitôt, au nouveau prix
      return;
    }
    if (o.kind === "achat") {
      const spent = p.stake * (1 - fee);
      p.tokens = tokensFor(p.reserves, spent);
      p.fees += p.stake * fee;
      p.entryPrice = spent / p.tokens;
      p.peakPrice = p.entryPrice;
      p.openedAt = at;
      this.state.cash -= p.stake + c.depositSol;
      p.marks.push({ at, price: p.entryPrice, kind: "achat" });
      this.hooks.onOpen?.(p);
      return;
    }
    const tokens = o.kind === "moitié" ? p.tokens * this.rules.exit.partialShare : p.tokens;
    const gross = solFor(p.reserves, tokens);
    const net = gross * (1 - fee);
    p.fees += gross * fee;
    p.received += net;
    p.tokens -= tokens;
    this.state.cash += net;
    p.marks.push({ at, price: gross / tokens, kind: o.kind });
    if (o.kind === "moitié") {
      p.halfDone = true;
      return;
    }
    this.state.cash += c.depositSol;
    this.close(p, at, gross / tokens, o.reason || "vente manuelle");
  }

  private close(p: Position, at: number, exitPrice: number, reason: ExitReason): void {
    const pnl = p.received - p.stake - p.priority;
    const trade: Trade = {
      mint: p.mint, symbol: p.symbol, name: p.name, openedAt: p.openedAt!, closedAt: at, stake: p.stake,
      entryPrice: p.entryPrice, exitPrice, peakPrice: p.peakPrice, pnl, pnlPct: (pnl / p.stake) * 100,
      fees: p.fees, failures: p.failures, half: p.halfDone, reason,
      clean: p.blindMs <= MAX_BLIND_MS && reason !== "interruption", marks: p.marks,
    };
    this.remove(p);
    this.state.trades.push(trade);
    this.hooks.onClose?.(trade);
  }

  /** Clôture immédiate au dernier prix connu, par exemple quand l'app a été fermée. */
  interrupt(now: number): void {
    for (const p of [...this.state.positions]) {
      if (p.openedAt === null) {
        this.remove(p);
        continue;
      }
      const net = solFor(p.reserves, p.tokens) * (1 - this.rules.costs.feePct / 100);
      p.received += net;
      this.state.cash += net + this.rules.costs.depositSol;
      this.close(p, now, price(p.reserves), "interruption");
    }
  }

  private remove(p: Position): void {
    this.state.positions = this.state.positions.filter((x) => x !== p);
  }

  private newDay(now: number): void {
    const day = this.dayOf(now);
    if (day === this.state.day) return;
    this.state.day = day;
    this.state.dayStart = this.equity();
    this.state.halted = false;
  }

  private checkDay(): void {
    if (this.equity() <= this.state.dayStart * (1 - this.rules.dailyStopPct / 100)) this.state.halted = true;
  }
}

export function localDay(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
