// Écran « Robot » : la course des agents qui jouent sur GitHub, avec les prix du moment.
import {
  average, CHANCE, fetchCandles, fetchPrices, fetchState, isState, netPct, nextPass, robotVerdict, worth,
  type Live, type RobotPosition, type RobotState, type RobotToken, type RobotTrade,
} from "../core/robot";
import type { Store } from "../core/store";
import type { ChartData } from "./chart";
import { arrow, clock, day, esc, lasting, many, num, pct, sol, spct, ssol } from "./dom";

const MINUTE = 60_000;
/** Le robot passe toutes les 30 minutes : au-delà de deux heures de silence, quelque chose l'arrête. */
const SILENT = 125 * MINUTE;
const SHOWN = 6;
const REPO = "https://github.com/elkerianail/Pumpfun-ia";

type Curve = { points: [number, number][] } | { error: string } | "attente";
/** Une fiche ouverte : une réserve, et l'heure d'achat s'il s'agit d'un trade. */
interface Subject {
  mint: string;
  pool: string;
  nom: string;
  position?: RobotPosition;
  trade?: RobotTrade;
  token?: RobotToken;
}

export class RobotView {
  state: RobotState | null = null;
  private error = "";
  private live = new Map<string, Live>();
  private liveAt = 0;
  private loadedAt = 0;
  private pricedAt = 0;
  private loading = false;
  private readonly curves = new Map<string, Curve>();
  /** Listes dépliées : par défaut, seules les plus récentes sont montrées. */
  private readonly unfolded = new Set<string>();

  constructor(private readonly store: Store, private readonly changed: () => void) {}

  /** Dernier état connu, pour ne jamais ouvrir sur un écran vide. */
  async wake(): Promise<void> {
    const s = await this.store.get<unknown>("robot").catch(() => undefined);
    if (isState(s)) this.state = s;
  }

  /** À appeler tant que l'écran est visible : relit l'état toutes les 2 minutes et les prix toutes les 15 secondes. */
  tick(now: number): void {
    if (!this.loading && now - this.loadedAt > 2 * MINUTE) void this.load(now);
    if (this.state && now - this.pricedAt > 15_000) {
      this.pricedAt = now;
      const s = this.state;
      const mints = [...Object.values(s.agents).flatMap((a) => a.positions), ...(s.terrain ?? [])].map((x) => x.mint);
      void fetchPrices([...new Set(mints)]).then((prices) => {
        this.live = new Map([...this.live, ...prices]);
        this.liveAt = Date.now();
        this.changed();
      }).catch(() => undefined); // sans prix en direct, ceux du dernier passage restent affichés
    }
  }

  private async load(now: number): Promise<void> {
    this.loading = true;
    this.loadedAt = now;
    try {
      const s = await fetchState();
      // Le cache de GitHub peut rendre un fichier plus ancien que celui déjà lu.
      if (!this.state || s.version !== this.state.version || s.maj >= this.state.maj) this.state = s;
      this.error = "";
      void this.store.set("robot", this.state).catch(() => undefined);
      this.pricedAt = 0;
    } catch (e) {
      this.error = e instanceof Error && /^(GitHub|Le robot)/.test(e.message) ? e.message : "GitHub est injoignable";
    }
    this.loading = false;
    this.changed();
  }

  unfold(list: string): void {
    this.unfolded.add(list);
  }

  /** Les premières lignes d'une liste, puis un bouton pour voir le reste. */
  private list(name: string, rows: string[], more: (n: number) => string): string {
    const short = !this.unfolded.has(name) && rows.length > SHOWN + 2;
    return `<ul class="liste">${(short ? rows.slice(0, SHOWN) : rows).join("")}</ul>${short ? `<div class="rang"><button class="bouton leger petit" type="button" data-do="deplier" data-id="${name}">${more(rows.length)}</button></div>` : ""}`;
  }

  /** Le robot répond-il ? Sert à la pastille en haut de l'app. */
  status(now: number): [css: string, text: string] {
    if (!this.state) return this.error ? ["non", "Robot injoignable"] : ["", "Chargement"];
    return this.silent(now) ? ["non", "Robot muet"] : ["ok", "Robot actif"];
  }

  private last(): number {
    return (this.state!.passages.at(-1)?.t ?? this.state!.maj) * 1000;
  }

  private silent(now: number): boolean {
    return now - this.last() > SILENT;
  }

  private fresh(now: number): boolean {
    return now - this.liveAt < MINUTE;
  }

  private price(p: { pool: string; cours: number }): number {
    return this.live.get(p.pool)?.price ?? p.cours;
  }

  private agents(): { id: string; nom: string; texte: string; gain: number }[] {
    const s = this.state!;
    const { couts, portefeuille } = s.regles;
    return s.regles.agents.map((a) => ({ ...a, gain: (worth(s.agents[a.id]!, this.live, couts) / portefeuille.depart - 1) * 100 }));
  }

  // ---------------------------------------------------------------- écran

  /** Bandeau : cinq wagons sur leur rail. La ligne de départ est au milieu, à 1 SOL. */
  race(now: number): string {
    const s = this.state;
    const next = s && nextPass(this.last(), now);
    if (!s) return `<h2>Le robot</h2><p>Il joue sur GitHub, jour et nuit, avec de l'argent fictif.</p>`;
    const rows = this.agents().sort((a, b) => b.gain - a.gain);
    const wide = Math.max(5, ...rows.map((r) => Math.abs(r.gain) * 1.12));
    const lane = (r: (typeof rows)[number]) => {
      const x = 50 + (r.gain / wide) * 44;
      const n = s.agents[r.id]!;
      return `<li data-k="${r.id}"><button type="button" data-do="agent" data-id="${r.id}"${r.id === CHANCE ? ` class="sort"` : ""}>
        <span class="qui"><b>${esc(r.nom)}</b><small>${n.bilan.n ? many(n.bilan.n, "trade fini", "trades finis") : n.positions.length ? many(n.positions.length, "position") : "guette un token"}</small></span><strong class="n">${arrow(r.gain)}${spct(r.gain)}</strong>
        <span class="voie"><svg viewBox="0 0 34 20" aria-hidden="true" style="left:${x.toFixed(1)}%">${WAGON}</svg></span></button></li>`;
    };
    return `<h2>La course des ${NUMBERS[rows.length] ?? rows.length} agents</h2>
      <p>Chacun part avec ${num(s.regles.portefeuille.depart)}\u00a0SOL fictif, sur de vrais tokens pump.fun.</p>
      <ol class="course">${rows.map(lane).join("")}</ol>
      <p class="depart"><span>départ</span></p>
      <p class="passage">${this.silent(now) ? `Dernier passage ${since(this.last(), now)}.` : `Dernier passage ${since(this.last(), now)}, prochain ${next ? `vers ${clock(next)}` : "d'un moment à l'autre"}.`}</p>`;
  }

  html(now: number, caged: string): string {
    const s = this.state;
    if (!s) {
      const why = caged || (this.error ? `${esc(this.error)}. Nouvel essai dans deux minutes.` : "");
      return why ? `<p class="avis plein alerte" role="status"><span><b>Robot illisible.</b> ${why}</span></p>` : `<p class="libre">Lecture du robot…</p>`;
    }
    const warn = this.silent(now)
      ? `<p class="avis plein alerte" role="status"><span><b>Le robot ne passe plus depuis ${lasting(now - this.last())}.</b> GitHub l'a peut-être mis en pause. Ouvre <a href="${REPO}/actions" target="_blank" rel="noopener">l'onglet Actions</a> pour voir pourquoi.</span></p>`
      : this.error ? `<p class="avis plein alerte" role="status"><span><b>${esc(this.error)}.</b> Voici le dernier état connu.</span></p>` : "";
    const v = robotVerdict(s, now);
    const by = v.eta ? `, premier avis vers le ${day(v.eta).replace(/\.$/, "")}` : "";
    const lost = v.lost.length === 1 ? "Un agent éliminé" : `${capital(NUMBERS[v.lost.length] ?? String(v.lost.length))} agents éliminés`;
    const title = { départ: "La course commence", "trop tôt": "Trop tôt pour juger", partiel: lost, perdant: "Aucun agent ne gagne", "pas prouvé": "Pas encore prouvé", prometteur: "Prometteur, mais fictif" }[v.state];
    const text = {
      départ: `Un trade dure 6 heures au plus : les premiers résultats arrivent dans la journée.`,
      "trop tôt": `L'agent le plus rapide a fini ${many(v.n, "trade")} sur les ${v.goal} nécessaires${by}.`,
      partiel: `${esc(list(v.lost))} ${v.lost.length > 1 ? "perdent" : "perd"} de façon sûre, même avec la marge d'erreur. ${esc(list(v.open))} ${v.open.length > 1 ? "restent" : "reste"} en course\u00a0: ${many(v.n, "trade fini", "trades finis")} sur les ${v.goal} nécessaires${by}.`,
      perdant: "Même avec la marge d'erreur, chaque trade perd en moyenne. Il faut d'autres règles.",
      "pas prouvé": v.best ? `Le meilleur, « ${esc(v.best.nom)} », fait ${spct(v.best.mean)} par trade, à ${pct(v.best.margin, 1)} près. La chance suffit encore à l'expliquer.` : "",
      prometteur: v.best ? `« ${esc(v.best.nom)} » gagne ${spct(v.best.mean)} par trade en moyenne, même avec la marge d'erreur. C'est encore de l'argent fictif : le réel fera sans doute moins bien.` : "",
    }[v.state];
    const open = this.holdings();
    const trades = this.finished();
    return `${warn}<div class="col">
      <section class="verdict o1"><h2>${title}</h2><p>${text}</p><div class="jalon" role="img" aria-label="${v.n} trades sur ${v.goal}"><i style="width:${Math.min(100, (v.n / v.goal) * 100).toFixed(1)}%"></i></div></section>
      ${this.margins()}
      ${this.stops()}
      <section class="o4"><h2>${trades.length ? "Derniers trades finis" : "Aucun trade fini"}</h2>${trades.length ? this.list("trades", trades.slice(0, 40).map((t) => this.tradeRow(t.trade, t.who.join(", "))), (n) => `Voir les ${n} derniers trades`) : `<p class="libre">Le robot vend à +${s.regles.sortie.gainPct}\u00a0%, à −${s.regles.sortie.stopPct}\u00a0%, ou au bout de ${s.regles.sortie.dureeMaxH} heures.</p>`}</section></div>
      <div class="col">
      <section class="o2"><h2>${open.length ? many(open.length, "position ouverte", "positions ouvertes") : "Aucune position ouverte"}</h2>
        ${open.length ? `<p class="note">${this.fresh(now) ? "Prix en direct. Résultat si tout était vendu maintenant, frais compris." : "Prix du dernier passage du robot."}</p>${this.list("positions", open.map((o) => this.holdingRow(o.position, o.who.join(", "), now)), (n) => `Voir les ${n} positions`)}` : ""}</section>
      ${s.terrain?.length ? `<section class="o5"><h2>Les vrais tokens du moment</h2><p class="note">Diplômés de pump.fun depuis moins de 3 jours, et très échangés en ce moment. Le robot choisit parmi eux.</p>${this.list("tokens", s.terrain.map((t) => this.tokenRow(t, now)), (n) => `Voir les ${n} tokens`)}</section>` : ""}</div>
      <section class="plein o9"><h2>Comment il joue</h2>
        <ul class="agents">${s.regles.agents.map((a) => `<li><b>${esc(a.nom)}.</b> ${esc(a.texte)}</li>`).join("")}</ul>
        <p class="note">Tous achètent au plus un token par passage, avec ${pct(s.regles.portefeuille.misePct)} de leur solde, et vendent de la même façon. Sont comptés : ${pct(s.regles.couts.fraisPct, 2)} de frais et ${pct(s.regles.couts.glissementPct)} de glissement par sens, et une minute de retard à l'achat. Un stop est vendu au pire prix de sa minute, car beaucoup de ces tokens s'effondrent d'un coup. Ce sont des règles fixes, pas une IA. Elles ont été écrites avant le premier trade, et le hasard sert de juge : un agent qui ne fait pas mieux ne sait rien.</p>
        <p class="note">Il tourne sur GitHub, sans ton téléphone ni ta clé. Pour l'arrêter : <a href="${REPO}/actions/workflows/robot.yml" target="_blank" rel="noopener">page du robot</a>, menu «\u00a0…\u00a0», «\u00a0Disable workflow\u00a0». Prix fournis par <a href="https://www.geckoterminal.com" target="_blank" rel="noopener">GeckoTerminal</a> et <a href="https://dexscreener.com" target="_blank" rel="noopener">DexScreener</a>.</p></section>`;
  }

  /** Gain moyen par trade et marge d'erreur, comparés au hasard et au marché entier. */
  private margins(): string {
    const s = this.state!;
    const all = [
      ...s.regles.agents.map((a) => ({ nom: a.nom, b: s.agents[a.id]!.bilan, quiet: a.id === CHANCE })),
      { nom: "Tous les tokens", b: s.marche, quiet: true },
    ].map((r) => ({ ...r, ...average(r.b) }));
    const rows = all.filter((r) => r.margin !== null);
    if (rows.length === 0) return "";
    const wide = Math.min(110, Math.max(10, ...rows.map((r) => Math.abs(r.mean) + r.margin!)));
    const x = (v: number) => 50 + (Math.max(-wide, Math.min(wide, v)) / wide) * 50;
    return `<section class="o3"><h2>Gain moyen par trade</h2><p class="note">Le point est la moyenne, le trait sa marge d'erreur. Un agent gagne pour de bon quand tout son trait est à droite du zéro.</p>
      <ul class="marges">${rows.map((r) => `<li${r.quiet ? ` class="sort"` : ""}><span>${esc(r.nom)}<small class="n">${many(r.b.n, "trade")}</small></span>
        <span class="zero"><i style="left:${x(r.mean - r.margin!).toFixed(1)}%;right:${(100 - x(r.mean + r.margin!)).toFixed(1)}%"></i><b style="left:${x(r.mean).toFixed(1)}%"></b></span>
        <span class="n">${spct(r.mean)}<small>± ${num(r.margin!, 1)}</small></span></li>`).join("")}</ul></section>`;
  }

  /** Les mêmes achats, vendus avec un stop fixe ou un stop qui suit le prix. */
  private stops(): string {
    const s = this.state!;
    const { sortie, suiveur } = s.regles;
    if (!suiveur || !s.marcheSuiveur?.n) return "";
    const rows = [...s.regles.agents.map((a) => [a.nom, s.agents[a.id]!.bilan, s.agents[a.id]!.bilanSuiveur] as const), ["Tous les tokens", s.marche, s.marcheSuiveur] as const].filter(([, a, b]) => a.n && b?.n);
    const cell = (mine: number, other: number) => `<td${mine > other ? ` class="mieux"` : ""}>${spct(mine)}</td>`;
    return `<section class="o3"><h2>Stop fixe ou suiveur ?</h2><p class="note">Les mêmes achats, vendus de deux façons. Fixe : à +${sortie.gainPct} % ou à −${sortie.stopPct} %. Suiveur : à +${suiveur.gainPct} %, ou ${suiveur.suiveurPct} % sous le plus haut prix atteint.</p>
      <table class="stops"><thead><tr><th scope="col">Moyenne par trade</th><th scope="col">Fixe</th><th scope="col">Suiveur</th></tr></thead><tbody>${rows.map(([nom, a, b]) => {
        const [x, y] = [average(a).mean, average(b!).mean];
        return `<tr><th scope="row">${esc(nom)}</th>${cell(x, y)}${cell(y, x)}</tr>`;
      }).join("")}</tbody></table></section>`;
  }

  /** Plusieurs agents achètent souvent le même token au même passage : une seule ligne. */
  private holdings(): { position: RobotPosition; who: string[] }[] {
    const out = new Map<string, { position: RobotPosition; who: string[] }>();
    for (const { id, nom } of this.state!.regles.agents) {
      for (const p of this.state!.agents[id]!.positions) {
        const key = `${p.pool}|${p.t}`;
        out.has(key) ? out.get(key)!.who.push(nom) : out.set(key, { position: p, who: [nom] });
      }
    }
    return [...out.values()].sort((a, b) => b.position.t - a.position.t);
  }

  private finished(): { trade: RobotTrade; who: string[] }[] {
    const out = new Map<string, { trade: RobotTrade; who: string[] }>();
    for (const { id, nom } of this.state!.regles.agents) {
      for (const t of this.state!.agents[id]!.trades) {
        const key = `${t.mint}|${t.t}`;
        out.has(key) ? out.get(key)!.who.push(nom) : out.set(key, { trade: t, who: [nom] });
      }
    }
    return [...out.values()].sort((a, b) => b.trade.fin - a.trade.fin);
  }

  private holdingRow(p: RobotPosition, who: string, now: number): string {
    const s = this.state!;
    const v = netPct(p, this.price(p), s.regles.couts);
    const left = (p.t + 60 + s.regles.sortie.dureeMaxH * 3600) * 1000 - now;
    const ratio = this.price(p) / (p.entree ?? p.prix);
    const note = ratio <= 1 - s.regles.sortie.stopPct / 100 ? "stop touché" : ratio >= 1 + s.regles.sortie.gainPct / 100 ? "objectif touché" : left > 0 ? `encore ${lasting(Math.ceil(left / MINUTE) * MINUTE)}` : "vente en attente";
    return `<li data-k="p${esc(p.pool)}${p.t}"><button type="button" data-do="jeton" data-id="${esc(p.pool)}|${p.t}"><span><span class="qui"><b>${esc(p.nom)}</b><small>acheté ${since(p.t * 1000, now)}</small></span><span class="pourquoi">${esc(who)}</span></span><span class="res n">${arrow(v)}${spct(v)}<small>${note}</small></span></button></li>`;
  }

  private tradeRow(t: RobotTrade, who: string): string {
    const v = (t.gain / t.mise) * 100;
    return `<li data-k="t${esc(t.mint)}${t.t}"><button type="button" data-do="jeton" data-id="${esc(t.mint)}|${t.t}"><span><span class="qui"><b>${esc(t.nom)}</b><small>${day(t.fin * 1000)} à ${clock(t.fin * 1000)}</small></span><span class="pourquoi">${esc(who)}</span></span><span class="res n">${arrow(v)}${spct(v)}<small>${esc(t.raison)}</small></span></button></li>`;
  }

  private tokenRow(t: RobotToken, now: number): string {
    const h1 = this.live.get(t.pool)?.h1 ?? t.var[3] ?? null;
    return `<li data-k="j${esc(t.pool)}"><button type="button" data-do="jeton" data-id="${esc(t.pool)}|"><span><span class="qui"><b>${esc(t.nom)}</b><small>diplômé ${since(t.ne * 1000, now)}</small></span><span class="pourquoi">${dollars(t.capi)}, ${many(t.acheteurs, "acheteur")} en 15\u00a0min</span></span><span class="res n">${h1 === null ? "–" : `${arrow(h1)}${spct(h1, 0)}`}<small>en 1 heure</small></span></button></li>`;
  }

  // ---------------------------------------------------------------- fiche d'un agent

  agentHtml(id: string, now: number, head: (title: string) => string): string {
    const s = this.state;
    const a = s?.agents[id];
    const about = s?.regles.agents.find((x) => x.id === id);
    if (!s || !a || !about) return `${head("Agent inconnu")}<p>Cet agent n'existe plus.</p>`;
    const { couts, portefeuille } = s.regles;
    const value = worth(a, this.live, couts);
    const { mean, margin } = average(a.bilan);
    const { n, gagnants, meilleur, pire } = a.bilan;
    return `${head(about.nom)}<section><p>${esc(about.texte)}</p><p class="gros n" style="font-size:46px">${num(value, 3)} <small>SOL fictifs</small></p>
        <p>${arrow(value - portefeuille.depart)}${ssol(value - portefeuille.depart, 3)} depuis le ${day(s.depuis * 1000)}, positions ouvertes comprises.</p></section>
      <section><h3>Valeur du portefeuille</h3><div id="fiche-prix" class="graphe" data-keep></div>${id === CHANCE ? "" : `<p class="legende"><span><i style="background:var(--jeuA)"></i>${esc(about.nom)}</span><span><i style="background:var(--encre2)"></i>Hasard</span></p>`}</section>
      <section><h3>Trades finis</h3><dl class="chiffres">
        <div><dt>Gagnants</dt><dd>${n ? pct((gagnants / n) * 100) : "–"}<small>${num(gagnants)} sur ${num(n)}</small></dd></div>
        <div><dt>Moyenne par trade</dt><dd>${n ? spct(mean) : "–"}<small>${margin === null ? "marge d'erreur après 5 trades" : `à ${pct(margin, 1)} près`}</small></dd></div>
        <div><dt>Meilleur</dt><dd>${meilleur === null ? "–" : spct(meilleur, 0)}</dd></div><div><dt>Pire</dt><dd>${pire === null ? "–" : spct(pire, 0)}</dd></div></dl>
        ${a.ecartes ? `<p class="note">${many(a.ecartes, "trade écarté", "trades écartés")} : prix introuvable.</p>` : ""}</section>
      ${a.positions.length ? `<section><h3>${many(a.positions.length, "position ouverte", "positions ouvertes")}</h3><ul class="liste">${[...a.positions].reverse().map((p) => this.holdingRow(p, `mise ${sol(p.mise, 3)}`, now)).join("")}</ul></section>` : ""}
      ${a.trades.length ? `<section><h3>Derniers trades</h3><ul class="liste">${[...a.trades].reverse().slice(0, 30).map((t) => this.tradeRow(t, ssol(t.gain))).join("")}</ul></section>` : ""}`;
  }

  agentChart(id: string): ChartData {
    const s = this.state!;
    const i = s.regles.agents.findIndex((a) => a.id === id) + 1;
    const c = s.regles.agents.findIndex((a) => a.id === CHANCE) + 1;
    const start = s.regles.portefeuille.depart;
    const line = (k: number): [number, number][] => [[s.depuis * 1000, start], ...s.courbe.map((r): [number, number] => [r[0]! * 1000, r[k]!])];
    const first = s.depuis * 1000;
    return {
      series: [...(id === CHANCE || !c ? [] : [{ name: "Hasard", color: "encre2", points: line(c) }]), { name: s.regles.agents[i - 1]?.nom ?? "", color: "jeuA", points: line(i) }],
      refs: [{ y: start, label: "départ" }], x: (v) => (Date.now() - first < 30 * 60 * MINUTE ? clock(v) : `${day(v)} ${clock(v)}`), y: (v) => num(v, 3),
      title: "Valeur du portefeuille fictif à chaque passage", empty: "La courbe commence au deuxième passage.",
    };
  }

  // ---------------------------------------------------------------- fiche d'un token

  /** `key` : réserve ou adresse du token, puis heure d'achat s'il s'agit d'un trade. */
  private subject(key: string): Subject | null {
    const s = this.state;
    if (!s) return null;
    const [where, t] = key.split("|");
    const agents = Object.values(s.agents);
    if (t) {
      const position = agents.flatMap((a) => a.positions).find((p) => p.pool === where && p.t === Number(t));
      if (position) return { mint: position.mint, pool: position.pool, nom: position.nom, position };
      const trade = agents.flatMap((a) => a.trades).find((x) => x.mint === where && x.t === Number(t));
      if (trade) return { mint: trade.mint, pool: trade.pool ?? "", nom: trade.nom, trade };
    }
    const token = s.terrain?.find((x) => x.pool === where);
    return token ? { mint: token.mint, pool: token.pool, nom: token.nom, token } : null;
  }

  /** La courbe n'est demandée qu'à l'ouverture d'une fiche ; ensuite, le prix en direct la prolonge. */
  openToken(key: string): void {
    const x = this.subject(key);
    if (!x?.pool) return;
    const known = this.curves.get(key);
    if (known === "attente") return;
    if (!known || "error" in known) this.curves.set(key, "attente");
    const until = x.trade ? Math.min(Date.now(), (x.trade.fin + 1800) * 1000) : Date.now();
    void fetchCandles(x.pool, until, 420).then(
      (points) => void this.curves.set(key, { points }),
      (e: unknown) => void this.curves.set(key, { error: e instanceof Error && /Gecko/.test(e.message) ? e.message : "GeckoTerminal est injoignable" }),
    ).then(this.changed);
  }

  tokenHtml(key: string, now: number, head: (title: string) => string): string {
    const x = this.subject(key);
    const s = this.state;
    if (!x || !s) return `${head("Token oublié")}<p>Ce token n'est plus dans le dernier état du robot.</p>`;
    const { sortie, couts } = s.regles;
    const p = x.position;
    const t = x.trade;
    const v = p ? netPct(p, this.price(p), couts) : t ? (t.gain / t.mise) * 100 : null;
    const curve = this.curves.get(key);
    const live = this.live.get(x.pool);
    const about = p
      ? `Achat fictif ${since(p.t * 1000, now)}. Résultat si on vendait maintenant, frais compris. Vente à +${sortie.gainPct}\u00a0%, à −${sortie.stopPct}\u00a0%, ou à ${clock((p.t + 60 + sortie.dureeMaxH * 3600) * 1000)}.`
      : t ? `${SOLD[t.raison] ?? "Vendu"} le ${day(t.fin * 1000)} à ${clock(t.fin * 1000)}, après ${lasting(Math.max(1, Math.round((t.fin - t.t) / 60) - 1) * MINUTE)}. Résultat net de frais.${t.raison === "stop" && v! < -sortie.stopPct - 10 ? ` Le prix s'est effondré trop vite pour sortir à −${sortie.stopPct}\u00a0%.` : ""}` : "";
    const other = t?.suiveur ? `<p class="note">Avec le stop suiveur\u00a0: ${spct((t.suiveur.gain / t.mise) * 100)}, vendu à ${clock(t.suiveur.t * 1000)}.</p>` : "";
    return `${head(x.nom)}<section>${v === null ? "" : `<p class="gros n" style="font-size:46px">${arrow(v)}${spct(v)}</p>`}<p>${about}</p>${other}
        ${x.token ? `<dl class="chiffres"><div><dt>Valeur totale</dt><dd>${dollars(x.token.capi)}</dd></div><div><dt>En 1 heure</dt><dd>${pc(live?.h1 ?? x.token.var[3])}</dd></div>
          <div><dt>En 5 minutes</dt><dd>${pc(live?.m5 ?? x.token.var[0])}</dd></div><div><dt>Échangés en 15\u00a0min</dt><dd>${dollars(x.token.vol)}<small>${many(x.token.acheteurs, "acheteur")}, ${many(x.token.vendeurs, "vendeur")}</small></dd></div></dl>` : ""}</section>
      ${x.pool ? `<section><h3>Vrai prix, minute par minute</h3><div id="fiche-prix" class="graphe" data-keep></div>${curve && typeof curve === "object" && "error" in curve ? `<p class="note">${esc(curve.error)}.</p>` : ""}</section>` : ""}
      <section><p class="adresse">${esc(x.mint)}</p><div class="rang"><a class="bouton leger petit" target="_blank" rel="noopener" href="https://pump.fun/coin/${encodeURIComponent(x.mint)}">Voir sur pump.fun</a>${x.pool ? `<a class="bouton leger petit" target="_blank" rel="noopener" href="https://www.geckoterminal.com/solana/pools/${encodeURIComponent(x.pool)}">Voir sur GeckoTerminal</a>` : ""}<button class="bouton leger petit" type="button" data-do="adresse" data-id="${esc(x.mint)}">Copier l'adresse</button></div></section>`;
  }

  tokenChart(key: string): ChartData | null {
    const x = this.subject(key);
    const curve = this.curves.get(key);
    if (!x) return null;
    const empty = curve === "attente" || !curve ? "Lecture du prix…" : "Pas de courbe pour ce token.";
    const points = curve && typeof curve === "object" && "points" in curve ? curve.points : [];
    const { sortie } = this.state!.regles;
    const bought = x.position ?? x.trade;
    const base = x.position ? (x.position.entree ?? x.position.prix) : x.trade ? x.trade.entree : (points[0]?.[1] ?? 1);
    const rel = (v: number) => (v / base - 1) * 100;
    // Un peu d'avant l'achat, pour voir ce que l'agent a vu.
    const from = bought ? (bought.t - 45 * 60) * 1000 : 0;
    const line = points.filter(([at]) => at >= from).map(([at, v]): [number, number] => [at, rel(v)]);
    const live = this.live.get(x.pool);
    if (!x.trade && live && line.length && this.liveAt > line.at(-1)![0]) line.push([this.liveAt, rel(live.price)]);
    const long = line.length > 1 && line.at(-1)![0] - line[0]![0] > 20 * 60 * MINUTE;
    const top = Math.max(0, ...line.map((q) => q[1]));
    return {
      series: [{ name: bought ? "depuis l'achat" : "depuis le début de la courbe", color: "jeuA", points: line }],
      ...(bought && line.length > 1 ? { refs: [{ y: 0, label: "achat" }, { y: -sortie.stopPct, label: "stop" }, ...(top > sortie.gainPct * 0.4 ? [{ y: sortie.gainPct, label: "objectif" }] : [])] } : {}),
      marks: bought && line.length > 1 ? [{ x: (bought.t + 60) * 1000, y: 0, up: true, text: "achat" }, ...(x.trade ? [{ x: x.trade.fin * 1000, y: rel(x.trade.sortie), up: false, text: "vente" }] : [])] : [],
      x: long ? (v) => `${day(v)} ${clock(v)}` : clock, y: (v) => spct(v, 0), title: `Vrai prix de ${x.nom}`, empty,
    };
  }
}

/** À la minute près : un compte à rebours de secondes distrait pour rien. */
const since = (at: number, now: number): string => (now - at < MINUTE ? "à l'instant" : `il y a ${lasting(Math.floor((now - at) / MINUTE) * MINUTE)}`);
const capital = (x: string): string => x.charAt(0).toUpperCase() + x.slice(1);
const list = (names: string[]): string => names.map((x) => `«\u00a0${x}\u00a0»`).join(", ").replace(/, ([^,]*)$/, " et $1");
const NUMBERS: Record<number, string> = { 2: "deux", 3: "trois", 4: "quatre", 5: "cinq", 6: "six", 7: "sept", 8: "huit" };
const SOLD: Record<string, string> = { stop: "Vendu au stop", objectif: "Vendu à l'objectif", "temps écoulé": "Vendu à la durée maximale" };
const WAGON = `<path class="caisse" d="M1 3.500h25c4 0 7 3 7 7V15a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2z"/><circle cx="8.500" cy="17" r="3"/><circle cx="25.500" cy="17" r="3"/>`;

const dollars = (x: number): string => (x >= 999_500 ? `${num(x / 1e6, 1)}\u00a0M$` : x >= 9950 ? `${num(x / 1000)}\u00a0000\u00a0$` : `${num(x)}\u00a0$`);
const pc = (x: number | null | undefined): string => (x === null || x === undefined ? "–" : `${arrow(x)}${spct(x, 0)}`);
