// Passé inventé de la démonstration : il remplit le journal et le labo dès l'ouverture.
import { crowdActs, demoName, drawMood } from "./demo";
import type { Recording } from "./lab";
import { FOR_SALE, solFor, START, tokensFor, type Reserves } from "./math";
import type { Tick } from "./signal";

/** Tokens inventés, créés entre `from` et `until`, du plus ancien au plus récent. */
export function demoRecordings(count: number, rnd: () => number, from: number, until: number): Recording[] {
  const list: Recording[] = [];
  for (let i = 0; i < count; i++) {
    const { name, symbol } = demoName(Math.floor(rnd() * 240));
    list.push({ mint: `demo${i}`, name, symbol, createdAt: from + ((i + rnd() * 0.8) / count) * (until - from), ticks: demoTicks(rnd), allowed: true });
  }
  return list;
}

function demoTicks(rnd: () => number): Tick[] {
  const mood = drawMood(rnd);
  const r: Reserves = { ...START };
  const held = new Map<string, number>();
  const ids = new Map<string, number>([["dev", 0]]);
  const ticks: Tick[] = [];
  const act = (t: number, who: string, order: { sol: number } | { part: number }) => {
    const before = held.get(who) ?? 0;
    let sol: number;
    if ("sol" in order) {
      sol = order.sol;
      const tokens = tokensFor(r, sol);
      if (r.vTokens - tokens < START.vTokens - FOR_SALE) return;
      held.set(who, before + tokens);
      r.vTokens -= tokens;
      r.vSol += sol;
    } else {
      const tokens = before * order.part;
      if (tokens <= 0) return;
      sol = solFor(r, tokens);
      held.set(who, before - tokens);
      r.vTokens += tokens;
      r.vSol -= sol;
    }
    if (!ids.has(who)) ids.set(who, ids.size);
    ticks.push({ t, vSol: r.vSol, vTokens: r.vTokens, side: "sol" in order ? 1 : -1, sol, who: ids.get(who)! });
  };
  act(0, "dev", { sol: 0.05 + rnd() * 1.1 });
  const holders = () => [...held.entries()].filter((h) => h[1] > 0).sort((a, b) => b[1] - a[1]).map((h) => h[0]);
  for (let step = 1; step < 3600; step++) {
    for (const o of crowdActs(mood, step / 10, rnd, holders, () => `w${Math.floor(rnd() * 400)}`)) act(step * 100, o.who, o);
  }
  return ticks;
}

export function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
