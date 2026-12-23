// Petites aides d'affichage. Tout texte venu de la blockchain passe par `esc`.

export const esc = (text: unknown): string =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Met la page à jour sans recréer ce qui n'a pas changé : un bouton pressé reste le même bouton. */
export function morph(host: Element, html: string): void {
  const memo = host as Element & { lastHtml?: string };
  if (memo.lastHtml === html) return;
  memo.lastHtml = html;
  const next = document.createElement("template");
  next.innerHTML = html;
  children(host, next.content);
}

const keyOf = (n: Node): string | null => (n instanceof Element ? (n.getAttribute("data-k") ?? (n.id || null)) : null);

function children(from: Node, to: Node): void {
  const keyed = new Map<string, Node>();
  for (const n of from.childNodes) {
    const k = keyOf(n);
    if (k) keyed.set(k, n);
  }
  let at: ChildNode | null = from.firstChild;
  for (const next of [...to.childNodes]) {
    const k = keyOf(next);
    const same = k ? keyed.get(k) : at && !keyOf(at) && at.nodeName === next.nodeName ? at : undefined;
    if (same && same.nodeName === next.nodeName) {
      if (same === at) at = at.nextSibling;
      else from.insertBefore(same, at);
      patch(same, next);
    } else from.insertBefore(next, at);
  }
  while (at) {
    const gone: ChildNode = at;
    at = at.nextSibling;
    gone.remove();
  }
}

function patch(a: Node, b: Node): void {
  if (!(a instanceof Element) || !(b instanceof Element)) {
    if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
    return;
  }
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name) && !(name === "open" && a.nodeName === "DETAILS")) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  if (a.hasAttribute("data-keep")) return; // géré par son propre code
  if (a instanceof HTMLInputElement) {
    if (document.activeElement !== a && b.hasAttribute("value") && a.value !== b.getAttribute("value")) a.value = b.getAttribute("value")!;
    return;
  }
  children(a, b);
}

// ---------------------------------------------------------------- nombres en français

const NB = "\u00a0";
export const num = (x: number, digits = 0): string =>
  Number.isFinite(x) ? x.toLocaleString("fr-FR", { minimumFractionDigits: digits, maximumFractionDigits: digits }).replace(/[\u202f ]/g, NB) : "–";
/** « 1 coupure », « 3 coupures ». */
export const many = (n: number, one: string, more = `${one}s`): string => `${num(n)}${NB}${Math.abs(n) < 2 ? one : more}`;
export const signed = (x: number, digits = 0): string => `${x > 0 ? "+" : x < 0 ? "−" : ""}${num(Math.abs(x), digits)}`;
export const pct = (x: number, digits = 0): string => `${num(x, digits)}${NB}%`;
export const spct = (x: number, digits = 1): string => `${signed(x, digits)}${NB}%`;
export const sol = (x: number, digits = 4): string => `${num(x, digits)}${NB}SOL`;
export const ssol = (x: number, digits = 4): string => `${signed(x, digits)}${NB}SOL`;

export function lasting(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86_400);
  const h = Math.floor(s / 3600) % 24;
  const m = Math.floor(s / 60) % 60;
  if (d > 0) return `${d}${NB}j ${h}${NB}h`;
  if (h > 0) return `${h}${NB}h${NB}${String(m).padStart(2, "0")}`;
  if (m > 0) return s % 60 ? `${m}${NB}min${NB}${String(s % 60).padStart(2, "0")}` : `${m}${NB}min`;
  return `${s}${NB}s`;
}
export const ago = (at: number, now: number): string => (now - at < 5000 ? "à l'instant" : `il y a ${lasting(now - at)}`);
export const clock = (at: number): string => new Date(at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
export const day = (at: number): string => new Date(at).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });

/** Flèche de gain ou de perte : la couleur n'est jamais seule à porter le sens. */
export const arrow = (x: number): string =>
  Math.abs(x) < 5e-5 ? "" : `<svg class="fl ${x >= 0 ? "g" : "p"}" viewBox="0 0 10 10" aria-hidden="true"><path d="${x >= 0 ? "M5 1 9.5 9H.5z" : "M5 9 .5 1h9z"}"/></svg>`;

/** Courbe de prix d'une position, avec ses niveaux nommés. */
export function guided(values: readonly number[], levels: { v: number; name: string }[]): string {
  const all = [...values, ...levels.map((l) => l.v)];
  const min = Math.min(...all);
  const max = Math.max(...all);
  const names = levels.map((l) => `<span style="top:${(((46 - 3 - ((l.v - min) / (max - min || 1)) * 40) / 46) * 100).toFixed(1)}%">${l.name}</span>`);
  return `<div class="guide">${spark(values, 260, 46, levels.map((l) => l.v))}${names.join("")}</div>`;
}

/** Petite courbe de prix, sans axe. */
export function spark(values: readonly number[], w = 120, h = 34, refs: readonly number[] = []): string {
  if (values.length < 2) return `<svg class="spark" viewBox="0 0 ${w} ${h}" aria-hidden="true"></svg>`;
  const step = Math.max(1, Math.floor(values.length / 90));
  const list = values.filter((_, i) => i % step === 0 || i === values.length - 1);
  const min = Math.min(...list, ...refs);
  const max = Math.max(...list, ...refs);
  const y = (v: number) => (h - 3 - ((v - min) / (max - min || 1)) * (h - 6)).toFixed(1);
  const x = (i: number) => ((i / (list.length - 1)) * (w - 5) + 1).toFixed(1);
  const d = list.map((v, i) => `${i ? "L" : "M"}${x(i)} ${y(v)}`).join("");
  const lines = refs.map((r) => `<path class="ref" d="M0 ${y(r)}H${w}"/>`).join("");
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">${lines}<path class="tr" d="${d}"/></svg>`;
}
