// Un passage du robot : relever les tokens actifs, faire jouer les agents en argent fictif, garder tout ce qui servira à apprendre.
// Usage : node robot/passage.mjs <dossier des données>. Aucune clé, aucun portefeuille : seulement des prix publics.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { comparer, courbesRelevees } from "./duel.mjs";
import { actif, AGENTS, bilanVide, choix, compter, COUTS, duel, foule, PORTEFEUILLE, resultat, SORTIE, SUIVEUR, suivre, terrain, VERSION } from "./regles.mjs";
import * as reseau from "./sources.mjs";

const H = 3600, JOUR = 24 * H;
const DUREE = SORTIE.dureeMaxH * H;
/** La courbe d'un token est relevée une fois, quand le trade le plus long serait fini. */
const SUIVI = DUREE + 300;
/** Pages de tokens en vue : [période, nombre de pages de 20]. */
const PAGES = [["5m", 7], ["1h", 4]];
const TRADES_GARDES = 80;
const MISE = PORTEFEUILLE.depart * (PORTEFEUILLE.misePct / 100);

export async function passage(dossier, { source = reseau, horloge = () => Date.now(), dureeMs = 6 * 60_000 } = {}) {
  const secondes = () => Math.floor(horloge() / 1000);
  const lire = (nom) => (existsSync(join(dossier, nom)) ? JSON.parse(readFileSync(join(dossier, nom), "utf8")) : null);
  const ecrire = (nom, contenu) => {
    mkdirSync(dirname(join(dossier, nom)), { recursive: true });
    writeFileSync(join(dossier, nom), contenu);
  };
  const ancien = lire("etat.json");
  // Le stop suiveur est arrivé après la première nuit : les trades déjà finis sont complétés une fois pour toutes.
  if (ancien?.version === VERSION && !ancien.marcheSuiveur) await comparer(ancien, courbesRelevees(dossier, SORTIE.dureeMaxH), (pool, avant) => source.bougies(pool, avant, 400, horloge() + 5 * 60_000));
  const debut = horloge(), fin = debut + dureeMs;
  const etat = ancien?.version === VERSION ? ancien : { version: VERSION, depuis: secondes(), agents: {}, marche: { ...bilanVide(), ecartes: 0 }, marcheSuiveur: bilanVide(), courbe: [], passages: [], releves: 0 };
  const memoire = lire("memoire.json") ?? { vus: {}, attente: [] };
  for (const { id } of AGENTS) etat.agents[id] ??= { solde: PORTEFEUILLE.depart, valeur: PORTEFEUILLE.depart, positions: [], trades: [], bilan: bilanVide(), bilanSuiveur: bilanVide(), ecartes: 0 };

  // 1. Les tokens dont on parle en ce moment.
  const vus = new Map();
  let pages = 0;
  for (const [duree, n] of PAGES) {
    for (let p = 1; p <= n; p++) {
      const r = await source.gecko(`/trending_pools?duration=${duree}&page=${p}`, debut + dureeMs * 0.6);
      if (!r) continue;
      pages++;
      for (const x of (r.data ?? []).map(source.reserve)) if (x && !vus.has(x.mint)) vus.set(x.mint, { ...x, page: `${duree}-${p}` });
    }
  }

  // 2. Pour chaque diplômé, la réserve officielle et ses chiffres relus juste avant de décider.
  const candidats = [...vus.values()].filter((x) => actif(x, secondes()));
  const officielles = candidats.length ? await source.officielles(candidats.map((x) => x.mint), fin) : new Map();
  const adresses = candidats.map((x) => officielles.get(x.mint)).filter(Boolean);
  const relus = new Map((adresses.length ? await source.relire(adresses, fin) : []).map((x) => [x.pool, x]));
  const actifs = [];
  for (const x of candidats) {
    const pool = officielles.get(x.mint);
    if (relus.has(pool)) actifs.push({ ...relus.get(pool), page: x.page, officielle: true });
    // Encore sur sa courbe : gardé pour mémoire, jamais joué.
    else if (pool === null && x.dex === "pump-fun") actifs.push({ ...x, officielle: false });
  }
  for (const x of actifs) x.jeu = terrain(x, secondes());
  const jeu = actifs.filter((x) => x.jeu);
  // L'agent favori ne regarde que les vrais échanges, d'au moins 10 $. Pour ménager GeckoTerminal, on les demande seulement là où la
  // règle a une chance : les tokens de moins de 2 heures, et ceux dont les vendeurs semblent rares, micro-échanges compris.
  const vrais = async (x) => {
    x.gros = await source.echanges(x.pool, 10, fin);
    if (x.gros) x.vrais = foule(x.gros, secondes());
  };
  for (const x of jeu) if (secondes() - x.ne < 2 * H || (x.tx[1]?.[3] ?? 0) <= 0.5 * (x.tx[1]?.[2] ?? 0)) await vrais(x);
  const now = secondes();

  // 3. Achats : au plus un par agent et par passage, jamais deux fois le même token dans la journée.
  const achats = [];
  for (const agent of AGENTS) {
    const a = etat.agents[agent.id];
    if (a.positions.length >= PORTEFEUILLE.positionsMax) continue;
    const deja = new Set([...a.positions, ...a.trades.filter((t) => now - t.t < JOUR)].map((t) => t.mint));
    const x = choix(agent, jeu.filter((y) => !deja.has(y.mint)), now);
    if (!x) continue;
    a.positions.push({ mint: x.mint, pool: x.pool, nom: x.nom, t: now, mise: a.solde * (PORTEFEUILLE.misePct / 100), prix: x.prix, cours: x.prix, coursLe: now });
    achats.push({ agent: agent.id, nom: x.nom });
  }

  // 4. Prix du moment par une seconde source, pour les tokens actifs et les positions.
  const ouvertes = AGENTS.flatMap(({ id }) => etat.agents[id].positions);
  const cours = await source.prix([...new Set([...actifs, ...ouvertes].map((x) => x.mint))]);
  const chez = (mint, pool) => cours.get(mint)?.find((c) => c.pool === pool);
  for (const x of actifs) {
    const { pool, dex, ...ds } = chez(x.mint, x.pool) ?? {};
    x.ds = pool ? ds : null;
  }

  // 5. Fins de trades : la courbe minute par minute dit quand et à quel prix, même si le robot dormait à ce moment-là.
  const courbes = new Map();
  const finis = [];
  for (const { id } of AGENTS) {
    const a = etat.agents[id];
    for (const p of [...a.positions]) {
      const c = chez(p.mint, p.pool)?.prix;
      if (c) Object.assign(p, { cours: c, coursLe: secondes() });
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
      const trade = { mint: p.mint, pool: p.pool, nom: p.nom, t: p.t, fin: s.sortie.t, entree: s.entree, sortie: s.sortie.prix, raison: s.sortie.raison, mise: p.mise, gain, haut: s.plusHaut / s.entree, suiveur: duel(courbes.get(cle), p.t, now, p.mise) };
      a.solde += gain;
      compter(a.bilan, (gain / p.mise) * 100);
      if (trade.suiveur) compter(a.bilanSuiveur, (trade.suiveur.gain / p.mise) * 100);
      a.trades = [...a.trades, trade].sort((x, y) => x.fin - y.fin).slice(-TRADES_GARDES);
      finis.push({ agent: id, ...trade });
    }
  }

  // 6. Matière pour apprendre : la courbe de chaque token du terrain, relevée 6 heures après l'avoir repéré…
  const releves = [];
  for (const d of memoire.attente.filter((d) => now >= d.t + SUIVI)) {
    if (horloge() > fin) break;
    const b = await source.bougies(d.pool, d.t + SUIVI, 1000, fin);
    if (!b && now < d.t + JOUR) continue;
    memoire.attente = memoire.attente.filter((x) => x !== d);
    if (!b) {
      etat.marche.ecartes++;
      continue;
    }
    releves.push({ ...d, bougies: serre(b) });
    // Le marché entier, sans choisir : chaque token du terrain acheté une fois, la première fois qu'il est vu.
    const s = suivre(b, d.t, now);
    if (s?.sortie) compter(etat.marche, (resultat(MISE, s.entree, s.sortie.prix, s.sortie.raison) / MISE) * 100);
    const v = duel(b, d.t, now, MISE);
    if (v) compter(etat.marcheSuiveur, (v.gain / MISE) * 100);
  }
  etat.releves += releves.length;
  // … et ses derniers vrais échanges au moment où il est repéré.
  for (const x of jeu) {
    if (memoire.vus[x.mint]) continue;
    memoire.vus[x.mint] = now;
    memoire.attente.push({ t: now, mint: x.mint, pool: x.pool });
    if (!x.gros && horloge() < fin) await vrais(x);
  }
  for (const [mint, t] of Object.entries(memoire.vus)) if (now - t > 3 * JOUR) delete memoire.vus[mint];

  // 7. Valeur de chaque portefeuille au prix du moment, comme si tout était vendu maintenant.
  for (const { id } of AGENTS) {
    const a = etat.agents[id];
    a.valeur = a.positions.reduce((s, p) => s + resultat(p.mise, p.entree ?? p.prix, p.cours, "en cours"), a.solde);
  }
  etat.courbe = eclaircir([...etat.courbe, [now, ...AGENTS.map(({ id }) => Number(etat.agents[id].valeur.toFixed(5)))]], now);

  // 8. Écriture : de petits fichiers par passage, jamais réécrits, et l'état du robot.
  const iso = new Date(debut).toISOString();
  const base = `${iso.slice(0, 10)}/${iso.slice(11, 16).replace(":", "")}`;
  if (actifs.length) ecrire(`tokens/${base}.json.gz`, gzipSync(JSON.stringify({ t: now, tokens: actifs })));
  if (releves.length) ecrire(`courbes/${base}.json.gz`, gzipSync(JSON.stringify(releves)));
  if (finis.length) ecrire(`trades/${base}.json`, JSON.stringify(finis));
  etat.passages = [...etat.passages, { t: now, s: Math.round((horloge() - debut) / 1000), pages, vus: vus.size, actifs: actifs.length, jeu: jeu.length, achats: achats.length, finis: finis.length, releves: releves.length }].slice(-100);
  Object.assign(etat, {
    maj: secondes(), attente: memoire.attente.length,
    terrain: jeu.map((x) => ({ mint: x.mint, pool: x.pool, nom: x.nom, ne: x.ne, prix: x.prix, capi: Math.round(x.capi), var: x.var, vol: Math.round(x.vol[1]), vrais: x.vrais ?? null, acheteurs: x.tx[1]?.[2] ?? 0, vendeurs: x.tx[1]?.[3] ?? 0 })).sort((x, y) => y.vol - x.vol),
    regles: { sortie: SORTIE, suiveur: SUIVEUR, couts: COUTS, portefeuille: PORTEFEUILLE, agents: AGENTS.map(({ id, nom, texte }) => ({ id, nom, texte })) },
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

/** Deux passages trop rapprochés feraient acheter deux fois plus : on garde un rythme d'environ 30 minutes, quel que soit ce qui lance le robot. */
export function tropTot(dossier, maintenant, minutes = 20) {
  const fichier = join(dossier, "etat.json");
  const dernier = existsSync(fichier) ? (JSON.parse(readFileSync(fichier, "utf8")).passages?.at(-1)?.t ?? 0) : 0;
  return maintenant / 1000 - dernier < minutes * 60;
}

async function lancer(dossier) {
  // Un changement du code ou un lancement à la main passe tout de suite.
  const seul = process.env.GITHUB_EVENT_NAME === "schedule" || process.env.RELAIS === "true";
  if (seul && tropTot(dossier, Date.now())) return console.log("Le passage précédent est trop proche : rien à faire.");
  const r = await passage(dossier);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "fait=true\n");
  console.log(`${r.pages} pages, ${r.actifs.length} tokens actifs, ${r.jeu.length} sur le terrain : ${r.jeu.map((x) => x.nom).join(", ")}`);
  console.log(`Achats : ${r.achats.map((x) => `${x.agent} ${x.nom}`).join(", ") || "aucun"}. Trades finis : ${r.finis.length}. Courbes relevées : ${r.releves.length}, en attente : ${r.memoire.attente.length}.`);
  console.log("Demandes :", JSON.stringify(reseau.usage));
  if (!r.pages) console.log("::warning::GeckoTerminal n'a pas répondu pendant ce passage.");
}

if (process.argv[1]?.endsWith("passage.mjs")) await lancer(process.argv[2]);
