// node --test robot/tests.mjs — aucun réseau : un faux marché dont on connaît la suite.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { comparer, courbesRelevees } from "./duel.mjs";
import { eclaircir, passage, tropTot } from "./passage.mjs";
import { AGENTS, choix, DIPLOME, duel, foule, hasard, prixA, resultat, SORTIE, SUIVEUR, suivre, terrain } from "./regles.mjs";
import { echanges, officielles, reserve, usage } from "./sources.mjs";

const T0 = 1_800_000_000, SOLUSD = 60;
const pct = (r) => r * 100;

/** Une réserve officielle dont la capitalisation vaut `x` fois celle du diplôme. */
const jeton = (x = 2, plus = {}) => ({
  mint: "Aaaapump", pool: "P", dex: "pumpswap", officielle: true, nom: "Test", ne: T0 - 3600, prix: 1e-6, sol: SOLUSD, capi: DIPLOME * x * SOLUSD, liq: 10_000,
  var: [5, 30, 40, 50, 60, 60], vol: [500, 5000, 9000, 9000, 9000, 9000], tx: Array(6).fill([200, 60, 100, 30]), ...plus,
});
const plat = (n, p = 1) => Array.from({ length: n }, (_, i) => [T0 + i * 60, p, p, p, p, 10]);

test("seuls les vrais diplômés de pump.fun sont joués", () => {
  assert.ok(terrain(jeton(2), T0) && terrain(jeton(0.6), T0) && terrain(jeton(90), T0));
  assert.ok(!terrain(jeton(2, { officielle: false }), T0) && !terrain(jeton(2, { officielle: undefined }), T0), "réserve ouverte par un inconnu");
  assert.ok(!terrain(jeton(2, { mint: "Aaaa" }), T0), "token qui ne vient pas de pump.fun");
  assert.ok(!terrain(jeton(2, { dex: "pump-fun" }), T0) && !terrain(jeton(2, { sol: null }), T0));
  assert.ok(!terrain(jeton(2, { ne: T0 - 80 * 3600 }), T0) && !terrain(jeton(2, { vol: [0, 999, 0, 0, 0, 0] }), T0));
  assert.ok(!terrain(jeton(500), T0) && !terrain(jeton(0.3), T0));
});

test("chaque agent suit sa règle", () => {
  const [favori, elan, repli, foule, alea] = AGENTS;
  const sans = jeton(2, { mint: "Apump", vrais: { acheteurs: 100, vendeurs: 5 }, var: [1, 2, 2, 2, 2, 2] });
  const monte = jeton(2, { mint: "Bpump", tx: Array(6).fill([200, 90, 100, 80]), var: [3, 90, 90, 90, 90, 90] });
  const rebond = jeton(2, { mint: "Cpump", tx: Array(6).fill([99, 90, 60, 55]), var: [12, 5, -10, -45, 0, 0] });
  const foules = jeton(2, { mint: "Dpump", tx: Array(6).fill([999, 999, 700, 690]), var: [-3, -3, -3, -3, 0, 0] });
  const tous = [sans, monte, rebond, foules];
  assert.equal(choix(favori, tous, T0), sans);
  assert.equal(choix(favori, [jeton(2, { vrais: { acheteurs: 100, vendeurs: 16 } })], T0), null, "trop de vendeurs");
  assert.equal(choix(favori, [jeton(2, { vrais: { acheteurs: 39, vendeurs: 0 } })], T0), null, "trop peu de vrais acheteurs");
  assert.equal(choix(favori, [jeton(2, { tx: Array(6).fill([900, 9, 900, 9]) })], T0), null, "vrais échanges inconnus : pas d'achat, même si les micro-échanges font illusion");
  assert.equal(choix(favori, [{ ...sans, ne: T0 - 100 }], T0), null, "trop jeune");
  assert.equal(choix(elan, tous, T0), monte);
  assert.equal(choix(repli, tous, T0), rebond);
  assert.equal(choix(foule, tous, T0), foules);
  assert.equal(choix(elan, [sans, rebond], T0), null);
  assert.equal(choix(alea, tous, T0), choix(alea, [...tous].reverse(), T0), "tirage reproductible");
  const n = [0, 0, 0, 0];
  for (let i = 0; i < 4000; i++) n[tous.indexOf(choix(alea, tous, T0 + i * 1800))]++;
  assert.ok(n.every((k) => k > 850 && k < 1150), `tirage équitable : ${n}`);
  assert.ok(hasard("a") !== hasard("b"));
});

test("achat une minute après la décision, stop avant objectif, sortie au bout de 6 heures", () => {
  const b = plat(500);
  assert.equal(suivre(b, T0, T0 + 100), null, "la minute de l'achat n'est pas finie");
  b[1] = [T0 + 60, 1, 5, 0.1, 1.2, 10];
  let s = suivre(b, T0, T0 + 7200);
  assert.deepEqual([s.entree, s.sortie], [1.2, null], "la minute de l'achat ne déclenche rien");
  b[30] = [T0 + 1800, 1, 9, 0.5, 9, 10];
  s = suivre(b, T0, T0 + 7200);
  assert.deepEqual([s.sortie.raison, s.sortie.t], ["stop", T0 + 1800], "stop et objectif dans la même minute");
  assert.equal(s.sortie.prix, 0.5, "vendu au plus bas de la minute, pas au stop");
  b[30] = [T0 + 1800, 1.1, 1.2, 0.02, 0.03, 10];
  assert.equal(suivre(b, T0, T0 + 7200).sortie.prix, 0.02, "effondrement en une seule vente : personne ne sort au stop");
  b[30] = [T0 + 1800, 1, 9, 1, 1, 10];
  assert.equal(suivre(b, T0, T0 + 7200).sortie, null, "une pointe isolée ne se vend pas");
  b[30] = [T0 + 1800, 1, 3, 1, 2.6, 10];
  s = suivre(b, T0, T0 + 7200);
  assert.deepEqual([s.sortie.raison, s.sortie.prix], ["objectif", 2.4], "vendu à l'objectif, pas au plus haut");
  assert.equal(suivre(b, T0, T0 + 1830).sortie, null, "la minute en cours n'est pas encore connue");
  s = suivre(plat(500), T0, T0 + 30_000);
  assert.deepEqual([s.sortie.raison, s.sortie.t], ["temps écoulé", T0 + 60 + SORTIE.dureeMaxH * 3600]);
  s = suivre([[T0 - 600, 1, 1, 1, 0.7, 1], [T0 + 600, 0.1, 0.1, 0.1, 0.1, 1]], T0, T0 + 7200);
  assert.deepEqual([s.entree, s.sortie.prix], [0.7, 0.1], "chute sans échange : vendu au prix trouvé, pas au stop");
  assert.equal(prixA([[T0, 1, 1, 1, 1, 1]], T0 - 1), null);
});

test("les vrais acheteurs sont comptés une fois, sur 15 minutes", () => {
  const e = [[T0 - 1000, 50, 0], [T0 - 800, 50, 1], [T0 - 700, 60, 1], [T0 - 600, -20, 1], [T0 - 5, 12, 2]];
  assert.deepEqual(foule(e, T0), { acheteurs: 2, vendeurs: 1 });
  assert.deepEqual(foule([], T0), { acheteurs: 0, vendeurs: 0 });
});

test("les coûts sont comptés", () => {
  const aller = pct(resultat(0.05, 1, 1, "temps écoulé") / 0.05);
  assert.ok(aller < -5 && aller > -6, `aller-retour sans mouvement : ${aller}`);
  assert.ok(Math.abs(pct(resultat(0.05, 1, 2, "objectif") / 0.05) - 89.5) < 1);
});

test("lecture d'une réserve de GeckoTerminal", () => {
  const p = {
    attributes: { name: "TOTO / SOL", address: "P", pool_created_at: "2026-12-24T10:00:00Z", base_token_price_quote_token: "0.0000012", quote_token_price_usd: "60.5", fdv_usd: "72000", reserve_in_usd: "14000", price_change_percentage: { m5: "1.5" }, volume_usd: { m15: "1234" }, transactions: { m15: { buys: 9, sells: 3, buyers: 7, sellers: 2 } } },
    relationships: { dex: { data: { id: "pumpswap" } }, base_token: { data: { id: "solana_Totopump" } }, quote_token: { data: { id: "solana_So11111111111111111111111111111111111111112" } } },
  };
  const x = reserve(p);
  assert.deepEqual([x.mint, x.nom, x.prix, x.vol[1], x.tx[1][3], x.var[1]], ["Totopump", "TOTO", 0.0000012, 1234, 2, null]);
  p.relationships.dex.data.id = "raydium";
  assert.equal(reserve(p), null);
});

test("réserve officielle et derniers échanges, lus dans les réponses de GeckoTerminal", async () => {
  const vrai = globalThis.fetch;
  const demandes = [];
  globalThis.fetch = async (url) => {
    demandes.push(url);
    const data = url.includes("/tokens/multi/")
      ? [
          { attributes: { address: "A", launchpad_details: { completed: true, migrated_destination_pool_address: "RA" } } },
          { attributes: { address: "B", launchpad_details: { completed: false, migrated_destination_pool_address: null } } },
          { attributes: { address: "C", launchpad_details: null } },
        ]
      : [
          { attributes: { block_timestamp: "2026-12-24T13:00:50Z", kind: "sell", volume_in_usd: "12.3456", tx_from_address: "w1" } },
          { attributes: { block_timestamp: "2026-12-24T13:00:10Z", kind: "buy", volume_in_usd: "0.5", tx_from_address: "w2" } },
        ];
    return { ok: true, status: 200, json: async () => ({ data }) };
  };
  try {
    const o = await officielles(["A", "B", "C"], Date.now() + 60_000);
    assert.deepEqual([...o], [["A", "RA"], ["B", null]], "un token sans renseignement n'est pas joué");
    const t = Date.parse("2026-12-24T13:00:10Z") / 1000;
    assert.deepEqual(await echanges("RA", 10, Date.now() + 60_000), [[t, 0.5, 0], [t + 40, -12.35, 1]]);
    assert.equal(usage.gt, 2);
    assert.ok(demandes[0].endsWith("/tokens/multi/A,B,C") && demandes[1].endsWith("/pools/RA/trades?trade_volume_in_usd_greater_than=10"));
  } finally {
    globalThis.fetch = vrai;
  }
});

/** Faux marché : des tokens naissent sans arrêt, leur prix est fixé d'avance, minute par minute. */
function marche({ panne = () => false, mouvement = 0.12 } = {}) {
  const jetons = [];
  for (let i = 0; i < 400; i++) {
    const ne = T0 - 7200 + i * 600;
    const b = [];
    let p = 1e-6;
    for (let m = 0; m < 1600; m++) {
      const h = 1 + (hasard(`${i}-${m}`) - 0.5) * mouvement, f = p * h;
      if (hasard(`v${i}-${m}`) > 0.3) b.push([ne + m * 60, p, Math.max(p, f) * 1.01, Math.min(p, f) * 0.99, f, 100]);
      p = f;
    }
    jetons.push({ i, ne, b, mint: `M${i}pump`, pool: `R${i}` });
  }
  const etat = { t: T0 * 1000, demandes: [] };
  const maintenant = () => Math.floor(etat.t / 1000);
  const vifs = () => jetons.filter((j) => j.ne < maintenant() - 120 && maintenant() - j.ne < 5 * 3600);
  const vue = (j) => {
    const prix = prixA(j.b, maintenant()), x = prix / 1e-6;
    return { ...jeton(Math.max(0.6, x)), officielle: undefined, mint: j.mint, pool: j.pool, nom: `T${j.i}`, ne: j.ne, prix, tx: Array(6).fill([200, 90, 60 + j.i, Math.round(hasard(`w${j.i}${maintenant()}`) * 60)]), var: [6, 30, 0, j.i % 3 ? -40 : 10, 0, 0] };
  };
  const source = {
    async gecko(path) {
      etat.t += 3000;
      if (panne("gecko", maintenant())) return null;
      const page = Number(path.match(/page=(\d+)/)[1]);
      // Un token sur cinq est repéré par une fausse réserve, où le prix est inventé.
      return { data: vifs().slice((page - 1) * 20, page * 20).map((j) => (j.i % 5 ? vue(j) : { ...vue(j), pool: `FAUX${j.i}`, prix: 1 })) };
    },
    reserve: (x) => x,
    async officielles(mints) {
      etat.t += 3000;
      return panne("officielles", maintenant()) ? new Map() : new Map(mints.map((m) => [m, `R${m.match(/\d+/)[0]}`]));
    },
    async relire(pools) {
      etat.t += 3000;
      return panne("relire", maintenant()) ? [] : pools.map((p) => vue(jetons.find((j) => j.pool === p)));
    },
    async echanges(pool, usd) {
      assert.equal(usd, 10);
      etat.t += 3000;
      // Un jeune token sur trois n'a presque que des acheteurs.
      const seul = Number(pool.slice(1)) % 3 === 0;
      return panne("echanges", maintenant()) ? null : Array.from({ length: 80 }, (_, i) => [maintenant() - 800 + i * 10, i % (seul ? 20 : 2) ? 50 : -50, i]);
    },
    async prix(mints) {
      if (panne("prix", maintenant())) return new Map();
      return new Map(mints.map((m) => { const j = jetons.find((k) => k.mint === m); return [m, [{ pool: j.pool, dex: "pumpswap", prix: prixA(j.b, maintenant()), liens: 1, boost: 0 }]]; }));
    },
    async bougies(pool, avant, combien) {
      etat.t += 3000;
      etat.demandes.push({ pool, avant, t: maintenant() });
      if (panne("bougies", maintenant())) return null;
      assert.ok(avant <= maintenant(), "le robot ne demande jamais le futur");
      return jetons.find((j) => j.pool === pool).b.filter(([t]) => t <= avant).slice(-combien);
    },
  };
  return { source, etat, jetons, maintenant };
}

async function jouer(n, options) {
  const dossier = mkdtempSync(join(tmpdir(), "robot-"));
  const m = marche(options);
  const passes = [];
  for (let k = 0; k < n; k++) {
    m.etat.t = (T0 + k * 1800) * 1000;
    passes.push(await passage(dossier, { source: m.source, horloge: () => m.etat.t }));
  }
  return { dossier, m, passes, etat: JSON.parse(readFileSync(join(dossier, "etat.json"), "utf8")) };
}

test("deux jours de passages : comptes justes, sans connaître le futur", async () => {
  const { dossier, m, passes, etat } = await jouer(96);
  const finis = passes.flatMap((p) => p.finis);
  assert.ok(finis.length > 100, `${finis.length} trades finis`);
  for (const { id } of AGENTS) {
    const a = etat.agents[id], siens = finis.filter((t) => t.agent === id);
    assert.ok(Math.abs(a.solde - 1 - siens.reduce((s, t) => s + t.gain, 0)) < 1e-9, "portefeuille = départ + gains");
    assert.equal(a.bilan.n, siens.length);
    assert.equal(a.bilan.gagnants, siens.filter((t) => t.gain > 0).length);
    assert.ok(a.positions.length <= 10 && a.trades.length <= 80);
    for (const t of siens) assert.ok(!siens.some((u) => u !== t && u.mint === t.mint && Math.abs(u.t - t.t) < 86_400), "jamais deux fois le même token dans la journée");
  }
  for (const p of passes) assert.equal(new Set(p.achats.map((x) => x.agent)).size, p.achats.length, "un achat par agent et par passage");
  for (const t of finis) {
    const j = m.jetons.find((k) => k.mint === t.mint);
    assert.equal(t.entree, prixA(j.b, t.t + 60), "prix d'achat : une minute après la décision");
    assert.ok(t.entree < 0.1, "jamais dans une fausse réserve");
    const s = suivre(j.b, t.t, t.t + 30_000);
    assert.deepEqual([s.sortie.t, s.sortie.prix, s.sortie.raison], [t.fin, t.sortie, t.raison], "même résultat que la courbe complète");
    const v = duel(j.b, t.t, t.t + 30_000, t.mise);
    assert.deepEqual([v.t, v.prix, v.gain], [t.suiveur.t, t.suiveur.prix, t.suiveur.gain]);
    assert.ok(v.t <= t.fin, "le stop suiveur ne sort jamais après le stop fixe");
  }
  // L'agent favori n'achète que les jeunes tokens sans vendeurs : un sur trois dans ce faux marché.
  const favoris = finis.filter((t) => t.agent === "sans-vendeurs");
  assert.ok(favoris.length > 5 && favoris.every((t) => Number(t.pool.slice(1)) % 3 === 0), `${favoris.length} achats du favori`);
  assert.ok(etat.marche.n > 100, "le marché entier est mesuré");
  assert.equal(etat.courbe.length, 96);
  assert.equal(etat.courbe[0].length, AGENTS.length + 1);
  const jour = new Date(T0 * 1000).toISOString().slice(0, 10);
  const un = JSON.parse(gunzipSync(readFileSync(join(dossier, "courbes", jour, readdirSync(join(dossier, "courbes", jour))[0]))));
  assert.ok(un[0].bougies.b.length > 100 && un[0].bougies.b[0].length === 6);
  assert.ok(statSync(join(dossier, "etat.json")).size < 200_000, `état : ${statSync(join(dossier, "etat.json")).size} octets`);
  assert.ok(etat.attente < 100);
  assert.ok(etat.terrain.length > 5 && etat.terrain.every((x) => x.pool.startsWith("R")));
});

test("stop suiveur : il monte avec le prix, jamais ne redescend", () => {
  const joue = (minutes) => suivre([...plat(3), ...minutes.map(([o, h, l, c], i) => [T0 + (i + 3) * 60, o, h, l, c, 9]), ...plat(400).slice(3 + minutes.length).map((x) => [x[0], 1, 1, 1, 1, 9])], T0, T0 + 30_000, SUIVEUR).sortie;
  let s = joue([[1, 1.4, 1, 1.4], [1.4, 1.4, 1.2, 1.2], [1.2, 1.2, 1.1, 1.15]]);
  assert.deepEqual([s.raison, s.prix, s.t], ["stop", 1.1, T0 + 5 * 60], "20 % sous le sommet de 1,4 : seuil à 1,12");
  s = joue([[1, 1.45, 0.99, 1.1]]);
  assert.deepEqual([s.raison, s.prix], ["stop", 1.1], "sommet et chute dans la même minute");
  s = joue([[1, 1.3, 1, 1.3], [1.3, 1.3, 0.03, 0.04]]);
  assert.deepEqual([s.raison, s.prix], ["stop", 0.03], "effondrement en une vente : le stop suiveur ne sauve rien");
  s = joue([[1, 1.6, 1, 1.55]]);
  assert.deepEqual([s.raison, s.prix], ["objectif", 1.5]);
  assert.deepEqual([joue([[1, 1, 0.79, 0.95]]).prix, joue([[1, 1, 0.85, 0.95]]).raison], [0.79, "temps écoulé"]);
});

test("les trades d'avant le stop suiveur sont complétés avec leur vraie courbe", async () => {
  const { dossier, m, etat: juste } = await jouer(60);
  const vieux = JSON.parse(JSON.stringify(juste));
  delete vieux.marcheSuiveur;
  for (const a of Object.values(vieux.agents)) {
    delete a.bilanSuiveur;
    for (const t of a.trades) delete t.suiveur;
  }
  const n = await comparer(vieux, courbesRelevees(dossier, 6), async (pool, avant) => m.jetons.find((j) => j.pool === pool).b.filter(([t]) => t <= avant).slice(-400));
  assert.ok(n > 0 && n < 150, `${n} courbes redemandées`);
  for (const { id } of juste.regles.agents) {
    const [a, b] = [vieux.agents[id], juste.agents[id]];
    assert.equal(a.bilanSuiveur.n, b.bilan.n, "les deux stops jugés sur les mêmes achats");
    assert.equal(a.bilanSuiveur.gagnants, b.bilanSuiveur.gagnants);
    assert.ok(Math.abs(a.bilanSuiveur.somme - b.bilanSuiveur.somme) < 0.5);
    assert.equal(a.solde, b.solde, "le portefeuille ne change pas");
  }
  assert.ok(juste.marcheSuiveur.n === juste.marche.n && Math.abs(vieux.marcheSuiveur.somme - juste.marcheSuiveur.somme) < 1);
});

test("sources en panne : rien ne se perd, rien ne s'invente", async () => {
  const debut = T0 + 6 * 1800, fin = T0 + 20 * 1800;
  const { etat, passes } = await jouer(60, { panne: (quoi, t) => t >= debut && t < fin && (quoi !== "prix" || t > debut + 7200) });
  const temoin = passes[10];
  assert.equal(temoin.pages, 0);
  assert.equal(temoin.achats.length, 0);
  assert.equal(temoin.finis.length, 0);
  const finis = passes.flatMap((p) => p.finis);
  assert.ok(finis.length > 40);
  assert.equal(AGENTS.reduce((s, { id }) => s + etat.agents[id].ecartes, 0), 0, "une panne de 7 heures ne fait perdre aucun trade");
  for (const { id } of AGENTS) assert.ok(Number.isFinite(etat.agents[id].valeur));
});

test("réserve officielle inconnue : aucun achat au hasard", async () => {
  const { passes } = await jouer(6, { panne: (quoi) => quoi === "officielles" });
  assert.ok(passes.every((p) => p.pages > 0 && p.achats.length === 0 && p.actifs.length === 0));
});

test("jamais plus de 10 positions, même quand rien ne se vend", async () => {
  const { passes, etat } = await jouer(24, { mouvement: 0 });
  assert.ok(passes.every((p) => AGENTS.every(({ id }) => p.etat.agents[id].positions.length <= 10)));
  assert.equal(Math.max(...AGENTS.map(({ id }) => etat.agents[id].positions.length)), 10);
  assert.ok(AGENTS.every(({ id }) => etat.agents[id].trades.every((t) => t.raison === "temps écoulé" && t.gain < 0)));
});

test("deux lancements rapprochés ne font qu'un passage", () => {
  const dossier = mkdtempSync(join(tmpdir(), "robot-"));
  assert.equal(tropTot(dossier, T0 * 1000), false, "premier passage");
  writeFileSync(join(dossier, "etat.json"), JSON.stringify({ passages: [{ t: T0 - 9999 }, { t: T0 }] }));
  assert.equal(tropTot(dossier, (T0 + 19 * 60) * 1000), true);
  assert.equal(tropTot(dossier, (T0 + 21 * 60) * 1000), false);
});

test("courbe allégée après une semaine", () => {
  let c = [];
  for (let k = 0; k < 48 * 30; k++) c = eclaircir([...c, [T0 + k * 1800, k]], T0 + k * 1800);
  assert.ok(c.length > 336 && c.length < 480, `${c.length} points pour 30 jours`);
  assert.equal(c[0][1], 0);
  for (let i = 1; i < c.length; i++) assert.ok(c[i][0] > c[i - 1][0] && c[i][0] - c[i - 1][0] <= 6 * 3600 + 1800);
});
