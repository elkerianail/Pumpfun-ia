// File d'appels RPC : respecte la limite du fournisseur et ne cache jamais une erreur.
// `ok: true, value: null` veut dire « compte ou transaction absent ». Tout le reste a son motif.
import { redact, secretsOf } from "./redact";

export type RpcFailure =
  | "rate_limited" // HTTP 429 ou code JSON-RPC équivalent
  | "timeout"
  | "network"
  | "http" // autre statut HTTP
  | "bad_json"
  | "rpc_error"
  | "not_sent"; // bloqué avant l'envoi : plafond, file pleine, token abandonné, arrêt

export type RpcResult<T> =
  | { ok: true; value: T | null; slot?: number; attempts: number; ms: number }
  | { ok: false; kind: RpcFailure; detail: string; attempts: number; ms: number };

/** 0 : position ouverte, 1 : token suivi, 2 : contrôle. */
export type Priority = 0 | 1 | 2;

export interface CallOptions {
  priority?: Priority;
  /** Évite de payer un appel devenu inutile pendant l'attente. */
  cancelled?: () => boolean;
}

export interface RpcQueueOptions {
  /** URL complète, clé comprise. Elle n'apparaît dans aucun message. */
  url: string;
  /**
   * Appels par seconde, espacés régulièrement : 8 donne un départ toutes les 125 ms. Pas de rafale,
   * car deux rafales proches dépassent la limite de 10 par seconde du forfait gratuit Helius.
   */
  rps?: number;
  maxConcurrent?: number;
  timeoutMs?: number;
  maxAttempts?: number;
  maxQueued?: number;
  /** Rend un motif pour bloquer l'appel (plafond de crédits), ou null pour l'autoriser. */
  budget?: (priority: Priority) => string | null;
  /** Appelé à chaque réponse HTTP 200, avec le coût Helius de la méthode. */
  onCredits?: (credits: number) => void;
  fetchFn?: typeof fetch;
}

interface Job {
  method: string;
  params: unknown[];
  priority: Priority;
  cancelled: () => boolean;
  attempts: number;
  notBefore: number;
  startedAt: number;
  resolve: (r: RpcResult<unknown>) => void;
}

/** Coûts Helius : 1 crédit par appel standard, 10 pour getProgramAccounts. */
const CREDITS: Record<string, number> = { getProgramAccounts: 10 };

export class RpcQueue {
  readonly counts: Record<"ok" | "absent" | RpcFailure, number> = {
    ok: 0, absent: 0, rate_limited: 0, timeout: 0, network: 0, http: 0, bad_json: 0, rpc_error: 0, not_sent: 0,
  };
  /** Réponses 429 reçues, y compris celles rattrapées par un nouvel essai. */
  throttled = 0;
  private readonly secrets: string[];
  private readonly intervalMs: number;
  /** Écart actuel entre deux appels : s'allonge à chaque refus, revient doucement à la normale. */
  private gapMs: number;
  private readonly maxConcurrent: number;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly maxQueued: number;
  private readonly fetchFn: typeof fetch;
  private jobs: Job[] = [];
  private nextAt = 0;
  private inFlight = 0;
  private pausedUntil = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private id = 0;

  constructor(private readonly o: RpcQueueOptions) {
    this.secrets = secretsOf(o.url);
    this.intervalMs = 1000 / (o.rps ?? 8);
    this.gapMs = this.intervalMs;
    this.maxConcurrent = o.maxConcurrent ?? 10;
    this.timeoutMs = o.timeoutMs ?? 8000;
    this.maxAttempts = o.maxAttempts ?? 4;
    this.maxQueued = o.maxQueued ?? 2000;
    this.fetchFn = o.fetchFn ?? ((input, init) => fetch(input, init));
  }

  get queued(): number {
    return this.jobs.length;
  }

  call<T>(method: string, params: unknown[] = [], options: CallOptions = {}): Promise<RpcResult<T>> {
    return new Promise((resolve) => {
      const job: Job = {
        method,
        params,
        priority: options.priority ?? 1,
        cancelled: options.cancelled ?? (() => false),
        attempts: 0,
        notBefore: 0,
        startedAt: Date.now(),
        resolve: (r) => resolve(r as RpcResult<T>),
      };
      if (this.stopped) return this.fail(job, "not_sent", "file arrêtée");
      if (this.jobs.length >= this.maxQueued) return this.fail(job, "not_sent", "file pleine");
      this.jobs.push(job);
      this.drain();
    });
  }

  /** Relance la file après `stop`. */
  start(): void {
    this.stopped = false;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    for (const job of this.jobs.splice(0)) this.fail(job, "not_sent", "file arrêtée");
  }

  private drain(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (!this.stopped && this.inFlight < this.maxConcurrent && this.jobs.length > 0) {
      const now = Date.now();
      let wait = Math.max(this.pausedUntil, this.nextAt) - now;
      let best = -1;
      if (wait <= 0) {
        let soonest = Infinity;
        this.jobs.forEach((job, i) => {
          if (job.notBefore > now) soonest = Math.min(soonest, job.notBefore - now);
          else if (best < 0 || job.priority < this.jobs[best]!.priority) best = i;
        });
        if (best < 0) wait = soonest;
      }
      if (best < 0) {
        this.timer = setTimeout(() => this.drain(), Math.max(1, wait));
        return;
      }
      const job = this.jobs.splice(best, 1)[0]!;
      const blocked = job.cancelled() ? "token abandonné" : (this.o.budget?.(job.priority) ?? null);
      if (blocked !== null) {
        this.fail(job, "not_sent", blocked);
        continue;
      }
      this.nextAt = Math.max(now, this.nextAt) + this.gapMs;
      this.inFlight++;
      void this.send(job).finally(() => {
        this.inFlight--;
        this.drain();
      });
    }
  }

  private async send(job: Job): Promise<void> {
    job.attempts++;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(this.o.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method: job.method, params: job.params }),
        signal: abort.signal,
      });
      const text = await response.text();
      if (response.status === 429) {
        return this.throttle(job, "HTTP 429", Number(response.headers.get("retry-after")) * 1000);
      }
      if (response.status >= 500) return this.retry(job, "http", `HTTP ${response.status}`);
      if (!response.ok) return this.fail(job, "http", `HTTP ${response.status}`);
      this.gapMs = Math.max(this.intervalMs, this.gapMs * 0.985);
      this.o.onCredits?.(CREDITS[job.method] ?? 1);
      let body: { result?: unknown; error?: { code?: number; message?: string } };
      try {
        body = JSON.parse(text);
      } catch {
        return this.retry(job, "bad_json", `réponse illisible de ${text.length} caractères`);
      }
      if (body.error) {
        const { code, message } = body.error;
        const detail = `code ${code ?? "?"} ${message ?? ""}`.trim();
        if (code === 429 || code === -32429 || code === -32005) return this.throttle(job, detail);
        return this.fail(job, "rpc_error", detail);
      }
      // Forme { context, value } pour les comptes, valeur directe pour les transactions.
      const wrapped = isWrapped(body.result) ? body.result : null;
      const value = (wrapped ? wrapped.value : body.result) ?? null;
      this.counts[value === null ? "absent" : "ok"]++;
      job.resolve({
        ok: true,
        value,
        ...(wrapped ? { slot: wrapped.context.slot } : {}),
        attempts: job.attempts,
        ms: Date.now() - job.startedAt,
      });
    } catch (error) {
      if (abort.signal.aborted) return this.retry(job, "timeout", `rien en ${this.timeoutMs / 1000} s`);
      this.retry(job, "network", error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Un 429 concerne toute la file : on la met en pause, pas seulement cet appel. */
  private throttle(job: Job, detail: string, retryAfterMs = 0): void {
    this.throttled++;
    this.gapMs = Math.min(this.intervalMs * 4, this.gapMs * 1.3);
    const wait = Math.min(15_000, Math.max(retryAfterMs || 0, 500 * 2 ** (job.attempts - 1)));
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + wait);
    this.retry(job, "rate_limited", detail);
  }

  private retry(job: Job, kind: RpcFailure, detail: string): void {
    if (job.attempts >= this.maxAttempts || this.stopped) return this.fail(job, kind, detail);
    job.notBefore = Date.now() + 250 * 2 ** (job.attempts - 1) * (0.8 + Math.random() * 0.4);
    this.jobs.push(job);
  }

  private fail(job: Job, kind: RpcFailure, detail: string): void {
    this.counts[kind]++;
    job.resolve({
      ok: false,
      kind,
      detail: redact(detail, this.secrets).slice(0, 160),
      attempts: job.attempts,
      ms: Date.now() - job.startedAt,
    });
  }
}

const LABELS: Record<RpcFailure, string> = {
  rate_limited: "trop de requêtes",
  timeout: "délai dépassé",
  network: "réseau",
  http: "erreur HTTP",
  bad_json: "réponse illisible",
  rpc_error: "erreur RPC",
  not_sent: "appel non envoyé",
};

/** Texte court pour l'app et le rapport. */
export function describe(r: RpcResult<unknown>): string {
  if (r.ok) return r.value === null ? "absent" : "lu";
  return `${LABELS[r.kind]} (${r.detail})`;
}

function isWrapped(v: unknown): v is { context: { slot: number }; value: unknown } {
  return typeof v === "object" && v !== null && "context" in v && "value" in v;
}
