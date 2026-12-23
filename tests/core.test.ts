import assert from "node:assert/strict";
import { test } from "node:test";
import { price, progress, reservesAt, solFor, START, tokensFor, type Reserves } from "../src/core/math";
import { COSTS, RULES_A, RULES_B, type Rules } from "../src/core/rules";
import { signalAt, type Tick } from "../src/core/signal";
import { Trader } from "../src/core/trader";
import { judge, statsOf } from "../src/core/stats";
import { replay, type Recording } from "../src/core/lab";

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} au lieu de ${b}`);
const day = () => "jour";
const sure: Rules = { ...RULES_B, costs: { ...COSTS, failPct: 0 } };
const at = (mult: number): Reserves => {
  // Réserves où le prix vaut `mult` fois le prix de départ de reservesAt(0.05).
  const r = reservesAt(0.05);
  const k = r.vSol * r.vTokens;
  const vSol = Math.sqrt(price(r) * mult * k);
  return { vSol, vTokens: k / vSol };
};
const token = { mint: "M", symbol: "T", name: "Test" };

test("courbe : achat puis revente immédiate rend exactement la mise", () => {
  const tokens = tokensFor(START, 0.5);
  const after = { vSol: START.vSol + 0.5, vTokens: START.vTokens - tokens };
  near(solFor(after, tokens), 0.5, 1e-9);
  near(progress(reservesAt(0.37)), 0.37);
  near(price(reservesAt(1)) / price(START), (1_073_000_000 / 279_900_000) ** 2, 1e-6);
});

test("référence de la note : aller-retour de 0,1 SOL sans autre trade = -4,4844 %", () => {
  const rules: Rules = { ...sure, stakePct: 10 };
  const t = new Trader(rules, 1, {}, day);
  assert.equal(t.buy(token, START, 0), true);
  t.tick(1500);
  // Le marché ne voit pas notre achat : on remet les réserves telles qu'après notre propre achat.
  const p = t.find("M")!;
  const own = { vSol: START.vSol + 0.1 * 0.9875, vTokens: START.vTokens - p.tokens };
  t.onPrice("M", own, 1600);
  t.sell("M", "vente manuelle", 2000);
  t.tick(3500);
  near(t.state.trades[0]!.pnlPct, -4.484375, 1e-6);
  near(t.equity(), 1 - 0.004484375, 1e-9);
});

test("délai : exécution au prix connu à l'échéance, ni avant ni après", () => {
  const t = new Trader(sure, 1, {}, day);
  t.buy(token, at(1), 1000);
  t.onPrice("M", at(1.05), 2400);
  assert.equal(t.find("M")!.openedAt, null);
  t.onPrice("M", at(1.09), 2600); // l'échéance était 2500 : le prix de 2400 s'applique
  const p = t.find("M")!;
  assert.equal(p.openedAt, 2500);
  const expected = 0.05 * 0.9875 / tokensFor(at(1.05), 0.05 * 0.9875);
  near(p.entryPrice, expected, 1e-15);
});

test("prix parti de plus de 10 % pendant l'achat : échec, frais de transaction perdus", () => {
  const fails: string[] = [];
  const t = new Trader(sure, 1, { onFail: (_p, why) => fails.push(why) }, day);
  t.buy(token, at(1), 0);
  t.onPrice("M", at(1.2), 1000);
  t.tick(1500);
  assert.deepEqual(fails, ["prix parti pendant l'exécution"]);
  assert.equal(t.state.positions.length, 0);
  near(t.state.cash, 1 - 0.001);
});

test("Jeu B : stop à -20 %, moitié à +50 %, sortie à 5 minutes", () => {
  const open = () => {
    const t = new Trader(sure, 1, {}, day);
    t.buy(token, at(1), 0);
    t.tick(1500);
    return t;
  };
  const a = open();
  a.onPrice("M", at(0.85), 5000);
  assert.equal(a.find("M")!.order, null);
  a.onPrice("M", at(0.79), 6000);
  a.tick(7500);
  assert.equal(a.state.trades[0]!.reason, "stop");
  assert.ok(a.state.trades[0]!.pnlPct < -20, "les frais s'ajoutent à la chute");

  const b = open();
  b.onPrice("M", at(1.55), 5000);
  b.tick(6500);
  const p = b.find("M")!;
  assert.equal(p.halfDone, true);
  assert.ok(p.received > 0.05 * 0.5 * 1.45 && p.received < 0.05 * 0.5 * 1.55);
  b.tick(301_499); // achat à 1,5 s, donc échéance à 301,5 s
  assert.equal(b.find("M")!.order, null);
  b.tick(301_500);
  assert.equal(b.find("M")!.order!.kind, "vente");
  b.tick(303_000);
  const trade = b.state.trades[0]!;
  assert.deepEqual([trade.reason, trade.half, trade.closedAt], ["temps écoulé", true, 303_000]);
  assert.ok(trade.pnlPct > 40);
  assert.deepEqual(trade.marks.map((m) => m.kind), ["achat", "moitié", "vente"]);
});

test("Jeu A : stop réflexe à 2 % sous le plus haut, seulement une fois en gain", () => {
  const t = new Trader({ ...RULES_A, costs: sure.costs }, 1, {}, day);
  t.buy(token, at(1), 0);
  t.tick(1500);
  t.onPrice("M", at(0.97), 2000);
  assert.equal(t.find("M")!.order, null, "en perte, seul le stop à -10 % compte");
  t.onPrice("M", at(1.2), 3000);
  t.onPrice("M", at(1.185), 4000);
  assert.equal(t.find("M")!.order, null);
  t.onPrice("M", at(1.17), 5000);
  t.tick(6500);
  assert.equal(t.state.trades[0]!.reason, "stop réflexe");
});

test("vente impossible pendant une chute : retentée plus bas jusqu'à réussir", () => {
  const t = new Trader(sure, 1, {}, day);
  t.buy(token, at(1), 0);
  t.tick(1500);
  t.onPrice("M", at(0.75), 2000); // stop, vente prévue à 3500
  t.onPrice("M", at(0.5), 3000); // -33 % entre-temps : échec
  t.onPrice("M", at(0.48), 5500); // l'essai de 5000 passe à 0,5
  const trade = t.state.trades[0]!;
  assert.equal(trade.failures, 1);
  assert.equal(trade.closedAt, 5000);
  assert.ok(trade.pnlPct < -50 && trade.pnlPct > -60);
});

test("risque : 3 positions au plus, arrêt à -5 % sur la journée, reprise le lendemain", () => {
  let today = "lundi";
  const t = new Trader({ ...sure, stakePct: 20 }, 1, {}, () => today);
  for (const m of ["A", "B", "C", "D"]) t.buy({ ...token, mint: m }, at(1), 0);
  assert.deepEqual(t.state.positions.map((p) => p.mint), ["A", "B", "C"]);
  assert.match(t.blocked(0)!, /3 positions/);
  t.tick(1500);
  for (const m of ["A", "B", "C"]) t.onPrice(m, at(0.6), 2000);
  assert.equal(t.state.halted, true);
  t.tick(3500);
  assert.equal(t.state.positions.length, 0);
  assert.match(t.blocked(4000)!, /−5\u00a0% sur la journée/);
  assert.equal(t.buy(token, at(1), 4000), false);
  today = "mardi";
  assert.equal(t.blocked(5000), null);
  assert.equal(t.state.dayStart, t.equity());
});

test("comptes : après 400 trades au hasard, le solde est exactement le départ plus les gains", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const t = new Trader({ ...RULES_B, dailyStopPct: 99, stakePct: 2 }, 1, {}, day);
  let now = 0;
  const prices = new Map<string, number>();
  for (let i = 0; t.state.trades.length < 400 && i < 60_000; i++) {
    now += 200 + rnd() * 400;
    if (rnd() < 0.1) {
      const mint = `m${i}`;
      if (t.buy({ ...token, mint }, at(1), now)) prices.set(mint, 1);
    }
    for (const p of [...t.state.positions]) {
      const next = Math.max(0.2, prices.get(p.mint)! * (1 + (rnd() - 0.48) * 0.12));
      prices.set(p.mint, next);
      t.onPrice(p.mint, at(next), now);
    }
  }
  t.interrupt(now);
  const pnl = t.state.trades.reduce((s, x) => s + x.pnl, 0);
  const lost = t.state.misses.reduce((s, m) => s + m.cost, 0);
  assert.ok(t.state.trades.length >= 400);
  assert.ok(t.state.misses.length > 10);
  near(t.state.cash, 1 + pnl - lost, 1e-9);
  const reasons = new Set(t.state.trades.map((x) => x.reason));
  assert.ok(reasons.has("stop") && reasons.has("temps écoulé"), [...reasons].join());
  const s = statsOf(t.state.trades, 1, t.state.misses);
  assert.ok(t.state.trades.filter((x) => !x.clean).length === s.dropped);
  // Le résultat affiché, les trades écartés et le solde racontent la même histoire.
  near(1 + s.pnl + s.droppedPnl, t.state.cash, 1e-9);
  near(s.curve[s.curve.length - 1]!.value, 1 + s.pnl, 1e-9);
  assert.equal(s.curve.length, s.count + t.state.misses.length);
});

test("statistiques et jugement", () => {
  const make = (pnl: number, i: number) => ({ pnl, clean: true, closedAt: i, openedAt: i, fees: 0.001, reason: "stop" }) as never;
  const few = statsOf(Array.from({ length: 12 }, (_, i) => make(i % 2 ? 0.01 : -0.005, i)));
  assert.equal(judge(few).state, "trop tôt");
  assert.equal(few.wins, 6);
  near(few.pnl, 0.03);
  near(few.withoutBest5, 0.03 - 0.05);
  near(few.factor!, 2);
  assert.equal(judge(statsOf(Array.from({ length: 300 }, (_, i) => make(i % 3 ? -0.004 : 0.002, i)))).state, "perdant");
  assert.equal(judge(statsOf(Array.from({ length: 600 }, (_, i) => make(i % 2 ? 0.01 : -0.005, i)))).state, "prometteur");
  // Un seul coup de chance ne prouve rien.
  assert.equal(judge(statsOf(Array.from({ length: 600 }, (_, i) => make(i === 300 ? 5 : -0.001, i)))).state, "pas prouvé");
});

function record(n: number, seed: number): Recording[] {
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  return Array.from({ length: n }, (_, i) => {
    const ticks: Tick[] = [];
    let vSol = 31;
    let t = 0;
    const drift = rnd() * 1.6 - 0.6;
    while (t < 360_000 && ticks.length < 400) {
      t += 150 + rnd() * 1800;
      const side = rnd() < 0.5 + drift * 0.25 * Math.exp(-t / 90_000) ? 1 : -1;
      const sol = 0.05 + rnd() * 0.8;
      vSol = Math.max(30.2, vSol + side * sol);
      ticks.push({ t, vSol, vTokens: (30 * 1_073_000_000) / vSol, side, sol, who: 1 + Math.floor(rnd() * 60) });
    }
    return { mint: `r${i}`, symbol: "R", name: "R", createdAt: i * 20_000, ticks, allowed: i % 7 !== 0 };
  });
}

test("labo : même entrée, même résultat, et aucune connaissance du futur", () => {
  const list = record(200, 42);
  const a = replay(list, RULES_B, 1);
  assert.deepEqual(replay(list, RULES_B, 1).trades, a.trades);
  assert.ok(a.trades.length > 20, `${a.trades.length} trades`);
  assert.equal(a.search.count + a.check.count, a.all.count);
  near(a.search.pnl + a.check.pnl, a.all.pnl, 1e-9);
  assert.ok(a.all.misses > 0);
  near(1 + a.all.pnl, a.state.cash, 1e-9);
  assert.ok(a.trades.every((t) => Number(t.mint.slice(1)) % 7 !== 0), "un token refusé n'est jamais acheté");
  // On coupe l'avenir à une date : tout ce qui était clos avant doit rester identique.
  const cut = 2_000_000;
  const past = list.filter((r) => r.createdAt < cut).map((r) => ({ ...r, ticks: r.ticks.filter((k) => r.createdAt + k.t < cut) }));
  const b = replay(past, RULES_B, 1);
  const before = (x: typeof a) => x.trades.filter((t) => t.closedAt < cut - 5000);
  assert.ok(before(a).length > 5);
  assert.deepEqual(before(b), before(a));
});

test("score : borné, expliqué, et nul sans trade", () => {
  assert.equal(signalAt([], 10_000).score, 0);
  const strong: Tick[] = Array.from({ length: 40 }, (_, i) => {
    const vSol = 30 + i * 0.25;
    return { t: i * 400, vSol, vTokens: (30 * 1_073_000_000) / vSol, side: 1, sol: 0.25, who: i + 1 };
  });
  const s = signalAt(strong, 16_000);
  assert.ok(s.score >= 80, `${s.score}`);
  assert.equal(s.parts.reduce((n, p) => n + p.max, 0), 100);
  const dump = strong.map((k, i): Tick => {
    if (i <= 25) return k;
    const vSol = strong[25]!.vSol - (i - 25) * 0.25;
    return { ...k, side: -1, vSol, vTokens: (30 * 1_073_000_000) / vSol };
  });
  assert.ok(signalAt(dump, 16_000).score < s.score - 20);
});
