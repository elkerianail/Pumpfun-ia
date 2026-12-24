// Compteurs du rapport : temps de marche réel, crédits et taux de BLIND.
// Chaque `state` est un objet simple, à enregistrer tel quel en base et à repasser au démarrage.
import type { Priority } from "./rpcQueue";
import type { Verdict } from "./screen";

export interface UptimeState {
  startedAt: number | null;
  lastTick: number | null;
  activeMs: number;
  gaps: { from: number; to: number }[];
}

/** Additionne tous les segments de marche, pas seulement le dernier. */
export class UptimeMeter {
  constructor(
    readonly state: UptimeState = { startedAt: null, lastTick: null, activeMs: 0, gaps: [] },
    private readonly maxGapMs = 5000,
  ) {}

  /** À appeler à chaque tour de boucle. */
  tick(now = Date.now()): void {
    const s = this.state;
    s.startedAt ??= now;
    if (s.lastTick !== null && now > s.lastTick) {
      const elapsed = now - s.lastTick;
      if (elapsed <= this.maxGapMs) s.activeMs += elapsed;
      else s.gaps.push({ from: s.lastTick, to: now });
      if (s.gaps.length > 500) s.gaps.shift();
    }
    s.lastTick = now;
  }

  elapsedMs(now = Date.now()): number {
    return this.state.startedAt === null ? 0 : now - this.state.startedAt;
  }

  /** Part du temps où le moteur tournait, de 0 à 1. */
  ratio(now = Date.now()): number {
    const elapsed = this.elapsedMs(now);
    return elapsed <= 0 ? 0 : Math.min(1, this.state.activeMs / elapsed);
  }
}

export interface CreditState {
  total: number;
  /** Crédits par minute, sur l'heure passée : [minute, crédits]. */
  minutes: [number, number][];
  /** Dépense du jour, heure locale. Absente des mesures d'avant la version 1.4. */
  today?: { date: string; used: number };
}

export interface CreditCaps {
  perHour: number;
  total: number;
  perDay?: number;
}

/** WebSocket Helius : 2 crédits par tranche de 0,1 Mo reçu. */
const CREDITS_PER_BYTE = 2 / 100_000;

export class CreditMeter {
  constructor(
    readonly caps: CreditCaps,
    readonly state: CreditState = { total: 0, minutes: [] },
  ) {}

  add(credits: number, now = Date.now()): void {
    const minute = Math.floor(now / 60_000);
    const last = this.state.minutes[this.state.minutes.length - 1];
    if (last && last[0] === minute) last[1] += credits;
    else this.state.minutes.push([minute, credits]);
    while (this.state.minutes[0]![0] <= minute - 60) this.state.minutes.shift();
    this.state.total += credits;
    const date = new Date(now).toDateString();
    if (this.state.today?.date !== date) this.state.today = { date, used: 0 };
    this.state.today.used += credits;
  }

  usedToday(now = Date.now()): number {
    const { today } = this.state;
    return today?.date === new Date(now).toDateString() ? today.used : 0;
  }

  addBytes(bytes: number, now = Date.now()): void {
    this.add(bytes * CREDITS_PER_BYTE, now);
  }

  lastHour(now = Date.now()): number {
    const from = Math.floor(now / 60_000) - 60;
    return this.state.minutes.reduce((sum, [minute, credits]) => (minute > from ? sum + credits : sum), 0);
  }

  /** Rythme réel, rapporté au temps où le moteur tournait. */
  perActiveHour(activeMs: number): number {
    return activeMs > 0 ? this.state.total / (activeMs / 3_600_000) : 0;
  }

  /** Une position ouverte reste toujours suivie. Les contrôles s'arrêtent les premiers. */
  budget(priority: Priority, now = Date.now()): string | null {
    if (priority === 0) return null;
    if (this.state.total >= this.caps.total) return "plafond total de crédits atteint";
    const share = priority === 2 ? 0.8 : 1;
    if (this.caps.perDay && this.usedToday(now) >= this.caps.perDay) return "budget de crédits du jour atteint";
    return this.lastHour(now) >= this.caps.perHour * share ? "plafond horaire de crédits atteint" : null;
  }
}

export interface OutcomeState {
  excluded: Record<string, number>;
  killedAtCreation: Record<string, number>;
  killedOnFlow: Record<string, number>;
  blind: Record<string, number>;
  passed: number;
  ignored: number;
  quiet: number;
  /** Tokens refusés d'office, mais suivis quand même pour que le labo puisse juger les filtres. */
  studied: number;
}

/** Un seul verdict final par token. */
export class OutcomeCounter {
  readonly state: OutcomeState;

  /** Une mesure enregistrée par une ancienne version n'a pas tous les compteurs. */
  constructor(saved?: Partial<OutcomeState>) {
    this.state = { excluded: {}, killedAtCreation: {}, killedOnFlow: {}, blind: {}, passed: 0, ignored: 0, quiet: 0, studied: 0, ...saved };
  }

  add(v: Verdict): void {
    if (v.kind === "excluded") bump(this.state.excluded, v.reason);
    else if (v.kind === "blind") bump(this.state.blind, family(v.reason));
    else if (v.kind === "pass") this.state.passed++;
    else if (v.kind === "ignored" || v.kind === "quiet") this.state[v.kind]++;
    else if (v.kind === "kill") {
      bump(v.stage === "creation" ? this.state.killedAtCreation : this.state.killedOnFlow, v.rule);
    }
  }

  /** Tokens suivis pour de bon, qui ont coûté des crédits. */
  get followed(): number {
    return this.needed + this.state.quiet;
  }

  /** Tokens dont il fallait lire les données : ni exclus, ni éliminés dès la création, ni sans activité. */
  get needed(): number {
    return total(this.state.blind) + total(this.state.killedOnFlow) + this.state.passed;
  }

  /** Tokens refusés dès leur création. */
  get killedEarly(): number {
    return total(this.state.killedAtCreation);
  }

  /** De 0 à 1, ou null s'il n'y a encore aucun token à juger. */
  get blindRate(): number | null {
    return this.needed === 0 ? null : total(this.state.blind) / this.needed;
  }
}

/** Remet des compteurs à zéro, puis y verse ceux d'une mesure enregistrée, même incomplète ou plus ancienne. */
export function refill(live: object, saved?: object): void {
  const now = live as Record<string, unknown>;
  const old = (saved ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(now)) {
    const [a, b] = [now[key], old[key]];
    if (a instanceof Map) {
      a.clear();
      if (b instanceof Map) b.forEach((value, k) => a.set(k, value));
    } else if (Array.isArray(a)) a.forEach((_, i) => (a[i] = Array.isArray(b) ? Number(b[i] ?? 0) : 0));
    else if (typeof a === "number") now[key] = typeof b === "number" ? b : 0;
    else if (a && typeof a === "object") refill(a, b as object | undefined);
  }
}

/** Regroupe les échecs qui ne diffèrent que par une quantité. Les codes d'erreur sont conservés. */
function family(reason: string): string {
  return reason.replace(/(HTTP |code )?-?\d+(?:[.,]\d+)?/g, (text, code?: string) => (code ? text : "N"));
}

function bump(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1;
}

function total(record: Record<string, number>): number {
  return Object.values(record).reduce((sum, n) => sum + n, 0);
}
