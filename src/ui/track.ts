// La montagne russe : la vraie courbe de prix de pump.fun, commune à tous les tokens.
// Horizontalement, la part de la courbe déjà vendue. Verticalement, le prix.
import { clamp, FOR_SALE, hash01, START } from "../core/math";

/** Texte sur fond clair, de jour comme de nuit. */
const INK = "#06303a";

export interface Car {
  id: string;
  /** Avancement sur la courbe, de 0 à 1. */
  p: number;
  kind: "position" | "observé" | "suivi";
  label: string;
  /** Étiquette importante même sans wagon : une vente qui vient d'avoir lieu. */
  loud?: boolean;
}

export interface Drop {
  id: string;
  text: string;
  at: number;
}

interface Flag {
  x: number;
  y: number;
  text: string;
  strong: boolean;
}
interface Box {
  a: number;
  b: number;
  top: number;
  bottom: number;
}

const TOP = 2 * Math.log(START.vTokens / (START.vTokens - FOR_SALE));
const rise = (p: number): number => (2 * Math.log(START.vTokens / (START.vTokens - clamp(p) * FOR_SALE))) / TOP;

export class Track {
  private readonly g: CanvasRenderingContext2D;
  private readonly back = document.createElement("canvas");
  private w = 0;
  private h = 0;
  private cars: Car[] = [];
  private drops: Drop[] = [];
  private queue = 0;
  private readonly shown = new Map<string, number>();
  private readonly spots = new Map<string, { x: number; y: number }>();
  private colors: Record<string, string> = {};
  private readonly calm = matchMedia("(prefers-reduced-motion: reduce)");
  private last = 0;

  constructor(private readonly canvas: HTMLCanvasElement, onPick: (id: string) => void) {
    this.g = canvas.getContext("2d")!;
    new ResizeObserver(() => this.resize()).observe(canvas);
    const repaint = () => this.resize();
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", repaint);
    new MutationObserver(repaint).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    canvas.addEventListener("click", (e) => {
      const box = canvas.getBoundingClientRect();
      const x = e.clientX - box.left;
      const y = e.clientY - box.top;
      let best: { id: string; d: number } | null = null;
      for (const [id, s] of this.spots) {
        const d = Math.hypot(s.x - x, s.y - y);
        if (d < 44 && (!best || d < best.d)) best = { id, d };
      }
      if (best) onPick(best.id);
    });
    this.resize();
    const frame = (t: number) => {
      requestAnimationFrame(frame);
      if (t - this.last < 32 || !this.canvas.isConnected || this.canvas.offsetParent === null) return;
      this.last = t;
      this.draw();
    };
    requestAnimationFrame(frame);
  }

  set(cars: Car[], queue: number, drops: Drop[]): void {
    this.cars = cars;
    this.queue = queue;
    this.drops = drops;
    const alive = new Set(cars.map((c) => c.id));
    for (const id of this.shown.keys()) if (!alive.has(id)) this.shown.delete(id);
  }

  private get x0(): number {
    return Math.max(84, this.w * 0.17);
  }
  private get ground(): number {
    return this.h - 38;
  }

  private at(p: number): { x: number; y: number } {
    const left = this.x0;
    const right = this.w - 30;
    const low = this.ground - 26;
    const high = 44;
    return { x: left + Math.sqrt(clamp(p)) * (right - left), y: low - rise(p) * (low - high) };
  }

  private slope(p: number): number {
    const a = this.at(Math.max(0, p - 0.004));
    const b = this.at(Math.min(1, p + 0.004));
    return Math.atan2(b.y - a.y, b.x - a.x);
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.canvas;
    if (w === 0 || h === 0) return;
    const scale = Math.min(3, devicePixelRatio || 1);
    this.w = w;
    this.h = h;
    for (const c of [this.canvas, this.back]) {
      c.width = Math.round(w * scale);
      c.height = Math.round(h * scale);
    }
    const css = getComputedStyle(this.canvas);
    for (const name of ["ciel", "loin", "pres", "sol", "rail", "wagon", "wagon2", "encre", "encre2", "papier", "bois"]) {
      // light-dark() n'est pas compris par canvas : on passe par une couleur calculée.
      this.canvas.style.color = `var(--${name})`;
      this.colors[name] = css.color;
    }
    this.canvas.style.color = "";
    this.scenery(this.back.getContext("2d")!, scale);
    this.g.setTransform(scale, 0, 0, scale, 0, 0);
    this.draw();
  }

  /** Décor fixe, dessiné une seule fois. */
  private scenery(g: CanvasRenderingContext2D, scale: number): void {
    const { w, h, colors: c, ground } = this;
    g.setTransform(scale, 0, 0, scale, 0, 0);
    g.clearRect(0, 0, w, h);
    // Astre : soleil le jour, croissant de lune et étoiles la nuit.
    const disc = (color: string, x: number, y: number, r: number) => {
      g.fillStyle = color;
      g.beginPath();
      g.arc(x, y, r, 0, 7);
      g.fill();
    };
    const night = (c.ciel!.match(/\d+/g) ?? ["255"]).slice(0, 3).reduce((sum, v) => sum + Number(v), 0) < 250;
    const sun = Math.min(30, w * 0.055);
    if (night) {
      for (let i = 0; i < Math.round(w / 13); i++) {
        g.globalAlpha = 0.35 + hash01(`e${i}`) * 0.55;
        disc(c.papier!, hash01(`x${i}`) * w, 18 + hash01(`y${i}`) * h * 0.58, 0.6 + hash01(`r${i}`) * 0.9);
      }
      g.globalAlpha = 1;
      disc(c.wagon!, w * 0.3, h * 0.24, sun * 0.8);
      disc(c.ciel!, w * 0.3 + sun * 0.42, h * 0.24 - sun * 0.16, sun * 0.72);
    } else disc(c.wagon2!, w * 0.3, h * 0.24, sun);
    const hills = (color: string, base: number, waves: [number, number, number][]) => {
      g.fillStyle = color;
      g.beginPath();
      g.moveTo(0, h);
      for (let x = 0; x <= w; x += 4) {
        const y = waves.reduce((sum, [amp, len, phase]) => sum - amp * Math.sin((x / w) * len + phase), base);
        g.lineTo(x, y);
      }
      g.lineTo(w, h);
      g.fill();
    };
    hills(c.loin!, ground - h * 0.2, [[h * 0.09, 5.2, 0.4], [h * 0.035, 11, 1.2]]);
    hills(c.pres!, ground - h * 0.07, [[h * 0.05, 7.5, 2.6], [h * 0.02, 15, 0]]);
    g.fillStyle = c.sol!;
    g.fillRect(0, ground, w, h - ground);

    // Charpente : un poteau à intervalle régulier, croisillons quand la hauteur le permet.
    g.strokeStyle = c.papier!;
    g.lineCap = "round";
    let before: { x: number; y: number } | null = null;
    const gap = Math.max(20, w / 26);
    for (let x = this.x0 + gap * 0.4; x <= w - 28; x += gap) {
      const p = ((x - this.x0) / (w - 30 - this.x0)) ** 2;
      const { y } = this.at(p);
      g.lineWidth = 2;
      line(g, x, y + 4, x, ground);
      if (before) {
        // Étages de même hauteur partout ; le dernier rejoint la voie.
        g.lineWidth = 1;
        const floor = Math.max(24, gap * 1.35);
        const top = before.y + 8;
        for (let low = ground; low - 12 > top; low -= floor) {
          const high = Math.max(top, low - floor);
          line(g, before.x, low, x, high);
          line(g, before.x, high, x, low);
          if (high > top) line(g, before.x, high, x, high);
        }
      }
      before = { x, y };
    }
    // Voie : traverses, puis deux rails.
    const steps = Math.round(w / 3);
    const points = Array.from({ length: steps + 1 }, (_, i) => this.at((i / steps) ** 2));
    g.strokeStyle = c.bois!;
    g.lineWidth = 2;
    let run = 0;
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1]!, points[i]!];
      run += Math.hypot(b.x - a.x, b.y - a.y);
      if (run < 9) continue;
      run = 0;
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      line(g, b.x - Math.sin(angle) * 1, b.y + Math.cos(angle) * 1, b.x - Math.sin(angle) * 8, b.y + Math.cos(angle) * 8);
    }
    for (const [offset, width] of [[8, 2], [0, 4]] as const) {
      g.strokeStyle = c.rail!;
      g.lineWidth = width;
      g.lineJoin = "round";
      g.beginPath();
      points.forEach((q, i) => {
        const n = points[Math.min(points.length - 1, i + 1)]!;
        const m = points[Math.max(0, i - 1)]!;
        const angle = Math.atan2(n.y - m.y, n.x - m.x);
        const x = q.x - Math.sin(angle) * offset;
        const y = q.y + Math.cos(angle) * offset;
        i ? g.lineTo(x, y) : g.moveTo(x, y);
      });
      g.stroke();
    }
    // Arrivée : le token quitte la courbe pour PumpSwap.
    const end = this.at(1);
    g.strokeStyle = c.encre!;
    g.lineWidth = 2;
    line(g, end.x + 8, end.y + 6, end.x + 8, end.y - 32);
    g.fillStyle = c.wagon!;
    g.beginPath();
    g.moveTo(end.x + 8, end.y - 32);
    g.lineTo(end.x - 14, end.y - 25);
    g.lineTo(end.x + 8, end.y - 17);
    g.fill();

    // Quai : les tokens en cours de lecture attendent ici.
    const roof = ground - 66;
    const width = this.x0 - 14;
    g.fillStyle = c.bois!;
    g.fillRect(8, ground - 14, width + 8, 14);
    g.fillStyle = c.papier!;
    for (const x of [14, width]) g.fillRect(x, roof + 8, 3, ground - 14 - roof - 8);
    const n = 6;
    for (let i = 0; i < n; i++) {
      g.fillStyle = i % 2 ? c.papier! : c.rail!;
      const x = 6 + (i * (width + 6)) / n;
      const each = (width + 6) / n;
      g.beginPath();
      g.moveTo(x, roof);
      g.lineTo(x + each, roof);
      g.lineTo(x + each, roof + 10);
      g.arc(x + each / 2, roof + 10, each / 2, 0, Math.PI);
      g.fill();
    }
    // Repères de la courbe.
    g.fillStyle = c.papier!;
    g.font = "600 13px Barlow, system-ui, sans-serif";
    g.textAlign = "center";
    for (const p of w > 560 ? [0.05, 0.1, 0.25, 0.5, 0.75] : [0.1, 0.25, 0.5]) {
      const { x } = this.at(p);
      g.fillRect(x - 0.5, ground, 1, 6);
      g.fillText(`${p * 100}\u00a0%`, x, ground + 21);
    }
    g.textAlign = "right";
    g.fillText("sortie", w - 14, ground + 21);
  }

  private draw(): void {
    const { g, w, h, colors: c, ground } = this;
    if (w === 0) return;
    g.clearRect(0, 0, w, h);
    g.drawImage(this.back, 0, 0, w, h);
    // File d'attente sous l'auvent.
    const slots = Math.max(3, Math.floor((this.x0 - 26) / 17));
    for (let i = 0; i < Math.min(this.queue, slots); i++) this.wagon(26 + i * 17, ground - 15, 0, 13, c.papier!, c.encre2!);
    g.fillStyle = c.papier!;
    g.font = "600 13px Barlow, system-ui, sans-serif";
    g.textAlign = "left";
    g.fillText(this.queue > 0 ? `${this.queue} en lecture` : "quai", 12, ground + 21);

    this.spots.clear();
    const flags: Flag[] = [];
    const solid: Box[] = [];
    const order = { suivi: 0, observé: 1, position: 2 };
    for (const car of [...this.cars].sort((a, b) => order[a.kind] - order[b.kind])) {
      const old = this.shown.get(car.id) ?? 0;
      const p = this.calm.matches ? car.p : old + (car.p - old) * 0.12;
      this.shown.set(car.id, p);
      const { x, y } = this.at(p);
      const angle = this.slope(p);
      if (car.kind === "suivi") {
        g.fillStyle = c.papier!;
        g.globalAlpha = 0.85;
        g.beginPath();
        g.arc(x, y - 6, 4, 0, 7);
        g.fill();
        g.globalAlpha = 1;
      } else if (car.kind === "observé") this.wagon(x, y - 2, angle, 20, c.papier!, c.encre2!);
      else this.wagon(x, y - 2, angle, 34, c.wagon!, c.wagon2!);
      this.spots.set(car.id, { x, y: y - 10 });
      if (car.kind === "position") solid.push({ a: x - 20, b: x + 20, top: y - 22, bottom: y + 4 });
      if (car.label) flags.push({ x, y: y - (car.kind === "position" ? 26 : 16), text: car.label, strong: car.kind === "position" || car.loud === true });
    }
    const drop = this.falling(solid);
    this.flags(flags, solid);
    drop?.();
  }

  private wagon(x: number, y: number, angle: number, size: number, body: string, shade: string): void {
    const { g, colors: c } = this;
    const tall = size * 0.44;
    g.save();
    g.translate(x, y);
    g.rotate(angle);
    g.fillStyle = body;
    g.beginPath();
    g.roundRect(-size / 2, -tall - size * 0.1, size, tall, [size * 0.12, size * 0.3, size * 0.1, size * 0.1]);
    g.fill();
    g.fillStyle = shade;
    g.beginPath();
    g.roundRect(-size / 2, -size * 0.1 - tall * 0.38, size, tall * 0.38, [0, 0, size * 0.1, size * 0.1]);
    g.fill();
    g.fillStyle = c.encre!;
    for (const wheel of [-0.28, 0.28]) {
      g.beginPath();
      g.arc(size * wheel, -size * 0.06, size * 0.095, 0, 7);
      g.fill();
    }
    g.restore();
  }

  /** Étiquettes : nos positions d'abord, les autres se décalent pour ne rien cacher. */
  private flags(list: Flag[], taken: Box[]): void {
    const { g, w, colors: c } = this;
    const placed: (Flag & { a: number; top: number; wide: number })[] = [];
    for (const f of list.sort((a, b) => Number(b.strong) - Number(a.strong) || a.x - b.x)) {
      g.font = `${f.strong ? 700 : 600} 13px Barlow, system-ui, sans-serif`;
      const wide = g.measureText(f.text).width + 14;
      const a = clamp(f.x - wide / 2, 4, w - wide - 4);
      let top = f.y - 30;
      const hits = () => taken.some((t) => a < t.b + 4 && a + wide > t.a - 4 && top < t.bottom + 4 && top + 22 > t.top - 4);
      while (hits() && top > 2) top -= 6;
      if (hits()) continue; // plus de place : mieux vaut pas d'étiquette qu'une étiquette illisible
      taken.push({ a, b: a + wide, top, bottom: top + 22 });
      placed.push({ ...f, a, top, wide });
    }
    // Toutes les tiges d'abord : aucune ne passe devant un texte.
    g.strokeStyle = c.encre!;
    g.lineWidth = 1.5;
    for (const f of placed) line(g, f.x, f.y + 4, f.x, f.top + 20);
    g.textAlign = "left";
    for (const { a, top, wide, ...f } of placed) {
      g.font = `${f.strong ? 700 : 600} 13px Barlow, system-ui, sans-serif`;
      g.fillStyle = f.strong ? c.encre! : c.papier!;
      g.beginPath();
      g.roundRect(a, top, wide, 22, 4);
      g.fill();
      g.fillStyle = f.strong ? c.ciel! : INK;
      g.fillText(f.text, a + 7, top + 15.5);
    }
  }

  /** Un token refusé quitte le quai. Rend de quoi écrire la raison, par-dessus tout le reste. */
  private falling(taken: Box[]): (() => void) | null {
    const { g, colors: c, ground } = this;
    const now = Date.now();
    const d = this.drops.find((x) => now - x.at < 3200);
    if (!d) return null;
    const t = (now - d.at) / 3200;
    const x = this.x0 - 6;
    const y = this.calm.matches ? ground - 26 : ground - 30 + Math.min(1, t * 2.4) ** 2 * 26;
    g.globalAlpha = Math.min(1, (1 - t) * 4);
    this.wagon(x, y, this.calm.matches ? 0 : Math.min(0.5, t * 1.3), 20, c.papier!, c.encre2!);
    g.font = "600 13px Barlow, system-ui, sans-serif";
    const wide = g.measureText(d.text).width + 14;
    taken.push({ a: 8, b: 8 + wide, top: ground - 104, bottom: ground - 80 });
    g.globalAlpha = 1;
    return () => {
      g.globalAlpha = Math.min(1, (1 - t) * 4);
      g.fillStyle = c.papier!;
      g.beginPath();
      g.roundRect(8, ground - 104, wide, 24, 4);
      g.fill();
      g.fillStyle = INK;
      g.font = "600 13px Barlow, system-ui, sans-serif";
      g.textAlign = "left";
      g.fillText(d.text, 15, ground - 87.5);
      g.globalAlpha = 1;
    };
  }
}

function line(g: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  g.beginPath();
  g.moveTo(x1, y1);
  g.lineTo(x2, y2);
  g.stroke();
}
