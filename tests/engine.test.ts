import assert from "node:assert/strict";
import { test } from "node:test";
import { DemoMarket } from "../src/core/demo";
import { Engine } from "../src/core/engine";
import { pack, unpack } from "../src/core/store";
import { RULES_B } from "../src/core/rules";
import type { Recording } from "../src/core/lab";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let seed = 11;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

test("marché de démonstration, 100 secondes réelles : aucun token perdu, aucun illisible, coupure comprise", { timeout: 150_000 }, async () => {
  const market = new DemoMarket({ random, perMinute: 26, noise: 100 });
  const recordings: Recording[] = [];
  // Fenêtre raccourcie pour voir assez de tokens aller au bout pendant l'essai.
  const rules = { ...RULES_B, entry: { ...RULES_B.entry, fromS: 6, untilS: 22, minScore: 52 }, exit: { ...RULES_B.exit, maxHoldS: 25 } };
  const engine = new Engine({
    rpcUrl: "https://demo.invalid/", rules, capital: 1, version: "essai", connect: market.connect, fetchFn: market.fetchFn,
    onRecording: (r) => recordings.push(r),
  });
  market.start();
  engine.start();
  await sleep(45_000);
  market.cut();
  await sleep(45_000);
  const saved = JSON.parse(JSON.stringify(engine.save()));
  await engine.stop();
  market.stop();
  await sleep(3000);
  const { state } = engine.trader;
  const open = engine.candidates.filter((c) => c.outcome === null);
  console.log("  ", engine.counts, "trades", state.trades.length, state.trades.map((t) => `${t.symbol} ${t.pnlPct.toFixed(1)}% ${t.reason}`).join(" | "));
  console.log("  ", "sources", engine.desk.feed.sources, "contrôles", engine.desk.feed.checks, "crédits", Math.round(engine.desk.credits.state.total), "enregistrés", recordings.length, "encore ouverts", open.length, open.map((c) => c.stage).join());
  console.log(engine.desk.report().split("\n").map((l) => `   | ${l}`).join("\n"));
  assert.equal(engine.counts.illisible, 0, JSON.stringify(engine.desk.outcomes.state.blind));
  assert.ok(engine.counts.acheté >= 3);
  assert.ok(engine.counts.exclu >= 5 && engine.counts.refusé >= 2);
  assert.equal(engine.desk.feed.checks.mismatch, 0);
  assert.equal(engine.desk.feed.undecoded, 0);
  assert.equal(engine.desk.feed.callbackErrors.count, 0, engine.desk.feed.callbackErrors.last);
  assert.equal(state.positions.length, 0);
  const pnl = state.trades.reduce((s, t) => s + t.pnl, 0) - state.misses.reduce((n, m) => n + m.cost, 0);
  assert.ok(Math.abs(state.cash - 1 - pnl) < 1e-9, "comptes justes");
  assert.ok(engine.desk.sockets()[0]!.cuts.some((c) => c.code === 1006));
  assert.equal(engine.running, false);

  const again = new Engine({ rpcUrl: "https://demo.invalid/", rules: RULES_B, capital: 1, version: "essai", saved, connect: market.connect, fetchFn: market.fetchFn });
  assert.equal(again.rules.entry.minScore, 52, "les règles d'une mesure reprise ne changent pas");
  assert.equal(again.trader.state.positions.length, 0);
  assert.ok(again.trader.state.trades.filter((t) => t.reason === "interruption").every((t) => !t.clean));
  for (const r of recordings.slice(0, 5)) {
    const back = unpack(pack(r));
    assert.equal(back.ticks.length, r.ticks.length);
    assert.ok(back.ticks.every((k, i) => Math.abs(k.vSol / r.ticks[i]!.vSol - 1) < 1e-6 && k.side === r.ticks[i]!.side));
  }
});

test("téléphone en veille une minute : le trade ouvert ne compte pas, la courbe trouée non plus", { timeout: 90_000 }, async (t) => {
  const real = Date.now;
  let skew = 0;
  Date.now = () => real() + skew;
  t.after(() => void (Date.now = real));
  let s = 5;
  const market = new DemoMarket({ random: () => ((s = (s * 16807) % 2147483647) / 2147483647), perMinute: 40 });
  const recordings: Recording[] = [];
  const rules = { ...RULES_B, entry: { ...RULES_B.entry, fromS: 4, untilS: 14, minScore: 40 }, exit: { ...RULES_B.exit, stopPct: 95, partialAtPct: 0, maxHoldS: 0 }, costs: { ...RULES_B.costs, failPct: 0 } };
  const engine = new Engine({
    rpcUrl: "https://demo.invalid/", rules, capital: 1, version: "essai", connect: market.connect, fetchFn: market.fetchFn, onRecording: (r) => recordings.push(r),
  });
  market.start();
  engine.start();
  for (let i = 0; i < 200 && !(engine.trader.state.positions.some((p) => p.openedAt !== null) && engine.recording > 0 && engine.candidates.some((c) => c.stage === "observation")); i++) await sleep(200);
  const held = engine.trader.state.positions.find((p) => p.openedAt !== null)!;
  const watched = engine.candidates.filter((c) => c.recording).map((c) => c.mint);
  const pending = engine.candidates.filter((c) => c.stage === "observation").map((c) => c.mint);
  assert.ok(held && watched.length > 0 && pending.length > 0);
  const active = engine.desk.uptime.state.activeMs;
  skew = 60_000; // une minute passe d'un coup, comme au réveil d'un téléphone
  await sleep(2500);
  assert.ok(held.blindMs >= 60_000, `${held.blindMs} ms sans prix`);
  assert.equal(engine.desk.uptime.state.gaps.length, 1);
  assert.ok(engine.desk.uptime.state.activeMs - active < 4000, "la veille ne compte pas comme du temps de marche");
  engine.sell(held.mint);
  await sleep(8000);
  const trade = engine.trader.state.trades.find((x) => x.mint === held.mint);
  assert.ok(trade, "la vente a eu lieu");
  assert.equal(trade!.clean, false);
  for (const mint of pending) {
    const c = engine.find(mint)!;
    if (c.outcome === "sans signal") assert.match(c.reason, /app en pause/);
  }
  await engine.stop();
  skew += 400_000; // fin d'enregistrement de toutes les courbes
  market.stop();
  assert.ok(!recordings.some((r) => watched.includes(r.mint)), "une courbe trouée ne part pas au labo");
});
