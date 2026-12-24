// Assemble tous les modules. Une seule instance par processus, donc une seule connexion par
// fournisseur et une seule file d'appels, même si Next.js charge ce module plusieurs fois.
import { CreationFeed } from "./creations";
import { measureReport, runDiagnostic, type DiagnosticOptions } from "./diagnostic";
import { TradeFeed, type Creation, type FeedOptions } from "./feed";
import { CreditMeter, OutcomeCounter, refill, UptimeMeter, type CreditCaps, type CreditState, type OutcomeState, type UptimeState } from "./measure";
import { RpcQueue } from "./rpcQueue";
import { screenCreation, screenLogs, type Verdict } from "./screen";
import { ReliableSocket, type SocketLike, type SocketStatus } from "./socket";
import { SolanaStream } from "./stream";

export interface DeskOptions {
  rpcUrl: string;
  /** Facultatif : seconde source d'annonces, par exemple wss://pumpportal.fun/api/data. */
  pumpPortalUrl?: string;
  version?: string;
  caps?: CreditCaps;
  onTrade?: FeedOptions["onTrade"];
  onCurve?: FeedOptions["onCurve"];
  /** Seulement si Node est plus ancien que 22 : (url) => new WS(url), avec le paquet `ws`. */
  connect?: (url: string) => SocketLike;
  fetchFn?: typeof fetch;
  rps?: number;
  creationCheckMs?: number;
}

/** Objet simple, à enregistrer en base chaque minute et à repasser après un redémarrage. */
export interface SavedMeasure {
  uptime: UptimeState;
  outcomes: OutcomeState;
  credits: CreditState;
  checks: { ok: number; mismatch: number; examples: string[] };
  /** Le reste du rapport. Absent des mesures d'avant la version 1.4. */
  counters?: object;
}

export class Desk {
  readonly rpc: RpcQueue;
  readonly stream: SolanaStream;
  readonly feed: TradeFeed;
  readonly creations: CreationFeed;
  credits: CreditMeter;
  /** À faire avancer par la boucle de l'app : desk.uptime.tick() à chaque tour, pendant une mesure. */
  uptime = new UptimeMeter();
  outcomes = new OutcomeCounter();
  readonly version: string;
  /** À masquer partout. Ne jamais afficher. */
  readonly urls: string[];
  private readonly portal: ReliableSocket | null;
  private readonly listeners = new Set<(signature: string) => void>();
  /** Logs des créations récentes, le temps que l'app les examine. */
  private readonly births = new Map<string, { slot: number; logs: readonly string[] }>();
  private started = false;

  constructor(o: DeskOptions) {
    this.version = o.version ?? "";
    this.urls = [o.rpcUrl, ...(o.pumpPortalUrl ? [o.pumpPortalUrl] : [])];
    this.credits = new CreditMeter(o.caps ?? { perHour: 8000, total: 900_000 });
    const connect = o.connect ? { connect: o.connect } : {};
    this.rpc = new RpcQueue({
      url: o.rpcUrl,
      budget: (priority) => this.credits.budget(priority),
      onCredits: (credits) => this.credits.add(credits),
      ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}),
      ...(o.rps ? { rps: o.rps } : {}),
    });
    this.stream = new SolanaStream({ rpcUrl: o.rpcUrl, onBytes: (n) => this.credits.addBytes(n), ...connect });
    this.feed = new TradeFeed({
      rpc: this.rpc,
      stream: this.stream,
      ...(o.onTrade ? { onTrade: o.onTrade } : {}),
      ...(o.onCurve ? { onCurve: o.onCurve } : {}),
    });
    this.creations = new CreationFeed({
      rpc: this.rpc,
      stream: this.stream,
      ...(o.creationCheckMs ? { checkEveryMs: o.creationCheckMs } : {}),
      // Retrouvé plus tard, un token a déjà vécu sans nous : tous ses trades seraient à payer, et l'achat serait trop tard.
      maxAgeMs: 10_000,
      onNew: (signature, live) => {
        if (live) this.births.set(signature, live);
        if (this.births.size > 200) this.births.delete(this.births.keys().next().value!);
        for (const listener of this.listeners) {
          try {
            listener(signature);
          } catch (error) {
            this.feed.callbackErrors.count++;
            this.feed.callbackErrors.last = error instanceof Error ? error.message : String(error);
          }
        }
      },
    });
    this.portal = !o.pumpPortalUrl ? null : new ReliableSocket({
      name: "pumpportal",
      url: o.pumpPortalUrl,
      silenceMs: 120_000,
      // PumpPortal bloque les clients qui rouvrent sans cesse des connexions.
      firstWaitMs: 5000,
      ...connect,
      onOpen: () => this.portal?.send({ method: "subscribeNewToken" }),
      onMessage: (message) => {
        const m = message as { signature?: string; txType?: string; pool?: string };
        // PumpPortal annonce aussi des tokens d'autres plateformes.
        if (m.txType !== "create" || !m.signature || (m.pool ?? "pump") !== "pump") return;
        this.creations.announce(m.signature);
      },
    });
  }

  get running(): boolean {
    return this.started;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.rpc.start();
    this.creations.start();
    this.stream.socket.start();
    this.portal?.start();
  }

  stop(): void {
    this.started = false;
    this.creations.stop();
    this.stream.socket.stop();
    this.portal?.stop();
    this.rpc.stop();
  }

  /** Nouvelle mesure : tous les compteurs à zéro. Avec `saved`, reprend une mesure interrompue. */
  startMeasure(saved?: SavedMeasure): void {
    this.uptime = new UptimeMeter(saved?.uptime);
    this.outcomes = new OutcomeCounter(saved?.outcomes);
    // L'historique de l'heure passée est conservé : le plafond horaire ne se contourne pas.
    this.credits = new CreditMeter(
      this.credits.caps,
      saved?.credits ?? { total: 0, minutes: this.credits.state.minutes },
    );
    Object.assign(this.feed.checks, saved?.checks ?? { ok: 0, mismatch: 0, examples: [] });
    refill(this.counters(), saved?.counters);
  }

  /** L'app est souvent rouverte juste avant de copier le rapport : ces compteurs doivent survivre. */
  private counters(): object {
    const { facts, sources, logs } = this.feed;
    return { facts, sources, logs, traffic: this.stream.traffic };
  }

  saveMeasure(): SavedMeasure {
    return structuredClone({
      uptime: this.uptime.state,
      outcomes: this.outcomes.state,
      credits: this.credits.state,
      checks: { ...this.feed.checks },
      counters: this.counters(),
    });
  }

  /** Prévient à chaque nouveau token, une seule fois. Rend la fonction de désabonnement. */
  onNew(listener: (signature: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  sockets(): SocketStatus[] {
    return [this.stream.socket.status(), ...(this.portal ? [this.portal.status()] : [])];
  }

  /** Tri gratuit, d'après les logs de l'annonce. null : ils manquent ou sont coupés. */
  sort(signature: string): { creation: Creation; verdict: Verdict } | null {
    const birth = this.births.get(signature);
    return birth ? screenLogs(signature, birth.slot, birth.logs) : null;
  }

  /** Lecture complète de la création, pour un crédit. */
  async examine(signature: string): Promise<{ creation: Creation; verdict: Verdict }> {
    const creation = await this.feed.readCreation(signature);
    return { creation, verdict: screenCreation(creation) };
  }

  /** Texte du bouton « Diagnostic ». Dure 2 minutes. */
  diagnostic(o?: DiagnosticOptions): Promise<string> {
    return runDiagnostic(this, o);
  }

  /** Lignes à ajouter au rapport de mesure. */
  report(): string {
    return measureReport(this);
  }
}

const slot = globalThis as unknown as { __pumpDesk?: Desk };

/** Rend toujours la même instance. Les options ne servent qu'au premier appel. */
export function getDesk(create: () => DeskOptions): Desk {
  slot.__pumpDesk ??= new Desk(create());
  return slot.__pumpDesk;
}
