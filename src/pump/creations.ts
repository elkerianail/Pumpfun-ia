// Annonces de nouveaux tokens. Deux sources, une seule suffit :
// - Solana : toute création cite l'autorité de mint de pump.fun, donc un abonnement voit tout ;
// - PumpPortal, en secours : ses annonces attendent un peu. Elles arrivent avant la confirmation,
//   et lire trop tôt coûterait un crédit pour rien.
import { PUMP_MINT_AUTHORITY } from "./events";
import type { RpcQueue } from "./rpcQueue";
import type { SolanaStream } from "./stream";

export type CreationSource = "solana" | "pumpportal" | "rattrapage";

export interface CreationFeedOptions {
  rpc: RpcQueue;
  stream: SolanaStream;
  /** Appelé une seule fois par token, quelle que soit la source la plus rapide. */
  onNew: (signature: string, live?: { slot: number; logs: readonly string[] }) => void;
  /** Un token annoncé trop tard n'intéresse plus la stratégie. */
  maxAgeMs?: number;
  backupDelayMs?: number;
  /** Contrôle de la liste officielle : 1 crédit à chaque fois. */
  checkEveryMs?: number;
}

export class CreationFeed {
  /** Premières annonces par source. */
  readonly first: Record<CreationSource, number> = { solana: 0, pumpportal: 0, rattrapage: 0 };
  /** Créations retrouvées trop tard : comptées, jamais cachées. */
  tooLate = 0;
  private readonly seen = new Map<string, true>();
  /** Création la plus récente du dernier contrôle : tout ce qui précède est connu. */
  private checkpoint: string | null = null;
  private startedAt = 0;
  private checking = false;
  private stopped = true;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly o: CreationFeedOptions) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.startedAt = Date.now();
    this.o.stream.watch(PUMP_MINT_AUTHORITY, {
      onActive: () => void this.check(),
      onSignature: (signature, slot, failed, logs) => {
        if (!failed) this.accept(signature, "solana", { slot, logs });
      },
      // Le temps gagné permet de s'abonner au token avant la confirmation de son premier bloc :
      // les achats groupés du lancement arrivent alors par l'abonnement, gratuitement.
      early: true,
    });
    this.timer = setInterval(() => void this.check(), this.o.checkEveryMs ?? 60_000);
  }

  stop(): void {
    this.stopped = true;
    this.checkpoint = null; // une pause voulue ne compte pas comme des créations manquées
    if (this.timer) clearInterval(this.timer);
    this.o.stream.unwatch(PUMP_MINT_AUTHORITY);
  }

  /** Annonce venue de PumpPortal. */
  announce(signature: string): void {
    setTimeout(() => this.accept(signature, "pumpportal"), this.o.backupDelayMs ?? 1500);
  }

  private accept(signature: string, source: CreationSource, live?: { slot: number; logs: readonly string[] }): void {
    if (this.stopped || this.seen.has(signature)) return;
    this.remember(signature);
    this.first[source]++;
    this.o.onNew(signature, live);
  }

  private remember(signature: string): void {
    this.seen.set(signature, true);
    if (this.seen.size > 5000) this.seen.delete(this.seen.keys().next().value!);
  }

  /** Après une coupure, puis régulièrement : retrouve les annonces perdues. */
  private async check(): Promise<void> {
    if (this.checking || this.stopped) return;
    this.checking = true;
    const until = this.checkpoint;
    const r = await this.o.rpc.call<{ signature: string; err: unknown; blockTime?: number | null }[]>(
      "getSignaturesForAddress",
      [PUMP_MINT_AUTHORITY, { limit: 1000, commitment: "confirmed", ...(until ? { until } : {}) }],
      { priority: 2 },
    );
    this.checking = false;
    // En cas d'échec, le prochain contrôle repart du même point : rien n'est perdu.
    if (this.stopped || !r.ok || !r.value?.[0]) return;
    this.checkpoint = r.value[0].signature;
    const oldest = Date.now() - (this.o.maxAgeMs ?? 90_000);
    for (const info of r.value) {
      const createdAt = (info.blockTime ?? 0) * 1000;
      if (info.err != null || this.seen.has(info.signature)) continue;
      if (!until && createdAt < this.startedAt) continue; // avant notre démarrage
      if (createdAt >= oldest) this.accept(info.signature, "rattrapage");
      else {
        this.remember(info.signature);
        this.tooLate++;
      }
    }
  }
}
