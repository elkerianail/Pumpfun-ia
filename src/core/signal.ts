// Score d'entrée, de 0 à 100. Mêmes ingrédients que l'ancienne app, calcul entièrement visible.
import { clamp, progress } from "./math";

/** Un trade, tel que le moteur, l'enregistreur et le labo le voient. */
export interface Tick {
  /** Millisecondes depuis la création du token. */
  t: number;
  vSol: number;
  vTokens: number;
  /** 1 = achat, -1 = vente. */
  side: 1 | -1;
  sol: number;
  /** Numéro du wallet dans ce token. 0 = le créateur, -1 = inconnu. */
  who: number;
}

export interface SignalPart {
  label: string;
  points: number;
  max: number;
  detail: string;
}

export interface Signal {
  score: number;
  parts: SignalPart[];
  /** Part des achats dans le volume des 15 dernières secondes, de 0 à 1. */
  pressure: number;
  buys20: number;
  buyers: number;
  curvePct: number;
}

export function signalAt(ticks: readonly Tick[], now: number): Signal {
  let buy15 = 0, sell15 = 0, buys20 = 0, recent = 0, before = 0;
  let first8: Tick | null = null;
  let last: Tick | null = null;
  const buyers = new Set<number>();
  for (const k of ticks) {
    if (k.t > now) break;
    const age = now - k.t;
    if (k.side === 1 && k.who > 0) buyers.add(k.who);
    if (age <= 15_000) k.side === 1 ? (buy15 += k.sol) : (sell15 += k.sol);
    if (age <= 20_000 && k.side === 1 && k.who !== 0) buys20++;
    if (age <= 10_000) recent += k.sol;
    else if (age <= 20_000) before += k.sol;
    if (age > 8000) first8 = k;
    last = k;
  }
  const volume = buy15 + sell15;
  const pressure = volume > 0 ? buy15 / volume : 0;
  const now8 = last ? last.vSol / last.vTokens : 0;
  const then8 = first8 ? first8.vSol / first8.vTokens : now8;
  const momentum = then8 > 0 ? now8 / then8 - 1 : 0;
  const speed = before > 0.05 ? recent / before : recent > 0.3 ? 2 : 0;
  const curve = last ? progress(last) : 0;
  const part = (label: string, share: number, max: number, detail: string): SignalPart => ({ label, points: clamp(share) * max, max, detail });
  const parts = [
    part("Pression d'achat", (pressure - 0.5) / 0.35, 25, `${pct(pressure)} d'achats sur 15\u00a0s`),
    part("Acheteurs différents", buyers.size / 25, 20, `${buyers.size} wallets`),
    part("Rythme des achats", buys20 / 15, 15, `${buys20} achats en 20\u00a0s`),
    part("Prix sur 8\u00a0s", momentum / 0.15, 15, `${momentum >= 0 ? "+" : "−"}${pct(Math.abs(momentum))}`),
    part("Volume qui accélère", (speed - 1) / 1.5, 10, speed > 0 ? `×${speed.toFixed(1).replace(".", ",")} en 10\u00a0s` : "trop peu de volume"),
    // Idéal entre 6 et 30 % de la courbe : assez de monde, encore de la marge.
    part("Place sur la courbe", curve < 0.06 ? curve / 0.06 : 1 - (curve - 0.3) / 0.32, 15, `${pct(curve)} parcourus`),
  ];
  return { score: Math.round(parts.reduce((s, p) => s + p.points, 0)), parts, pressure, buys20, buyers: buyers.size, curvePct: curve * 100 };
}

const pct = (x: number): string => `${(x * 100).toFixed(Math.abs(x) < 0.1 ? 1 : 0).replace(".", ",")}\u00a0%`;
