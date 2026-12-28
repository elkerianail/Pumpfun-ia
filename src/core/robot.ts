// Le robot tourne sur GitHub, sans l'app. Il publie son état dans un fichier que la page lit ici, avec les prix du moment.

const STATE = "https://raw.githubusercontent.com/elkerianail/Pumpfun-ia/donnees/etat.json";
const PRICES = "https://api.dexscreener.com/tokens/v1/solana";
const CANDLES = "https://api.geckoterminal.com/api/v2/networks/solana/pools";
const HOUR = 3_600_000;

export interface Tally {
  n: number;
  gagnants: number;
  /** Somme des résultats, en % de la mise, et somme de leurs carrés. */
  somme: number;
  carres: number;
  meilleur: number | null;
  pire: number | null;
}
/** Heures en secondes, prix en SOL. */
export interface RobotPosition {
  mint: string;
  pool: string;
  nom: string;
  t: number;
  mise: number;
  prix: number;
  entree?: number;
  cours: number;
  coursLe: number;
}
export interface RobotTrade {
  mint: string;
  nom: string;
  t: number;
  fin: number;
  entree: number;
  sortie: number;
  raison: string;
  mise: number;
  gain: number;
  haut: number;
  pool?: string;
  /** Le même achat, vendu avec un stop suiveur. */
  suiveur?: { t: number; prix: number; raison: string; gain: number } | null;
}
export interface RobotAgent {
  solde: number;
  valeur: number;
  positions: RobotPosition[];
  trades: RobotTrade[];
  bilan: Tally;
  bilanSuiveur?: Tally;
  ecartes: number;
}
export interface RobotToken {
  mint: string;
  pool: string;
  nom: string;
  /** Heure du diplôme. */
  ne: number;
  prix: number;
  /** En dollars. */
  capi: number;
  /** Variations en % sur 5, 15, 30 minutes, 1, 6 et 24 heures. */
  var: (number | null)[];
  vol: number;
  acheteurs: number;
  vendeurs: number;
}
export interface RobotState {
  version: number;
  depuis: number;
  maj: number;
  agents: Record<string, RobotAgent>;
  marche: Tally & { ecartes: number };
  marcheSuiveur?: Tally;
  /** Heure, puis valeur de chaque portefeuille dans l'ordre des agents. */
  courbe: number[][];
  passages: { t: number; s: number; pages: number; actifs: number; jeu: number }[];
  terrain?: RobotToken[];
  releves: number;
  regles: {
    sortie: { gainPct: number; stopPct: number; dureeMaxH: number };
    suiveur?: { gainPct: number; suiveurPct: number; dureeMaxH: number };
    couts: { fraisPct: number; prioriteSol: number; glissementPct: number; glissementStopPct: number };
    portefeuille: { depart: number; misePct: number; positionsMax: number };
    agents: { id: string; nom: string; texte: string }[];
  };
}
export interface Live {
  price: number;
  /** Variation sur 5 minutes et sur 1 heure, en %. */
  m5: number | null;
  h1: number | null;
}

/** Tirer au hasard ne demande aucun savoir : c'est la barre à dépasser. */
export const CHANCE = "hasard";

/** Le fichier vient d'une autre version du code : on vérifie qu'il a la forme attendue avant de l'afficher. */
export function isState(x: unknown): x is RobotState {
  const s = x as Partial<RobotState> | null | undefined;
  const r = s?.regles;
  return !!(r?.agents?.length && r.sortie && r.couts && r.portefeuille && s!.passages?.length && s!.courbe && s!.marche) &&
    r.agents.every((a) => s!.agents?.[a.id]?.bilan && s!.agents[a.id]!.positions && s!.agents[a.id]!.trades);
}

export async function fetchState(fetchFn: typeof fetch = fetch): Promise<RobotState> {
  const r = await fetchFn(STATE, { cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`GitHub a répondu ${r.status}`);
  const s: unknown = await r.json();
  if (!isState(s)) throw new Error("Le robot a changé de version : recharge la page");
  return s;
}

/** Prix en direct, par réserve. */
export async function fetchPrices(mints: readonly string[], fetchFn: typeof fetch = fetch): Promise<Map<string, Live>> {
  const out = new Map<string, Live>();
  for (let i = 0; i < mints.length; i += 30) {
    const r = await fetchFn(`${PRICES}/${mints.slice(i, i + 30).join(",")}`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`DexScreener a répondu ${r.status}`);
    for (const p of (await r.json()) as { pairAddress: string; priceNative: string; priceChange?: { m5?: number; h1?: number } }[]) {
      const price = Number(p.priceNative);
      if (price > 0) out.set(p.pairAddress, { price, m5: p.priceChange?.m5 ?? null, h1: p.priceChange?.h1 ?? null });
    }
  }
  return out;
}

/** Prix minute par minute, du plus ancien au plus récent : [heure en ms, prix en SOL]. */
export async function fetchCandles(pool: string, until: number, minutes: number, fetchFn: typeof fetch = fetch): Promise<[number, number][]> {
  const url = `${CANDLES}/${pool}/ohlcv/minute?aggregate=1&currency=token&limit=${minutes}&before_timestamp=${Math.floor(until / 1000)}`;
  const r = await fetchFn(url, { signal: AbortSignal.timeout(15_000) });
  if (r.status === 429) throw new Error("GeckoTerminal limite le nombre de courbes : réessaie dans une minute");
  if (!r.ok) throw new Error(`GeckoTerminal a répondu ${r.status}`);
  const list = ((await r.json()) as { data?: { attributes?: { ohlcv_list?: number[][] } } }).data?.attributes?.ohlcv_list ?? [];
  // La clôture d'une bougie est le prix à la fin de sa minute.
  return list.map((x): [number, number] => [x[0]! * 1000 + 60_000, x[4]!]).sort((a, b) => a[0] - b[0]);
}

/** Résultat en % de la mise si tout était vendu à ce prix, frais, priorité et glissement compris. Même calcul que le robot. */
export function netPct(p: RobotPosition, price: number, costs: RobotState["regles"]["couts"]): number {
  const paid = (p.mise - costs.prioriteSol) / (1 + costs.fraisPct / 100);
  const tokens = paid / ((p.entree ?? p.prix) * (1 + costs.glissementPct / 100));
  const back = tokens * price * (1 - costs.glissementPct / 100) * (1 - costs.fraisPct / 100) - costs.prioriteSol;
  return (back / p.mise - 1) * 100;
}

/** Valeur d'un portefeuille au prix du moment. */
export function worth(a: RobotAgent, live: ReadonlyMap<string, Live>, costs: RobotState["regles"]["couts"]): number {
  return a.positions.reduce((sum, p) => sum + (p.mise * netPct(p, live.get(p.pool)?.price ?? p.cours, costs)) / 100, a.solde);
}

/** Moyenne par trade et marge d'erreur à 95 %, en % de la mise. */
export function average(b: Tally): { mean: number; margin: number | null } {
  if (b.n === 0) return { mean: 0, margin: null };
  const mean = b.somme / b.n;
  if (b.n < 5) return { mean, margin: null };
  return { mean, margin: 1.96 * Math.sqrt(Math.max(0, b.carres - b.n * mean * mean) / (b.n - 1) / b.n) };
}

/** Chaque passage programme le suivant, une demi-heure plus tard environ. null : il est attendu d'un moment à l'autre. */
export function nextPass(last: number, now: number): number | null {
  const next = last + HOUR / 2;
  return next > now ? next : null;
}

export interface Verdict {
  state: "départ" | "trop tôt" | "partiel" | "perdant" | "pas prouvé" | "prometteur";
  /** Trades finis par l'agent le plus avancé parmi ceux encore en course, et combien il en faut. */
  n: number;
  goal: number;
  /** Date du premier avis, au rythme actuel. */
  eta: number | null;
  best: { nom: string; mean: number; margin: number } | null;
  /** Agents qui perdent même avec la marge d'erreur, et agents encore en course. */
  lost: string[];
  open: string[];
}

/**
 * 200 trades pour un premier avis, 500 pour commencer à y croire. Un agent est éliminé dès 40 trades si toute sa marge d'erreur est sous
 * zéro : perdre de façon sûre se voit bien plus vite que gagner.
 */
export function robotVerdict(s: RobotState, now: number): Verdict {
  const rows = s.regles.agents.filter((a) => a.id !== CHANCE).map((a) => {
    const { mean, margin } = average(s.agents[a.id]!.bilan);
    return { nom: a.nom, n: s.agents[a.id]!.bilan.n, mean, margin: margin ?? Infinity };
  });
  const loses = (r: (typeof rows)[number]) => r.n >= 40 && r.mean + r.margin < 0;
  const open = rows.filter((r) => !loses(r));
  const names = { lost: rows.filter(loses).map((r) => r.nom), open: open.map((r) => r.nom) };
  if (open.length === 0) return { state: "perdant", n: Math.max(...rows.map((r) => r.n)), goal: 200, eta: null, best: null, ...names };
  // Plusieurs agents à l'essai : le meilleur doit toujours un peu à la chance. On lui demande donc une marge plus large.
  const proven = open.filter((r) => r.n >= 500 && r.mean - r.margin * 1.3 > 0).sort((a, b) => b.mean - a.mean)[0];
  const n = Math.max(...open.map((r) => r.n));
  if (proven) return { state: "prometteur", n: proven.n, goal: 500, eta: null, best: proven, ...names };
  if (n < 200) {
    const elapsed = now - s.depuis * 1000;
    const eta = n >= 10 && elapsed > 6 * HOUR ? now + ((200 - n) * elapsed) / n : null;
    return { state: names.lost.length ? "partiel" : n === 0 ? "départ" : "trop tôt", n, goal: 200, eta, best: null, ...names };
  }
  return { state: "pas prouvé", n, goal: 500, eta: null, best: open.filter((r) => r.n >= 200).sort((a, b) => b.mean - a.mean)[0]!, ...names };
}
