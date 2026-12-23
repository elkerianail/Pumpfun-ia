// Connexion WebSocket qui se rétablit seule et garde la trace de chaque coupure :
// quel fournisseur, quand, avec quel code et quel motif.
import { redact, secretsOf } from "./redact";

/** Forme commune au WebSocket intégré à Node 22 et au paquet `ws`. */
export interface SocketLike {
  onopen: ((event: never) => void) | null;
  onmessage: ((event: never) => void) | null;
  onerror: ((event: never) => void) | null;
  onclose: ((event: never) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface SocketCut {
  at: number;
  openForMs: number;
  /** Code de fermeture. 1006 = coupure sans message d'adieu. null = c'est nous qui avons coupé. */
  code: number | null;
  reason: string;
}

export interface SocketStatus {
  name: string;
  open: boolean;
  connections: number;
  messages: number;
  bytes: number;
  lastMessageAt: number | null;
  lastError: string;
  cuts: SocketCut[];
}

export interface ReliableSocketOptions {
  /** Nom court pour les rapports : « helius », « pumpportal ». */
  name: string;
  url: string;
  connect?: (url: string) => SocketLike;
  /** À chaque ouverture, y compris après une coupure : refaire ici tous les abonnements. */
  onOpen: () => void;
  onMessage: (message: unknown, bytes: number) => void;
  onBytes?: (bytes: number) => void;
  /** Sans aucun message pendant ce temps, la connexion est considérée comme morte. */
  silenceMs?: number;
  connectTimeoutMs?: number;
  /** Message envoyé régulièrement pour éviter une coupure pour inactivité. */
  keepAlive?: { everyMs: number; message: unknown };
  firstWaitMs?: number;
  maxWaitMs?: number;
}

const MAX_CUTS = 200;

export class ReliableSocket {
  private readonly secrets: string[];
  private readonly silenceMs: number;
  private readonly connectTimeoutMs: number;
  private readonly cuts: SocketCut[] = [];
  private socket: SocketLike | null = null;
  /** Numéro de la connexion en cours : les événements d'une ancienne connexion sont ignorés. */
  private run = 0;
  private wanted = false;
  private open = false;
  private since = 0;
  private lastSentAt = 0;
  private quickCuts = 0;
  private connections = 0;
  private messages = 0;
  private bytes = 0;
  private lastMessageAt: number | null = null;
  private lastError = "";
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly o: ReliableSocketOptions) {
    this.secrets = secretsOf(o.url);
    this.silenceMs = o.silenceMs ?? 20_000;
    this.connectTimeoutMs = o.connectTimeoutMs ?? 10_000;
  }

  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    this.watchTimer = setInterval(() => this.watch(), Math.min(1000, this.silenceMs / 4));
    this.connect();
  }

  stop(): void {
    this.wanted = false;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.release();
  }

  send(message: unknown): boolean {
    if (!this.open || !this.socket) return false;
    try {
      this.socket.send(JSON.stringify(message));
      this.lastSentAt = Date.now();
      return true;
    } catch (error) {
      this.note(error);
      return false;
    }
  }

  status(): SocketStatus {
    const { open, connections, messages, bytes, lastMessageAt, lastError } = this;
    return { name: this.o.name, open, connections, messages, bytes, lastMessageAt, lastError, cuts: [...this.cuts] };
  }

  private connect(): void {
    const run = ++this.run;
    this.since = Date.now();
    this.lastSentAt = this.since;
    try {
      const socket = (this.o.connect ?? defaultConnect)(this.o.url);
      this.socket = socket;
      socket.onopen = () => {
        if (run !== this.run) return;
        this.open = true;
        this.since = Date.now();
        this.lastMessageAt = this.since;
        this.connections++;
        this.o.onOpen();
      };
      socket.onmessage = (event: { data: unknown }) => {
        if (run === this.run) this.receive(event.data);
      };
      socket.onerror = (event: { message?: string; error?: unknown }) => {
        if (run === this.run) this.note(event.error ?? event.message ?? "erreur sans détail");
      };
      socket.onclose = (event: { code?: number; reason?: unknown }) => {
        if (run === this.run) this.cut(event.code ?? null, String(event.reason ?? "") || "sans motif");
      };
    } catch (error) {
      this.note(error);
      this.cut(null, "connexion impossible");
    }
  }

  private receive(data: unknown): void {
    let text: string;
    if (typeof data === "string") text = data;
    else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) text = new TextDecoder().decode(data);
    else return this.note("message reçu dans un format inattendu");
    this.messages++;
    this.bytes += text.length;
    this.lastMessageAt = Date.now();
    this.o.onBytes?.(text.length);
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return this.note("message reçu illisible");
    }
    try {
      this.o.onMessage(message, text.length);
    } catch (error) {
      this.note(error); // un message inattendu ne doit jamais arrêter le serveur
    }
  }

  private watch(): void {
    const now = Date.now();
    if (!this.socket) return;
    if (!this.open) {
      if (now - this.since > this.connectTimeoutMs) this.cut(null, "pas de réponse à l'ouverture");
      return;
    }
    if (now - (this.lastMessageAt ?? this.since) > this.silenceMs) {
      return this.cut(null, `aucun message pendant ${Math.round(this.silenceMs / 1000)} s`);
    }
    const keep = this.o.keepAlive;
    if (keep && now - this.lastSentAt >= keep.everyMs) this.send(keep.message);
  }

  private cut(code: number | null, reason: string): void {
    const now = Date.now();
    const openForMs = this.open ? now - this.since : 0;
    this.cuts.push({ at: now, openForMs, code, reason: redact(reason, this.secrets).slice(0, 120) });
    if (this.cuts.length > MAX_CUTS) this.cuts.shift();
    this.release();
    if (!this.wanted) return;
    // Une connexion qui a tenu une minute repart de zéro. Sinon on espace les essais.
    this.quickCuts = openForMs >= 60_000 ? 0 : this.quickCuts + 1;
    const first = this.o.firstWaitMs ?? 1000;
    const wait = Math.min(this.o.maxWaitMs ?? 30_000, first * 2 ** Math.max(0, this.quickCuts - 1));
    this.retryTimer = setTimeout(() => this.connect(), wait * (0.8 + Math.random() * 0.4));
  }

  private release(): void {
    this.run++;
    this.open = false;
    const socket = this.socket;
    this.socket = null;
    try {
      socket?.close();
    } catch {
      // Déjà fermée.
    }
  }

  private note(error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    this.lastError = redact(text, this.secrets).slice(0, 160);
  }
}

function defaultConnect(url: string): SocketLike {
  if (typeof WebSocket === "undefined") {
    throw new Error("WebSocket absent");
  }
  return new WebSocket(url);
}
