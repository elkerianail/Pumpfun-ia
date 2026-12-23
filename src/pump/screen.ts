// Filtres de sécurité : mêmes seuils que l'app, mais chaque refus dit exactement pourquoi.
// Ces règles ne changent pas ici. Toute nouvelle règle attend l'étape 3 de la feuille de route.
import { eventsFromLogs, isSolQuoted } from "./events";
import type { Creation, Verification } from "./feed";

/** Part maximale de l'offre totale, en %. */
export const LIMITS = { dev: 5, top10: 30, bundle: 15 };

export type Rule = "émission" | "gel" | "dev" | "achats groupés" | "top 10";

export type Verdict =
  /** Hors simulation : ce n'est pas un échec de lecture. */
  | { kind: "excluded"; reason: string }
  | { kind: "kill"; stage: "creation" | "flow"; rule: Rule; reason: string }
  /** Une donnée nécessaire manque : jamais d'achat. */
  | { kind: "blind"; reason: string }
  | { kind: "follow" }
  | { kind: "pass" }
  /** Laissé de côté au hasard, pour tenir le budget de crédits. */
  | { kind: "ignored" }
  /** Trop peu d'activité pour qu'un réglage l'achète : rien à vérifier. */
  | { kind: "quiet" };

/** Premier tri, avec la seule transaction de création. */
export function screenCreation(c: Creation, limits = LIMITS): Verdict {
  if (!c.ok) return c.foreign ? { kind: "excluded", reason: c.reason } : { kind: "blind", reason: `création non lue : ${c.reason}` };
  const { create, analysis } = c;
  if (create.isMayhemMode === undefined) return { kind: "blind", reason: "mode Mayhem inconnu" };
  if (create.isMayhemMode) return { kind: "excluded", reason: "Mayhem" };
  if (!isSolQuoted(create)) return { kind: "excluded", reason: "pas coté en SOL" };
  const supply = Number(create.tokenTotalSupply);
  let dev = 0;
  let bundle = 0;
  for (const t of analysis.trades) {
    if (t.mint !== create.mint) continue;
    const share = ((t.isBuy ? 1 : -1) * Number(t.tokenAmount) * 100) / supply;
    if (t.user === create.user || t.user === create.creator) dev += share;
    else if (t.isBuy) bundle += share;
  }
  if (dev > limits.dev) return kill("creation", "dev", pct(dev));
  if (bundle > limits.bundle) return kill("creation", "achats groupés", pct(bundle));
  if (analysis.mintAuthorityRevoked === false) return kill("creation", "émission", "possible");
  if (analysis.freezeAuthorityAbsent === false) return kill("creation", "gel", "possible");
  if (analysis.mintAuthorityRevoked === null || analysis.freezeAuthorityAbsent === null) {
    return { kind: "blind", reason: "autorités du token non déterminées" };
  }
  return { kind: "follow" };
}

/**
 * Tri gratuit, avec les seuls logs de la création : la plupart des tokens s'arrêtent ici. Avec « follow »,
 * les autorités du token restent à contrôler dans la transaction complète, avant tout achat.
 * null : logs coupés, il faut lire la transaction complète.
 */
export function screenLogs(signature: string, slot: number, logs: readonly string[]): { creation: Creation; verdict: Verdict } | null {
  const events = eventsFromLogs(signature, slot, logs);
  const create = events.creates[0];
  if (!create) return null;
  const analysis = { ...events, create, mintAuthorityRevoked: null, freezeAuthorityAbsent: null };
  const creation: Creation = { ok: true, signature, create, analysis, ms: 0 };
  const verdict = screenCreation(creation);
  // Logs coupés : l'exclusion reste certaine, mais pas le calcul des achats.
  if (verdict.kind === "excluded") return { creation, verdict };
  if (events.truncated || events.undecoded > 0 || create.isMayhemMode === undefined) return null;
  return { creation, verdict: verdict.kind === "kill" ? verdict : { kind: "follow" } };
}

/** Second tri, sur les trades vérifiés. */
export function screenFlow(v: Verification, limits = LIMITS): Verdict {
  if (!v.complete) return { kind: "blind", reason: v.reason };
  const { devPct, top10Pct, bundlePct } = v.snapshot;
  if (devPct > limits.dev) return kill("flow", "dev", pct(devPct));
  if (bundlePct > limits.bundle) return kill("flow", "achats groupés", pct(bundlePct));
  if (top10Pct > limits.top10) return kill("flow", "top 10", pct(top10Pct));
  return { kind: "pass" };
}

function kill(stage: "creation" | "flow", rule: Rule, detail: string): Verdict {
  return { kind: "kill", stage, rule, reason: `${rule} : ${detail}` };
}

function pct(value: number): string {
  return `${value.toFixed(1).replace(".", ",")} %`;
}
