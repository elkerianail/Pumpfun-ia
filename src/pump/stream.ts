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
  private readonly watches = new Map<string, WatchHandlers>();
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
        this.subscribe({ kind: "slot", address: "" });
        for (const [address, handlers] of this.watches) this.subscribeAll(address, handlers);
      },
      onMessage: (message) => this.receive(message as Message),
    });
  }

  /** Faux : ne plus se fier au prix en direct, lire la courbe avec feed.refreshCurve(). */
  get healthy(): boolean {
    const { open, lastMessageAt } = this.socket.status();
    return open && Date.now() - (lastMessageAt ?? 0) < 5000;
  }

  watch(address: string, handlers: WatchHandlers): void {
    const known = this.watches.has(address);
    this.watches.set(address, handlers);
    if (!known) this.subscribeAll(address, handlers);
  }

  unwatch(address: string): void {
    if (!this.watches.delete(address)) return;
    for (const [subscription, route] of this.routes) {
      if (route.address === address) this.unsubscribe(route.kind, subscription);
    }
  }

  get watched(): number {
    return this.watches.size;
  }

  private subscribeAll(address: string, handlers: WatchHandlers): void {
    if (handlers.onAccount) this.subscribe({ kind: "account", address });
    if (handlers.onSignature) this.subscribe({ kind: "logs", address });
  }

  private subscribe(route: Route): void {
    const id = ++this.id;
    const commitment = "confirmed";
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

  private receive(m: Message | null): void {
    if (!m) return;
    if (m.id !== undefined) return this.acknowledge(m, m.id);
    const route = this.routes.get(m.params?.subscription ?? -1);
    const result = m.params?.result;
    if (!route || !result) return;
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
    if (route.kind !== "slot" && !this.watches.has(route.address)) {
      return this.unsubscribe(route.kind, m.result); // abandonné pendant l'attente
    }
    this.routes.set(m.result, route);
    if (route.kind === "logs") this.watches.get(route.address)?.onActive?.(this.slot);
  }
}

export function websocketUrl(rpcUrl: string): string {
  return rpcUrl.replace(/^http/i, "ws");
}
