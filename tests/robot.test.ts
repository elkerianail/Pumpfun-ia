// Le robot vu de l'app : mêmes calculs que sur GitHub, jugement prudent, fichiers étranges refusés.
import assert from "node:assert/strict";
import { test } from "node:test";
import { average, fetchCandles, fetchPrices, fetchState, isState, netPct, nextPass, robotVerdict, worth } from "../src/core/robot";
import { fakeState } from "./robotEtat";

const NOW = Date.UTC(2026, 11, 24, 12, 20);
const reply = (body: unknown, status = 200) => (async () => ({ ok: status < 400, status, json: async () => body })) as unknown as typeof fetch;

test("résultat net : même calcul que le robot", () => {
  const { couts } = fakeState(NOW).regles;
  const p = { mint: "M", pool: "R", nom: "T", t: 0, mise: 0.05, prix: 1, cours: 1, coursLe: 0 };
  // Valeurs données par robot/regles.mjs pour une mise de 0,05 SOL.
  assert.ok(Math.abs(netPct(p, 1, couts) - -5.5739) < 0.001, String(netPct(p, 1, couts)));
  assert.ok(Math.abs(netPct(p, 2, couts) - 89.4522) < 0.001, String(netPct(p, 2, couts)));
  assert.equal(netPct({ ...p, entree: 2 }, 2, couts), netPct(p, 1, couts), "le vrai prix d'achat remplace le prix de la décision");
});

test("valeur d'un portefeuille : prix en direct s'il est connu, sinon celui du dernier passage", () => {
  const s = fakeState(NOW);
  const a = s.agents.elan!;
  const [p] = a.positions;
  const still = worth(a, new Map(), s.regles.couts);
  const up = worth(a, new Map([[p!.pool, { price: p!.cours * 2, m5: null, h1: null }]]), s.regles.couts);
  assert.ok(up > still && up - still < p!.mise * 3);
  assert.equal(worth({ ...a, positions: [] }, new Map(), s.regles.couts), a.solde);
});

test("moyenne et marge d'erreur", () => {
  assert.deepEqual(average({ n: 0, gagnants: 0, somme: 0, carres: 0, meilleur: null, pire: null }), { mean: 0, margin: null });
  const xs = [10, -40, 90, -40, -5, 20];
  const { mean, margin } = average({ n: 6, gagnants: 3, somme: 35, carres: xs.reduce((s, x) => s + x * x, 0), meilleur: 90, pire: -40 });
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - 35 / 6) ** 2, 0) / 5);
  assert.ok(Math.abs(mean - 35 / 6) < 1e-9 && Math.abs(margin! - (1.96 * sd) / Math.sqrt(6)) < 1e-9);
});

test("heure du prochain passage", () => {
  const at = (h: number, m: number) => Date.UTC(2026, 11, 24, h, m);
  assert.equal(nextPass(at(12, 0), at(12, 10)), at(12, 30));
  assert.equal(nextPass(at(12, 50), at(13, 19)), at(13, 20));
  assert.equal(nextPass(at(12, 0), at(12, 41)), null);
});

test("jugement : prudent, et jamais avant 200 trades", () => {
  assert.equal(robotVerdict(fakeState(NOW, { trades: 0 }), NOW).state, "départ");
  const early = robotVerdict(fakeState(NOW, { trades: 80, gain: 60 }), NOW);
  assert.equal(early.state, "trop tôt", "même avec d'énormes gains");
  assert.ok(early.eta! > NOW + 2.9 * 86_400_000 && early.eta! < NOW + 3.1 * 86_400_000, new Date(early.eta!).toISOString());
  assert.equal(robotVerdict(fakeState(NOW, { trades: 300, gain: -20 }), NOW).state, "perdant");
  assert.equal(robotVerdict(fakeState(NOW, { trades: 300, gain: 1 }), NOW).state, "pas prouvé");
  assert.equal(robotVerdict(fakeState(NOW, { trades: 300, gain: 20 }), NOW).state, "pas prouvé", "gagnant, mais moins de 500 trades");
  assert.equal(robotVerdict(fakeState(NOW, { trades: 600, gain: 20 }), NOW).state, "prometteur");
  assert.equal(robotVerdict(fakeState(NOW, { trades: 600, gain: 0 }), NOW).state, "pas prouvé");
});

test("jugement : un agent qui perd de façon sûre est éliminé, même si les autres n'ont pas fini", () => {
  const s = fakeState(NOW, { trades: 150, gain: -25 });
  s.agents.calme = fakeState(NOW, { trades: 30, gain: 0 }).agents.calme!;
  const v = robotVerdict(s, NOW);
  assert.deepEqual([v.state, v.lost, v.open, v.n, v.goal], ["partiel", ["Élan", "Repli", "Foule"], ["Peu de vendeurs"], 30, 200]);
  assert.ok(v.eta! > NOW + 11 * 86_400_000 && v.eta! < NOW + 12 * 86_400_000, "la date suit l'agent encore en course");
  assert.equal(robotVerdict(fakeState(NOW, { trades: 30, gain: -60 }), NOW).state, "trop tôt", "jamais éliminé avant 40 trades");
});

test("fichier du robot : une forme inconnue est refusée", async () => {
  const good = JSON.parse(JSON.stringify(fakeState(NOW)));
  assert.ok(isState(good) && isState(await fetchState(reply(good))));
  for (const bad of [null, {}, "x", { ...good, regles: {} }, { ...good, agents: {} }, { ...good, passages: [] }, { ...good, marche: undefined }]) {
    assert.equal(isState(bad), false);
    await assert.rejects(fetchState(reply(bad)), /recharge la page/);
  }
  await assert.rejects(fetchState(reply({}, 404)), /GitHub a répondu 404/);
});

test("prix en direct et courbes", async () => {
  const seen: string[] = [];
  const f = (async (url: string) => {
    seen.push(url);
    const body = /dexscreener/.test(url)
      ? [{ pairAddress: "R1", priceNative: "0.000002", priceChange: { h1: -12.5 } }, { pairAddress: "R2", priceNative: "oups" }]
      : { data: { attributes: { ohlcv_list: [[120, 1, 1, 1, 3, 9], [60, 1, 1, 1, 2, 9]] } } };
    return { ok: true, status: 200, json: async () => body };
  }) as unknown as typeof fetch;
  const prices = await fetchPrices(Array.from({ length: 31 }, (_, i) => `M${i}`), f);
  assert.equal(seen.length, 2, "30 tokens par demande");
  assert.deepEqual([...prices], [["R1", { price: 0.000002, m5: null, h1: -12.5 }]]);
  assert.deepEqual(await fetchCandles("R1", 200_000, 420, f), [[120_000, 2], [180_000, 3]], "du plus ancien au plus récent, prix de fin de minute");
  assert.match(seen[2]!, /pools\/R1\/ohlcv\/minute\?aggregate=1&currency=token&limit=420&before_timestamp=200$/);
  await assert.rejects(fetchCandles("R1", 1, 1, reply({}, 429)), /réessaie dans une minute/);
});
