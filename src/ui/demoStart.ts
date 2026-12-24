// État de départ de la démonstration : vingt heures inventées, passées dans le vrai code du labo.
import type { Candidate, SavedRun } from "../core/engine";
import { demoRecordings, seeded } from "../core/demoHistory";
import { replay, type Recording } from "../core/lab";
import { reservesAt } from "../core/math";
import type { Rules } from "../core/rules";
import { signalAt } from "../core/signal";
import { localDay } from "../core/trader";

const HOUR = 3_600_000;
/** Le passé inventé est toujours calculé à la même date, puis décalé : la démonstration ne change pas. */
const REFERENCE = Date.UTC(2026, 11, 23, 14, 0);

export function demoStart(rules: Rules, now: number): { saved: SavedRun; recordings: Recording[]; past: Candidate[] } {
  const rnd = seeded(55);
  const recordings = demoRecordings(420, rnd, REFERENCE - 20 * HOUR, REFERENCE - 7 * 60_000);
  const { state } = replay(recordings, rules, 1);
  const shift = now - REFERENCE;
  for (const r of recordings) r.createdAt += shift;
  for (const t of state.trades) {
    t.openedAt += shift;
    t.closedAt += shift;
    for (const m of t.marks) m.at += shift;
  }
  for (const m of state.misses) m.at += shift;
  const trades = new Map(state.trades.map((t) => [t.mint, t]));
  const minute = Math.floor(now / 60_000);
  const saved: SavedRun = {
    startedAt: now - 20 * HOUR,
    rules,
    trader: { ...state, day: localDay(now), dayStart: state.cash, halted: false },
    measure: {
      uptime: { startedAt: now - 20 * HOUR, lastTick: now, activeMs: 19.52 * HOUR, gaps: [{ from: now - 9 * HOUR, to: now - 8.71 * HOUR }, { from: now - 3 * HOUR, to: now - 2.81 * HOUR }] },
      outcomes: {
        excluded: { Mayhem: 1874, "pas coté en SOL": 31 }, killedAtCreation: { dev: 118, "achats groupés": 73 }, killedOnFlow: { "top 10": 19, dev: 4 },
        blind: { "N transaction(s) non lue(s) sur N : lecture trop lente": 11 }, ignored: 1260, quiet: 655, studied: 0, passed: recordings.length,
      },
      credits: { total: 24_260, minutes: Array.from({ length: 60 }, (_, i) => [minute - 59 + i, 14 + rnd() * 13] as [number, number]) },
      checks: { ok: 1386, mismatch: 0, examples: [] },
    },
  };
  const past = recordings.slice(-34).reverse().flatMap((r): Candidate[] => {
    const t = trades.get(r.mint) ?? null;
    const early = r.ticks.filter((k) => k.t <= 50_000);
    const best = Math.max(0, ...early.map((k, i) => (i % 3 ? 0 : signalAt(early, k.t).score)));
    const last = r.ticks[r.ticks.length - 1];
    const base = {
      signature: r.mint, mint: r.mint, curve: "", symbol: r.symbol, name: r.name, bornAt: r.createdAt, stage: "fini" as const,
      signal: signalAt(early, 50_000), best, ticks: r.ticks, reserves: last ? { vSol: last.vSol, vTokens: last.vTokens } : reservesAt(0),
      snapshot: null, trade: t, doneAt: r.createdAt + 50_000, recording: false,
    };
    const list: Candidate[] = [{
      ...base, outcome: t ? "acheté" : "sans signal",
      reason: t ? `${t.pnlPct >= 0 ? "+" : "−"}${Math.abs(t.pnlPct).toFixed(1).replace(".", ",")}\u00a0%, ${t.reason}` : `meilleur score ${best} sur 100, il en faut ${rules.entry.minScore}`,
    }];
    if (rnd() < 0.3) {
      list.push({
        ...base, signature: `${r.mint}x`, mint: `${r.mint}x`, symbol: "MAYH", name: "Token Mayhem", bornAt: r.createdAt - 20_000, ticks: [], signal: null, best: 0,
        trade: null, outcome: "exclu", reason: "Mayhem", reserves: null,
      });
    }
    return list;
  });
  return { saved, recordings, past };
}
