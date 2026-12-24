// Suivi des trades de chaque token, en payant le moins possible.
//
// Mesuré sur 10 vrais tokens le 23 décembre 2026 : 1 059 transactions pour 17 trades. Le reste vient
// de robots qui citent la courbe sans acheter. Tout relire coûterait 100 crédits par token.
//
// 1. En direct, chaque transaction est lue dans les logs de l'annonce, sans rien payer.
// 2. Au moment de décider, les trades connus doivent s'enchaîner, réserve après réserve, de la création
//    jusqu'à l'état réel de la courbe sur la blockchain. Si oui, rien ne manque et rien n'est payé.
// 3. Sinon, et seulement là où la suite est rompue, les transactions manquantes sont cherchées par
//    dichotomie : le solde en SOL de la courbe montre entre lesquelles un trade se cache.
import { base64Decode } from "./base58";
import {
  analyzeCreation, decodeBondingCurve, decodeMintAuthorities, eventsFromLogs, extractPumpEvents, identity,
  lamportsOf, logAgreement, matchesBalances, programsOf, sameTrades,
  type BondingCurveState, type CreateEvent, type CreationAnalysis, type PumpEvents, type RawTransaction,
} from "./events";
import { describe, type CallOptions, type Priority, type RpcQueue } from "./rpcQueue";
import type { SolanaStream } from "./stream";
import { chainTrades, snapshot, type FeedTrade, type TokenSnapshot } from "./tokenState";

export interface FeedOptions {
  rpc: RpcQueue;
  /** Facultatif : sans lui, tout marche encore, mais seulement à la demande. */
  stream?: SolanaStream;
  onTrade?: (mint: string, trade: FeedTrade) => void;
  onCurve?: (mint: string, state: BondingCurveState, slot: number) => void;
  /** Chaque transaction lue en entier, pour les statistiques de la preuve. */
  onRead?: (tx: RawTransaction, events: PumpEvents) => void;
  /** Lectures payantes par vérification. Au-delà le token est BLIND : il viderait le quota à lui seul. */
  maxPaidReads?: number;
  /** Transactions suivies par token, toutes sources confondues. */
  maxTransactions?: number;
  /** Attentes successives pour une transaction pas encore confirmée. */
  absentWaitsMs?: readonly number[];
  /** Attente avant un nouveau regard : les derniers messages arrivent parfois dans le désordre. */
  secondLookMs?: number;
  /** Une transaction lue dans les logs sur N est relue en entier pour comparer. 0 : jamais. */
  checkEvery?: number;
}

export type Creation =
  | { ok: true; signature: string; create: CreateEvent; analysis: CreationAnalysis; ms: number }
  /** `foreign` : la transaction est lisible, mais ce n'est pas une création pump.fun. */
  | { ok: false; signature: string; reason: string; foreign?: boolean; ms: number };

export interface Coverage {
  /** Transactions réussies de la courbe d'après getSignaturesForAddress, hors création. */
  listed: number;
  /** Parmi elles : lues et décodées. */
  read: number;
  /** Parmi elles : émises pendant que l'abonnement devait marcher, et annoncées par lui. */
  liveExpected: number;
  liveHeard: number;
}

export interface Verification {
  /** true : les trades s'enchaînent de la création à l'état réel de la courbe. Sinon `reason` dit pourquoi. */
  complete: boolean;
  reason: string;
  /** Dernier slot couvert par la vérification. */
  asOfSlot: number;
  snapshot: TokenSnapshot;
  coverage: Coverage;
  /** Transactions payées pour cette vérification. 0 : le direct a suffi. */
  paid: number;
  ms: number;
}

export interface VerifyOptions {
  deadlineMs?: number;
  volumeFrom?: number;
  /** « gratuit » : aucun crédit. « trous » : seulement ce qui manque. « tout » : chaque transaction, pour la preuve. */
  effort?: "gratuit" | "trous" | "tout";
  maxReads?: number;
}

type Read = { ok: true; events: PumpEvents; curve: string; sol: Entry["sol"] } | { ok: false; reason: string };

interface Entry {
  signature: string;
  slot: number;
  /** Place dans la liste officielle, de la plus ancienne à la plus récente. */
  rank: number;
  live: boolean;
  /** Tous ses trades sont connus, par des logs complets ou par la transaction entière. */
  read: boolean;
  fromLogs: boolean;
  reason: string;
  /** Solde de la courbe avant et après, en lamports. Connu seulement si la transaction a été lue. */
  sol: { before: number; after: number } | null;
  job: Promise<void> | null;
}

/** Endroit où la suite des réserves est rompue. */
interface Hole {
  reason: string;
  breaks: { from: number; to: number }[];
}

interface Token {
  mint: string;
  curve: string;
  create: CreateEvent;
  /** Qui suit ce token. On l'abandonne quand plus personne n'en a besoin. */
  by: Set<string>;
  creationSlot: number;
  creationSignature: string;
  /** Tout ce qui précède cette signature est déjà lu et vérifié. */
  checkpoint: string;
  /** Signature la plus récente de la dernière liste reçue. */
  newest: string;
  priority: Priority;
  /** Fenêtre d'achat passée : seul le prix compte encore. */
  priceOnly: boolean;
  /** Demandé, mais le diagnostic suit encore les trades de ce token. */
  priceSoon: boolean;
  paidReads: number;
  /** Transactions sans trade, par ancienneté, comme `facts.noiseAt`. */
  noise: number[];
  entries: Map<string, Entry>;
  listed: Set<string>;
  trades: Map<string, FeedTrade>;
  state: { value: BondingCurveState; slot: number } | null;
  /** Une coupure est passée par là : cet état peut dater d'avant un trade jamais annoncé. */
  stale: boolean;
  /** Dernière lecture payée de la courbe. */
  refreshedAt: number;
  liveFrom: number | null;
  /** L'abonnement marchait avant la confirmation de la création : rien ne peut manquer au départ. */
  inTime: boolean;
  judged: boolean;
  priceLinks: number;
}

interface SignatureInfo {
  signature: string;
  slot: number;
  err: unknown;
}

const TOO_BUSY = "token trop actif pour le quota";
const PAGE = 1000;
const CACHE = 800;

export class TradeFeed {
  /** Contrôle permanent : trades décodés contre soldes de tokens de la même transaction. */
  readonly checks = { ok: 0, mismatch: 0, examples: [] as string[] };
  /** D'où viennent les transactions lues. `noise` : sans trade. `truncated` : logs coupés par le fournisseur. */
  readonly sources = { logs: 0, noise: 0, failed: 0, rpc: 0, truncated: 0 };
  /** Comment les tokens sont vérifiés, et ce qui arrive juste après une création. */
  readonly facts = {
    free: 0, mended: 0, lost: 0, reads: 0, inTime: 0, late: 0,
    /** Transactions entendues par bloc après la création : même bloc, 1 à 2, 3 à 10, ensuite. */
    noiseAt: [0, 0, 0, 0], tradesAt: [0, 0, 0, 0], programs: new Map<string, number>(),
    /** Blocs de retard du direct sur la tête de la blockchain, à l'arrivée de chaque trade. */
    lag: new Map<number, number>(),
    /** Frais réellement prélevés, en centièmes de %, hors premier bloc. À comparer aux frais simulés. */
    fees: new Map<number, number>(),
  };
  /** Fiabilité des logs, comparés aux transactions lues en entier. Un écart est corrigé aussitôt. */
  readonly logs = { same: 0, none: 0, cut: 0, different: 0 };
  /** Événements pump.fun reconnus mais indéchiffrables : doit rester à 0. */
  undecoded = 0;
  /** Erreurs levées par onTrade ou onCurve. Elles n'arrêtent pas le suivi, mais se voient. */
  readonly callbackErrors = { count: 0, last: "" };
  private readonly tokens = new Map<string, Token>();
  private readonly cache = new Map<string, Promise<Read>>();
  private readonly creations = new Map<string, Promise<Creation>>();
  private readonly absentWaits: readonly number[];
  private readonly maxTransactions: number;
  private readonly maxPaidReads: number;

  constructor(private readonly o: FeedOptions) {
    this.absentWaits = o.absentWaitsMs ?? [400, 700, 1200, 2000, 3500, 6000];
    this.maxTransactions = o.maxTransactions ?? 5000;
    this.maxPaidReads = o.maxPaidReads ?? 120;
  }

  get followed(): string[] {
    return [...this.tokens.keys()];
  }

  /** Dernier état de la courbe reçu en direct. */
  curve(mint: string): { value: BondingCurveState; slot: number } | null {
    return this.tokens.get(mint)?.state ?? null;
  }

  /** Secours si le direct est en panne (`stream.healthy` faux) pendant qu'une position est ouverte. */
  async refreshCurve(mint: string): Promise<string> {
    const token = this.tokens.get(mint);
    if (!token) return "token non suivi";
    const params = [token.curve, { encoding: "base64", commitment: "confirmed" }];
    const r = await this.o.rpc.call<{ data: [string, string] }>("getAccountInfo", params, this.callOptions(token));
    if (!r.ok || !r.value) return `courbe non lue : ${describe(r)}`;
    this.setCurve(token, base64Decode(r.value.data[0]), r.slot ?? 0);
    token.refreshedAt = Date.now();
    return "";
  }

  /** Lit une transaction, en attendant qu'elle soit confirmée si besoin. */
  async readTransaction(
    signature: string,
    options: CallOptions = {},
  ): Promise<{ ok: true; tx: RawTransaction } | { ok: false; reason: string }> {
    const params = [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 1 }];
    for (let i = 0; ; i++) {
      const r = await this.o.rpc.call<RawTransaction>("getTransaction", params, options);
      if (!r.ok) return { ok: false, reason: describe(r) };
      if (r.value) return { ok: true, tx: r.value };
      const wait = this.absentWaits[i];
      if (wait === undefined || options.cancelled?.()) return { ok: false, reason: "transaction pas encore visible" };
      await sleep(wait);
    }
  }

  /** Un seul appel : mode Mayhem, cotation, achat du dev, achats groupés, autorités du mint. */
  readCreation(signature: string): Promise<Creation> {
    const known = this.creations.get(signature);
    if (known) return known;
    const job = this.loadCreation(signature);
    this.creations.set(signature, job);
    if (this.creations.size > 500) this.creations.delete(this.creations.keys().next().value!);
    void job.then((c) => {
      if (!c.ok && !c.foreign) this.creations.delete(signature); // un échec pourra être retenté
    });
    return job;
  }

  private async loadCreation(signature: string): Promise<Creation> {
    const startedAt = Date.now();
    const r = await this.readTransaction(signature);
    const ms = Date.now() - startedAt;
    if (!r.ok) return { ok: false, signature, reason: r.reason, ms };
    const analysis = analyzeCreation(r.tx);
    this.undecoded += analysis.undecoded;
    if (analysis.failed) return { ok: false, signature, reason: "transaction de création échouée", ms };
    if (!analysis.readable) return { ok: false, signature, reason: "instructions internes absentes", ms };
    const create = analysis.create;
    if (!create) return { ok: false, signature, reason: "pas une création pump.fun", foreign: true, ms };
    if (!create.isMayhemMode && !(analysis.mintAuthorityRevoked && analysis.freezeAuthorityAbsent)) {
      // Cas douteux seulement : on demande au compte du mint, pour un crédit de plus.
      const account = await this.readMint(create.mint);
      if (account.ok) Object.assign(analysis, account.authorities);
    }
    return { ok: true, signature, create, analysis, ms };
  }

  async readMint(
    mint: string,
  ): Promise<{ ok: true; authorities: NonNullable<ReturnType<typeof decodeMintAuthorities>> } | { ok: false; reason: string }> {
    const params = [mint, { encoding: "base64", commitment: "confirmed" }];
    const r = await this.o.rpc.call<{ data: [string, string] }>("getAccountInfo", params);
    if (!r.ok || !r.value) return { ok: false, reason: describe(r) };
    const authorities = decodeMintAuthorities(base64Decode(r.value.data[0]));
    return authorities ? { ok: true, authorities } : { ok: false, reason: "compte illisible" };
  }

  /** Suit un token. Rien n'est payé tant que `verify` n'est pas appelé. */
  follow(creation: Extract<Creation, { ok: true }>, o: { priority?: Priority; by?: string } = {}): void {
    const { create, analysis, signature } = creation;
    const known = this.tokens.get(create.mint);
    if (known) {
      known.by.add(o.by ?? "app");
      known.priority = o.priority ?? known.priority;
      return;
    }
    const token: Token = {
      mint: create.mint, curve: create.bondingCurve, create, by: new Set([o.by ?? "app"]),
      creationSlot: analysis.slot, creationSignature: signature, checkpoint: signature, newest: signature,
      priority: o.priority ?? 1, priceOnly: false, priceSoon: false, paidReads: 0,
      noise: [0, 0, 0, 0], entries: new Map(), listed: new Set(), trades: new Map(), state: null, stale: false, refreshedAt: 0, liveFrom: null, inTime: false, judged: false, priceLinks: 0,
    };
    this.tokens.set(create.mint, token);
    this.keep(token, analysis);
    this.o.stream?.watch(token.curve, {
      onActive: (slot) => void (token.liveFrom ??= slot),
      onSignature: (sig, slot, failed, logs) => this.hear(token, sig, slot, failed, logs),
      onAccount: (data, slot) => this.setCurve(token, data, slot),
      // Après une coupure, le compte n'est renvoyé qu'au prochain trade : on demande le prix actuel.
      onAccountActive: () => {
        if (token.priceLinks++ === 0) return;
        token.stale = true;
        if (token.priority < 2) void this.refreshCurve(token.mint);
      },
    });
  }

  /** Relit la création en entier : autorités du token, et contrôle de ce que disaient ses logs. */
  async confirmCreation(mint: string): Promise<Creation> {
    const token = this.tokens.get(mint);
    if (!token) throw new Error("token non suivi : appeler follow() d'abord");
    const creation = await this.readCreation(token.creationSignature);
    if (creation.ok && !token.priceOnly) {
      this.settle(token, creation.analysis.slot);
      this.keep(token, creation.analysis);
    }
    return creation;
  }

  /** Transactions de robots, sans trade, entendues pour ce token. */
  robots(mint: string): number[] {
    return [...(this.tokens.get(mint)?.noise ?? [])];
  }

  setPriority(mint: string, priority: Priority): void {
    const token = this.tokens.get(mint);
    if (token) token.priority = priority;
  }

  /** On garde le prix, on arrête de recevoir chaque transaction. */
  priceOnly(mint: string): void {
    const token = this.tokens.get(mint);
    if (!token) return;
    token.priceSoon = true;
    this.lighten(token);
  }

  private lighten(token: Token): void {
    if (token.priceOnly || !token.priceSoon || token.by.size > 1) return;
    token.priceOnly = true;
    token.entries.clear();
    token.listed.clear();
    token.trades.clear();
    this.o.stream?.hush(token.curve);
  }

  unfollow(mint: string, by = "app"): void {
    const token = this.tokens.get(mint);
    if (!token) return;
    token.by.delete(by);
    if (token.by.size > 0) return this.lighten(token);
    this.tokens.delete(mint);
    this.o.stream?.unwatch(token.curve);
  }

  /** À appeler juste avant toute décision. Ne rend jamais un état incomplet sans le dire. */
  async verify(mint: string, o: VerifyOptions = {}): Promise<Verification> {
    const token = this.tokens.get(mint);
    if (!token) throw new Error("token non suivi : appeler follow() d'abord");
    const startedAt = Date.now();
    const deadline = startedAt + (o.deadlineMs ?? 30_000);
    const before = token.paidReads;
    const effort = o.effort ?? "trous";
    if (!token.judged && !token.inTime) this.facts.late++;
    token.judged = true;
    let reason = "";
    if (effort === "tout") reason = await this.readAll(token, deadline);
    else {
      const look = (): Hole | null => (this.fresh(token) ? this.hole(token) : { reason: "état de la courbe à relire", breaks: [] });
      let hole = look();
      for (let i = 0; hole && i < 3 && this.o.stream?.healthy && token.liveFrom !== null; i++) {
        await sleep(this.o.secondLookMs ?? 250);
        hole = look();
      }
      if (hole) reason = effort === "gratuit" ? hole.reason : await this.mend(token, deadline, o.maxReads ?? this.maxPaidReads);
    }
    const paid = token.paidReads - before;
    this.facts.reads += paid;
    if (effort === "trous") this.facts[reason ? "lost" : paid > 0 ? "mended" : "free"]++;
    if (!reason) token.checkpoint = token.newest;
    const trades = [...token.trades.values()];
    return {
      complete: reason === "",
      reason,
      asOfSlot: Math.max(token.creationSlot, token.state?.slot ?? 0, ...trades.map((t) => t.slot)),
      snapshot: snapshot(token.create, token.creationSlot, trades, { fromTimestamp: o.volumeFrom ?? 0 }),
      coverage: this.coverage(token),
      paid,
      ms: Date.now() - startedAt,
    };
  }

  /** Compare les transactions entendues en direct à la liste officielle, pour un crédit. null : liste non lue. */
  async audit(mint: string): Promise<Coverage | null> {
    const token = this.tokens.get(mint);
    return !token || token.priceOnly || (await this.list(token)) ? null : this.coverage(token);
  }

  // -------------------------------------------------------------- interne

  /** L'état connu de la courbe est tenu à jour par l'abonnement, sans trou depuis qu'il a été reçu. */
  private fresh(token: Token): boolean {
    return token.state !== null && !token.stale && this.o.stream?.tracks(token.curve) === true;
  }

  /** À jour en direct, ou relu à l'instant. */
  private current(token: Token): boolean {
    return this.fresh(token) || Date.now() - token.refreshedAt < 1500;
  }

  /** null : les trades connus s'enchaînent de la création jusqu'à l'état réel de la courbe. */
  private hole(token: Token): Hole | null {
    const trades = [...token.trades.values()];
    const chain = chainTrades(trades, token.create.virtualTokenReserves);
    if (!chain.complete) return { reason: `au moins ${chain.gaps} trade(s) manquant(s) dans la suite des réserves`, breaks: chain.breaks };
    const target = token.state;
    if (!target) return { reason: "état de la courbe inconnu", breaks: [] };
    const end = endAt(token, trades, target.slot);
    if (end.reserve === target.value.virtualTokenReserves) return null;
    return {
      reason: target.value.complete ? "courbe terminée" : "la courbe a bougé sans que le trade soit vu",
      breaks: [{ from: end.slot, to: target.slot }],
    };
  }

  /** Cherche les trades manquants en lisant le moins de transactions possible. Rend un motif s'il reste un trou. */
  private async mend(token: Token, deadline: number, maxReads: number): Promise<string> {
    const budget = { left: maxReads };
    for (let lists = 0; ; lists++) {
      // Une coupure peut tomber pendant la réparation : l'état de la courbe doit être actuel à chaque tour.
      if (!this.current(token)) {
        const why = await within(this.refreshCurve(token.mint), deadline, "courbe lue trop lentement");
        if (why) return why;
      }
      if (!this.hole(token)) return "";
      const why = await within(this.list(token), deadline, "liste des trades trop lente");
      if (why) return why;
      const reason = await this.fill(token, deadline, maxReads, budget);
      if (!reason && this.current(token)) return "";
      if (lists === 3 || budget.left <= 0 || Date.now() + 1500 > deadline) return reason || "coupure pendant la lecture";
      // La liste est parfois en retard de quelques blocs sur le direct : on la redemande avant d'abandonner.
      if (reason) await sleep(1000);
    }
  }

  /** Lit ce qui manque dans la liste reçue. */
  private async fill(token: Token, deadline: number, maxReads: number, budget: { left: number }): Promise<string> {
    for (let pass = 0; ; pass++) {
      const hole = this.hole(token);
      if (!hole) return "";
      const inside = [...token.entries.values()]
        .filter((e) => hole.breaks.some((b) => e.slot >= b.from && e.slot <= b.to))
        .sort((a, b) => a.rank - b.rank);
      let todo = inside.filter((e) => !e.read);
      if (todo.length === 0) {
        // Tout semble lu : ce qui venait des logs à cet endroit est relu en entier.
        todo = inside.filter((e) => e.fromLogs);
        for (const e of todo) e.read = e.fromLogs = false;
      }
      if (todo.length === 0) return hole.reason;
      for (const e of todo) e.reason = "";
      const had = budget.left;
      await this.search(token, todo, budget, deadline, pass > 0);
      if (!this.hole(token)) return "";
      if (Date.now() >= deadline) return "lecture trop lente";
      if (budget.left <= 0) return `${TOO_BUSY}, plus de ${maxReads} transactions à relire`;
      if (budget.left === had) return todo.find((e) => !e.read)?.reason || hole.reason;
    }
  }

  /**
   * Lit d'abord les deux bouts et quelques points au milieu. Entre deux lectures où le solde en SOL de la
   * courbe est le même, il n'y a pas de trade : inutile de payer. Avec `all`, lit tout.
   */
  private async search(token: Token, list: Entry[], budget: { left: number }, deadline: number, all: boolean): Promise<void> {
    let spans = [list];
    while (spans.length > 0 && budget.left > 0 && Date.now() < deadline) {
      const picks = new Set(spans.flatMap((span) => (all ? span : spread(span, 8))));
      const wanted = [...picks].filter((e) => !e.read && !e.reason).slice(0, budget.left);
      if (wanted.length === 0) return;
      budget.left -= wanted.length;
      await within(Promise.all(wanted.map((e) => this.read(token, e))).then(() => ""), deadline, "");
      if (all || !this.hole(token)) return;
      spans = spans.flatMap(changed);
    }
  }

  /** Preuve complète : chaque transaction listée est lue, puis la suite doit mener à l'état de la courbe. */
  private async readAll(token: Token, deadline: number): Promise<string> {
    for (let looks = 1; ; looks++) {
      // L'état de la courbe AVANT la liste : la liste, demandée ensuite, doit donc aller jusque-là.
      let reason = await within(this.refreshCurve(token.mint), deadline, "courbe lue trop lentement");
      reason ||= await within(this.list(token), deadline, "liste des trades trop lente");
      if (!reason) {
        const all = [...token.listed].map((s) => token.entries.get(s)!);
        await within(Promise.all(all.map((e) => this.read(token, e))).then(() => ""), deadline, "");
        const missing = all.filter((e) => !e.read);
        if (missing.length > 0) reason = `${missing.length} transaction(s) non lue(s) sur ${all.length} : ${missing[0]!.reason || "lecture trop lente"}`;
      }
      reason ||= this.hole(token)?.reason ?? "";
      if (!reason || looks === 2 || Date.now() >= deadline || reason.includes(TOO_BUSY)) return reason;
      await sleep(this.o.secondLookMs ?? 800);
    }
  }

  /** Relit la liste officielle des transactions de la courbe. Rend un motif en cas d'échec. */
  private async list(token: Token): Promise<string> {
    let before: string | undefined;
    for (let page = 0; page * PAGE < this.maxTransactions + PAGE; page++) {
      const r = await this.o.rpc.call<SignatureInfo[]>(
        "getSignaturesForAddress",
        [token.curve, { limit: PAGE, commitment: "confirmed", until: token.checkpoint, ...(before ? { before } : {}) }],
        this.callOptions(token),
      );
      if (!r.ok) return `liste des trades non lue : ${describe(r)}`;
      const infos = r.value ?? [];
      if (page === 0 && infos[0]) token.newest = infos[0].signature;
      infos.forEach((info, i) => {
        if (info.err != null) return;
        token.listed.add(info.signature);
        // La liste va de la plus récente à la plus ancienne, y compris à l'intérieur d'un bloc.
        this.entry(token, info.signature, info.slot).rank = info.slot * 10_000 - page * PAGE - i;
      });
      if (token.listed.size > this.maxTransactions) break;
      if (infos.length < PAGE) return "";
      before = infos[infos.length - 1]!.signature;
    }
    return `${TOO_BUSY}, plus de ${this.maxTransactions} transactions`;
  }

  private entry(token: Token, signature: string, slot: number): Entry {
    let entry = token.entries.get(signature);
    if (!entry) {
      entry = { signature, slot, rank: slot * 10_000, live: false, read: false, fromLogs: false, reason: "", sol: null, job: null };
      token.entries.set(signature, entry);
    }
    return entry;
  }

  /** Transaction annoncée en direct. */
  private hear(token: Token, signature: string, slot: number, failed: boolean, logs: readonly string[]): void {
    if (token.priceOnly) return;
    if (failed) return void this.sources.failed++;
    if (signature === token.creationSignature) {
      token.inTime = true;
      this.facts.inTime++;
      return this.settle(token, slot);
    }
    const entry = this.entry(token, signature, slot);
    entry.live = true;
    if (!entry.read && logs.length > 0) this.readLogs(token, entry, logs);
  }

  /** La création a été confirmée, parfois dans un autre bloc que celui de la première annonce. */
  private settle(token: Token, slot: number): void {
    if (slot === token.creationSlot) return;
    for (const t of token.trades.values()) if (t.signature === token.creationSignature) t.slot = slot;
    token.creationSlot = slot;
  }

  /** Gratuit. Des logs complets disent tout, même l'absence de trade : la suite des réserves le confirmera. */
  private readLogs(token: Token, entry: Entry, logs: readonly string[]): void {
    const events = eventsFromLogs(entry.signature, entry.slot, logs);
    const mine = events.trades.some((t) => t.mint === token.mint);
    const late = entry.slot - token.creationSlot;
    const phase = late <= 0 ? 0 : late <= 2 ? 1 : late <= 10 ? 2 : 3;
    this.facts[mine ? "tradesAt" : "noiseAt"][phase]!++;
    if (!mine) token.noise[phase]!++;
    if (!mine) for (const id of programsOf(logs)) this.facts.programs.set(id, (this.facts.programs.get(id) ?? 0) + 1);
    if (events.truncated || events.undecoded > 0) {
      this.sources.truncated++;
      if (mine) this.keep(token, events); // ces trades-là sont sûrs, mais il en manque peut-être d'autres
      return;
    }
    entry.read = true;
    entry.fromLogs = true;
    if (!mine) return void this.sources.noise++;
    this.sources.logs++;
    if (this.o.stream?.slot) add(this.facts.lag, Math.max(0, this.o.stream.slot - entry.slot));
    if (phase > 0) for (const t of events.trades) if (t.feeBps !== undefined) add(this.facts.fees, Number(t.feeBps) + Number(t.creatorFeeBps ?? 0));
    this.keep(token, events);
    const every = this.o.checkEvery ?? 25;
    if (every > 0 && this.sources.logs % every === 1 % every) void this.compare(token, events);
  }

  private async compare(token: Token, seen: PumpEvents): Promise<void> {
    const r = await this.fetch(token, seen.signature);
    if (!r.ok) return;
    if (!sameTrades(seen.trades, r.events.trades)) this.logs.different++;
    this.keep(token, r.events); // contrôle les soldes, et ajoute ce que les logs auraient oublié
  }

  private read(token: Token, entry: Entry): Promise<void> {
    if (entry.read) return Promise.resolve();
    if (entry.job) return entry.job;
    token.paidReads++;
    entry.job = this.fetch(token, entry.signature).then((r) => {
      entry.job = null;
      if (!r.ok) entry.reason = r.reason;
      else if (!r.events.readable) entry.reason = "instructions internes absentes";
      else {
        entry.read = true;
        entry.sol = r.curve === token.curve ? r.sol : null;
        this.keep(token, r.events);
      }
    });
    return entry.job;
  }

  private setCurve(token: Token, data: Uint8Array, slot: number): void {
    const value = decodeBondingCurve(data);
    if (!value || (token.state && token.state.slot > slot)) return;
    token.state = { value, slot };
    token.stale = false;
    this.notify(() => this.o.onCurve?.(token.mint, value, slot));
  }

  private notify(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this.callbackErrors.count++;
      this.callbackErrors.last = error instanceof Error ? error.message : String(error);
    }
  }

  /** Une transaction qui touche plusieurs tokens suivis n'est payée qu'une fois. */
  private fetch(token: Token, signature: string): Promise<Read> {
    const cached = this.cache.get(signature);
    if (cached) return cached;
    const job = this.readTransaction(signature, this.callOptions(token)).then((r): Read => {
      if (!r.ok) {
        this.cache.delete(signature);
        return r;
      }
      const events = extractPumpEvents(r.tx);
      this.undecoded += events.undecoded;
      this.sources.rpc++;
      const logs = logAgreement(r.tx, events);
      if (logs) this.logs[logs]++;
      this.notify(() => this.o.onRead?.(r.tx, events));
      return { ok: true, events, curve: token.curve, sol: lamportsOf(r.tx, token.curve) };
    });
    this.cache.set(signature, job);
    if (this.cache.size > CACHE) this.cache.delete(this.cache.keys().next().value!);
    return job;
  }

  private keep(token: Token, events: PumpEvents): void {
    if (token.priceOnly) return;
    const match = matchesBalances(events, token.mint, token.curve);
    if (match !== null) this.count(match, events.signature);
    const times = new Map<string, number>();
    for (const trade of events.trades) {
      if (trade.mint !== token.mint) continue;
      const id = identity(trade);
      const n = times.get(id) ?? 0;
      times.set(id, n + 1);
      const key = `${events.signature}:${id}:${n}`;
      if (token.trades.has(key)) continue;
      const full: FeedTrade = { ...trade, key, signature: events.signature, slot: events.slot };
      token.trades.set(key, full);
      this.notify(() => this.o.onTrade?.(token.mint, full));
    }
  }

  private count(same: boolean, signature: string): void {
    if (same) this.checks.ok++;
    else {
      this.checks.mismatch++;
      if (this.checks.examples.length < 10) this.checks.examples.push(signature);
    }
  }

  private callOptions(token: Token): CallOptions {
    return { priority: token.priority, cancelled: () => this.tokens.get(token.mint) !== token };
  }

  private coverage(token: Token): Coverage {
    const out: Coverage = { listed: token.listed.size, read: 0, liveExpected: 0, liveHeard: 0 };
    for (const signature of token.listed) {
      const entry = token.entries.get(signature)!;
      if (entry.read) out.read++;
      if (token.liveFrom !== null && entry.slot > token.liveFrom) {
        out.liveExpected++;
        if (entry.live) out.liveHeard++;
      }
    }
    return out;
  }
}

const add = (counts: Map<number, number>, key: number): void => void counts.set(key, (counts.get(key) ?? 0) + 1);

/** `n` éléments répartis d'un bout à l'autre, les deux bouts compris. */
function spread(span: Entry[], n: number): Entry[] {
  if (span.length <= n) return span;
  return Array.from({ length: n }, (_, i) => span[Math.round((i * (span.length - 1)) / (n - 1))]!);
}

/** Morceaux non lus entre deux lectures où le solde de la courbe a changé, ou n'est pas connu. */
function changed(span: Entry[]): Entry[][] {
  const out: Entry[][] = [];
  let left = -1;
  for (let i = 0; i <= span.length; i++) {
    if (i < span.length && !span[i]!.sol) continue;
    const [a, b] = [span[left]?.sol, span[i]?.sol];
    if (i - left > 1 && !(a && b && a.after === b.before)) out.push(span.slice(left + 1, i));
    left = i;
  }
  return out.filter((s) => s.some((e) => !e.read));
}

/** Réserve de tokens de la courbe à la fin d'un slot, d'après les trades connus. */
function endAt(token: Token, trades: readonly FeedTrade[], slot: number): { reserve: bigint; slot: number } {
  const { ordered } = chainTrades(trades.filter((t) => t.slot <= slot), token.create.virtualTokenReserves);
  const last = ordered[ordered.length - 1];
  return last
    ? { reserve: last.virtualTokenReserves, slot: last.slot }
    : { reserve: token.create.virtualTokenReserves, slot: token.creationSlot };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rend `late` si la promesse n'est pas finie à l'heure limite. */
async function within(job: Promise<string>, deadline: number, late: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(late), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([job, limit]);
  } finally {
    clearTimeout(timer);
  }
}
