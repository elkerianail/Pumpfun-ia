// Marché de DÉMONSTRATION, entièrement inventé. Il fabrique des transactions au format officiel et
// répond comme un fournisseur Solana : le moteur ne fait aucune différence, l'interface l'affiche.
import { base58Decode, base58Encode } from "../pump/base58";
import type { SocketLike } from "../pump/socket";
import { MAYHEM_AGENT, PUMP_MINT_AUTHORITY, PUMP_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ZERO_KEY } from "../pump/events";
import { FOR_SALE, START } from "./math";

const SLOT_MS = 400;
const K = BigInt(30_000_000_000) * BigInt(1_073_000_000_000_000);
const SUPPLY = BigInt(1_000_000_000_000_000);
const EVENT_AUTHORITY = "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1";
const NAMES: [string, string][] = [
  ["Croquette", "CROQ"], ["Baguette tiède", "TIEDE"], ["Pigeon pressé", "PIGE"], ["Moustache", "MOUST"], ["Chaussette seule", "SOLO"],
  ["Raclette d'été", "RACL"], ["Mouette rieuse", "RIEU"], ["Parapluie troué", "TROU"], ["Canard laqué", "LAQUE"], ["Tongs en hiver", "TONGS"],
  ["Loutre comptable", "LOUTR"], ["Fromage qui pue", "PUE"], ["Trottinette", "TROT"], ["Bigorneau", "BIGO"], ["Escargot turbo", "TURBO"],
  ["Pantoufle", "PANTO"], ["Cornichon", "CORNI"], ["Blaireau", "BLAIR"], ["Galette", "GALET"], ["Poulpe vexé", "POULP"],
  ["Radis noir", "RADIS"], ["Cactus poli", "CACTU"], ["Marmotte", "MARMO"], ["Nougat", "NOUGA"], ["Tartine", "TARTI"],
  ["Hibou diurne", "HIBOU"], ["Saucisson", "SAUCI"], ["Bouchon", "BOUCH"], ["Limace olympique", "LIMAC"], ["Citron pressé", "CITRO"],
];

/** Caractère inventé d'un token : combien de monde, quand, et comment ça finit. */
export interface Mood {
  /** Trades par seconde au plus fort. */
  rate: number;
  peakS: number;
  fadeS: number;
  /** Part d'achats, au début puis une fois l'élan passé. */
  bias: number;
  after: number;
  size: number;
  rugAtS: number;
}

export type DemoOrder = { who: string; sol: number } | { who: string; part: number };

export function drawMood(rnd: () => number): Mood {
  const kind = rnd();
  const r = (a: number, b: number) => a + rnd() * (b - a);
  // Mort-né, arnaque, feu de paille, vrai succès : les proportions sont inventées, mais volontairement dures.
  if (kind < 0.4) return { rate: r(0.1, 0.6), peakS: r(2, 8), fadeS: r(12, 35), bias: r(0.45, 0.6), after: 0.35, size: r(0.1, 0.4), rugAtS: 0 };
  if (kind < 0.7) return { rate: r(1.5, 3.4), peakS: r(6, 22), fadeS: r(40, 90), bias: r(0.58, 0.7), after: 0.42, size: r(0.2, 0.6), rugAtS: r(22, 90) };
  if (kind < 0.955) return { rate: r(1.2, 3), peakS: r(8, 26), fadeS: r(30, 80), bias: r(0.55, 0.66), after: r(0.36, 0.45), size: r(0.2, 0.55), rugAtS: 0 };
  return { rate: r(1.8, 3.6), peakS: r(20, 60), fadeS: r(90, 220), bias: r(0.57, 0.63), after: r(0.46, 0.53), size: r(0.3, 0.7), rugAtS: 0 };
}

/** Ce que fait la foule pendant un dixième de seconde. `holders` va du plus gros au plus petit. */
export function crowdActs(m: Mood, ageS: number, rnd: () => number, holders: () => string[], anyone: () => string): DemoOrder[] {
  if (m.rugAtS > 0 && ageS > m.rugAtS) {
    // Le créateur et les gros vendent d'un coup, puis presque plus personne n'achète.
    m.rugAtS = 0;
    m.rate *= 0.12;
    m.bias = m.after = 0.3;
    return holders().slice(0, 6).map((who) => ({ who, part: 1 }));
  }
  const shape = ageS < m.peakS ? 0.35 + 0.65 * (ageS / m.peakS) : Math.exp(-(ageS - m.peakS) / m.fadeS);
  if (rnd() > m.rate * Math.max(shape, 0.012) * 0.1) return [];
  const bias = ageS < m.peakS * 1.5 ? m.bias : m.after;
  return Array.from({ length: rnd() < 0.06 ? 2 : 1 }, (): DemoOrder => {
    const list = rnd() < bias ? [] : holders();
    if (list.length === 0) return { who: anyone(), sol: m.size * (0.15 + rnd() ** 2 * 3) };
    return { who: list[Math.floor(rnd() * list.length)]!, part: rnd() < 0.7 ? 1 : 0.5 };
  });
}

export const demoName = (i: number): { name: string; symbol: string } => {
  const [name, symbol] = NAMES[i % NAMES.length]!;
  return { name: i < NAMES.length ? name : `${name} ${1 + Math.floor(i / NAMES.length)}`, symbol };
};

interface DemoToken {
  mint: string;
  curve: string;
  vault: string;
  dev: string;
  name: string;
  symbol: string;
  mayhem: boolean;
  mood: Mood;
  bornAt: number;
  slot: number;
  signature: string;
  vTokens: bigint;
  vSol: bigint;
  holders: Map<string, bigint>;
  wallets: string[];
  states: { slot: number; vTokens: bigint; vSol: bigint }[];
  done: boolean;
}

interface DemoTx {
  signature: string;
  slot: number;
  logs: string[];
  /** Transaction complète, fabriquée seulement si on la demande : l'encodage coûte cher. */
  json: () => object;
  addresses: string[];
  /** Antérieure à l'ouverture de la démonstration : rejouée à l'abonnement. */
  early: boolean;
}

export interface DemoOptions {
  random?: () => number;
  now?: () => number;
  /** Tokens standards par minute, et part de Mayhem en plus. */
  perMinute?: number;
  /** Transactions de robots par token, qui citent la courbe sans rien acheter. En vrai : une centaine. */
  noise?: number;
  /** Temps entre le traitement d'un bloc et sa confirmation. */
  confirmMs?: number;
  /** Temps avant qu'un abonnement prenne effet. */
  subscribeMs?: number;
  /** Part des créations dont le premier bloc est abandonné : elles sont confirmées deux blocs plus tard. */
  forks?: number;
  /** Secondes déjà écoulées à l'ouverture : des tokens sont alors en route dès le premier écran. */
  headStartS?: number;
}

export class DemoMarket {
  /** À passer au moteur à la place du réseau. */
  readonly fetchFn: typeof fetch;
  private readonly rnd: () => number;
  private readonly clock: () => number;
  private readonly startedAt: number;
  private readonly tokens = new Map<string, DemoToken>();
  private readonly byCurve = new Map<string, DemoToken>();
  private readonly txs = new Map<string, DemoTx>();
  private readonly byAddress = new Map<string, DemoTx[]>();
  private readonly sockets = new Set<DemoSocket>();
  private readonly crowd: string[];
  private timer: ReturnType<typeof setInterval> | null = null;
  private nextToken = 0;
  private nextMayhem = 0;
  private count = 0;
  /** Heure imposée pendant la mise en route. */
  private past: number | null = null;
  /** Coupe le direct pour montrer la reprise. */
  offline = false;
  readonly replayed = new Set<string>();

  constructor(readonly o: DemoOptions = {}) {
    this.rnd = o.random ?? Math.random;
    const real = o.now ?? Date.now;
    this.clock = () => this.past ?? real();
    const head = (o.headStartS ?? 0) * 1000;
    this.startedAt = real() - head;
    this.crowd = Array.from({ length: 260 }, () => this.key());
    this.fetchFn = (async (_url: unknown, init?: RequestInit) => {
      await pause(25 + this.rnd() * 70);
      if (this.offline) throw new Error("réseau coupé (démonstration)");
      const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: this.answer(method, params) }), { status: 200 });
    }) as typeof fetch;
    for (let t = 0; t < head; t += 100) {
      this.past = this.startedAt + t;
      this.step();
    }
    this.past = null;
  }

  readonly connect = (_url: string): SocketLike => {
    const socket = new DemoSocket(this);
    this.sockets.add(socket);
    return socket;
  };

  start(): void {
    this.timer ??= setInterval(() => this.step(), 100);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const s of this.sockets) s.close();
  }

  cut(): void {
    for (const s of [...this.sockets]) s.drop(1006, "");
  }

  get slot(): number {
    return 400_000_000 + Math.floor((this.clock() - this.startedAt) / SLOT_MS);
  }

  /** Transactions antérieures à l'ouverture, à rejouer une fois : créations encore jeunes, ou trades d'une courbe. */
  early(address: string): DemoTx[] {
    const list = (this.byAddress.get(address) ?? []).filter((tx) => tx.early);
    if (address !== PUMP_MINT_AUTHORITY) return list.filter((tx) => tx.addresses.length === 1);
    const fresh = new Set([...this.tokens.values()].filter((t) => !t.done && this.clock() - t.bornAt < 58_000).map((t) => t.signature));
    return list.filter((tx) => fresh.has(tx.signature));
  }

  forget(socket: DemoSocket): void {
    this.sockets.delete(socket);
  }

  // ---------------------------------------------------------------- vie du marché

  private step(): void {
    const now = this.clock();
    if (now >= this.nextToken) {
      this.create(false);
      this.nextToken = now + (60_000 / (this.o.perMinute ?? 9)) * (0.5 + this.rnd());
    }
    if (now >= this.nextMayhem) {
      this.create(true);
      this.nextMayhem = now + 3000 + this.rnd() * 6000;
    }
    for (const t of this.tokens.values()) if (!t.done) this.live(t, now);
    if (this.tokens.size > 160) this.prune(now);
  }

  private create(mayhem: boolean): void {
    const { name, symbol } = demoName(this.count++);
    const seen = this.slot;
    const moved = this.o.forks !== undefined && this.rnd() < this.o.forks;
    const slot = moved ? seen + 2 : seen;
    const t: DemoToken = {
      mint: this.key(), curve: this.key(), vault: this.key(), dev: this.key(), name, symbol, mayhem, mood: drawMood(this.rnd),
      bornAt: this.clock() + (moved ? 1200 : 0), slot, signature: this.key(64), vTokens: BigInt(START.vTokens * 1e6), vSol: BigInt(START.vSol * 1e9),
      holders: new Map(), wallets: [], states: [], done: false,
    };
    this.tokens.set(t.mint, t);
    this.byCurve.set(t.curve, t);
    const events: Uint8Array[] = [createEvent(t, this.time(slot))];
    const devSol = this.rnd() < 0.16 ? 1.8 + this.rnd() * 2 : this.rnd() * 1.2;
    const orders: Order[] = [{ who: t.dev, buy: true, amount: BigInt(Math.round(devSol * 1e9)) }];
    if (this.rnd() < 0.18) for (let i = 0; i < 4; i++) orders.push({ who: this.key(), buy: true, amount: BigInt(Math.round((0.8 + this.rnd() * 1.4) * 1e9)) });
    for (const o of orders) {
      const e = this.trade(t, o, slot);
      if (e) events.push(e);
    }
    this.commit(t, t.signature, slot, events, true, { vTokens: t.vTokens, vSol: BigInt(START.vSol * 1e9) }, seen);
  }

  private live(t: DemoToken, now: number): void {
    const age = (now - t.bornAt) / 1000;
    if (age < 0) return;
    if (age > 420 || (t.mayhem && age > 40)) {
      t.done = true;
      return;
    }
    if (t.mayhem) {
      if (this.rnd() < 0.05) this.send(t, [{ who: this.key(), buy: true, amount: BigInt(3e8) }]);
      return;
    }
    // Les robots se jettent sur chaque création : surtout dans la première seconde.
    const crowd = age < 4 ? ((this.o.noise ?? 12) * 0.1 * Math.exp(-age)) / 0.98 : 0;
    for (let n = crowd; n > 0; n--) if (this.rnd() < n) this.idle(t);
    const held = (w: string) => t.holders.get(w) ?? BigInt(0);
    const holders = () => t.wallets.filter((w) => held(w) > BigInt(0)).sort((x, y) => (held(x) < held(y) ? 1 : -1));
    const anyone = () => (this.rnd() < 0.8 ? this.crowd[Math.floor(this.rnd() * this.crowd.length)]! : this.key());
    const orders = crowdActs(t.mood, age, this.rnd, holders, anyone).map((o): Order =>
      "sol" in o
        ? { who: o.who, buy: true, amount: BigInt(Math.round(o.sol * 1e9)) }
        : { who: o.who, buy: false, amount: o.part === 1 ? held(o.who) : held(o.who) / BigInt(2) },
    );
    if (orders.length > 0) this.send(t, orders);
  }

  private send(t: DemoToken, orders: Order[]): void {
    const slot = this.slot;
    const before = { vTokens: t.vTokens, vSol: t.vSol };
    const events = orders.map((o) => this.trade(t, o, slot)).filter((e) => e !== null);
    if (events.length > 0) this.commit(t, this.key(64), slot, events, false, before);
  }

  /** Transaction réussie d'un robot qui n'a finalement rien acheté. */
  private idle(t: DemoToken): void {
    const signature = this.key(64);
    const slot = this.slot;
    const payer = this.key();
    const sol = lamports(t.vSol);
    const logs = [
      "Program ComputeBudget111111111111111111111111111111 invoke [1]", "Program ComputeBudget111111111111111111111111111111 success",
      `Program ${ROBOT} invoke [1]`, "Program log: conditions non réunies", `Program ${ROBOT} consumed 5120 of 90000 compute units`, `Program ${ROBOT} success`,
    ];
    this.publish(t, {
      signature, slot, early: this.past !== null, logs, addresses: [t.curve],
      json: () => ({
        slot, blockTime: this.time(slot), version: 0,
        transaction: { signatures: [signature], message: { accountKeys: [payer, t.curve, ROBOT], instructions: [{ programIdIndex: 2, accounts: [0, 1], data: "2" }] } },
        meta: { err: null, innerInstructions: [], loadedAddresses: { writable: [], readonly: [] }, logMessages: logs, preBalances: [5e7, sol, 1], postBalances: [4e7, sol, 1], preTokenBalances: [], postTokenBalances: [] },
      }),
    }, false);
  }

  private trade(t: DemoToken, o: Order, slot: number): Uint8Array | null {
    if (o.amount <= BigInt(0)) return null;
    let sol: bigint;
    let tokens: bigint;
    if (o.buy) {
      sol = o.amount;
      tokens = t.vTokens - K / (t.vSol + sol) - BigInt(1);
      const floor = BigInt(Math.round((START.vTokens - FOR_SALE) * 1e6));
      if (t.vTokens - tokens < floor) return null;
      t.vTokens -= tokens;
      t.vSol += sol;
      if (!t.holders.has(o.who)) t.wallets.push(o.who);
      t.holders.set(o.who, (t.holders.get(o.who) ?? BigInt(0)) + tokens);
    } else {
      tokens = o.amount;
      const after = K / (t.vTokens + tokens) + BigInt(1);
      sol = t.vSol - after;
      if (sol <= BigInt(0)) return null;
      t.vTokens += tokens;
      t.vSol = after;
      t.holders.set(o.who, (t.holders.get(o.who) ?? BigInt(0)) - tokens);
    }
    t.states.push({ slot, vTokens: t.vTokens, vSol: t.vSol });
    return tradeEvent(t, o, sol, tokens, this.time(slot));
  }

  private commit(t: DemoToken, signature: string, slot: number, events: Uint8Array[], creation: boolean, before: { vTokens: bigint; vSol: bigint }, seen = slot): void {
    const hidden = BigInt(START.vTokens * 1e6) - SUPPLY; // réserve virtuelle : elle n'existe pas sur le compte
    const vault = (vTokens: bigint) => ({ accountIndex: 3, mint: t.mint, owner: t.curve, uiTokenAmount: { amount: String(vTokens - hidden) } });
    const payer = this.key();
    const after = { vTokens: t.vTokens, vSol: t.vSol };
    const logs = [`Program ${PUMP_PROGRAM_ID} invoke [1]`, `Program log: Instruction: ${creation ? "CreateV2" : "BuyV3"}`];
    for (const e of events) {
      logs.push(`Program data: ${base64(e)}`, `Program ${PUMP_PROGRAM_ID} invoke [2]`, `Program ${PUMP_PROGRAM_ID} success`);
    }
    logs.push(`Program ${PUMP_PROGRAM_ID} success`);
    // Comme en vrai, une partie des logs arrive coupée : le moteur lit alors la transaction entière.
    const cut = !creation && this.rnd() < 0.06;
    const tx: DemoTx = {
      signature, slot, early: this.past !== null, logs: cut ? [...logs.slice(0, 2), "Log truncated"] : logs, addresses: [t.curve, ...(creation ? [PUMP_MINT_AUTHORITY] : [])],
      json: () => {
        const keys = [payer, t.mint, t.curve, t.vault, TOKEN_2022_PROGRAM_ID, EVENT_AUTHORITY, PUMP_PROGRAM_ID, PUMP_MINT_AUTHORITY];
        const inner = events.map((e) => ({ programIdIndex: 6, accounts: [5], data: base58Encode(concat(EVENT_TAG, e)), stackHeight: 2 }));
        const setup = [
          { programIdIndex: 4, accounts: [1], data: base58Encode(concat(Uint8Array.of(20, 6), base58Decode(PUMP_MINT_AUTHORITY), Uint8Array.of(0))), stackHeight: 2 },
          { programIdIndex: 4, accounts: [1, 7], data: base58Encode(Uint8Array.of(6, 0, 0)), stackHeight: 2 },
        ];
        return {
          slot, blockTime: this.time(slot), version: 0,
          transaction: { signatures: [signature], message: { accountKeys: keys, instructions: [{ programIdIndex: 6, accounts: [1, 2], data: base58Encode(Uint8Array.of(1, 2, 3)) }] } },
          meta: { err: null, innerInstructions: [{ index: 0, instructions: creation ? [...setup, ...inner] : inner }], loadedAddresses: { writable: [], readonly: [] }, logMessages: logs,
            preBalances: [9e9, 1, creation ? 0 : lamports(before.vSol), 2e6, 1, 1, 1, 1], postBalances: [8e9, 1, lamports(after.vSol), 2e6, 1, 1, 1, 1],
            preTokenBalances: creation ? [] : [vault(before.vTokens)], postTokenBalances: [vault(after.vTokens)] },
        };
      },
    };
    this.publish(t, tx, true, seen);
  }

  private publish(t: DemoToken, tx: DemoTx, moves: boolean, seen = tx.slot): void {
    this.txs.set(tx.signature, tx);
    for (const a of tx.addresses) {
      const list = this.byAddress.get(a) ?? [];
      list.push(tx);
      if (list.length > 1500) list.shift();
      this.byAddress.set(a, list);
    }
    if (tx.early) return;
    // Annoncé une première fois dès le bloc traité, puis quand il est confirmé, avec un petit retard de réseau.
    const wait = 60 + this.rnd() * 100;
    const confirm = (this.o.confirmMs ?? SLOT_MS * 2) + (tx.slot - seen) * SLOT_MS;
    setTimeout(() => {
      for (const s of this.sockets) s.announce({ ...tx, slot: seen }, true, null);
    }, wait);
    setTimeout(() => {
      for (const s of this.sockets) s.announce(tx, false, moves ? { curve: t.curve, data: () => this.account(t, tx.slot) } : null);
    }, wait + confirm);
  }

  private prune(now: number): void {
    for (const t of this.tokens.values()) {
      if (!t.done || now - t.bornAt < 500_000) continue;
      this.tokens.delete(t.mint);
      this.byCurve.delete(t.curve);
      for (const tx of this.byAddress.get(t.curve) ?? []) this.txs.delete(tx.signature);
      this.byAddress.delete(t.curve);
    }
  }

  // ---------------------------------------------------------------- réponses du faux fournisseur

  private answer(method: string, params: unknown[]): unknown {
    const confirmed = this.slot - 2;
    if (method === "getTransaction") {
      const tx = this.txs.get(params[0] as string);
      return tx && tx.slot <= confirmed ? tx.json() : null;
    }
    if (method === "getSignaturesForAddress") {
      const [address, o] = params as [string, { limit: number; until?: string; before?: string }];
      let list = (this.byAddress.get(address) ?? []).filter((t) => t.slot <= confirmed).reverse();
      if (o.before) list = list.slice(list.findIndex((t) => t.signature === o.before) + 1);
      const stop = list.findIndex((t) => t.signature === o.until);
      if (stop >= 0) list = list.slice(0, stop);
      return list.slice(0, o.limit).map((t) => ({ signature: t.signature, slot: t.slot, err: null, blockTime: this.time(t.slot) }));
    }
    if (method === "getAccountInfo") {
      const token = this.byCurve.get(params[0] as string);
      if (token) return { context: { slot: confirmed }, value: { data: [this.account(token, confirmed), "base64"] } };
      const mint = new Uint8Array(82);
      mint[44] = 6;
      mint[45] = 1;
      return { context: { slot: confirmed }, value: this.tokens.has(params[0] as string) ? { data: [base64(mint), "base64"] } : null };
    }
    return method === "getMinimumBalanceForRentExemption" ? 2_039_280 : null;
  }

  private account(t: DemoToken, slot: number): string {
    let at = { vTokens: BigInt(START.vTokens * 1e6), vSol: BigInt(START.vSol * 1e9) };
    for (let i = t.states.length - 1; i >= 0; i--) {
      if (t.states[i]!.slot <= slot) {
        at = t.states[i]!;
        break;
      }
    }
    const w = new Writer();
    w.hex("17b7f83760d8ac60").u64(at.vTokens).u64(at.vSol).u64(at.vTokens).u64(at.vSol - BigInt(START.vSol * 1e9)).u64(SUPPLY);
    w.bool(false).key(t.dev).bool(t.mayhem).bool(false).key(ZERO_KEY);
    return base64(w.done());
  }

  private time(slot: number): number {
    return Math.floor((this.startedAt + (slot - 400_000_000) * SLOT_MS) / 1000);
  }

  private key(length = 32): string {
    return base58Encode(Uint8Array.from({ length }, () => Math.floor(this.rnd() * 256)));
  }
}

interface Order {
  who: string;
  buy: boolean;
  amount: bigint;
}

class DemoSocket implements SocketLike {
  onopen: ((event: never) => void) | null = null;
  onmessage: ((event: never) => void) | null = null;
  onerror: ((event: never) => void) | null = null;
  onclose: ((event: never) => void) | null = null;
  private readonly subs = new Map<number, { kind: string; address: string; early: boolean }>();
  private id = 0;
  private alive = true;
  private readonly beat: ReturnType<typeof setInterval>;

  constructor(private readonly market: DemoMarket) {
    setTimeout(() => {
      if (this.market.offline) this.drop(1006, "");
      else if (this.alive) this.onopen?.({} as never);
    }, 120);
    this.beat = setInterval(() => {
      for (const [id, s] of this.subs) if (s.kind === "slot") this.push("slot", id, { slot: market.slot });
    }, SLOT_MS);
  }

  send(data: string): void {
    const m = JSON.parse(data) as { id?: number; method: string; params?: unknown[] };
    if (m.id === undefined) return;
    if (m.method.endsWith("Unsubscribe")) {
      this.subs.delete(m.params![0] as number);
      return this.emit({ id: m.id, result: true });
    }
    const kind = m.method.replace("Subscribe", "");
    const p = m.params?.[0];
    const id = ++this.id;
    const early = (m.params?.[1] as { commitment?: string } | undefined)?.commitment === "processed";
    const address = kind === "logs" ? (p as { mentions: string[] }).mentions[0]! : ((p as string | undefined) ?? "");
    setTimeout(() => {
      this.subs.set(id, { kind, early, address });
      this.emit({ id: m.id, result: id });
    }, this.market.o.subscribeMs ?? 30);
    if (kind !== "logs" || this.market.replayed.has(address)) return;
    this.market.replayed.add(address);
    // Après le premier battement de slot, pour que l'âge des tokens soit juste.
    setTimeout(() => {
      for (const tx of this.market.early(address)) this.push("logs", id, logsOf(tx));
    }, address === PUMP_MINT_AUTHORITY ? 650 : 40);
  }

  announce(tx: DemoTx, early: boolean, account: { curve: string; data: () => string } | null): void {
    let data: string | null = null;
    for (const [id, s] of this.subs) {
      if (s.early !== early) continue;
      if (s.kind === "logs" && tx.addresses.includes(s.address)) {
        this.push("logs", id, logsOf(tx));
      } else if (s.kind === "account" && s.address === account?.curve) {
        data ??= account.data();
        this.push("account", id, { context: { slot: tx.slot }, value: { data: [data, "base64"] } });
      }
    }
  }

  drop(code: number, reason: string): void {
    if (!this.alive) return;
    this.close();
    this.onclose?.({ code, reason } as never);
  }

  close(): void {
    this.alive = false;
    clearInterval(this.beat);
    this.market.forget(this);
  }

  private push(kind: string, subscription: number, result: object): void {
    this.emit({ method: `${kind}Notification`, params: { subscription, result } });
  }

  private emit(message: object): void {
    if (this.alive) this.onmessage?.({ data: JSON.stringify(message) } as never);
  }
}

/** Programme inventé, qui joue le rôle des robots. */
const ROBOT = "Rob1nventedXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
/** Solde du compte de la courbe : le loyer du compte, puis les SOL des acheteurs. */
const lamports = (vSol: bigint): number => 2_310_000 + Number(vSol) - START.vSol * 1e9;

const logsOf = (tx: DemoTx): object => ({ context: { slot: tx.slot }, value: { signature: tx.signature, err: null, logs: tx.logs } });

// ------------------------------------------------------------------ format officiel des événements

const EVENT_TAG = Uint8Array.from([0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d]);

function createEvent(t: DemoToken, time: number): Uint8Array {
  const w = new Writer().hex("1b72a94ddeeb6376").text(t.name).text(t.symbol).text("https://exemple.invalid/demo.json");
  w.key(t.mint).key(t.curve).key(t.dev).key(t.dev).u64(BigInt(time)).u64(t.vTokens).u64(t.vSol).u64(BigInt(Math.round(FOR_SALE * 1e6))).u64(SUPPLY);
  return w.key(TOKEN_2022_PROGRAM_ID).bool(t.mayhem).bool(false).key(ZERO_KEY).u64(t.vSol).u64(BigInt(0)).bool(false).bool(false).done();
}

function tradeEvent(t: DemoToken, o: Order, sol: bigint, tokens: bigint, time: number): Uint8Array {
  const zero = BigInt(0);
  const w = new Writer().hex("bddb7fd34ee661ee").key(t.mint).u64(sol).u64(tokens).bool(o.buy).key(t.mayhem && o.who !== t.dev ? MAYHEM_AGENT : o.who);
  w.u64(BigInt(time)).u64(t.vSol).u64(t.vTokens).u64(t.vSol - BigInt(START.vSol * 1e9)).u64(t.vTokens);
  w.key(ZERO_KEY).u64(BigInt(95)).u64((sol * BigInt(95)) / BigInt(10_000)).key(t.dev).u64(BigInt(30)).u64((sol * BigInt(30)) / BigInt(10_000));
  w.bool(false).u64(zero).u64(zero).u64(zero).u64(zero).text(o.buy ? "buy_v3" : "sell_v3").bool(t.mayhem).u64(zero).u64(zero).u64(zero).u64(zero).u32(0);
  return w.key(ZERO_KEY).u64(sol).u64(t.vSol).u64(zero).u64(zero).u64(zero).u64(zero).u64(zero).u64(zero).done();
}

class Writer {
  private readonly parts: number[] = [];
  hex(text: string): this {
    for (let i = 0; i < text.length; i += 2) this.parts.push(parseInt(text.slice(i, i + 2), 16));
    return this;
  }
  u32(n: number): this {
    for (let i = 0; i < 4; i++) this.parts.push((n >>> (8 * i)) & 255);
    return this;
  }
  u64(n: bigint): this {
    let x = n;
    for (let i = 0; i < 8; i++) {
      this.parts.push(Number(x & BigInt(255)));
      x >>= BigInt(8);
    }
    return this;
  }
  bool(b: boolean): this {
    this.parts.push(b ? 1 : 0);
    return this;
  }
  key(k: string): this {
    this.parts.push(...base58Decode(k));
    return this;
  }
  text(t: string): this {
    const bytes = new TextEncoder().encode(t);
    this.u32(bytes.length).parts.push(...bytes);
    return this;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

function concat(...list: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(list.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const a of list) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

function base64(data: Uint8Array): string {
  let raw = "";
  for (const b of data) raw += String.fromCharCode(b);
  return btoa(raw);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
