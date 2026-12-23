// Mémoire du téléphone (IndexedDB). Rien ne part ailleurs. Si le navigateur la refuse, l'app marche
// quand même, mais oublie tout à la fermeture : `store.durable` le dit à l'interface.
import type { Recording } from "./lab";
import type { Tick } from "./signal";

const NAME = "pumpfun-desk";
const MAX_RECORDINGS = 4000;
const FIELDS = 6;

interface Packed {
  mint: string;
  symbol: string;
  name: string;
  createdAt: number;
  allowed: boolean;
  host?: string;
  robots?: number[];
  data: Float32Array;
}

export class Store {
  durable = false;
  private db: IDBDatabase | null = null;
  private readonly memory = new Map<string, unknown>();

  async open(): Promise<void> {
    try {
      this.db = await connect();
      this.durable = true;
      // Demande au navigateur de ne pas effacer ces données quand la place manque.
      void navigator.storage?.persist?.().catch(() => false);
    } catch {
      this.db = null;
    }
  }

  /** Un téléphone coupe parfois la base d'une page mise en veille : on la rouvre, une fois par demande. */
  private async use<T>(db: IDBDatabase, job: (db: IDBDatabase) => Promise<T>): Promise<T> {
    try {
      return await job(db);
    } catch {
      this.db = await connect();
      return job(this.db);
    }
  }

  async get<T>(key: string): Promise<T | undefined> {
    if (!this.db) return this.memory.get(key) as T | undefined;
    return this.use(this.db, (db) => wait(db.transaction("kv").objectStore("kv").get(key)) as Promise<T | undefined>);
  }

  async set(key: string, value: unknown): Promise<void> {
    if (!this.db) return void this.memory.set(key, value);
    await this.use(this.db, (db) => wait(db.transaction("kv", "readwrite").objectStore("kv").put(value, key)));
  }

  async addRecording(r: Recording): Promise<void> {
    if (!this.db) return;
    await this.use(this.db, async (db) => {
      const s = db.transaction("recordings", "readwrite").objectStore("recordings");
      await wait(s.put(pack(r)));
      const extra = (await wait(s.count())) - MAX_RECORDINGS;
      if (extra <= 0) return;
      const oldest = await wait(s.index("createdAt").getAllKeys(null, extra));
      for (const key of oldest) s.delete(key);
    });
  }

  async recordings(): Promise<Recording[]> {
    if (!this.db) return [];
    const list = await this.use(this.db, (db) => wait(db.transaction("recordings").objectStore("recordings").index("createdAt").getAll()) as Promise<Packed[]>);
    return list.map(unpack);
  }

  async clear(): Promise<void> {
    this.memory.clear();
    if (!this.db) return;
    await this.use(this.db, async (db) => {
      const t = db.transaction(["kv", "recordings"], "readwrite");
      t.objectStore("kv").clear();
      await wait(t.objectStore("recordings").clear());
    });
  }
}

/** Certains navigateurs ne répondent jamais : au bout de deux secondes, l'app démarre sans mémoire. */
function connect(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error("la mémoire ne répond pas")), 2000);
    const r = indexedDB.open(NAME, 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("kv");
      r.result.createObjectStore("recordings", { keyPath: "mint" }).createIndex("createdAt", "createdAt");
    };
    r.onsuccess = () => {
      r.result.onversionchange = () => r.result.close();
      resolve(r.result);
    };
    r.onerror = () => reject(r.error);
  });
}

export function pack(r: Recording): Packed {
  const data = new Float32Array(r.ticks.length * FIELDS);
  r.ticks.forEach((k, i) => data.set([k.t, k.vSol, k.vTokens, k.side, k.sol, k.who], i * FIELDS));
  const { ticks: _, ...rest } = r;
  return { ...rest, data };
}

export function unpack(p: Packed): Recording {
  const ticks: Tick[] = [];
  for (let i = 0; i < p.data.length; i += FIELDS) {
    const [t, vSol, vTokens, side, sol, who] = p.data.subarray(i, i + FIELDS) as unknown as [number, number, number, number, number, number];
    ticks.push({ t, vSol, vTokens, side: side > 0 ? 1 : -1, sol, who });
  }
  const { data: _, ...rest } = p;
  return { ...rest, ticks };
}

/** Une ligne par token, pour étudier les règles hors de l'app : tout est public, rien ne vient de l'utilisateur. */
export function linesOf(list: readonly Recording[]): string {
  const short = (x: number): number => Number(x.toPrecision(9));
  return list
    .map((r) => JSON.stringify([r.mint, r.symbol, r.createdAt, r.host ?? "", r.robots ?? [], r.ticks.flatMap((k) => [Math.round(k.t), short(k.vSol), short(k.vTokens), short(k.side * k.sol), k.who])]))
    .join("\n");
}

function wait<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
