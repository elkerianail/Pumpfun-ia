// Lecture des événements pump.fun, à deux endroits :
// - les instructions internes de la transaction (Anchor `emit_cpi!`) : source sûre, un crédit ;
// - les lignes « Program data: » des logs reçus en direct : gratuites, mais parfois tronquées.
//
// Format vérifié sur l'IDL officiel : github.com/pump-fun/pump-public-docs, idl/pump.json,
// commit e244b35ba70864c029411e81ed1bbd4dee4d2926 (28 novembre 2026).
//
// Une instruction interne réussie du programme pump.fun qui porte l'étiquette d'événement ne peut
// pas être imitée par un autre programme : elle doit être signée par son « event authority ».
import { base58Decode, base58Encode, base64Decode } from "./base58";

export const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
export const ZERO_KEY = "11111111111111111111111111111111";
/** Autorité de mint de pump.fun. Seules les créations de tokens la citent : la surveiller suffit. */
export const PUMP_MINT_AUTHORITY = "TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM";
/** Robot officiel du mode Mayhem : jamais un acheteur ni un détenteur. */
export const MAYHEM_AGENT = "BwWK17cbHxwWBKZkUYvzxLcNQ1YVyaFezduWbtm2de6s";

const EVENT_TAG = hex("e445a52e51cb9a1d");
const TRADE_EVENT = hex("bddb7fd34ee661ee");
const CREATE_EVENT = hex("1b72a94ddeeb6376");
const COMPLETE_EVENT = hex("5f72619cd42e9808");
const BONDING_CURVE_ACCOUNT = hex("17b7f83760d8ac60");
/** Pas de littéral « 0n » : Next.js compile souvent en ES2017, qui les refuse. */
export const ZERO = BigInt(0);

export interface TradeEvent {
  mint: string;
  /** Lamports échangés avec la courbe. Vaut 0 si le token n'est pas coté en SOL. */
  solAmount: bigint;
  /** Unités de base du token (6 décimales). */
  tokenAmount: bigint;
  isBuy: boolean;
  user: string;
  timestamp: number;
  /** Réserves APRÈS le trade. Toujours les utiliser pour le prix. */
  virtualSolReserves: bigint;
  virtualTokenReserves: bigint;
  realSolReserves: bigint;
  realTokenReserves: bigint;
  /** Champs ajoutés au fil des mises à jour : absents des anciens événements. */
  feeBps?: bigint;
  fee?: bigint;
  creator?: string;
  creatorFeeBps?: bigint;
  creatorFee?: bigint;
  ixName?: string;
  mayhemMode?: boolean;
  buybackFee?: bigint;
  quoteMint?: string;
  quoteAmount?: bigint;
  virtualQuoteReserves?: bigint;
  realQuoteReserves?: bigint;
  block0Fee?: bigint;
}

export interface CreateEvent {
  name: string;
  symbol: string;
  uri: string;
  mint: string;
  bondingCurve: string;
  user: string;
  creator: string;
  timestamp: number;
  virtualTokenReserves: bigint;
  virtualSolReserves: bigint;
  realTokenReserves: bigint;
  tokenTotalSupply: bigint;
  tokenProgram?: string;
  isMayhemMode?: boolean;
  quoteMint?: string;
}

export interface BondingCurveState {
  virtualTokenReserves: bigint;
  virtualQuoteReserves: bigint;
  realTokenReserves: bigint;
  realQuoteReserves: bigint;
  tokenTotalSupply: bigint;
  complete: boolean;
  creator?: string;
  isMayhemMode?: boolean;
  quoteMint?: string;
  createdAtSlot?: bigint;
}

/** Réponse de `getTransaction` avec `encoding: "json"`. */
export interface RawTransaction {
  slot: number;
  blockTime?: number | null;
  version?: number | "legacy";
  meta: {
    err: unknown;
    innerInstructions?: { index: number; instructions: RawInstruction[] }[] | null;
    loadedAddresses?: { writable?: string[]; readonly?: string[] } | null;
    logMessages?: string[] | null;
    preTokenBalances?: TokenBalance[] | null;
    postTokenBalances?: TokenBalance[] | null;
    preBalances?: number[] | null;
    postBalances?: number[] | null;
  } | null;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: (string | { pubkey: string })[];
      instructions: RawInstruction[];
    };
  };
}
export interface TokenBalance {
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string };
}
export interface RawInstruction {
  programIdIndex?: number;
  programId?: string;
  accounts?: (number | string)[];
  data?: string;
}

export interface PumpEvents {
  signature: string;
  slot: number;
  failed: boolean;
  /** false : instructions internes absentes de la réponse. On ne peut rien conclure. */
  readable: boolean;
  /** Dans l'ordre d'exécution de la transaction. */
  trades: TradeEvent[];
  creates: CreateEvent[];
  /** La courbe s'est remplie dans cette transaction. */
  completed: boolean;
  /** Événements reconnus mais indéchiffrables : le format a changé, à signaler. */
  undecoded: number;
  /** Variation des soldes en tokens, clé « propriétaire:mint ». Contre-vérifie les trades. */
  tokenDeltas: Map<string, bigint>;
}

export function extractPumpEvents(tx: RawTransaction): PumpEvents {
  const out: PumpEvents = {
    signature: tx.transaction.signatures[0] ?? "",
    slot: tx.slot,
    failed: tx.meta != null && tx.meta.err != null,
    readable: tx.meta != null && Array.isArray(tx.meta.innerInstructions),
    trades: [],
    creates: [],
    completed: false,
    undecoded: 0,
    tokenDeltas: tokenDeltas(tx),
  };
  if (out.failed || !out.readable) return out;
  for (const ix of innerInstructions(tx)) {
    if (ix.programId === PUMP_PROGRAM_ID && ix.data && startsWith(ix.data, EVENT_TAG)) collect(ix.data.subarray(8), out);
  }
  return out;
}

export interface LogEvents extends PumpEvents {
  /** Le fournisseur a coupé les logs : des événements manquent peut-être. */
  truncated: boolean;
}

/**
 * Événements écrits dans les logs d'une transaction réussie. N'importe quel programme peut écrire une
 * ligne « Program data: » : on ne garde que celles écrites pendant l'exécution de pump.fun.
 */
export function eventsFromLogs(signature: string, slot: number, logs: readonly string[]): LogEvents {
  const out: LogEvents = {
    signature, slot, failed: false, readable: true, trades: [], creates: [], completed: false, undecoded: 0,
    tokenDeltas: new Map(), truncated: false,
  };
  const running: string[] = [];
  for (const line of logs) {
    if (line === "Log truncated") out.truncated = true;
    const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      running.length = Number(invoke[2]) - 1;
      running.push(invoke[1]!);
    } else if (/^Program \w+ (success$|failed)/.test(line)) running.pop();
    else if (line.startsWith("Program data: ") && running[running.length - 1] === PUMP_PROGRAM_ID) {
      collect(base64Decode(line.slice(14).trim()), out);
    }
  }
  return out;
}

function collect(event: Uint8Array, out: PumpEvents): void {
  const body = event.subarray(8);
  if (startsWith(event, TRADE_EVENT)) {
    const trade = decodeTradeEvent(body);
    if (trade) out.trades.push(trade);
    else out.undecoded++;
  } else if (startsWith(event, CREATE_EVENT)) {
    const create = decodeCreateEvent(body);
    if (create) out.creates.push(create);
    else out.undecoded++;
  } else if (startsWith(event, COMPLETE_EVENT)) out.completed = true;
}

export function sameTrades(a: readonly TradeEvent[], b: readonly TradeEvent[]): boolean {
  return a.length === b.length && a.every((t, i) => identity(t) === identity(b[i]!));
}

/** Ce qui définit un trade. Deux trades d'une même transaction peuvent être identiques. */
export function identity(t: TradeEvent): string {
  return `${t.mint}:${t.user}:${t.isBuy ? "achat" : "vente"}:${t.tokenAmount}:${t.solAmount}:${t.virtualTokenReserves}`;
}

/**
 * Les logs d'une transaction disent-ils la même chose que ses instructions internes ?
 * `none` : logs entiers mais sans les trades. `cut` : logs tronqués et trades manquants.
 */
export function logAgreement(tx: RawTransaction, e: PumpEvents): "same" | "none" | "cut" | "different" | null {
  const logs = tx.meta?.logMessages;
  if (!logs || e.failed || e.trades.length === 0) return null;
  const found = eventsFromLogs(e.signature, e.slot, logs);
  if (sameTrades(found.trades, e.trades)) return "same";
  if (found.truncated) return "cut";
  return found.trades.length === 0 ? "none" : "different";
}

/**
 * Contre-vérification gratuite : les tokens sortis de la courbe d'après les trades doivent être ceux
 * qui manquent à son solde. Les deux chiffres viennent de deux parties indépendantes de la réponse.
 * null : la vérification ne s'applique pas (pas de solde fourni, ou courbe terminée).
 */
export function matchesBalances(e: PumpEvents, mint: string, bondingCurve: string): boolean | null {
  if (e.completed || e.tokenDeltas.size === 0) return null;
  const delta = e.tokenDeltas.get(`${bondingCurve}:${mint}`) ?? ZERO;
  const trades = e.trades.filter((t) => t.mint === mint);
  const create = e.creates.find((c) => c.mint === mint);
  if (trades.length === 0 && !create && delta === ZERO) return null; // rien à vérifier
  let expected = create?.tokenTotalSupply ?? ZERO;
  for (const t of trades) expected += t.isBuy ? -t.tokenAmount : t.tokenAmount;
  return delta === expected;
}

export interface CreationAnalysis extends PumpEvents {
  create: CreateEvent | null;
  /** true : l'autorité de mint est supprimée dans la transaction. null : non déterminé. */
  mintAuthorityRevoked: boolean | null;
  /** true : aucune autorité de gel. null : non déterminé. */
  freezeAuthorityAbsent: boolean | null;
}

/**
 * Une seule lecture de la transaction de création donne le mode Mayhem, la cotation, l'achat du dev,
 * les achats groupés de la même transaction et les autorités du mint. Aucun appel au compte mint.
 */
export function analyzeCreation(tx: RawTransaction, mint?: string): CreationAnalysis {
  const events = extractPumpEvents(tx);
  const create = events.creates.find((c) => !mint || c.mint === mint) ?? null;
  const target = mint ?? create?.mint;
  let mintAuthorityRevoked: boolean | null = null;
  let freezeAuthorityAbsent: boolean | null = null;
  if (!events.failed && events.readable && target) {
    for (const ix of [...topInstructions(tx), ...innerInstructions(tx)]) {
      if (ix.programId !== TOKEN_PROGRAM_ID && ix.programId !== TOKEN_2022_PROGRAM_ID) continue;
      if (!ix.data || ix.accounts[0] !== target) continue;
      const tag = ix.data[0];
      // InitializeMint (0) et InitializeMint2 (20) : [tag, décimales, autorité(32), option gel].
      if ((tag === 0 || tag === 20) && ix.data.length >= 35) {
        mintAuthorityRevoked = false;
        freezeAuthorityAbsent = ix.data[34] === 0;
      }
      // SetAuthority (6) : [6, type, option nouvelle autorité]. Type 0 = mint, 1 = gel.
      if (tag === 6 && ix.data.length >= 3) {
        const removed = ix.data[2] === 0;
        if (ix.data[1] === 0) mintAuthorityRevoked = removed;
        if (ix.data[1] === 1) freezeAuthorityAbsent = removed;
      }
    }
  }
  return { ...events, create, mintAuthorityRevoked, freezeAuthorityAbsent };
}

/** true si le token est coté en SOL. Les autres (USDC, autre token) ne sont pas simulables ici. */
export function isSolQuoted(e: { quoteMint?: string }): boolean {
  return e.quoteMint === undefined || e.quoteMint === ZERO_KEY || e.quoteMint === WRAPPED_SOL;
}

/** Prix en SOL d'un token entier, d'après les réserves virtuelles. */
export function priceSol(r: { virtualSolReserves: bigint; virtualTokenReserves: bigint }): number {
  if (r.virtualTokenReserves <= ZERO) return Number.NaN;
  return Number(r.virtualSolReserves) / 1e9 / (Number(r.virtualTokenReserves) / 1e6);
}

/** Compte du mint, lu par `getAccountInfo` : les deux autorités doivent être absentes. */
export function decodeMintAuthorities(data: Uint8Array): { mintAuthorityRevoked: boolean; freezeAuthorityAbsent: boolean } | null {
  if (data.length < 82) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { mintAuthorityRevoked: view.getUint32(0, true) === 0, freezeAuthorityAbsent: view.getUint32(46, true) === 0 };
}

/** Compte de la courbe reçu par `accountSubscribe` ou `getAccountInfo` (données en base64). */
export function decodeBondingCurve(data: Uint8Array): BondingCurveState | null {
  if (!startsWith(data, BONDING_CURVE_ACCOUNT)) return null;
  const r = new Reader(data.subarray(8));
  if (r.left < 41) return null;
  const state: BondingCurveState = {
    virtualTokenReserves: r.u64(),
    virtualQuoteReserves: r.u64(),
    realTokenReserves: r.u64(),
    realQuoteReserves: r.u64(),
    tokenTotalSupply: r.u64(),
    complete: r.bool(),
  };
  // Les anciens comptes sont plus courts : les champs absents restent indéfinis.
  if (r.left >= 32) state.creator = r.pubkey();
  if (r.left >= 1) state.isMayhemMode = r.bool();
  if (r.left >= 1) r.skip(1); // is_cashback_coin
  if (r.left >= 32) state.quoteMint = r.pubkey();
  if (r.left >= 8 + 1 + 1 + 8 + 8 + 1 + 8 + 8 + 8 + 8) {
    r.skip(8 + 1 + 1 + 8 + 8 + 1 + 8 + 8 + 8);
    state.createdAtSlot = r.u64();
  }
  return state;
}

export function decodeTradeEvent(body: Uint8Array): TradeEvent | null {
  const r = new Reader(body);
  if (r.left < 32 + 8 + 8 + 1 + 32 + 8 + 8 * 4) return null;
  const e: TradeEvent = {
    mint: r.pubkey(),
    solAmount: r.u64(),
    tokenAmount: r.u64(),
    isBuy: r.bool(),
    user: r.pubkey(),
    timestamp: Number(r.i64()),
    virtualSolReserves: r.u64(),
    virtualTokenReserves: r.u64(),
    realSolReserves: r.u64(),
    realTokenReserves: r.u64(),
  };
  // La suite s'est allongée avec le temps. On lit tant qu'il reste des octets, puis on s'arrête.
  try {
    r.skip(32); // fee_recipient (clé nulle = frais gardés sur la courbe, trades v3)
    e.feeBps = r.u64();
    e.fee = r.u64();
    e.creator = r.pubkey();
    e.creatorFeeBps = r.u64();
    e.creatorFee = r.u64();
    r.skip(1 + 8 + 8 + 8 + 8); // volume : track, unclaimed, claimed, current, last_update
    e.ixName = r.string();
    e.mayhemMode = r.bool();
    r.skip(8 + 8); // cashback
    r.skip(8); // buyback_fee_basis_points
    e.buybackFee = r.u64();
    r.skip(r.u32() * (32 + 2)); // shareholders
    e.quoteMint = r.pubkey();
    e.quoteAmount = r.u64();
    e.virtualQuoteReserves = r.u64();
    e.realQuoteReserves = r.u64();
    r.skip(8 * 4); // holder_rewards_bps, holder_rewards, creator_fee_unclaimed, quote_transfer_fee
    e.block0Fee = r.u64();
  } catch (error) {
    if (!(error instanceof EndOfData)) throw error;
  }
  return e;
}

export function decodeCreateEvent(body: Uint8Array): CreateEvent | null {
  const r = new Reader(body);
  try {
    const e: CreateEvent = {
      name: r.string(),
      symbol: r.string(),
      uri: r.string(),
      mint: r.pubkey(),
      bondingCurve: r.pubkey(),
      user: r.pubkey(),
      creator: r.pubkey(),
      timestamp: Number(r.i64()),
      virtualTokenReserves: r.u64(),
      virtualSolReserves: r.u64(),
      realTokenReserves: r.u64(),
      tokenTotalSupply: r.u64(),
    };
    try {
      e.tokenProgram = r.pubkey();
      e.isMayhemMode = r.bool();
      r.skip(1); // is_cashback_enabled
      e.quoteMint = r.pubkey();
    } catch (error) {
      if (!(error instanceof EndOfData)) throw error;
    }
    return e;
  } catch (error) {
    if (error instanceof EndOfData) return null;
    throw error;
  }
}

/** Solde d'un compte avant et après la transaction, en lamports. Fourni même pour une transaction sans trade. */
export function lamportsOf(tx: RawTransaction, address: string): { before: number; after: number } | null {
  const i = accountKeys(tx).indexOf(address);
  const [before, after] = [tx.meta?.preBalances?.[i], tx.meta?.postBalances?.[i]];
  return before === undefined || after === undefined ? null : { before, after };
}

/** Programmes appelés directement par une transaction, sans les deux qui accompagnent presque tout. */
export function programsOf(logs: readonly string[]): string[] {
  const found = new Set<string>();
  for (const line of logs) {
    const id = /^Program (\w+) invoke \[1\]$/.exec(line)?.[1];
    if (id && id !== "ComputeBudget111111111111111111111111111111" && id !== ZERO_KEY) found.add(id);
  }
  return [...found];
}

// ---------------------------------------------------------------- interne

interface ResolvedInstruction {
  programId: string;
  accounts: string[];
  data: Uint8Array | null;
}

function accountKeys(tx: RawTransaction): string[] {
  const own = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const loaded = tx.meta?.loadedAddresses;
  return [...own, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
}

function resolve(list: RawInstruction[], keys: string[]): ResolvedInstruction[] {
  return list.map((ix) => {
    let data: Uint8Array | null = null;
    if (typeof ix.data === "string") {
      try {
        data = base58Decode(ix.data);
      } catch {
        data = null;
      }
    }
    return {
      programId: ix.programId ?? (ix.programIdIndex === undefined ? "" : (keys[ix.programIdIndex] ?? "")),
      accounts: (ix.accounts ?? []).map((a) => (typeof a === "number" ? (keys[a] ?? "") : a)),
      data,
    };
  });
}

function topInstructions(tx: RawTransaction): ResolvedInstruction[] {
  return resolve(tx.transaction.message.instructions, accountKeys(tx));
}

function innerInstructions(tx: RawTransaction): ResolvedInstruction[] {
  const keys = accountKeys(tx);
  const groups = [...(tx.meta?.innerInstructions ?? [])].sort((a, b) => a.index - b.index);
  return groups.flatMap((g) => resolve(g.instructions, keys));
}

function tokenDeltas(tx: RawTransaction): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const add = (list: TokenBalance[] | null | undefined, sign: bigint) => {
    for (const b of list ?? []) {
      if (!b.owner) continue;
      const key = `${b.owner}:${b.mint}`;
      out.set(key, (out.get(key) ?? ZERO) + sign * BigInt(b.uiTokenAmount.amount));
    }
  };
  add(tx.meta?.postTokenBalances, BigInt(1));
  add(tx.meta?.preTokenBalances, BigInt(-1));
  return out;
}

class EndOfData extends Error {}

class Reader {
  private readonly view: DataView;
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  get left(): number {
    return this.bytes.length - this.pos;
  }
  private take(n: number): number {
    if (n < 0 || this.left < n) throw new EndOfData();
    const at = this.pos;
    this.pos += n;
    return at;
  }
  skip(n: number): void {
    this.take(n);
  }
  bool(): boolean {
    return this.bytes[this.take(1)] !== 0;
  }
  u32(): number {
    return this.view.getUint32(this.take(4), true);
  }
  u64(): bigint {
    return this.view.getBigUint64(this.take(8), true);
  }
  i64(): bigint {
    return this.view.getBigInt64(this.take(8), true);
  }
  pubkey(): string {
    const at = this.take(32);
    return base58Encode(this.bytes.subarray(at, at + 32));
  }
  string(): string {
    const length = this.u32();
    const at = this.take(length);
    return new TextDecoder().decode(this.bytes.subarray(at, at + length));
  }
}

function hex(text: string): Uint8Array {
  return Uint8Array.from(text.match(/../g)!.map((b) => parseInt(b, 16)));
}

function startsWith(data: Uint8Array, prefix: Uint8Array): boolean {
  if (data.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (data[i] !== prefix[i]) return false;
  return true;
}
