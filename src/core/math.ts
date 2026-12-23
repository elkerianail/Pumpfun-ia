// Formules de la courbe pump.fun, en SOL et en tokens entiers.

export interface Reserves {
  vSol: number;
  vTokens: number;
}

export const START: Reserves = { vSol: 30, vTokens: 1_073_000_000 };
/** Tokens vendus sur la courbe avant le passage sur PumpSwap. */
export const FOR_SALE = 793_100_000;

export const price = (r: Reserves): number => r.vSol / r.vTokens;

/** Tokens reçus pour `sol` SOL qui entrent dans la courbe, frais déjà retirés. */
export const tokensFor = (r: Reserves, sol: number): number => r.vTokens - (r.vSol * r.vTokens) / (r.vSol + sol);

/** SOL rendus par la courbe pour `tokens`, avant frais. */
export const solFor = (r: Reserves, tokens: number): number => r.vSol - (r.vSol * r.vTokens) / (r.vTokens + tokens);

/** Avancement sur la courbe, de 0 à 1. */
export const progress = (r: Reserves): number => clamp((START.vTokens - r.vTokens) / FOR_SALE);

/** Réserves au point `p` (de 0 à 1) de la courbe standard. */
export function reservesAt(p: number): Reserves {
  const vTokens = START.vTokens - clamp(p) * FOR_SALE;
  return { vSol: (START.vSol * START.vTokens) / vTokens, vTokens };
}

export const clamp = (x: number, min = 0, max = 1): number => Math.min(max, Math.max(min, x));

/** Nombre stable entre 0 et 1 tiré d'un texte : le même essai donne toujours le même résultat. */
export function hash01(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}
