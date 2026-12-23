// Graphique en lignes, avec lecture au doigt : une ligne verticale suit le doigt et donne chaque valeur.

export interface Series {
  name: string;
  /** Nom d'une variable CSS de couleur. */
  color: string;
  points: readonly [number, number][];
}
export interface ChartData {
  series: Series[];
  refs?: { y: number; label: string }[];
  marks?: { x: number; y: number; text: string; up: boolean }[];
  x: (v: number) => string;
  y: (v: number) => string;
  /** Description pour les lecteurs d'écran. */
  title: string;
  area?: boolean;
  empty: string;
}

const SVG = "http://www.w3.org/2000/svg";

export class LineChart {
  private data: ChartData | null = null;
  private readonly tip = document.createElement("div");
  private readonly svg = document.createElementNS(SVG, "svg");
  private at: number | null = null;
  private scale = { x: (v: number) => v, back: (px: number) => px, top: 0, bottom: 0 };

  constructor(private readonly host: HTMLElement) {
    host.setAttribute("data-keep", "");
    host.classList.add("graphe");
    this.tip.className = "bulle";
    this.tip.hidden = true;
    this.svg.setAttribute("role", "img");
    this.svg.tabIndex = 0;
    host.replaceChildren(this.svg, this.tip);
    new ResizeObserver(() => this.draw()).observe(host);
    const move = (e: PointerEvent) => {
      this.at = this.scale.back(e.clientX - host.getBoundingClientRect().left);
      this.cross();
    };
    this.svg.addEventListener("pointerdown", move);
    this.svg.addEventListener("pointermove", move);
    this.svg.addEventListener("pointerleave", () => this.hide());
    this.svg.addEventListener("blur", () => this.hide());
    this.svg.addEventListener("keydown", (e) => {
      const xs = this.longest();
      if (!xs.length || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      e.preventDefault();
      const i = this.at === null ? xs.length - 1 : nearest(xs, this.at);
      this.at = xs[Math.min(xs.length - 1, Math.max(0, i + (e.key === "ArrowLeft" ? -1 : 1)))]![0];
      this.cross();
    });
  }

  set(data: ChartData): void {
    this.data = data;
    this.draw();
  }

  private longest(): readonly [number, number][] {
    return this.data?.series.reduce<readonly [number, number][]>((a, s) => (s.points.length > a.length ? s.points : a), []) ?? [];
  }

  private draw(): void {
    const { data: d, host, svg } = this;
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!d || w === 0 || h === 0) return;
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("aria-label", d.title);
    const all = d.series.flatMap((s) => s.points);
    if (all.length < 2) {
      svg.innerHTML = `<text class="vide" x="${w / 2}" y="${h / 2}" text-anchor="middle"></text>`;
      svg.firstElementChild!.textContent = d.empty;
      return;
    }
    const xs = all.map((p) => p[0]);
    const ys = [...all.map((p) => p[1]), ...(d.refs ?? []).map((r) => r.y)];
    const [x1, x2] = [Math.min(...xs), Math.max(...xs)];
    const ticks = nice(Math.min(...ys), Math.max(...ys), h > 170 ? 4 : 3);
    const lo = ticks[0]!;
    const hi = ticks[ticks.length - 1]!;
    const left = 8 + Math.max(...ticks.map((t) => d.y(t).length)) * 7.2;
    const right = w - 10;
    const top = 14;
    const bottom = h - 24;
    const X = (v: number) => left + ((v - x1) / (x2 - x1 || 1)) * (right - left);
    const Y = (v: number) => bottom - ((v - lo) / (hi - lo || 1)) * (bottom - top);
    this.scale = { x: X, back: (px) => x1 + ((px - left) / (right - left)) * (x2 - x1), top, bottom };
    const parts: string[] = [];
    for (const t of ticks) {
      parts.push(`<path class="axe" d="M${left} ${Y(t).toFixed(1)}H${right}"/><text class="ax" x="${left - 7}" y="${(Y(t) + 4.5).toFixed(1)}" text-anchor="end">${d.y(t)}</text>`);
    }
    const count = w > 480 ? 4 : 2;
    for (let i = 0; i <= count; i++) {
      const v = x1 + ((x2 - x1) * i) / count;
      parts.push(`<text class="ax" x="${X(v).toFixed(1)}" y="${h - 6}" text-anchor="${i === 0 ? "start" : i === count ? "end" : "middle"}">${d.x(v)}</text>`);
    }
    for (const s of d.series) {
      if (s.points.length < 2) continue;
      const step = Math.max(1, Math.floor(s.points.length / 600));
      const list = s.points.filter((_, i) => i % step === 0 || i === s.points.length - 1);
      const path = list.map((p, i) => `${i ? "L" : "M"}${X(p[0]).toFixed(1)} ${Y(p[1]).toFixed(1)}`).join("");
      if (d.area) parts.push(`<path style="fill:var(--${s.color})" class="aire" d="${path}L${X(list[list.length - 1]![0]).toFixed(1)} ${bottom}L${X(list[0]![0]).toFixed(1)} ${bottom}Z"/>`);
      parts.push(`<path class="serie" style="stroke:var(--${s.color})" d="${path}"/>`);
      const end = list[list.length - 1]!;
      parts.push(`<circle class="bout" style="fill:var(--${s.color})" cx="${X(end[0]).toFixed(1)}" cy="${Y(end[1]).toFixed(1)}" r="4.5"/>`);
    }
    // Nom de chaque repère : à l'endroit où il cache le moins de courbe.
    const lines = d.series.map((s) => s.points.map((p) => [X(p[0]), Y(p[1])] as const));
    const taken: Box[] = (d.marks ?? []).map((m) => {
      const [x, y] = [X(m.x), Y(m.y)];
      return { a: x - 8, b: x + 8, top: m.up ? y : y - 18, bottom: m.up ? y + 18 : y };
    });
    for (const r of d.refs ?? []) {
      const y = Y(r.y);
      parts.push(`<path class="seuil" d="M${left} ${y.toFixed(1)}H${right}"/>`);
      const wide = r.label.length * 7.3;
      let best: { box: Box; cost: number } | null = null;
      for (const [i, a] of [right - wide, left + 4, (left + right - wide) / 2].entries()) {
        for (const over of [true, false]) {
          const box = { a, b: a + wide, top: over ? y - 18 : y + 4, bottom: over ? y - 4 : y + 18 };
          const cost =
            lines.reduce((n, l) => n + l.reduce((k, q, j) => k + (j && crosses(l[j - 1]!, q, box) ? 1 : 0), 0), 0) +
            (taken.some((t) => t.a < box.b && t.b > box.a && t.top < box.bottom && t.bottom > box.top) ? 40 : 0) +
            (box.top < 0 || box.bottom > bottom ? 60 : 0) + i * 0.2 + (over ? 0 : 0.1);
          if (!best || cost < best.cost) best = { box, cost };
        }
      }
      taken.push(best!.box);
      parts.push(`<text class="nom" x="${best!.box.a.toFixed(1)}" y="${(best!.box.bottom - 2.5).toFixed(1)}">${r.label}</text>`);
    }
    for (const m of d.marks ?? []) {
      const x = X(m.x);
      const y = Y(m.y);
      parts.push(`<path class="repere" d="${m.up ? `M${x} ${y + 5}l7 12h-14z` : `M${x} ${y - 5}l7 -12h-14z`}"><title>${m.text}</title></path>`);
    }
    svg.innerHTML = `${parts.join("")}<path class="fil" d=""/>`;
    if (this.at !== null) this.cross();
  }

  private cross(): void {
    const { data: d, svg, tip } = this;
    const fil = svg.querySelector(".fil");
    if (!d || !fil || this.at === null) return;
    const base = this.longest();
    const x = base[nearest(base, this.at)]?.[0];
    if (x === undefined) return;
    const px = this.scale.x(x);
    fil.setAttribute("d", `M${px} ${this.scale.top}V${this.scale.bottom}`);
    tip.replaceChildren();
    const head = document.createElement("p");
    head.textContent = d.x(x);
    tip.append(head);
    for (const s of d.series) {
      const p = s.points[nearest(s.points, x)];
      if (!p) continue;
      const row = document.createElement("p");
      const key = document.createElement("i");
      key.style.background = `var(--${s.color})`;
      const value = document.createElement("b");
      value.textContent = d.y(p[1]);
      row.append(key, value, ` ${s.name}`);
      tip.append(row);
    }
    tip.hidden = false;
    const wide = tip.offsetWidth;
    tip.style.left = `${Math.min(this.host.clientWidth - wide - 4, Math.max(4, px + (px > this.host.clientWidth / 2 ? -wide - 10 : 10)))}px`;
  }

  private hide(): void {
    this.at = null;
    this.tip.hidden = true;
    this.svg.querySelector(".fil")?.setAttribute("d", "");
  }
}

interface Box {
  a: number;
  b: number;
  top: number;
  bottom: number;
}

/** Le segment traverse-t-il la boîte ? */
function crosses(p: readonly [number, number], q: readonly [number, number], box: Box): boolean {
  let from = 0;
  let to = 1;
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  for (const [d, gap] of [[-dx, p[0] - box.a], [dx, box.b - p[0]], [-dy, p[1] - box.top], [dy, box.bottom - p[1]]] as const) {
    if (d === 0) {
      if (gap < 0) return false;
    } else if (d < 0) from = Math.max(from, gap / d);
    else to = Math.min(to, gap / d);
  }
  return from <= to;
}

function nearest(points: readonly [number, number][], x: number): number {
  let lo = 0;
  let hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    points[mid]![0] < x ? (lo = mid) : (hi = mid);
  }
  return Math.abs((points[lo]?.[0] ?? 0) - x) <= Math.abs((points[hi]?.[0] ?? 0) - x) ? lo : hi;
}

/** Graduations rondes qui couvrent toutes les valeurs. */
export function nice(min: number, max: number, count: number): number[] {
  const span = max - min || Math.abs(max) * 0.1 || 1;
  const raw = span / count;
  const unit = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * unit).find((s) => s >= raw * 0.999)!;
  const from = Math.floor(min / step + 1e-9);
  const to = Math.ceil(max / step - 1e-9);
  return Array.from({ length: Math.max(2, to - from + 1) }, (_, i) => (from + i) * step);
}
