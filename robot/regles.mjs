// Ce que chaque agent a le droit d'acheter, et comment un trade fictif se termine. Aucune dépendance, aucun réseau.

/** Capitalisation d'un token pump.fun, en SOL, au moment où il quitte sa courbe : il est « diplômé ». */
export const DIPLOME = 410.8;

/** Même façon de vendre pour tous : seule la façon d'acheter est mise à l'épreuve. */
export const SORTIE = { gainPct: 100, stopPct: 35, dureeMaxH: 6 };
/**
 * Idée de Nail, le 25 décembre 2026 : un stop qui suit le prix quand il monte. Chaque achat est aussi vendu de cette façon, à part, pour
 * comparer. Sur les 112 tokens de la première nuit, tous les réglages entre 8 et 30 % sous le plus haut, avec un objectif entre 30 et
 * 75 %, perdaient 11 à 14 % par trade, contre 28 % pour le stop fixe. Réglage pris au milieu, figé avant la suite.
 */
export const SUIVEUR = { gainPct: 50, suiveurPct: 20, dureeMaxH: 6 };
export const COUTS = { fraisPct: 1.25, prioriteSol: 0.0003, glissementPct: 1, glissementStopPct: 1 };
export const PORTEFEUILLE = { depart: 1, misePct: 5, positionsMax: 10 };

const H = 3600;
const part = (a, b) => (b > 0 ? a / b : 0);
const capi = (x) => x.capi / x.sol / DIPLOME;
const acheteurs = (x) => x.tx[1]?.[2] ?? 0;
const vendeurs = (x) => part(x.tx[1]?.[3] ?? 0, acheteurs(x));

/**
 * Règles figées le 24 décembre 2026, avant le premier trade compté. Les changer remet les résultats à zéro : changer VERSION.
 * `veut` : le token remplit les conditions. `note` : à conditions remplies, le mieux noté est acheté.
 *
 * « Sans vendeurs » vient d'une étude de 1 962 tokens diplômés de juin 2026 (jeu de données ian05012/solana-memecoin-dataset), avec
 * la même façon de vendre et 5,6 % de coûts. Un achat par token, moyenne par trade et marge à 95 % :
 *                                          stop vendu pile à −35 %       stop vendu à un prix réaliste
 *   au plus 0,15 vendeur par acheteur      +5,6 % [−0,6 ; +11,9]         −9,8 % [−17,4 ; −2,0]     311 trades
 *   tous les tokens                        −11,3 % [−13,4 ; −9,2]        −21,2 % [−23,7 ; −18,8]   1 962 trades
 * La première colonne était l'erreur du 24 décembre : ces tokens perdent souvent 90 % en une seule vente, donc personne ne vend à
 * −35 %. La règle perd moins que les autres, mais elle perd. Aucun autre signe de juin ne gagne de façon sûre.
 * Le seuil de 10 $ écarte les robots de décembre, qui font des milliers d'échanges à 0,20 $ pour gonfler l'activité.
 *
 * Version 4, le 25 décembre 2026 : un stop est vendu au plus bas prix de sa minute. Les trades de la version 3 ont été recalculés.
 */
export const VERSION = 4;
export const AGENTS = [
  {
    id: "sans-vendeurs", nom: "Sans vendeurs", texte: "Beaucoup d'acheteurs et presque aucun vendeur depuis 15 minutes, sans compter les micro-échanges des robots. Sur 1 962 tokens de juin, c'est la règle qui perdait le moins.",
    veut: (x, now) => (x.vrais?.acheteurs ?? 0) >= 40 && x.vrais.vendeurs <= 0.15 * x.vrais.acheteurs && now - x.ne >= 120,
    note: (x) => -x.vrais.vendeurs / x.vrais.acheteurs,
  },
  {
    id: "elan", nom: "Élan", texte: "Le token qui monte le plus vite depuis 15 minutes, et qui monte encore.",
    veut: (x) => acheteurs(x) >= 40 && x.var[1] >= 20 && x.var[0] >= 0, note: (x) => x.var[1],
  },
  {
    id: "repli", nom: "Repli", texte: "Une forte baisse sur une heure, puis un prix qui repart.",
    veut: (x) => acheteurs(x) >= 40 && x.var[3] <= -30 && x.var[0] >= 5, note: (x) => x.var[0],
  },
  {
    id: "foule", nom: "Foule", texte: "Le token qui attire le plus d'acheteurs différents depuis 15 minutes.",
    veut: (x) => acheteurs(x) >= 100, note: acheteurs,
  },
  {
    id: "hasard", nom: "Hasard", texte: "Un token au hasard. Un agent qui ne fait pas mieux que lui ne sait rien.",
    veut: () => true, note: (x, now) => hasard(`${x.mint}${now}`),
  },
];

/** Assez d'échanges pour valoir le coup d'œil : token créé sur pump.fun, moins de 3 jours, 1 000 $ échangés en 15 minutes. */
export function actif(x, now) {
  return x.mint.endsWith("pump") && now - x.ne <= 72 * H && x.vol[1] >= 1000 && x.capi > 0 && x.sol > 0;
}

/**
 * Le terrain de jeu commun : la réserve créée par pump.fun au diplôme (`officielle`), dont personne ne peut retirer la liquidité de départ.
 * Au-delà de 40 000 SOL de capitalisation, le prix est le plus souvent fabriqué par quelques wallets.
 */
export const terrain = (x, now) => x.officielle === true && x.dex === "pumpswap" && actif(x, now) && capi(x) >= 0.5 && capi(x) <= 100;

/** Acheteurs et vendeurs différents depuis 15 minutes, dans une liste d'échanges [heure, montant, wallet]. */
export function foule(echanges, now) {
  const [acheteurs, vendeurs] = [new Set(), new Set()];
  for (const [t, usd, wallet] of echanges) if (now - t <= 900) (usd > 0 ? acheteurs : vendeurs).add(wallet);
  return { acheteurs: acheteurs.size, vendeurs: vendeurs.size };
}

/** Le token que l'agent achète parmi ceux du terrain, ou null. */
export function choix(agent, tokens, now) {
  let mieux = null, note = -Infinity;
  for (const x of tokens) {
    if (!agent.veut(x, now)) continue;
    const n = agent.note(x, now);
    if (n > note) [mieux, note] = [x, n];
  }
  return mieux;
}

/** Tirage reproductible entre 0 et 1. */
export function hasard(texte) {
  let h = 2166136261;
  for (const c of texte) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519);
  h ^= h >>> 13;
  return (h >>> 0) / 2 ** 32;
}

/** Prix au moment `t` : la clôture de la minute en cours, ou de la dernière avant. Sans échange, le prix ne bouge pas. */
export function prixA(bougies, t) {
  let p = null;
  for (const b of bougies) {
    if (b[0] > t) break;
    p = b[4];
  }
  return p;
}

/**
 * Suit minute par minute un achat décidé à `t0` et exécuté une minute plus tard.
 * Dans une même minute, le stop passe avant l'objectif, et il est vendu au plus bas prix de cette minute : beaucoup de tokens
 * perdent 90 % en une seule vente, et aucun robot n'est assez rapide pour sortir avant.
 * `stopPct` : seuil fixe sous le prix d'achat. `suiveurPct` : seuil qui monte avec le plus haut prix atteint.
 * Rend { entree, sortie: {t, prix, raison} | null, dernier, plusHaut }, ou null si le prix d'achat n'est pas encore connu.
 */
export function suivre(bougies, t0, jusqua, r = SORTIE) {
  const tEntree = t0 + 60;
  const entree = prixA(bougies, tEntree);
  if (!entree || jusqua < tEntree + 60) return null;
  const but = entree * (1 + r.gainPct / 100), fin = tEntree + r.dureeMaxH * H;
  let dernier = entree, plusHaut = entree;
  const seuil = () => (r.suiveurPct ? plusHaut * (1 - r.suiveurPct / 100) : entree * (1 - r.stopPct / 100));
  for (const [t, ouverture, haut, bas, cloture] of bougies) {
    if (t <= tEntree) continue; // la minute de l'achat ne compte pas
    if (t >= fin || t + 60 > jusqua) break;
    if (bas <= seuil()) return { entree, sortie: { t, prix: bas, raison: "stop" }, dernier: bas, plusHaut };
    // Une pointe d'un instant ne se vend pas : le prix doit dépasser un peu l'objectif et ne pas s'effondrer dans la minute.
    if (haut >= but * 1.03 && Math.max(ouverture, cloture) >= but * 0.7) return { entree, sortie: { t, prix: but, raison: "objectif" }, dernier: but, plusHaut: Math.max(plusHaut, haut) };
    dernier = cloture;
    plusHaut = Math.max(plusHaut, haut);
    // Un sommet puis une chute dans la même minute : la clôture vient après le sommet, donc le stop suiveur a joué.
    if (cloture <= seuil()) return { entree, sortie: { t, prix: cloture, raison: "stop" }, dernier, plusHaut };
  }
  return { entree, sortie: jusqua >= fin ? { t: fin, prix: dernier, raison: "temps écoulé" } : null, dernier, plusHaut };
}

/** Résultat en SOL d'une mise, frais, priorité et glissement compris. */
export function resultat(mise, entree, prixSortie, raison, c = COUTS) {
  const achat = (mise - c.prioriteSol) / (1 + c.fraisPct / 100);
  const tokens = achat / (entree * (1 + c.glissementPct / 100));
  const glisse = raison === "stop" ? c.glissementStopPct : c.glissementPct;
  return tokens * prixSortie * (1 - glisse / 100) * (1 - c.fraisPct / 100) - c.prioriteSol - mise;
}

/** Le même achat, vendu avec le stop suiveur. Il finit toujours avant le stop fixe, ou en même temps : sa courbe suffit. */
export function duel(bougies, t0, jusqua, mise) {
  const s = suivre(bougies, t0, jusqua, SUIVEUR);
  return s?.sortie ? { ...s.sortie, gain: resultat(mise, s.entree, s.sortie.prix, s.sortie.raison) } : null;
}

/** Bilan cumulé, en % de la mise : assez pour retrouver moyenne et marge d'erreur sans garder tous les trades. */
export const bilanVide = () => ({ n: 0, gagnants: 0, somme: 0, carres: 0, meilleur: null, pire: null });
export function compter(b, pct) {
  b.n++;
  if (pct > 0) b.gagnants++;
  b.somme += pct;
  b.carres += pct * pct;
  b.meilleur = Math.max(b.meilleur ?? pct, pct);
  b.pire = Math.min(b.pire ?? pct, pct);
}
