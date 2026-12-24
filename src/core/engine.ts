// Moteur : relie le flux (réel ou démonstration) au portefeuille fictif.
// Chaque token reçoit un seul résultat final, toujours motivé.
import type { BondingCurveState } from "../pump/events";
import { Desk, type SavedMeasure } from "../pump/desk";
import type { Creation } from "../pump/feed";
import type { SocketLike } from "../pump/socket";
import { LIMITS, screenCreation, screenFlow, type Verdict } from "../pump/screen";
import type { FeedTrade, TokenSnapshot } from "../pump/tokenState";
import { wants, type Recording } from "./lab";
import { clamp, hash01, type Reserves } from "./math";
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
  /** Achats du premier bloc par d'autres que le créateur, en % de l'offre. */
  grouped: number;
  /** Fenêtre d'achat passée : seul le prix arrive encore. */
  priceOnly: boolean;
  /** Vérification lancée en avance, dès que le token devient intéressant. */
  early: boolean;
  asked: boolean;
  /** Fin de la fenêtre d'achat : la suite de ses trades a été contrôlée une dernière fois. */
  sealed: boolean;
  /** Filtre qui l'a refusé, si le labo l'enregistre quand même pour juger ce filtre. */
  study: string;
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
  /** Crédits Helius à ne pas dépasser par jour : le moteur suit plus ou moins de tokens pour s'y tenir. Absent : tous. */
  creditsPerDay?: number;
  /** Déjà dépensé aujourd'hui par la mesure précédente. */
  today?: { date: string; used: number };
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
/** Tokens enregistrés en même temps, au plus. */
const RECORD_MAX = 60;
/** Au-delà, l'app a dormi : téléphone verrouillé ou onglet mis en pause. */
const ASLEEP_MS = 5000;
/** Score jamais atteint : aucun réglage du labo ne peut acheter ce token. Le vérifier serait payer pour rien. */
const WORTH = 35;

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
  /** Part des nouveaux tokens suivis. Ils sont tirés au hasard, donc la mesure reste juste. */
  share = 1;
  /** Part des tokens refusés ou en mode Mayhem suivis pour le labo seulement, avec les crédits en trop. */
  readonly study = { refused: 0, mayhem: 0 };
  private readonly byMint = new Map<string, Tracked>();
  private readonly recorded = new Set<string>();
  private readonly refused = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastStep = 0;
  private lastRefresh = 0;
  private lastPace = 0;
  /** Octets reçus et heures de marche à l'ouverture de l'app. */
  private base = { bytes: 0, hours: 0 };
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
      ...(o.creditsPerDay ? { caps: { perHour: o.creditsPerDay / 2, perDay: o.creditsPerDay, total: 900_000 } } : {}),
      onTrade: (mint, trade) => this.onTrade(mint, trade),
      onCurve: (mint, state, slot) => this.onCurve(mint, state, slot),
    });
    this.desk.startMeasure(o.saved?.measure);
    if (!o.saved && o.today) this.desk.credits.state.today = { ...o.today };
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
    this.base = { bytes: this.fixedBytes(), hours: this.desk.uptime.state.activeMs / 3_600_000 };
    this.pace(this.lastStep);
    this.desk.start();
    this.timer = setInterval(() => this.step(), 250);
  }

  /** Arrêt propre : plus d'achats, vente des positions, puis coupure. */
  stop(): Promise<void> {
    if (!this.timer) return Promise.resolve();
    this.stopping = true;
    this.sellAll(Date.now());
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

  /** Annonces et battement de cœur : reçus quel que soit le nombre de tokens suivis. */
  private fixedBytes(): number {
    const { battement, créations } = this.desk.stream.traffic;
    return battement.bytes + créations.bytes;
  }

  sell(mint: string): void {
    this.trader.sell(mint, "vente manuelle", Date.now());
    this.version++;
  }

  private sellAll(now: number): void {
    for (const p of [...this.trader.state.positions]) this.trader.sell(p.mint, "vente manuelle", now);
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
    const quick = this.desk.sort(signature);
    // Un token exclu ou refusé d'office n'a rien coûté. Les autres sont tirés au sort, tant qu'il reste des crédits.
    const costly = !quick || quick.verdict.kind === "follow";
    const luck = hash01(signature);
    const broke = this.desk.credits.budget(1) !== null;
    if (costly && (luck >= this.share || broke)) {
      this.desk.outcomes.add({ kind: "ignored" });
      this.version++;
      return;
    }
    const c: Tracked = {
      signature, mint: "", curve: "", symbol: "…", name: "Lecture en cours", bornAt: Date.now(), stage: "lecture", outcome: null, reason: "",
      signal: null, best: 0, ticks: [], reserves: null, snapshot: null, trade: null, doneAt: 0, recording: false,
      creation: null, slot0: 0, wallets: new Map(), holeMs: 0, grouped: 0, priceOnly: false, early: false, asked: false, sealed: false, study: "",
    };
    this.candidates.unshift(c);
    if (this.candidates.length > KEEP) this.candidates.length = KEEP;
    this.version++;
    const { creation, verdict } = quick ?? (await this.desk.examine(signature));
    if (creation.ok) {
      const { create, analysis } = creation;
      Object.assign(c, { mint: create.mint, curve: create.bondingCurve, symbol: clean(create.symbol, 12), name: clean(create.name, 32), slot0: analysis.slot, creation });
      const late = Math.max(0, this.desk.stream.slot - analysis.slot) * SLOT_MS;
      c.bornAt = Date.now() - Math.min(late, 60_000);
      c.wallets.set(create.user, 0).set(create.creator, 0);
    } else c.name = "Création non lue";
    this.note("éclaireur", `${c.symbol} vient d'être créé`, "", c.mint);
    if (verdict.kind !== "follow" || !creation.ok) {
      if (creation.ok && !broke) c.study = this.studyOf(verdict, luck);
      if (creation.ok && c.study) {
        this.desk.outcomes.state.studied++;
        this.byMint.set(c.mint, c);
        this.desk.feed.follow(creation, { priority: 2 });
      }
      return this.settle(c, verdict);
    }
    c.stage = "observation";
    this.byMint.set(c.mint, c);
    this.desk.feed.follow(creation);
    this.version++;
  }

  private studyOf(verdict: Verdict, luck: number): string {
    if (verdict.kind === "kill") return luck < this.study.refused ? verdict.rule : "";
    return verdict.kind === "excluded" && verdict.reason === "Mayhem" && luck < this.study.mayhem ? "Mayhem" : "";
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
    if (who === 0 || !trade.isBuy || trade.slot !== c.slot0 || c.stage !== "observation") return;
    // Les achats du premier bloc ne peuvent que s'ajouter : inutile d'attendre la fin de la fenêtre.
    c.grouped += (Number(trade.tokenAmount) / Number(c.creation.create.tokenTotalSupply)) * 100;
    if (c.grouped <= LIMITS.bundle) return;
    if (this.o.creditsPerDay) c.study = "achats groupés";
    this.settle(c, { kind: "kill", stage: "flow", rule: "achats groupés", reason: `achats groupés : ${pct(c.grouped)}` });
  }

  /** Dans « prix seul », chaque changement de la courbe devient un point de la courbe de prix. */
  private trace(c: Tracked, slot: number): void {
    const last = c.ticks[c.ticks.length - 1];
    const next = c.reserves!;
    const change = last ? next.vSol - last.vSol : 0;
    if (!last || Math.abs(change) < 1e-9 || next.vTokens <= 0) return;
    c.ticks.push({ t: Math.max(last.t, (slot - c.slot0) * SLOT_MS), ...next, side: change > 0 ? 1 : -1, sol: Math.abs(change), who: -1 });
  }

  private onCurve(mint: string, state: BondingCurveState, slot: number): void {
    if (Date.now() - this.lastStep > ASLEEP_MS) this.step(); // réveil : compter d'abord le temps perdu
    const c = this.byMint.get(mint);
    if (!c) return;
    c.reserves = { vSol: Number(state.virtualQuoteReserves) / 1e9, vTokens: Number(state.virtualTokenReserves) / 1e6 };
    if (c.priceOnly) this.trace(c, slot);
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
        if (c.priceOnly) c.holeMs += elapsed; // avant, les trades manqués se retrouvent encore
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
    if (now - this.lastPace > 20_000) this.pace(now);
    if (!this.stopping) return;
    this.sellAll(now); // un achat déjà parti au moment de l'arrêt se revend aussi
    if (this.trader.state.positions.length === 0) this.halt();
  }

  /**
   * Répartit les crédits du jour. Chaque heure prend un tiers de ce qui reste : vite si la mesure dure peu,
   * de plus en plus lentement ensuite, sans jamais dépasser. Les tokens achetables passent d'abord ; avec ce
   * qui reste, le labo suit aussi des tokens refusés et des tokens Mayhem, pour juger ces filtres.
   */
  private pace(now: number): void {
    this.lastPace = now;
    const daily = this.o.creditsPerDay;
    if (!daily) return;
    const { credits, outcomes, uptime } = this.desk;
    const { state } = outcomes;
    const hours = uptime.state.activeMs / 3_600_000;
    const live = hours - this.base.hours;
    const fixed = 60 + (live > 0.03 ? ((this.fixedBytes() - this.base.bytes) * 2) / 100_000 / live : 350);
    const each = (Math.max(0, credits.state.total - fixed * hours) + 120) / (outcomes.followed + state.studied + 10);
    let room = Math.max(0, (daily - credits.usedToday(now)) / 3 - fixed);
    /** Part à suivre d'un groupe dont `n` tokens sont nés jusqu'ici. `guess` : par heure, avant d'avoir mesuré. */
    const take = (n: number, guess: number, most: number): number => {
      const cost = (each * (n + guess / 10)) / (hours + 0.1);
      const share = clamp(room / cost, 0, most);
      room -= share * cost;
      return share;
    };
    this.share = take(outcomes.followed + state.ignored, 600, 1);
    this.study.refused = take(outcomes.killedEarly, 250, 1);
    this.study.mayhem = take(state.excluded.Mayhem ?? 0, 1500, 0.25);
  }

  private review(c: Tracked, now: number): void {
    const age = now - c.bornAt;
    if (c.recording && age > RECORD_MS) return this.archive(c);
    if (c.stage !== "observation") {
      if (c.sealed || c.stage === "vérification") return;
      if (c.study) c.best = Math.max(c.best, signalAt(c.ticks, age).score);
      if (age > this.rules.entry.untilS * 1000) this.seal(c);
      return;
    }
    c.signal = signalAt(c.ticks, age);
    c.best = Math.max(c.best, c.signal.score);
    const { fromS, untilS, minScore } = this.rules.entry;
    // Le token devient intéressant : les trous éventuels sont comblés maintenant, pas au moment d'acheter.
    if (!c.early && age > 4000 && c.signal.score >= minScore - 14) {
      c.early = true;
      void this.desk.feed.verify(c.mint, { deadlineMs: 15_000 }).catch(() => undefined);
    }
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
    const poor = c.reason || `meilleur score ${c.best} sur 100, il en faut ${this.rules.entry.minScore}`;
    if (!buy && c.best < WORTH) {
      this.desk.outcomes.add({ kind: "quiet" });
      return this.finish(c, "sans signal", poor);
    }
    if (buy && !c.asked) this.note("analyste", `${c.symbol} obtient ${c.signal!.score} sur 100, achat demandé`, "", c.mint);
    c.asked ||= buy;
    const { feed } = this.desk;
    const [v, creation] = await Promise.all([
      feed.verify(c.mint, buy ? { deadlineMs: 8000 } : { deadlineMs: 20_000, maxReads: 40 }),
      buy ? feed.confirmCreation(c.mint) : null,
    ]);
    c.snapshot = v.snapshot;
    let verdict = screenFlow(v);
    const first = creation && screenCreation(creation);
    if (first && first.kind !== "follow") verdict = first;
    if (verdict.kind === "kill" && this.o.creditsPerDay) c.study = verdict.rule;
    if (!buy) this.priceOnly(c);
    if (verdict.kind !== "pass") return this.settle(c, verdict);
    const now = Date.now();
    if (buy && !this.stopping) {
      // La vérification prend du temps et peut retrouver des trades : on décide sur l'état actuel.
      c.signal = signalAt(c.ticks, now - c.bornAt);
      if (!wants(c.signal, this.rules)) return void (c.stage = "observation");
    }
    this.desk.outcomes.add(verdict);
    this.note("comptable", `${c.symbol} : ${v.snapshot.trades} trades, aucun ne manque`, "", c.mint);
    if (!buy) return this.finish(c, "sans signal", poor);
    const why = this.stopping ? "arrêt demandé" : this.trader.blocked(now);
    if (why || !c.reserves || !this.trader.buy(c, c.reserves, now)) return this.finish(c, "sans signal", why ?? "prix inconnu");
    c.stage = "achat";
    feed.setPriority(c.mint, 0);
    this.version++;
  }

  /**
   * Fin de la fenêtre d'achat d'un token déjà jugé : le labo avait besoin de chaque trade pour essayer d'autres
   * règles. Leur suite est contrôlée une dernière fois, puis seul le prix compte.
   */
  private seal(c: Tracked): void {
    c.sealed = true;
    if (c.study && c.best < WORTH) return this.drop(c);
    void this.desk.feed
      .verify(c.mint, c.study ? { effort: "gratuit" } : { deadlineMs: 15_000, maxReads: 20 })
      .then((v) => v.complete, () => false)
      .then((complete) => {
        if (!complete) c.holeMs = Infinity;
        if (!complete && c.study) this.drop(c);
        else this.priceOnly(c);
      });
  }

  private priceOnly(c: Tracked): void {
    c.sealed = c.priceOnly = true;
    this.desk.feed.priceOnly(c.mint);
  }

  private drop(c: Tracked): void {
    c.recording = false;
    this.byMint.delete(c.mint);
    this.desk.feed.unfollow(c.mint);
  }

  private settle(c: Tracked, verdict: Verdict): void {
    this.desk.outcomes.add(verdict);
    this.conclude(c, verdict);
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
    // Le labo a besoin de la suite de la courbe, même sans achat. Le prix seul coûte très peu.
    const useful = c.study !== "" || (outcome === "sans signal" && c.best >= WORTH) || outcome === "acheté" || outcome === "raté";
    // Une courbe coupée avant la fin tromperait le labo : mieux vaut ne pas l'enregistrer.
    if (!useful || !this.byMint.has(c.mint) || this.stopping || this.recording >= RECORD_MAX) return this.drop(c);
    c.recording = true;
    this.desk.feed.setPriority(c.mint, 2);
  }

  get recording(): number {
    let n = 0;
    for (const c of this.byMint.values()) if (c.recording) n++;
    return n;
  }

  private archive(c: Tracked): void {
    const robots = this.desk.feed.robots(c.mint);
    this.drop(c);
    if (this.recorded.has(c.mint)) return;
    this.recorded.add(c.mint);
    if (c.holeMs > 5000) return;
    this.o.onRecording?.({ mint: c.mint, symbol: c.symbol, name: c.name, createdAt: c.bornAt, ticks: c.ticks, allowed: c.study === "", ...(c.study ? { study: c.study } : {}), host: hostOf(c.creation?.create.uri ?? ""), robots });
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

const hostOf = (uri: string): string => /^https?:\/\/([\w.-]{1,60})/.exec(uri)?.[1] ?? "";
const sol = (x: number): string => x.toFixed(3).replace(".", ",");
const pct = (x: number): string => `${x.toFixed(1).replace(".", ",")}\u00a0%`;
const signed = (x: number, digits: number): string => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(digits).replace(".", ",")}`;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
