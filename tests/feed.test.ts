// La lecture des trades, sur un faux fournisseur au format officiel où des robots noient chaque token.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoMarket, type DemoOptions } from "../src/core/demo";
import { seeded } from "../src/core/demoHistory";
import { Desk } from "../src/pump/desk";
import type { FeedTrade } from "../src/pump/tokenState";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
interface Run {
  tokens: number;
  complete: number;
  free: number;
  paid: number;
  lost: string[];
  wrong: string[];
  desk: Desk;
  calls: number;
}

/** Suit tous les tokens pendant 25 s, vérifie chacun à 9 s, et compare aux trades réellement inventés par le marché. */
async function run(o: DemoOptions, during?: (market: DemoMarket) => Promise<void>): Promise<Run> {
  const market = new DemoMarket({ perMinute: 45, noise: 100, ...o });
  const heard = new Map<string, FeedTrade[]>();
  const desk = new Desk({
    rpcUrl: "https://demo.invalid/", connect: market.connect, fetchFn: market.fetchFn, rps: 40,
    onTrade: (mint, t) => void (heard.get(mint) ?? heard.set(mint, []).get(mint)!).push(t),
  });
  const out: Run = { tokens: 0, complete: 0, free: 0, paid: 0, lost: [], wrong: [], desk, calls: 0 };
  const jobs: Promise<void>[] = [];
  let open = true;
  desk.onNew((signature) => {
    if (!open) return;
    jobs.push((async () => {
      const { creation, verdict } = desk.sort(signature) ?? (await desk.examine(signature));
      if (!creation.ok || verdict.kind !== "follow") return;
      const { mint } = creation.create;
      desk.feed.follow(creation);
      await sleep(9000);
      const v = await desk.feed.verify(mint);
      out.tokens++;
      out.paid += v.paid;
      if (!v.complete) out.lost.push(v.reason);
      else {
        out.complete++;
        if (v.paid === 0) out.free++;
        // Vérité du marché : chaque trade laisse une réserve différente.
        const inside = market as unknown as { slot: number; tokens: Map<string, { states: { slot: number; vTokens: bigint }[] }> };
        const truth = inside.tokens.get(mint)!.states;
        const known = new Set((heard.get(mint) ?? []).map((t) => String(t.virtualTokenReserves)));
        const all = new Set(truth.map((s) => String(s.vTokens)));
        // Un achat revendu aussitôt ramène la même réserve : le bloc départage.
        const state = desk.feed.curve(mint)!;
        const reached = truth.map((s) => s.slot <= state.slot && s.vTokens === state.value.virtualTokenReserves).lastIndexOf(true);
        // Seule limite connue de la méthode : un aller-retour exact, entièrement perdu dans une coupure, ne laisse aucune trace.
        const loop = (i: number): boolean => truth.slice(0, i).some((a) => truth.slice(i, reached + 1).some((b) => a.vTokens === b.vTokens));
        const missing = truth.slice(0, reached + 1).filter((s, i) => !known.has(String(s.vTokens)) && !loop(i));
        // Une annonce met deux blocs et quelques à arriver. Plus vieux que ça et inconnu : l'app s'est crue à jour à tort.
        const unseen = truth.slice(reached + 1).filter((s) => s.slot < inside.slot - 8);
        if (reached < 0 || missing.length + unseen.length > 0 || [...known].some((k) => !all.has(k))) {
          out.wrong.push(`${mint.slice(0, 5)} : ${missing.length} manquants et ${unseen.length} ignorés sur ${truth.length}, bloc connu ${state.slot}, marché ${inside.slot}, suite ${truth.map((s) => `${s.slot}${known.has(String(s.vTokens)) ? "" : "?"}`).join(" ")}`);
        }
      }
      desk.feed.unfollow(mint);
    })());
  });
  market.start();
  desk.start();
  await (during ? Promise.all([during(market), sleep(25_000)]) : sleep(25_000));
  open = false;
  await Promise.all(jobs);
  out.calls = desk.rpc.counts.ok;
  desk.stop();
  market.stop();
  const { facts, sources } = desk.feed;
  console.log(`   ${out.tokens} tokens, ${out.complete} complets dont ${out.free} gratuits, ${out.paid} lectures payées, ${out.calls} appels, ${sources.noise} transactions de robots, ${sources.logs} trades`, facts, out.lost);
  assert.equal(desk.feed.callbackErrors.count, 0, desk.feed.callbackErrors.last);
  assert.equal(desk.feed.checks.mismatch, 0);
  return out;
}

test("robots : cent transactions sans trade par token ne coûtent aucun crédit", { timeout: 60_000 }, async () => {
  const r = await run({ random: seeded(3) });
  assert.ok(r.tokens >= 8);
  assert.deepEqual(r.wrong, []);
  assert.deepEqual(r.lost, []);
  assert.ok(r.free / r.tokens > 0.45, "les logs coupés obligent parfois à payer, jamais les robots");
  assert.ok(r.paid / r.tokens < 6, `${r.paid} lectures pour ${r.tokens} tokens`);
  assert.equal(r.desk.feed.facts.late, 0);
});

test("abonnement en retard sur le premier bloc : les trades manquants sont retrouvés sans tout relire", { timeout: 60_000 }, async () => {
  const r = await run({ random: seeded(4), subscribeMs: 1900 });
  assert.ok(r.tokens >= 8);
  assert.deepEqual(r.wrong, []);
  assert.deepEqual(r.lost, []);
  assert.equal(r.desk.feed.facts.inTime, 0, "l'abonnement devait arriver trop tard");
  assert.equal(r.desk.feed.facts.late, r.tokens);
  assert.ok(r.paid / r.tokens < 25, `${r.paid} lectures pour ${r.tokens} tokens`);
});

test("coupure pendant l'observation : rien ne manque après réparation", { timeout: 60_000 }, async () => {
  const r = await run({ random: seeded(5) }, async (market) => {
    for (const at of [9000, 8000]) {
      await sleep(at);
      market.cut();
    }
  });
  assert.ok(r.tokens >= 8);
  assert.deepEqual(r.wrong, []);
  assert.deepEqual(r.lost, []);
});

test("premier bloc abandonné puis création confirmée plus tard : le bon bloc est retenu", { timeout: 60_000 }, async () => {
  const r = await run({ random: seeded(6), forks: 0.6 });
  assert.ok(r.tokens >= 8);
  assert.deepEqual(r.wrong, []);
  assert.deepEqual(r.lost, []);
});
