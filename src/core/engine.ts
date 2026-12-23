// Moteur : relie le flux (réel ou démonstration) au portefeuille fictif.
// Chaque token reçoit un seul résultat final, toujours motivé.
import { decodeBondingCurve, type BondingCurveState } from "../pump/events";
import { Desk, type SavedMeasure } from "../pump/desk";
import type { Creation } from "../pump/feed";
import type { SocketLike } from "../pump/socket";
import { screenFlow, type Verdict } from "../pump/screen";
import type { FeedTrade, TokenSnapshot } from "../pump/tokenState";
import { wants, type Recording } from "./lab";
import type { Reserves } from "./math";
import type { Rules } from "./rules";
import { signalAt, type Signal, type Tick } from "./signal";
import { Trader, type Trade, type TraderState } from "./trader";

export type Agent = "éclaireur" | "enquêteur" | "comptable" | "analyste" | "trader" | "gardien";
export type Stage = "lecture" | "observation" | "vérification" | "achat" | "position" | "fini";
export type Outcome = "exclu" | "refusé" | "illisible" | "sans signal" | "raté" | "acheté";

export interface Candidate {
  signature: string;
  mint: string;
  curve: string;
  symbol: string;
  name: string;
  /** Heure locale estimée de la création. */
  bornAt: number;
  stage: Stage;
  outcome: Outcome | null;
  reason: string;
  signal: Signal | null;
  best: number;
  ticks: Tick[];
  reserves: Reserves | null;
  snapshot: TokenSnapshot | null;
  trade: Trade | null;
  /** Heure du résultat final. 0 tant qu'il n'y en a pas. */
  doneAt: number;
  /** La suite de la courbe est encore enregistrée pour le labo. */
  recording: boolean;
}

interface Tracked extends Candidate {
  /** Temps d'enregistrement sans prix : au-delà de 5 s, la courbe est inutilisable pour le labo. */
  holeMs: number;
  creation: Extract<Creation, { ok: true }> | null;
  slot0: number;
  wallets: Map<string, number>;
}

export interface Note {
  at: number;
  who: Agent;
  text: string;
  tone: "" | "bien" | "mal";
  mint: string;
}

export interface SavedRun {
  startedAt: number;
  rules: Rules;
  trader: TraderState;
  measure: SavedMeasure;
}

export interface EngineOptions {
  rpcUrl: string;
  rules: Rules;
  capital: number;
  version: string;
  saved?: SavedRun;
  connect?: (url: string) => SocketLike;
  fetchFn?: typeof fetch;
  rps?: number;
  pumpPortalUrl?: string;
  onRecording?: (r: Recording) => void;
  /** À enregistrer : le portefeuille vient de changer. */
  onSave?: () => void;
  /** Démonstration seulement : tokens déjà passés, inventés. */
  past?: Candidate[];
}

/** Durée d'enregistrement de chaque token, pour le labo. */
const RECORD_MS = 360_000;
const SLOT_MS = 400;
const KEEP = 400;
/** Au-delà, l'app a dormi : téléphone verrouillé ou onglet mis en pause. */
const ASLEEP_MS = 5000;

export class Engine {
  readonly desk: Desk;
  readonly trader: Trader;
  readonly rules: Rules;
  /** Du plus récent au plus ancien. */
  readonly candidates: Candidate[] = [];
  readonly notes: Note[] = [];
  readonly counts: Record<Outcome, number> = { exclu: 0, refusé: 0, illisible: 0, "sans signal": 0, raté: 0, acheté: 0 };
  readonly startedAt: number;
  /** Augmente à chaque changement : l'interface redessine seulement si besoin. */
  version = 0;
  stopping = false;
  private readonly byMint = new Map<string, Tracked>();
  private readonly recorded = new Set<string>();
  private readonly refused = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastStep = 0;
  private lastRefresh = 0;
  private onStopped: (() => void) | null = null;

  constructor(private readonly o: EngineOptions) {
    this.rules = o.saved?.rules ?? o.rules;
    this.startedAt = o.saved?.startedAt ?? Date.now();
    this.trader = new Trader(
      this.rules,
      o.capital,
      {
        onOpen: (p) => {
          const c = this.byMint.get(p.mint);
          if (c) c.stage = "position";
          this.note("trader", `${p.symbol} acheté, ${sol(p.stake)} SOL fictifs`, "", p.mint);
          this.o.onSave?.();
        },
        onFail: (p, why) => {
          this.note("trader", `${p.symbol} : ${why}`, "mal", p.mint);
          const c = this.byMint.get(p.mint);
          if (p.openedAt === null && c) this.finish(c, "raté", why);
          this.o.onSave?.();
        },
        onClose: (t) => {
          this.note("trader", `${t.symbol} vendu, ${signed(t.pnlPct, 1)}\u00a0% (${t.reason})`, t.pnl >= 0 ? "bien" : "mal", t.mint);
          const c = this.byMint.get(t.mint);
          if (c) {
            c.trade = t;
            this.finish(c, "acheté", `${signed(t.pnlPct, 1)}\u00a0%, ${t.reason}`);
          }
          this.o.onSave?.();
        },
      },
      undefined,
      o.saved?.trader,
    );
    this.desk = new Desk({
      rpcUrl: o.rpcUrl,
      version: o.version,
      ...(o.connect ? { connect: o.connect } : {}),
      ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}),
      ...(o.rps ? { rps: o.rps } : {}),
      ...(o.pumpPortalUrl ? { pumpPortalUrl: o.pumpPortalUrl } : {}),
      onTrade: (mint, trade) => this.onTrade(mint, trade),
      onCurve: (mint, state, slot) => this.onCurve(mint, state, slot),
    });
    this.desk.startMeasure(o.saved?.measure);
    this.desk.onNew((signature) => {
      this.welcome(signature).catch((error) => this.note("gardien", `erreur interne : ${message(error)}`, "mal", ""));
    });
    // L'app a été fermée avec des positions ouvertes : leur prix est inconnu, elles ne comptent pas.
    if (o.saved) this.trader.interrupt(Date.now());
    if (o.past) this.candidates.push(...o.past);
  }

  get running(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    this.lastStep = Date.now();
    this.desk.start();
    this.timer = setInterval(() => this.step(), 250);
  }

  /** Arrêt propre : plus d'achats, vente des positions, puis coupure. */
  stop(): Promise<void> {
    if (!this.timer) return Promise.resolve();
    this.stopping = true;
    for (const p of [...this.trader.state.positions]) this.trader.sell(p.mint, "vente manuelle", Date.now());
    return new Promise((resolve) => (this.onStopped = resolve));
  }

  /** Coupure immédiate, par exemple avant de quitter la page. */
  halt(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.desk.stop();
    this.onStopped?.();
    this.onStopped = null;
  }

  sell(mint: string): void {
    this.trader.sell(mint, "vente manuelle", Date.now());
    this.version++;
  }

  save(): SavedRun {
    return structuredClone({
      startedAt: this.startedAt, rules: this.rules, trader: this.trader.state, measure: this.desk.saveMeasure(),
    });
  }

  find(mint: string): Candidate | undefined {
    return this.candidates.find((c) => c.mint === mint);
  }

  // ---------------------------------------------------------------- parcours d'un token

  private async welcome(signature: string): Promise<void> {
    if (this.stopping) return;
    const c: Tracked = {
      signature, mint: "", curve: "", symbol: "…", name: "Lecture en cours", bornAt: Date.now(), stage: "lecture", outcome: null, reason: "",
      signal: null, best: 0, ticks: [], reserves: null, snapshot: null, trade: null, doneAt: 0, recording: false,
      creation: null, slot0: 0, wallets: new Map(), holeMs: 0,
    };
    this.candidates.unshift(c);
    if (this.candidates.length > KEEP) this.candidates.length = KEEP;
    this.version++;
    const { creation, verdict } = await this.desk.examine(signature);
    if (creation.ok) {
      const { create, analysis } = creation;
      Object.assign(c, { mint: create.mint, curve: create.bondingCurve, symbol: clean(create.symbol, 12), name: clean(create.name, 32), slot0: analysis.slot, creation });
      const late = Math.max(0, this.desk.stream.slot - analysis.slot) * SLOT_MS;
      c.bornAt = Date.now() - Math.min(late, 60_000);
      c.wallets.set(create.user, 0).set(create.creator, 0);
    } else c.name = "Création non lue";
    this.note("éclaireur", `${c.symbol} vient d'être créé`, "", c.mint);
    if (verdict.kind !== "follow" || !creation.ok) {
      this.desk.outcomes.add(verdict);
      return this.conclude(c, verdict);
    }
    c.stage = "observation";
    this.byMint.set(c.mint, c);
    this.desk.feed.follow(creation, { eager: true });
    this.version++;
  }

  private onTrade(mint: string, trade: FeedTrade): void {
    const c = this.byMint.get(mint);
    if (!c || !c.creation) return;
    let who = c.wallets.get(trade.user);
    if (who === undefined) c.wallets.set(trade.user, (who = c.wallets.size));
    const tick: Tick = {
      t: Math.max(0, trade.slot - c.slot0) * SLOT_MS,
      vSol: Number(trade.virtualSolReserves) / 1e9,
      vTokens: Number(trade.virtualTokenReserves) / 1e6,
      side: trade.isBuy ? 1 : -1,
      sol: Number(trade.solAmount) / 1e9,
      who,
    };
    const last = c.ticks[c.ticks.length - 1];
    c.ticks.push(tick);
    if (last && last.t > tick.t) c.ticks.sort((a, b) => a.t - b.t);
    else if (!this.desk.feed.curve(mint)) c.reserves = { vSol: tick.vSol, vTokens: tick.vTokens };
    this.version++;
  }

  private onCurve(mint: string, state: BondingCurveState, _slot: number): void {
    if (Date.now() - this.lastStep > ASLEEP_MS) this.step(); // réveil : compter d'abord le temps perdu
    const c = this.byMint.get(mint);
    if (!c) return;
    c.reserves = { vSol: Number(state.virtualQuoteReserves) / 1e9, vTokens: Number(state.virtualTokenReserves) / 1e6 };
    if (state.complete || c.reserves.vTokens <= 0) this.trader.sell(mint, "courbe terminée", Date.now());
    else this.trader.onPrice(mint, c.reserves, Date.now());
    this.version++;
  }

  private step(): void {
    const now = Date.now();
    const elapsed = now - this.lastStep;
    this.lastStep = now;
    this.desk.uptime.tick(now);
    const asleep = elapsed > ASLEEP_MS;
    const deaf = asleep || !this.desk.stream.healthy;
    if (deaf) {
      for (const p of this.trader.state.positions) this.trader.blind(p.mint, elapsed);
      for (const c of this.byMint.values()) {
        if (c.recording) c.holeMs += elapsed;
        if (asleep && c.stage === "observation") c.reason = "app en pause pendant la fenêtre d'achat";
      }
    }
    this.trader.tick(now);
    const { positions } = this.trader.state;
    if (positions.length > 0 && deaf) {
      if (now - this.lastRefresh > 2000) {
        this.lastRefresh = now;
        for (const p of positions) void this.desk.feed.refreshCurve(p.mint);
      }
    }
    for (const c of this.byMint.values()) this.review(c, now);
    if (this.stopping && positions.length === 0) this.halt();
  }

  private review(c: Tracked, now: number): void {
    const age = now - c.bornAt;
    if (c.recording && age > RECORD_MS) return this.archive(c);
    if (c.stage !== "observation") return;
    c.signal = signalAt(c.ticks, age);
    c.best = Math.max(c.best, c.signal.score);
    const { fromS, untilS } = this.rules.entry;
    if (age < fromS * 1000) return;
    if (age > untilS * 1000 || this.stopping) return void this.verify(c, false);
    if (!wants(c.signal, this.rules)) return;
    const why = this.trader.blocked(now);
    if (!why) return void this.verify(c, true);
    c.reason = why;
    if (!this.refused.has(c.mint)) {
      this.refused.add(c.mint);
      this.note("gardien", `${c.symbol} non acheté : ${why}`, "", c.mint);
    }
  }

  private async verify(c: Tracked, buy: boolean): Promise<void> {
    c.stage = "vérification";
    if (buy) this.note("analyste", `${c.symbol} obtient ${c.signal!.score} sur 100, achat demandé`, "", c.mint);
    const v = await this.desk.feed.verify(c.mint);
    c.snapshot = v.snapshot;
    const verdict = screenFlow(v);
    this.desk.outcomes.add(verdict);
    if (v.complete) this.note("comptable", `${c.symbol} : ${v.snapshot.trades} trades, aucun ne manque`, "", c.mint);
    if (verdict.kind !== "pass") return this.conclude(c, verdict);
    if (!buy) return this.finish(c, "sans signal", c.reason || `meilleur score ${c.best} sur 100, il en faut ${this.rules.entry.minScore}`);
    const now = Date.now();
    const why = this.stopping ? "arrêt demandé" : this.trader.blocked(now);
    if (why || !c.reserves || !this.trader.buy(c, c.reserves, now)) return this.finish(c, "sans signal", why ?? "prix inconnu");
    c.stage = "achat";
    this.desk.feed.follow(c.creation!, { eager: true, priority: 0 });
    this.version++;
  }

  private conclude(c: Tracked, verdict: Verdict): void {
    if (verdict.kind === "excluded") return this.finish(c, "exclu", verdict.reason);
    if (verdict.kind === "blind") {
      this.note("comptable", `${c.symbol} illisible : ${verdict.reason}`, "mal", c.mint);
      return this.finish(c, "illisible", verdict.reason);
    }
    if (verdict.kind === "kill") {
      this.note("enquêteur", `${c.symbol} refusé, ${verdict.reason}`, "", c.mint);
      return this.finish(c, "refusé", verdict.reason);
    }
  }

  private finish(c: Tracked, outcome: Outcome, reason: string): void {
    c.stage = "fini";
    c.outcome = outcome;
    c.reason = reason;
    c.doneAt = Date.now();
    this.counts[outcome]++;
    this.version++;
    if (!c.mint) return;
    this.desk.feed.unfollow(c.mint);
    // Le labo a besoin de la suite de la courbe, même sans achat. Le prix seul coûte très peu.
    const useful = outcome === "sans signal" || outcome === "acheté" || outcome === "raté";
    if (useful && this.byMint.has(c.mint) && !this.stopping && this.recording < 40) this.record(c);
    else if (useful) this.archive(c);
    else this.byMint.delete(c.mint);
  }

  get recording(): number {
    let n = 0;
    for (const c of this.byMint.values()) if (c.recording) n++;
    return n;
  }

  private record(c: Tracked): void {
    c.recording = true;
    this.desk.stream.watch(c.curve, {
      onAccount: (data, slot) => {
        const state = decodeBondingCurve(data);
        const last = c.ticks[c.ticks.length - 1];
        if (!state || !last) return;
        const next: Reserves = { vSol: Number(state.virtualQuoteReserves) / 1e9, vTokens: Number(state.virtualTokenReserves) / 1e6 };
        c.reserves = next;
        const change = next.vSol - last.vSol;
        if (Math.abs(change) < 1e-9 || next.vTokens <= 0) return;
        const t = Math.max(last.t, (slot - c.slot0) * SLOT_MS);
        c.ticks.push({ t, ...next, side: change > 0 ? 1 : -1, sol: Math.abs(change), who: -1 });
        this.version++;
      },
    });
  }

  private archive(c: Tracked): void {
    if (c.recording) this.desk.stream.unwatch(c.curve);
    c.recording = false;
    this.byMint.delete(c.mint);
    if (this.recorded.has(c.mint)) return;
    this.recorded.add(c.mint);
    if (c.holeMs > 5000) return;
    this.o.onRecording?.({ mint: c.mint, symbol: c.symbol, name: c.name, createdAt: c.bornAt, ticks: c.ticks, allowed: true });
  }

  private note(who: Agent, text: string, tone: Note["tone"], mint: string): void {
    this.notes.unshift({ at: Date.now(), who, text, tone, mint });
    if (this.notes.length > 200) this.notes.length = 200;
    this.version++;
  }
}

/** Les noms viennent de la blockchain : n'importe qui peut y écrire n'importe quoi. */
function clean(text: string, max: number): string {
  const plain = [...text.replace(/[\p{C}\p{Z}]+/gu, " ").trim()];
  return plain.length > max ? `${plain.slice(0, max - 1).join("")}…` : plain.join("") || "sans nom";
}

const sol = (x: number): string => x.toFixed(3).replace(".", ",");
const signed = (x: number, digits: number): string => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(digits).replace(".", ",")}`;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
