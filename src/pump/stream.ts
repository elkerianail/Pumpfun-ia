// Abonnements Solana sur UNE seule connexion : signatures d'une adresse, compte de la courbe.
// `slotSubscribe` sert de battement de cœur : un message toutes les 0,4 s environ, presque gratuit.
import { base64Decode } from "./base58";
import { ReliableSocket, type SocketLike } from "./socket";

export interface WatchHandlers {
  /** L'abonnement vient de devenir actif, au départ ou après une coupure : rattraper le manque. */
  onActive?: (slot: number) => void;
  /** Fourni : on s'abonne aux transactions de l'adresse. */
  onSignature?: (signature: string, slot: number, failed: boolean, logs: readonly string[]) => void;
  /** Fourni : on s'abonne aussi au compte lui-même. */
  onAccount?: (data: Uint8Array, slot: number) => void;
  /** Le suivi du compte vient de commencer, ou de reprendre après une coupure. */
  onAccountActive?: () => void;
  /**
   * Annonces dès le traitement du bloc, sans attendre sa confirmation, donc un ou deux blocs plus tôt.
   * Une annonce sur mille environ peut être annulée ensuite.
   */
  early?: boolean;
}

/** Messages et octets reçus par usage. Helius facture les octets. */
export interface Traffic {
  messages: number;
  bytes: number;
}

type Kind = "slot" | "logs" | "account";
interface Route {
  kind: Kind;
  address: string;
}
interface Message {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
  params?: { subscription?: number; result?: { slot?: number; context?: { slot: number }; value?: unknown } };
}

export interface SolanaStreamOptions {
  rpcUrl: string;
  name?: string;
  connect?: (url: string) => SocketLike;
  onBytes?: (bytes: number) => void;
  silenceMs?: number;
  firstWaitMs?: number;
}

export class SolanaStream {
  readonly socket: ReliableSocket;
  /** Dernier slot vu par le fournisseur. */
  slot = 0;
  /** Abonnements refusés par le fournisseur. */
  readonly refused: string[] = [];
  private id = 0;
  readonly traffic: Record<"battement" | "créations" | "trades" | "prix", Traffic> = {
    battement: { messages: 0, bytes: 0 }, créations: { messages: 0, bytes: 0 }, trades: { messages: 0, bytes: 0 }, prix: { messages: 0, bytes: 0 },
  };
  private readonly watches = new Map<string, WatchHandlers>();
  /** Comptes suivis sur la connexion actuelle : leur dernier état reçu est à jour. */
  private readonly tracked = new Set<string>();
  private readonly pending = new Map<number, Route>();
  private readonly routes = new Map<number, Route>();

  constructor(o: SolanaStreamOptions) {
    this.socket = new ReliableSocket({
      name: o.name ?? (/helius/i.test(o.rpcUrl) ? "helius" : "solana"),
      url: websocketUrl(o.rpcUrl),
      ...(o.connect ? { connect: o.connect } : {}),
      ...(o.onBytes ? { onBytes: o.onBytes } : {}),
      silenceMs: o.silenceMs ?? 20_000,
      firstWaitMs: o.firstWaitMs ?? 1000,
      // Même message que la bibliothèque officielle web3.js pour éviter la coupure d'inactivité.
      keepAlive: { everyMs: 30_000, message: { jsonrpc: "2.0", method: "ping" } },
      onOpen: () => {
        this.pending.clear();
        this.routes.clear();
        this.tracked.clear();
        this.subscribe({ kind: "slot", address: "" });
        for (const [address, handlers] of this.watches) this.subscribeAll(address, handlers);
      },
      onMessage: (message, bytes) => this.receive(message as Message, bytes),
    });
  }

  /** Faux : ne plus se fier au prix en direct, lire la courbe avec feed.refreshCurve(). */
  get healthy(): boolean {
    const { open, lastMessageAt } = this.socket.status();
    return open && Date.now() - (lastMessageAt ?? 0) < 5000;
  }

  /** Vrai : aucun changement de ce compte ne peut passer inaperçu en ce moment. */
  tracks(address: string): boolean {
    return this.healthy && this.tracked.has(address);
  }

  watch(address: string, handlers: WatchHandlers): void {
    const known = this.watches.has(address);
    this.watches.set(address, handlers);
    if (!known) this.subscribeAll(address, handlers);
  }

  unwatch(address: string): void {
    if (!this.watches.delete(address)) return;
    this.tracked.delete(address);
    for (const [subscription, route] of this.routes) {
      if (route.address === address) this.unsubscribe(route.kind, subscription);
    }
  }

  /** Ne garde que le prix : les transactions de l'adresse n'arrivent plus, et ne coûtent plus rien. */
  hush(address: string): void {
    const handlers = this.watches.get(address);
    if (!handlers?.onSignature) return;
    const { onSignature: _, onActive: __, ...rest } = handlers;
    this.watches.set(address, rest);
    for (const [subscription, route] of this.routes) {
      if (route.address === address && route.kind === "logs") this.unsubscribe("logs", subscription);
    }
  }

  get watched(): number {
    return this.watches.size;
  }

  private subscribeAll(address: string, handlers: WatchHandlers): void {
    if (handlers.onSignature) this.subscribe({ kind: "logs", address }, handlers.early);
    if (handlers.onAccount) this.subscribe({ kind: "account", address });
  }

  private subscribe(route: Route, early = false): void {
    const id = ++this.id;
    const commitment = early ? "processed" : "confirmed";
    const params =
      route.kind === "slot" ? undefined
      : route.kind === "logs" ? [{ mentions: [route.address] }, { commitment }]
      : [route.address, { encoding: "base64", commitment }];
    const sent = this.socket.send({ jsonrpc: "2.0", id, method: `${route.kind}Subscribe`, params });
    if (sent) this.pending.set(id, route); // sinon : refait à l'ouverture
  }

  private unsubscribe(kind: Kind, subscription: number): void {
    this.routes.delete(subscription);
    this.socket.send({ jsonrpc: "2.0", id: ++this.id, method: `${kind}Unsubscribe`, params: [subscription] });
  }

  private receive(m: Message | null, bytes: number): void {
    if (!m) return;
    if (m.id !== undefined) return this.acknowledge(m, m.id);
    const route = this.routes.get(m.params?.subscription ?? -1);
    const result = m.params?.result;
    if (!route || !result) return;
    const use = route.kind === "slot" ? "battement" : route.kind === "account" ? "prix" : this.watches.get(route.address)?.early ? "créations" : "trades";
    this.traffic[use].messages++;
    this.traffic[use].bytes += bytes;
    if (route.kind === "slot") {
      this.slot = Math.max(this.slot, result.slot ?? 0);
      return;
    }
    const slot = result.context?.slot ?? 0;
    const handlers = this.watches.get(route.address);
    if (!handlers) return;
    if (route.kind === "logs") {
      const value = result.value as { signature?: string; err?: unknown; logs?: string[] | null } | undefined;
      if (value?.signature) handlers.onSignature?.(value.signature, slot, value.err != null, value.logs ?? []);
    } else {
      const value = result.value as { data?: [string, string] } | null | undefined;
      if (value?.data) handlers.onAccount?.(base64Decode(value.data[0]), slot);
    }
  }

  private acknowledge(m: Message, id: number): void {
    const route = this.pending.get(id);
    if (!route) return;
    this.pending.delete(id);
    if (typeof m.result !== "number") {
      this.refused.push(`${route.kind}Subscribe : code ${m.error?.code ?? "?"} ${m.error?.message ?? ""}`.trim());
      if (this.refused.length > 50) this.refused.shift();
      return;
    }
    const watch = this.watches.get(route.address);
    if (route.kind !== "slot" && !(route.kind === "logs" ? watch?.onSignature : watch)) {
      return this.unsubscribe(route.kind, m.result); // abandonné pendant l'attente
    }
    this.routes.set(m.result, route);
    if (route.kind === "logs") watch?.onActive?.(this.slot);
    if (route.kind === "account") {
      this.tracked.add(route.address);
      watch?.onAccountActive?.();
    }
  }
}

export function websocketUrl(rpcUrl: string): string {
  return rpcUrl.replace(/^http/i, "ws");
}
