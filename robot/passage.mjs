// Un passage du robot : relever les tokens actifs, faire jouer les agents en argent fictif, garder tout ce qui servira à apprendre.
// Usage : node robot/passage.mjs <dossier des données>. Aucune clé, aucun portefeuille : seulement des prix publics.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { actif, AGENTS, bilanVide, choix, compter, COUTS, officielle, PORTEFEUILLE, resultat, SORTIE, suivre, terrain, VERSION } from "./regles.mjs";
import * as reseau from "./sources.mjs";

const H = 3600, JOUR = 24 * H;
const DUREE = SORTIE.dureeMaxH * H;
/** La courbe d'un token est relevée une fois quand le trade le plus long serait fini. */
const SUIVI = DUREE + 300;
/** Pages de tokens en vue : [période, nombre de pages de 20]. */
const PAGES = [["5m", 7], ["1h", 4]];
const TRADES_GARDES = 80;
const MISE = PORTEFEUILLE.depart * (PORTEFEUILLE.misePct / 100);

export async function passage(dossier, { source = reseau, horloge = () => Date.now(), dureeMs = 5 * 60_000 } = {}) {
  const debut = horloge(), now = Math.floor(debut / 1000), fin = debut + dureeMs;
  const lire = (nom) => (existsSync(join(dossier, nom)) ? JSON.parse(readFileSync(join(dossier, nom), "utf8")) : null);
  const ecrire = (nom, contenu) => {
    mkdirSync(dirname(join(dossier, nom)), { recursive: true });
    writeFileSync(join(dossier, nom), contenu);
  };
  const ancien = lire("etat.json");
  const etat = ancien?.version === VERSION ? ancien : { version: VERSION, depuis: now, agents: {}, marche: { ...bilanVide(), ecartes: 0 }, courbe: [], passages: [], releves: 0 };
  const memoire = lire("memoire.json") ?? { vus: {}, attente: [] };
  for (const { id } of AGENTS) etat.agents[id] ??= { solde: PORTEFEUILLE.depart, valeur: PORTEFEUILLE.depart, positions: [], trades: [], bilan: bilanVide(), ecartes: 0 };

  // 1. Les tokens dont on parle en ce moment. Un token diplômé a deux réserves : c'est l'officielle qui compte.
  const vus = new Map();
  let pages = 0;
  for (const [duree, n] of PAGES) {
    for (let p = 1; p <= n; p++) {
      const r = await source.gecko(`/trending_pools?duration=${duree}&page=${p}`, debut + dureeMs * 0.6);
      if (!r) continue;
      pages++;
      for (const x of (r.data ?? []).map(source.reserve)) {
        if (x && (!vus.has(x.mint) || (officielle(x) && !officielle(vus.get(x.mint))))) vus.set(x.mint, { ...x, page: `${duree}-${p}` });
      }
    }
  }
  const actifs = [...vus.values()].filter((x) => actif(x, now));

  // 2. Prix du moment, par une seconde source : tokens actifs et positions ouvertes.
  const ouvertes = AGENTS.flatMap(({ id }) => etat.agents[id].positions);
  const cours = await source.prix([...new Set([...actifs, ...ouvertes].map((x) => x.mint))]);
  const chez = (mint, pool) => cours.get(mint)?.find((c) => c.pool === pool);
  for (const x of actifs) {
    const c = chez(x.mint, x.pool);
    Object.assign(x, { ds: c?.prix ?? null, liens: c?.liens ?? 0, boost: c?.boost ?? 0, jeu: terrain(x, now) });
  }

  // 3. Fins de trades : la courbe minute par minute dit quand et à quel prix, même si le robot dormait à ce moment-là.
  const courbes = new Map();
  const finis = [];
  for (const { id } of AGENTS) {
    const a = etat.agents[id];
    for (const p of [...a.positions]) {
      const c = chez(p.mint, p.pool)?.prix;
      if (c) Object.assign(p, { cours: c, coursLe: now });
      const age = now - p.t;
      const doute = c && (c <= p.prix * (1 - (SORTIE.stopPct - 5) / 100) || c >= p.prix * (1 + (SORTIE.gainPct - 10) / 100));
      if (age < 180 || !(doute || age >= DUREE + 180)) continue;
      const cle = `${p.pool}-${p.t}`;
      if (!courbes.has(cle)) courbes.set(cle, await source.bougies(p.pool, Math.min(now, p.t + SUIVI), 400, fin));
      const s = courbes.get(cle) && suivre(courbes.get(cle), p.t, now);
      if (s) p.entree = s.entree;
      // Sans courbe pendant 12 heures, le résultat restera inconnu : le trade ne compte pas, et c'est dit.
      const perdu = !s && age > 12 * H;
      if (!s?.sortie && !perdu) continue;
      a.positions = a.positions.filter((q) => q !== p);
      if (perdu) {
        a.ecartes++;
        continue;
      }
      const gain = resultat(p.mise, s.entree, s.sortie.prix, s.sortie.raison);
      const trade = { mint: p.mint, nom: p.nom, t: p.t, fin: s.sortie.t, entree: s.entree, sortie: s.sortie.prix, raison: s.sortie.raison, mise: p.mise, gain, haut: s.plusHaut / s.entree };
      a.solde += gain;
      compter(a.bilan, (gain / p.mise) * 100);
      a.trades = [...a.trades, trade].sort((x, y) => x.fin - y.fin).slice(-TRADES_GARDES);
      finis.push({ agent: id, ...trade });
    }
  }

  // 4. Achats : au plus un par agent et par passage, jamais deux fois le même token dans la journée.
  const jeu = actifs.filter((x) => x.jeu);
  const achats = [];
  for (const agent of AGENTS) {
    const a = etat.agents[agent.id];
    if (a.positions.length >= PORTEFEUILLE.positionsMax) continue;
    const deja = new Set([...a.positions, ...a.trades.filter((t) => now - t.t < JOUR)].map((t) => t.mint));
    const x = choix(agent, jeu.filter((y) => !deja.has(y.mint)), now);
    if (!x) continue;
    const prix = x.ds ?? x.prix;
    a.positions.push({ mint: x.mint, pool: x.pool, nom: x.nom, t: Math.floor(horloge() / 1000), mise: a.solde * (PORTEFEUILLE.misePct / 100), prix, cours: prix, coursLe: now });
    achats.push({ agent: agent.id, nom: x.nom });
  }

  // 5. Matière pour apprendre : la courbe de chaque token actif, relevée 6 heures après l'avoir repéré, puis après son entrée sur le terrain.
  for (const x of actifs) {
    const cle = `${x.jeu ? "jeu" : "avant"}:${x.mint}`;
    if (memoire.vus[cle]) continue;
    memoire.vus[cle] = now;
    memoire.attente.push({ t: now, mint: x.mint, pool: x.pool, dex: x.dex, jeu: x.jeu });
  }
  const releves = [];
  const murs = memoire.attente.filter((d) => now >= d.t + SUIVI).sort((x, y) => Number(y.jeu) - Number(x.jeu) || x.t - y.t);
  const suites = await source.prix(murs.filter((d) => d.dex === "pump-fun").map((d) => d.mint));
  for (const d of murs) {
    if (horloge() > fin) break;
    const b = await source.bougies(d.pool, d.t + SUIVI, 1000, fin);
    if (!b && now < d.t + JOUR) continue;
    memoire.attente = memoire.attente.filter((x) => x !== d);
    if (!b) {
      if (d.jeu) etat.marche.ecartes++;
      continue;
    }
    // Diplômé entre-temps : la suite se passe dans une autre réserve.
    const suite = suites.get(d.mint)?.find((c) => c.dex === "pumpswap")?.pool;
    const b2 = suite ? await source.bougies(suite, d.t + SUIVI, 1000, fin) : null;
    releves.push({ ...d, bougies: serre(b), ...(b2 ? { suite, bougies2: serre(b2) } : {}) });
    // Le marché entier, sans choisir : chaque token du terrain acheté une fois.
    const s = d.jeu && suivre(b, d.t, now);
    if (s?.sortie) compter(etat.marche, (resultat(MISE, s.entree, s.sortie.prix, s.sortie.raison) / MISE) * 100);
  }
  etat.releves += releves.length;
  for (const [cle, t] of Object.entries(memoire.vus)) if (now - t > 2 * JOUR) delete memoire.vus[cle];

  // 6. Valeur de chaque portefeuille au prix du moment, comme si tout était vendu maintenant.
  for (const { id } of AGENTS) {
    const a = etat.agents[id];
    a.valeur = a.positions.reduce((s, p) => s + resultat(p.mise, p.entree ?? p.prix, p.cours, "en cours"), a.solde);
  }
  etat.courbe = eclaircir([...etat.courbe, [now, ...AGENTS.map(({ id }) => Number(etat.agents[id].valeur.toFixed(5)))]], now);

  // 7. Écriture : de petits fichiers par passage, jamais réécrits, et l'état du robot.
  const iso = new Date(debut).toISOString();
  const base = `${iso.slice(0, 10)}/${iso.slice(11, 16).replace(":", "")}`;
  if (actifs.length) ecrire(`tokens/${base}.json.gz`, gzipSync(JSON.stringify({ t: now, tokens: actifs })));
  if (releves.length) ecrire(`courbes/${base}.json.gz`, gzipSync(JSON.stringify(releves)));
  if (finis.length) ecrire(`trades/${base}.json`, JSON.stringify(finis));
  etat.passages = [...etat.passages, { t: now, s: Math.round((horloge() - debut) / 1000), pages, vus: vus.size, actifs: actifs.length, jeu: jeu.length, achats: achats.length, finis: finis.length, releves: releves.length }].slice(-100);
  Object.assign(etat, {
    maj: Math.floor(horloge() / 1000), attente: memoire.attente.length,
    regles: { sortie: SORTIE, couts: COUTS, portefeuille: PORTEFEUILLE, agents: AGENTS.map(({ id, nom, texte }) => ({ id, nom, texte })) },
  });
  ecrire("memoire.json", JSON.stringify(memoire));
  ecrire("etat.json", JSON.stringify(etat));
  return { etat, memoire, achats, finis, releves, actifs, jeu, pages };
}

/** Bougies plus légères : minutes depuis la première, prix à 5 chiffres, volume à 3. */
function serre(b) {
  const t0 = b[0]?.[0] ?? 0;
  return { t0, b: b.map(([t, ...x]) => [(t - t0) / 60, ...x.map((y, i) => Number(y.toPrecision(i < 4 ? 5 : 3)))]) };
}

/** Une semaine de points à chaque passage, puis un point par tranche de 6 heures. */
export function eclaircir(points, now) {
  return points.filter(([t], i) => now - t < 7 * JOUR || i === 0 || Math.floor(t / (6 * H)) !== Math.floor(points[i - 1][0] / (6 * H)));
}

if (process.argv[1]?.endsWith("passage.mjs")) {
  const r = await passage(process.argv[2]);
  console.log(`${r.pages} pages, ${r.actifs.length} tokens actifs, ${r.jeu.length} sur le terrain`);
  console.log(`Achats : ${r.achats.map((x) => `${x.agent} ${x.nom}`).join(", ") || "aucun"}. Trades finis : ${r.finis.length}. Courbes relevées : ${r.releves.length}, en attente : ${r.memoire.attente.length}.`);
  console.log("Demandes :", JSON.stringify(reseau.usage));
  if (!r.pages) console.log("::warning::GeckoTerminal n'a pas répondu pendant ce passage.");
}
