// Preuve sur de VRAIS trades : chaque transaction de 10 tokens est lue en entier, sans raccourci.
// Lecture seule : aucun portefeuille, aucune transaction envoyée.
import { programsOf, PUMP_MINT_AUTHORITY } from "./events";
import { TradeFeed } from "./feed";
import { redact, secretsOf } from "./redact";
import { describe, RpcQueue } from "./rpcQueue";
import { screenCreation } from "./screen";
import type { FeedTrade } from "./tokenState";

export interface ProofOptions {
  tokens?: number;
  minAgeMs?: number;
  maxAgeMs?: number;
  minTrades?: number;
  rps?: number;
  /** Reçoit quelques vraies transactions, pour en faire des tests. */
  onSample?: (signature: string, tx: object) => void;
  onProgress?: (done: number, wanted: number) => void;
  /** File d'une mesure en cours : la preuve passe après elle, sans dépasser la limite du fournisseur. */
  rpc?: RpcQueue;
}

export async function prove(rpcUrl: string, o: ProofOptions & { fetchFn?: typeof fetch } = {}): Promise<{ ok: boolean; text: string }> {
  const wanted = o.tokens ?? 10;
  const minTrades = o.minTrades ?? 3;
  let credits = 0;
  const rpc = o.rpc ?? new RpcQueue({ url: rpcUrl, onCredits: (n) => (credits += n), ...(o.rps ? { rps: o.rps } : {}), ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}) });
  const examples: FeedTrade[] = [];
  /** Robots qui citent la courbe sans acheter ni vendre : ils expliquent presque tout le volume. */
  const robots = { silent: 0, all: 0, programs: new Map<string, number>() };
  const feed = new TradeFeed({
    rpc, maxTransactions: 400, onTrade: (_mint, t) => void examples.push(t),
    onRead: (tx, events) => {
      robots.all++;
      if (events.trades.length > 0) return;
      robots.silent++;
      for (const id of programsOf(tx.meta?.logMessages ?? [])) robots.programs.set(id, (robots.programs.get(id) ?? 0) + 1);
    },
  });
  const lines: string[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => void (skipped[why] = (skipped[why] ?? 0) + 1);
  const finish = (ok: boolean) => ({ ok, text: redact(lines.join("\n"), secretsOf(rpcUrl)) });

  const list = await rpc.call<{ signature: string; err: unknown; blockTime?: number | null }[]>(
    "getSignaturesForAddress",
    [PUMP_MINT_AUTHORITY, { limit: 1000, commitment: "confirmed" }],
  );
  if (!list.ok || !list.value) {
    lines.push(`PREUVE IMPOSSIBLE : créations non listées, ${describe(list)}`);
    return finish(false);
  }
  const now = Date.now();
  const ages = list.value.filter((s) => s.err == null).map((s) => ({ ...s, age: now - (s.blockTime ?? 0) * 1000 }));
  const candidates = ages.filter((s) => s.age >= (o.minAgeMs ?? 60_000) && s.age <= (o.maxAgeMs ?? 1_800_000));

  let tested = 0;
  let good = 0;
  let listed = 0;
  let read = 0;
  const kept: string[] = [];
  for (const candidate of candidates) {
    if (tested >= wanted) break;
    const creation = await feed.readCreation(candidate.signature);
    const verdict = screenCreation(creation);
    if (!creation.ok || verdict.kind === "excluded") {
      skip("reason" in verdict ? verdict.reason : "inconnu");
      continue;
    }
    const { create, analysis } = creation;
    feed.follow(creation, { priority: o.rpc ? 2 : 1 });
    const v = await feed.verify(create.mint, { effort: "tout", deadlineMs: 180_000 });
    feed.unfollow(create.mint);
    if (/trop actif/.test(v.reason)) {
      skip("trop actif pour le quota");
      continue;
    }
    if (v.coverage.listed < minTrades) {
      skip(`moins de ${minTrades} transactions`);
      continue;
    }
    const mint = await feed.readMint(create.mint);
    const agree = mint.ok && mint.authorities.mintAuthorityRevoked === analysis.mintAuthorityRevoked
      && mint.authorities.freezeAuthorityAbsent === analysis.freezeAuthorityAbsent;
    const share = v.coverage.read / v.coverage.listed;
    tested++;
    listed += v.coverage.listed;
    read += v.coverage.read;
    if (v.complete && share >= 0.95 && agree) good++;
    kept.push(creation.signature);
    o.onProgress?.(tested, wanted);
    lines.push(
      `${tested}. ${create.mint} : ${v.coverage.read}/${v.coverage.listed} transactions lues (${(share * 100).toFixed(1)} %), ` +
        `${v.complete ? "suite complète" : `INCOMPLET, ${v.reason}`}, ${v.snapshot.trades} trades, ${v.snapshot.uniqueBuyers} acheteurs, ` +
        `autorités ${agree ? "confirmées" : mint.ok ? "EN DÉSACCORD" : mint.reason}`,
    );
  }
  const { ok: balanced, mismatch } = feed.checks;
  const ok = tested >= wanted && good === tested && mismatch === 0 && feed.undecoded === 0 && balanced > 0;
  lines.unshift(
    `${ok ? "PREUVE RÉUSSIE" : "PREUVE ÉCHOUÉE"} : ${good} token(s) sur ${tested} complets (il en faut ${wanted}), ` +
      `${read}/${listed} transactions lues, ${balanced} contrôles de solde d'accord et ${mismatch} en écart, ${feed.undecoded} événement(s) indéchiffrable(s)`,
  );
  const { same, none, cut, different } = feed.logs;
  const compared = same + none + cut + different;
  lines.push(
    `Logs : ${same} transactions sur ${compared} y portent tous leurs trades` +
      `${compared > 0 ? ` (${((same / compared) * 100).toFixed(1)} %)` : ""}, ${cut} tronquées, ${none} sans trade, ${different} différentes`,
  );
  if (robots.silent > 0) {
    lines.push(`Transactions sans aucun trade : ${robots.silent} sur ${robots.all}. Programmes appelés : ${topOf(robots.programs, 5)}`);
  }
  if (mismatch > 0) lines.push(`Écarts à examiner : ${feed.checks.examples.join(" ")}`);
  lines.push(`Écartés : ${Object.entries(skipped).map(([k, n]) => `${k} ${n}`).join(", ") || "aucun"}`);
  lines.push(o.rpc ? "Appels comptés avec ceux de la mesure en cours" : `Appels : ${rpc.counts.ok} lus, ${rpc.counts.absent} absents, réponses 429 : ${rpc.throttled}, crédits : ${credits}`);
  const shown = pick(examples);
  if (shown.length > 0) lines.push("À comparer à la main avec un explorateur :");
  for (const t of shown) {
    lines.push(`   ${t.isBuy ? "ACHAT" : "VENTE"} ${Number(t.solAmount) / 1e9} SOL contre ${Number(t.tokenAmount) / 1e6} tokens, ${t.ixName ?? "?"}, wallet ${t.user}, ${t.signature}`);
  }
  if (o.onSample) {
    for (const signature of [...kept.slice(0, 2), ...shown.map((t) => t.signature)]) {
      const r = await feed.readTransaction(signature);
      if (r.ok) o.onSample(signature, r.tx);
    }
  }
  return finish(ok);
}

/** Les plus fréquents d'abord. */
export function topOf(counts: ReadonlyMap<string, number>, n: number): string {
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => `${name} ${count}`).join(", ") || "aucun";
}

/** Un exemple d'achat et un de vente par type d'instruction rencontré, six au plus. */
function pick(trades: FeedTrade[]): FeedTrade[] {
  const byKind = new Map<string, FeedTrade>();
  for (const t of trades) {
    const kind = `${t.isBuy}:${t.ixName ?? ""}`;
    if (!byKind.has(kind)) byKind.set(kind, t);
  }
  return [...byKind.values()].slice(0, 6);
}
