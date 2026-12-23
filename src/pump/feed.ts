// Suivi des trades de chaque token.
//
// 1. En direct, chaque trade est lu dans les logs de l'annonce, sans rien payer.
// 2. Logs absents, tronqués ou douteux : la transaction complète est lue, pour un crédit.
// 3. Au moment de décider, deux preuves indépendantes : tous les trades de la liste officielle
//    getSignaturesForAddress sont lus, et leur suite va de la création jusqu'à l'état réel de la
//    courbe sur la blockchain. Une coupure ou une liste en retard ne passe donc pas inaperçue.
import { base64Decode } from "./base58";
import {
  analyzeCreation, decodeBondingCurve, decodeMintAuthorities, eventsFromLogs, extractPumpEvents, identity,
  logAgreement, matchesBalances, sameTrades,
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
  /** Lectures payantes par token. Au-delà il est BLIND : il viderait le quota à lui seul. */
  maxPaidReads?: number;
  /** Transactions suivies par token, toutes sources confondues. */
  maxTransactions?: number;
  /** Attentes successives pour une transaction pas encore confirmée. */
  absentWaitsMs?: readonly number[];
  /** Attente avant la seconde lecture quand la première laisse un trou. */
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
  /** true : tous les trades listés sont lus et s'enchaînent. Sinon `reason` dit pourquoi. */
  complete: boolean;
  reason: string;
  /** Dernier slot couvert par la vérification. */
  asOfSlot: number;
  snapshot: TokenSnapshot;
  coverage: Coverage;
  ms: number;
}

type Read = { ok: true; events: PumpEvents } | { ok: false; reason: string };

interface Entry {
  slot: number;
  live: boolean;
  read: boolean;
  fromLogs: boolean;
  reason: string;
  job: Promise<void> | null;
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
  eager: boolean;
  paidReads: number;
  entries: Map<string, Entry>;
  listed: Set<string>;
  trades: Map<string, FeedTrade>;
  state: { value: BondingCurveState; slot: number } | null;
  liveFrom: number | null;
}

interface SignatureInfo {
  signature: string;
  slot: number;
  err: unknown;
}

const TOO_BUSY = "token trop actif pour le quota";
const PAGE = 1000;
const CACHE = 3000;

export class TradeFeed {
  /** Contrôle permanent : trades décodés contre soldes de tokens de la même transaction. */
  readonly checks = { ok: 0, mismatch: 0, examples: [] as string[] };
  /** D'où viennent les transactions lues. `truncated` : logs coupés par le fournisseur. */
  readonly sources = { logs: 0, rpc: 0, truncated: 0 };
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
    this.maxPaidReads = o.maxPaidReads ?? 600;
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

  /**
   * Suit un token. Avec `eager`, chaque trade est lu dès son annonce : décision rapide.
   * Sinon les annonces sont notées sans rien coûter, et lues seulement par `verify`.
   */
  follow(
    creation: Extract<Creation, { ok: true }>,
    o: { priority?: Priority; eager?: boolean; by?: string } = {},
  ): void {
    const { create, analysis, signature } = creation;
    const known = this.tokens.get(create.mint);
    if (known) {
      known.by.add(o.by ?? "app");
      known.priority = o.priority ?? known.priority;
      known.eager = o.eager ?? known.eager;
      if (known.eager) for (const s of known.entries.keys()) void this.read(known, s);
      return;
    }
    const token: Token = {
      mint: create.mint, curve: create.bondingCurve, create, by: new Set([o.by ?? "app"]),
      creationSlot: analysis.slot, creationSignature: signature, checkpoint: signature, newest: signature,
      priority: o.priority ?? 1, eager: o.eager ?? false, paidReads: 0,
      entries: new Map(), listed: new Set(), trades: new Map(), state: null, liveFrom: null,
    };
    this.tokens.set(create.mint, token);
    this.keep(token, analysis);
    this.o.stream?.watch(token.curve, {
      onActive: (slot) => {
        token.liveFrom ??= slot;
        if (token.eager) void this.list(token); // rattrapage après une coupure
      },
      onSignature: (sig, slot, failed, logs) => {
        if (!failed) this.learn(token, sig, slot, true, logs);
      },
      onAccount: (data, slot) => this.setCurve(token, data, slot),
    });
  }

  unfollow(mint: string, by = "app"): void {
    const token = this.tokens.get(mint);
    if (!token) return;
    token.by.delete(by);
    if (token.by.size > 0) return;
    this.tokens.delete(mint);
    this.o.stream?.unwatch(token.curve);
  }

  /** À appeler juste avant toute décision. Ne rend jamais un état incomplet sans le dire. */
  async verify(mint: string, o: { deadlineMs?: number; volumeFrom?: number } = {}): Promise<Verification> {
    const token = this.tokens.get(mint);
    if (!token) throw new Error("token non suivi : appeler follow() d'abord");
    const startedAt = Date.now();
    const deadline = startedAt + (o.deadlineMs ?? 30_000);
    let reason = "";
    let state: TokenSnapshot;
    for (let looks = 1; ; ) {
      // L'état de la courbe AVANT la liste : la liste, demandée ensuite, doit donc aller jusque-là.
      const curve = await within(this.locate(token), deadline, "courbe lue trop lentement");
      const target = token.state;
      reason = curve || (await within(this.list(token), deadline, "liste des trades trop lente"));
      if (!reason) {
        const jobs = [...token.listed].map((s) => this.read(token, s));
        await within(Promise.all(jobs).then(() => ""), deadline, "");
        const missing = [...token.listed].filter((s) => !token.entries.get(s)!.read);
        if (missing.length > 0) {
          const why = token.entries.get(missing[0]!)!.reason || "lecture trop lente";
          reason = `${missing.length} transaction(s) non lue(s) sur ${token.listed.size} : ${why}`;
        }
      }
      const listed = [...token.trades.values()].filter(
        (t) => t.signature === token.creationSignature || token.listed.has(t.signature),
      );
      state = snapshot(token.create, token.creationSlot, listed, { fromTimestamp: o.volumeFrom ?? 0 });
      let reread = false;
      if (!reason && !state.complete) {
        reason = `au moins ${state.gaps} trade(s) manquant(s) dans la suite des réserves`;
        reread = this.distrustLogs(token, state.breaks);
      }
      if (!reason && target) {
        const end = endAt(token, listed, target.slot);
        if (end.reserve !== target.value.virtualTokenReserves) {
          reason = target.value.complete ? "courbe terminée" : "la courbe a bougé sans que le trade soit listé";
          reread = this.distrustLogs(token, [{ from: end.slot, to: target.slot }]);
        }
      }
      if (!reason || Date.now() >= deadline || reason.includes(TOO_BUSY)) break;
      // Des trades venaient de logs incomplets : on recommence tout de suite, tant que ça avance.
      if (reread) continue;
      if (looks++ === 2) break;
      await sleep(this.o.secondLookMs ?? 800);
    }
    if (!reason) token.checkpoint = token.newest;
    return {
      complete: reason === "",
      reason,
      asOfSlot: Math.max(token.creationSlot, ...[...token.listed].map((s) => token.entries.get(s)!.slot)),
      snapshot: state,
      coverage: this.coverage(token),
      ms: Date.now() - startedAt,
    };
  }

  // -------------------------------------------------------------- interne

  /** Donne un état certain de la courbe à un slot connu. Gratuit si le direct en a fourni un. */
  private async locate(token: Token): Promise<string> {
    if (token.state && this.o.stream?.healthy) return "";
    return this.refreshCurve(token.mint);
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
      for (const info of infos) {
        if (info.err != null) continue;
        token.listed.add(info.signature);
        this.learn(token, info.signature, info.slot, false);
      }
      if (token.listed.size > this.maxTransactions) break;
      if (infos.length < PAGE) return "";
      before = infos[infos.length - 1]!.signature;
    }
    return `${TOO_BUSY}, plus de ${this.maxTransactions} transactions`;
  }

  private learn(token: Token, signature: string, slot: number, live: boolean, logs?: readonly string[]): void {
    let entry = token.entries.get(signature);
    if (!entry) {
      entry = { slot, live, read: false, fromLogs: false, reason: "", job: null };
      token.entries.set(signature, entry);
    }
    entry.live ||= live;
    if (logs && !entry.read) this.readLogs(token, entry, signature, logs);
    if (token.eager) void this.read(token, signature);
  }

  /** Gratuit. En cas de doute on ne conclut rien : la transaction complète sera lue. */
  private readLogs(token: Token, entry: Entry, signature: string, logs: readonly string[]): void {
    const events = eventsFromLogs(signature, entry.slot, logs);
    if (events.truncated) this.sources.truncated++;
    if (events.truncated || events.undecoded > 0 || !events.trades.some((t) => t.mint === token.mint)) return;
    entry.read = true;
    entry.fromLogs = true;
    this.sources.logs++;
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

  /**
   * Il manque un trade alors que tout semble lu : ce qui venait des logs à cet endroit sera relu en
   * entier. Rend false s'il n'y a plus rien à relire.
   */
  private distrustLogs(token: Token, breaks: TokenSnapshot["breaks"]): boolean {
    let found = false;
    for (const entry of token.entries.values()) {
      if (!entry.fromLogs || !breaks.some((b) => entry.slot >= b.from && entry.slot <= b.to)) continue;
      entry.read = false;
      entry.fromLogs = false;
      found = true;
    }
    return found;
  }

  private read(token: Token, signature: string): Promise<void> {
    const entry = token.entries.get(signature)!;
    if (entry.read) return Promise.resolve();
    if (entry.job) return entry.job;
    if (token.paidReads >= this.maxPaidReads) {
      entry.reason = `${TOO_BUSY}, plus de ${this.maxPaidReads} lectures payantes`;
      return Promise.resolve();
    }
    token.paidReads++;
    entry.job = this.fetch(token, signature).then((r) => {
      entry.job = null;
      if (!r.ok) entry.reason = r.reason;
      else if (!r.events.readable) entry.reason = "instructions internes absentes";
      else {
        entry.read = true;
        this.keep(token, r.events);
      }
    });
    return entry.job;
  }

  private setCurve(token: Token, data: Uint8Array, slot: number): void {
    const value = decodeBondingCurve(data);
    if (!value || (token.state && token.state.slot > slot)) return;
    token.state = { value, slot };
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
      return { ok: true, events };
    });
    this.cache.set(signature, job);
    if (this.cache.size > CACHE) this.cache.delete(this.cache.keys().next().value!);
    return job;
  }

  private keep(token: Token, events: PumpEvents): void {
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
