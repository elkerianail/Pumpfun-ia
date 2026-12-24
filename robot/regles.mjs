// Ce que chaque agent a le droit d'acheter, et comment un trade fictif se termine. Aucune dépendance, aucun réseau.

/** Un token pump.fun « diplômé » quitte sa courbe avec 85 SOL face à 206,9 millions de tokens : 410 SOL de capitalisation, 170 SOL de liquidité. */
export const DIPLOME = { capi: 410.8, liq: 170 };

/** Même façon de vendre pour tous : seule la façon d'acheter est mise à l'épreuve. */
export const SORTIE = { gainPct: 100, stopPct: 35, dureeMaxH: 6 };
export const COUTS = { fraisPct: 1.25, prioriteSol: 0.0003, glissementPct: 1, glissementStopPct: 3 };
export const PORTEFEUILLE = { depart: 1, misePct: 5, positionsMax: 10 };

const H = 3600;
const part = (a, b) => (b > 0 ? a / b : 0);
const capi = (x) => x.capi / x.sol / DIPLOME.capi;
const acheteurs = (x) => x.tx[1]?.[2] ?? 0;
const vendeurs = (x) => part(x.tx[1]?.[3] ?? 0, acheteurs(x));

/**
 * Règles figées le 24 décembre 2026, avant le premier trade. Les changer remet leurs résultats à zéro : changer `version`.
 * `veut` : le token remplit les conditions. `note` : à conditions remplies, le mieux noté est acheté.
 */
export const VERSION = 1;
export const AGENTS = [
  {
    id: "calme", nom: "Peu de vendeurs", texte: "Beaucoup d'acheteurs, très peu de vendeurs depuis 15 minutes.",
    veut: (x) => acheteurs(x) >= 40 && vendeurs(x) <= 0.5 && capi(x) >= 1, note: (x) => -vendeurs(x),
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

/** Assez d'échanges pour valoir le coup d'œil : token créé sur pump.fun, moins de 24 heures, 1 000 $ échangés en 15 minutes. */
export function actif(x, now) {
  return x.mint.endsWith("pump") && now - x.ne <= 24 * H && x.vol[1] >= 1000 && x.capi > 0;
}

/**
 * La réserve créée par pump.fun au diplôme : sa liquidité est détruite, personne ne peut la retirer.
 * Une réserve ouverte par quelqu'un d'autre n'a pas ce rapport entre prix et liquidité.
 */
export function officielle(x) {
  if (x.dex !== "pumpswap" || !(x.sol > 0) || !(x.liq > 0)) return false;
  const rapport = part(x.liq / x.sol, DIPLOME.liq * Math.sqrt(capi(x)));
  return rapport > 0.7 && rapport < 1.4;
}

/** Le terrain de jeu commun. Au-delà de 40 000 SOL en une journée, le prix est fabriqué par quelques wallets. */
export const terrain = (x, now) => actif(x, now) && officielle(x) && capi(x) >= 0.5 && capi(x) <= 100;

/** Le token que l'agent achète parmi ceux du terrain, ou null. */
export function choix(agent, tokens, now) {
  let mieux = null, note = -Infinity;
  for (const x of tokens) {
    if (!agent.veut(x)) continue;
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
 * Dans une même minute, le stop passe avant l'objectif : c'est le cas le moins favorable.
 * Rend { entree, sortie: {t, prix, raison} | null, dernier, plusHaut }, ou null si le prix d'achat n'est pas encore connu.
 */
export function suivre(bougies, t0, jusqua, r = SORTIE) {
  const tEntree = t0 + 60;
  const entree = prixA(bougies, tEntree);
  if (!entree || jusqua < tEntree + 60) return null;
  const stop = entree * (1 - r.stopPct / 100), but = entree * (1 + r.gainPct / 100), fin = tEntree + r.dureeMaxH * H;
  let dernier = entree, plusHaut = entree;
  for (const [t, ouverture, haut, bas, cloture] of bougies) {
    if (t <= tEntree) continue; // la minute de l'achat ne compte pas
    if (t >= fin || t + 60 > jusqua) break;
    if (bas <= stop) return { entree, sortie: { t, prix: Math.min(ouverture, stop), raison: "stop" }, dernier: stop, plusHaut };
    // Une pointe d'un instant ne se vend pas : le prix doit dépasser un peu l'objectif et ne pas s'effondrer dans la minute.
    if (haut >= but * 1.03 && Math.max(ouverture, cloture) >= but * 0.7) return { entree, sortie: { t, prix: but, raison: "objectif" }, dernier: but, plusHaut: Math.max(plusHaut, haut) };
    dernier = cloture;
    plusHaut = Math.max(plusHaut, haut);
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
