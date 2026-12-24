import { DemoMarket } from "../core/demo";
import { seeded } from "../core/demoHistory";
import { Engine, type Agent, type Candidate, type Outcome, type SavedRun } from "../core/engine";
import { replay, type Recording, type Replay } from "../core/lab";
import { price, progress } from "../core/math";
import { fingerprint, RULES_A, RULES_B, type Rules } from "../core/rules";
import { judge, statsOf, type Stats } from "../core/stats";
import { Store } from "../core/store";
import type { Position, Trade } from "../core/trader";
import { prove } from "../pump/proof";
import { describe, RpcQueue } from "../pump/rpcQueue";
import { LIMITS } from "../pump/screen";
import { LineChart } from "./chart";
import { demoStart } from "./demoStart";
import { ago, arrow, clock, day, esc, guided, lasting, many, morph, num, pct, signed, sol, spark, spct, ssol } from "./dom";
import { RobotView } from "./robot";
import { Track, type Car, type Drop } from "./track";
import { tokenRows, workbook, type Cell } from "./xlsx";

declare const __VERSION__: string;
const VIEWS = ["robot", "direct", "tokens", "journal", "labo", "fiabilite"] as const;
type View = (typeof VIEWS)[number];
type Sheet = { kind: "token"; mint: string } | { kind: "agent"; id: string } | { kind: "jeton"; id: string } | { kind: "reglages" } | { kind: "activite" } | null;

interface Settings {
  mode: "demo" | "reel";
  rules: Rules;
  awake: boolean;
  /** Nombre de réglages essayés au labo sur les données actuelles. */
  trials: number;
  /** Dernière preuve sur de vrais trades : réussie, échouée, ou jamais lancée. */
  proof?: boolean;
}

/** Forfait gratuit Helius : un million de crédits par mois, donc 33 000 par jour. On en garde un peu de côté. */
const DAILY_CREDITS = 31_200;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
/** Dans Claude, la page vit dans un cadre qui bloque toute connexion vers l'extérieur. */
let caged = window.top !== window.self || /claude/i.test(location.hostname);
const CAPITAL = 1;
const FRESH: Settings = { mode: "demo", rules: RULES_B, awake: true, trials: 0 };

class App {
  private readonly store = new Store();
  private settings: Settings = { ...FRESH };
  private rpcUrl = "";
  private engine: Engine | null = null;
  private market: DemoMarket | null = null;
  private recordings: Recording[] = [];
  private view: View = "robot";
  /** Premier écran : le robot, ou la mesure de l'appareil si elle est en cours. */
  private home: View = caged ? "direct" : "robot";
  private sheet: Sheet = null;
  private filter: Outcome | "tous" | "en cours" = "tous";
  private search = "";
  private draft: Rules = structuredClone(RULES_B);
  private lab: { key: string; rows: { id: "jeuB" | "jeuA" | "perso"; name: string; r: Replay }[] } | null = null;
  private tool: { name: string; text: string; busy: boolean } = { name: "", text: "", busy: false };
  private keyNote = "";
  private confirmErase = false;
  private track: Track | null = null;
  private readonly charts = new Map<string, LineChart>();
  private readonly robot = new RobotView(this.store, () => this.paint(true));
  private lock: WakeLockSentinel | null = null;
  /** Le téléphone a refusé de garder l'écran allumé. */
  private dim = false;
  private lastPaint = 0;
  private lastVersion = -1;
  private lastSave = 0;
  private startedAt = 0;

  async boot(): Promise<void> {
    await this.store.open();
    this.settings = { ...this.settings, ...(await this.store.get<Settings>("settings").catch(() => undefined)) };
    this.draft = structuredClone(this.settings.rules);
    this.rpcUrl = (await this.store.get<string>("rpc").catch(() => "")) ?? "";
    if (this.settings.mode === "reel" && this.rpcUrl && (await this.store.get<boolean>("active").catch(() => false))) this.home = "direct";
    if (!caged) await this.robot.wake();
    this.route();
    addEventListener("hashchange", () => this.route());
    document.addEventListener("click", (e) => this.click(e));
    document.addEventListener("input", (e) => this.input(e));
    document.addEventListener("change", (e) => this.change(e));
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) void this.save();
      else void this.awake();
    });
    addEventListener("pagehide", () => void this.save());
    document.addEventListener("securitypolicyviolation", (e) => {
      if (e.effectiveDirective === "connect-src") caged = true;
    });
    const box = $<HTMLDialogElement>("feuille");
    box.addEventListener("close", () => (this.sheet = null));
    box.addEventListener("click", (e) => {
      if (e.target === box) box.close();
    });
    this.track = new Track($<HTMLCanvasElement>("piste"), (mint) => this.open({ kind: "token", mint }));
    if (this.settings.mode === "reel" && this.rpcUrl) await this.resume();
    else this.startDemo();
    setInterval(() => this.paint(), 250);
    this.paint(true);
  }

  keep(): object {
    return { search: this.search, filter: this.filter, draft: this.draft };
  }

  restore(data: unknown): void {
    const d = data as { search?: string; filter?: App["filter"]; draft?: Rules } | null;
    if (typeof d?.search !== "string" || !d.filter || !d.draft?.exit) return;
    Object.assign(this, { search: d.search, filter: d.filter, draft: d.draft });
    this.paint(true);
  }

  // ---------------------------------------------------------------- moteurs

  private startDemo(): void {
    this.shutdown();
    this.settings.mode = "demo";
    const { saved, recordings, past } = demoStart(this.settings.rules, Date.now());
    this.recordings = recordings;
    // Une minute déjà vécue : des tokens sont en route dès le premier écran.
    this.market = new DemoMarket({ random: seeded(582), headStartS: 56 });
    this.engine = new Engine({
      rpcUrl: "https://demo.invalid/", rules: this.settings.rules, capital: CAPITAL, version: __VERSION__, saved, past,
      connect: this.market.connect, fetchFn: this.market.fetchFn, rps: 30, onRecording: (r) => this.recorded(r),
    });
    this.market.start();
    this.engine.start();
    this.lab = null;
  }

  private startReal(saved?: SavedRun): void {
    // Une nouvelle mesure ne remet pas à zéro les crédits déjà dépensés aujourd'hui.
    const today = this.settings.mode === "reel" ? this.engine?.desk.credits.state.today : undefined;
    this.shutdown();
    this.settings.mode = "reel";
    this.engine = new Engine({
      rpcUrl: this.rpcUrl, rules: this.settings.rules, capital: CAPITAL, version: __VERSION__, ...(saved ? { saved } : {}),
      creditsPerDay: DAILY_CREDITS, ...(today ? { today } : {}), onRecording: (r) => this.recorded(r), onSave: () => void this.save(),
    });
    this.engine.start();
    this.startedAt = Date.now();
    void this.store.set("active", true).catch(() => undefined);
    void this.awake();
  }

  private goReal(): void {
    if (this.settings.mode === "reel") return;
    this.shutdown();
    this.settings.mode = "reel";
    void this.save();
    void this.resume().then(() => this.paint(true));
  }

  /** Vrai marché au chargement : une mesure interrompue par le téléphone reprend toute seule. */
  private async resume(): Promise<void> {
    this.recordings = await this.store.recordings().catch(() => []);
    const run = await this.store.get<SavedRun>("run").catch(() => undefined);
    if (run && (await this.store.get<boolean>("active").catch(() => false))) this.startReal(run);
    else if (run) this.engine = new Engine({ rpcUrl: this.rpcUrl, rules: run.rules, capital: CAPITAL, version: __VERSION__, saved: run });
  }

  private shutdown(): void {
    this.engine?.halt();
    this.market?.stop();
    this.engine = null;
    this.market = null;
    this.lastVersion = -1;
  }

  private recorded(r: Recording): void {
    this.recordings.push(r);
    if (this.recordings.length > 4000) this.recordings.shift();
    if (this.settings.mode === "reel") void this.store.addRecording(r).catch(() => undefined);
  }

  private async save(): Promise<void> {
    this.lastSave = Date.now();
    await this.store.set("settings", this.settings).catch(() => undefined);
    if (this.engine && this.settings.mode === "reel") await this.store.set("run", this.engine.save()).catch(() => undefined);
  }

  private async awake(): Promise<void> {
    const busy = this.tool.busy || (this.settings.mode === "reel" && this.engine?.running);
    if (!this.settings.awake || !busy || document.hidden) return;
    try {
      this.lock ??= await navigator.wakeLock.request("screen");
      this.lock.addEventListener("release", () => (this.lock = null));
      this.dim = false;
    } catch {
      this.lock = null;
      this.dim = true;
    }
  }

  // ---------------------------------------------------------------- navigation et gestes

  private route(): void {
    const wanted = location.hash.slice(1) as View;
    this.view = VIEWS.includes(wanted) ? wanted : this.home;
    for (const v of VIEWS) {
      $(`v-${v}`).hidden = v !== this.view;
      v === this.view ? $(`o-${v}`).setAttribute("aria-current", "page") : $(`o-${v}`).removeAttribute("aria-current");
    }
    scrollTo(0, 0);
    this.paint(true);
  }

  private open(sheet: NonNullable<Sheet>): void {
    this.sheet = sheet;
    this.confirmErase = false;
    this.charts.delete("fiche-prix");
    $("fiche").replaceChildren();
    ($("fiche") as HTMLElement & { lastHtml?: string }).lastHtml = "";
    this.paint(true);
    const box = $<HTMLDialogElement>("feuille");
    if (!box.open) box.showModal();
    box.scrollTop = 0;
  }

  private click(e: Event): void {
    // Toucher l'onglet déjà ouvert ramène en haut, comme dans une app.
    if ((e.target as Element).closest("#onglets [aria-current]")) return scrollTo({ top: 0, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    const b = (e.target as Element).closest<HTMLElement>("[data-do]");
    if (!b) return;
    const { do: what, id = "" } = b.dataset;
    const actions: Record<string, () => unknown> = {
      reglages: () => this.open({ kind: "reglages" }),
      activite: () => this.open({ kind: "activite" }),
      token: () => this.open({ kind: "token", mint: id }),
      agent: () => this.open({ kind: "agent", id }),
      deplier: () => this.robot.unfold(id),
      jeton: () => {
        this.open({ kind: "jeton", id });
        this.robot.openToken(id);
      },
      fermer: () => $<HTMLDialogElement>("feuille").close(),
      vendre: () => {
        this.engine?.sell(id);
        this.toast("Vente fictive demandée");
      },
      filtre: () => (this.filter = id as typeof this.filter),
      demo: () => {
        if (this.settings.mode === "reel" && this.engine?.running) return this.toast("Arrête d'abord la mesure en cours");
        this.startDemo();
        void this.save();
      },
      reel: () => this.goReal(),
      passer: () => {
        this.goReal();
        this.open({ kind: "reglages" });
      },
      demarrer: () => this.startMeasure(),
      arreter: () => this.stopMeasure(),
      tester: () => this.testKey(),
      oublier: () => {
        this.rpcUrl = "";
        this.keyNote = "Clé oubliée.";
        void this.store.set("rpc", "").catch(() => undefined);
      },
      jeu: () => {
        this.draft = structuredClone(id === "A" ? RULES_A : RULES_B);
      },
      adopter: () => this.adopt(),
      preuve: () => this.runTool("Preuve sur de vrais trades"),
      diagnostic: () => this.runTool("Diagnostic"),
      copier: () => this.copy(this.tool.text, "Texte copié"),
      rapport: () => this.copy(this.report(), "Rapport copié"),
      csv: () => this.copy(this.csv(), "Tableau CSV copié"),
      envoyer: () => this.send(),
      adresse: () => this.copy(id, "Adresse copiée"),
      effacer: () => {
        if (!this.confirmErase) return (this.confirmErase = true);
        this.shutdown();
        this.recordings = [];
        this.rpcUrl = "";
        void this.store.clear().then(() => {
          this.settings = { ...FRESH };
          this.startDemo();
          this.toast("Mémoire effacée");
        });
      },
    };
    actions[what ?? ""]?.();
    this.paint(true);
  }

  private input(e: Event): void {
    const el = e.target as HTMLInputElement;
    if (el.id === "chercher") this.search = el.value.trim().toLowerCase();
    if (el.dataset.regle) {
      const v = Number(el.value);
      const x = this.draft.exit;
      const set: Record<string, () => void> = {
        stop: () => (x.stopPct = v), moitie: () => ((x.partialAtPct = v), (x.partialShare = 0.5)), duree: () => (x.maxHoldS = v),
        reflexe: () => (x.reflexPct = v), score: () => (this.draft.entry = { ...this.draft.entry, minScore: v }),
      };
      set[el.dataset.regle]?.();
      Object.assign(this.draft, { id: "perso", label: "Ton réglage" });
    }
    this.paint(true);
  }

  private change(e: Event): void {
    const el = e.target as HTMLInputElement;
    if (el.dataset.regle) this.settings.trials++;
    if (el.id === "allume") {
      this.settings.awake = el.checked;
      if (el.checked) void this.awake();
      else void this.lock?.release();
    }
    void this.save();
  }

  private toast(text: string): void {
    const t = $("toast");
    t.textContent = text;
    t.classList.add("vu");
    setTimeout(() => t.classList.remove("vu"), 2200);
  }

  private async copy(text: string, done: string): Promise<void> {
    if (caged && copyNow(text)) return this.toast(done);
    try {
      await navigator.clipboard.writeText(text);
      this.toast(done);
    } catch {
      this.tool = { name: "À copier à la main", text, busy: false };
      location.hash = "fiabilite";
      this.toast("Copie bloquée : sélectionne le texte affiché");
    }
  }

  /** Rapport, trades et courbes enregistrées, dans un seul fichier à joindre à une conversation. */
  private async send(): Promise<void> {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
    const blob = await workbook([
      { name: "rapport", rows: this.report().split("\n").map((line) => [line]) },
      { name: "trades", rows: this.tradeRows() },
      { name: "tokens", rows: tokenRows(this.recordings) },
    ]);
    const file = new File([blob], `pumpfun-desk-${stamp}.xlsx`, { type: blob.type });
    if (navigator.canShare?.({ files: [file] })) {
      try {
        return await navigator.share({ files: [file] });
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return; // partage annulé
      }
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    this.toast("Fichier enregistré dans les téléchargements");
  }

  // ---------------------------------------------------------------- actions sur le vrai marché

  private async testKey(): Promise<void> {
    const pasted = $<HTMLInputElement>("cle")?.value.trim();
    if (pasted) {
      const typed = rpcFrom(pasted);
      if (!typed) {
        this.keyNote = "Ce n'est pas une clé Helius. Colle la clé, ou l'adresse complète qui commence par https://";
        return this.paint(true);
      }
      this.settings.proof = undefined;
      this.rpcUrl = typed;
      $<HTMLInputElement>("cle").value = "";
      await this.store.set("rpc", typed).catch(() => undefined);
    }
    if (!this.rpcUrl) return;
    this.keyNote = "Essai en cours…";
    this.paint(true);
    const r = await new RpcQueue({ url: this.rpcUrl, maxAttempts: 1 }).call<number>("getSlot");
    const denied = r.ok ? null : describe(r).match(/\b40[13]\b/);
    this.keyNote = r.ok
      ? `Connexion réussie, Solana répond en ${r.ms}\u00a0ms.`
      : r.kind === "network"
        ? "Échec : Solana est injoignable depuis cette page. Vérifie l'adresse et la connexion internet."
        : denied
          ? `Échec : Helius refuse cette clé (erreur ${denied[0]}). Recopie-la en entier.`
          : `Échec : ${describe(r)}.`;
    this.paint(true);
  }

  private startMeasure(): void {
    if (!this.rpcUrl) return this.open({ kind: "reglages" });
    this.startReal();
    $<HTMLDialogElement>("feuille").close();
    location.hash = "direct";
    this.toast("Mesure démarrée");
  }

  private async stopMeasure(): Promise<void> {
    const e = this.engine;
    if (!e) return;
    this.toast("Vente des positions, puis arrêt");
    await e.stop();
    await this.save();
    await this.store.set("active", false).catch(() => undefined);
    void this.lock?.release();
    this.toast("Mesure arrêtée");
    location.hash = "journal";
    this.route();
  }

  private adopt(): void {
    if (this.settings.mode === "reel" && this.engine?.running) return this.toast("Impossible pendant une mesure : les règles doivent rester figées");
    this.settings.rules = structuredClone(this.draft);
    void this.save();
    if (this.settings.mode === "demo") this.startDemo();
    this.toast("Réglage adopté pour la prochaine mesure");
  }

  private async runTool(name: string): Promise<void> {
    if (this.tool.busy) return;
    if (!this.rpcUrl || this.settings.mode !== "reel") {
      if (name === "Preuve sur de vrais trades" || !this.engine) return this.open({ kind: "reglages" });
    }
    const long = name === "Diagnostic";
    $<HTMLDialogElement>("feuille").close();
    this.tool = { name, text: long ? "En cours, 2 minutes. Garde cet écran ouvert." : "Recherche de tokens récents… Compte 2 à 5 minutes, écran ouvert.", busy: true };
    location.hash = "fiabilite";
    this.route();
    void this.awake();
    let text: string;
    try {
      if (long) text = await this.engine!.desk.diagnostic();
      else {
        const r = await prove(this.rpcUrl, {
          ...(this.engine?.running ? { rpc: this.engine.desk.rpc } : {}),
          onProgress: (done, wanted) => {
            this.tool.text = `${many(done, "token vérifié", "tokens vérifiés")} sur ${wanted}…`;
            this.paint(true);
          },
        });
        text = r.text;
        this.settings.proof = r.ok;
        void this.save();
      }
    } catch (error) {
      text = `Arrêté par une erreur : ${error instanceof Error ? error.message : String(error)}`;
    }
    this.tool = { name, text, busy: false };
    this.paint(true);
  }

  // ---------------------------------------------------------------- affichage

  private paint(force = false): void {
    const now = Date.now();
    const e = this.engine;
    if (!force && e && e.version === this.lastVersion && now - this.lastPaint < 1000) return;
    if (!force && now - this.lastPaint < 240) return;
    this.lastPaint = now;
    this.lastVersion = e?.version ?? -1;
    if (this.settings.mode === "reel" && e?.running && now - this.lastSave > 20_000) void this.save();
    this.status();
    if (this.view === "robot") {
      if (!caged && !document.hidden) this.robot.tick(now);
      morph($("course"), this.robot.race(now));
      morph($("c-robot"), this.robot.html(now, caged ? CAGE : ""));
    }
    if (this.view === "direct") this.direct(now);
    if (this.view === "tokens") morph($("c-tokens"), this.tokensHtml(now));
    if (this.view === "journal") this.journal();
    if (this.view === "labo") this.labo();
    if (this.view === "fiabilite") morph($("c-fiabilite"), this.trustHtml(now));
    if (this.sheet) this.paintSheet(now);
  }

  private status(): void {
    const e = this.engine;
    const healthy = e?.desk.stream.healthy ?? false;
    const [css, text] =
      this.view === "robot" && !caged ? this.robot.status(Date.now())
      : this.settings.mode === "demo" ? ["demo", "Démo"]
      : !e?.running ? ["", "À l'arrêt"]
      : e.stopping ? ["", "Arrêt en cours"]
      : healthy ? ["ok", "En direct"] : ["non", "Reconnexion"];
    const b = $("etat");
    b.className = css!;
    b.lastElementChild!.textContent = text!;
  }

  private chart(id: string): LineChart | null {
    const host = document.getElementById(id);
    if (!host) return null;
    let c = this.charts.get(id);
    if (!c) this.charts.set(id, (c = new LineChart(host)));
    return c;
  }

  private direct(now: number): void {
    const e = this.engine;
    const t = e?.trader;
    const value = t ? t.equity() : CAPITAL;
    const total = t ? value - t.state.start : 0;
    const today = t && t.state.day ? value - t.state.dayStart : 0;
    morph($("solde"), `<p class="gros n">${num(value, 3)}<small>SOL fictifs</small></p>
      <ul class="n"><li>${arrow(total)}${ssol(total, 3)} depuis le départ</li><li>${arrow(today)}${ssol(today, 3)} aujourd'hui</li></ul>`);
    morph($("c-direct"), this.directHtml(now));
    this.scene(now);
  }

  private scene(now: number): void {
    const e = this.engine;
    if (!e || !this.track) return this.track?.set([], 0, []);
    const cars: Car[] = [];
    const drops: Drop[] = [];
    let queue = 0;
    const live = e.candidates.filter((c) => c.stage === "observation" || c.stage === "vérification" || c.stage === "achat");
    const best = live.reduce<Candidate | null>((a, c) => ((c.signal?.score ?? 0) > (a?.signal?.score ?? 24) ? c : a), null);
    for (const c of e.candidates) {
      if (c.stage === "lecture") queue++;
      if ((c.outcome === "refusé" || c.outcome === "illisible") && now - c.doneAt < 3200) drops.push({ id: c.signature, at: c.doneAt, text: `${c.symbol} refusé, ${c.reason}` });
      if (!c.reserves || (c.outcome && !c.recording && !e.trader.find(c.mint))) continue;
      const p = progress(c.reserves);
      const held = e.trader.find(c.mint);
      if (held && held.openedAt !== null) cars.push({ id: c.mint, p, kind: "position", label: `${c.symbol} ${spct((e.trader.gain(held) / held.stake) * 100, 0)}` });
      else if (c.stage === "fini") {
        const sold = c.trade && now - c.trade.closedAt < 5000;
        cars.push({ id: c.mint, p, kind: "suivi", label: sold ? `${c.symbol} vendu ${spct(c.trade!.pnlPct, 0)}` : "", loud: !!sold });
      }
      else cars.push({ id: c.mint, p, kind: "observé", label: c === best ? `${c.symbol}, ${c.signal!.score} sur 100` : "" });
    }
    this.track.set(cars, queue, drops);
  }

  private directHtml(now: number): string {
    const e = this.engine;
    const demo = this.settings.mode === "demo";
    const intro = demo
      ? `<p class="avis plein"><span><b>Démo.</b> Tout est inventé.</span><button type="button" data-do="passer">Vrai marché</button></p>`
      : !e?.running
        ? this.welcome()
        : this.trouble(e, now);
    if (!e) return intro;
    const { state, rules } = e.trader;
    const why = state.halted ? `Arrêt du jour : −${pct(rules.dailyStopPct)} atteint. Reprise demain. D'ici là, les tokens restent enregistrés pour le labo.` : "";
    const free = Math.max(0, rules.maxPositions - state.positions.length);
    const team = AGENTS.map(({ who, name, role, icon }) => {
      const n = e.notes.find((x) => x.who === who);
      return `<li>${icon}<b>${name}</b><time>${n ? ago(n.at, now) : ""}</time><p>${n ? esc(n.text) : role}</p></li>`;
    }).join("");
    const recent = e.candidates.filter((c) => c.mint && c.outcome !== "exclu").slice(0, 6);
    return `${intro}<div class="col">
      <section class="o1"><h2>${state.positions.length === 0 ? "Aucune position ouverte" : state.positions.length === 1 ? "Une position ouverte" : `${state.positions.length} positions ouvertes`}</h2>
        <div class="tickets">${state.positions.map((p) => this.ticket(p, now)).join("")}${
          free > 0 ? `<p class="libre" data-k="libre">${why || `${free === 1 ? "Une place libre" : `${free} places libres`}. Mise : ${pct(rules.stakePct)} du solde, soit ${sol(e.trader.stake(), 3)}.`}</p>` : ""
        }</div></section>
      ${recent.length ? `<section class="o3"><h2>Derniers tokens examinés</h2><ul class="liste">${recent.map((c) => this.row(c, now)).join("")}</ul>
        <div class="rang"><a class="bouton leger petit" href="#tokens">Voir tous les tokens</a></div></section>` : ""}</div>
      <div class="col"><section class="o2"><h2>Ce que fait l'équipe</h2><p class="note">Six modules automatiques, sans IA : avec les mêmes données, ils prennent toujours les mêmes décisions.</p>
        <ul class="equipe">${team}</ul><div class="rang"><button class="bouton leger petit" type="button" data-do="activite">Voir toute l'activité</button></div></section></div>`;
  }

  /** Vrai marché : si rien n'arrive, dire pourquoi et quoi faire. */
  private trouble(e: Engine, now: number): string {
    const [socket] = e.desk.sockets();
    const say = (title: string, text: string) => `<p class="avis plein alerte" role="status"><span><b>${title}</b> ${text}</span></p>`;
    if (!socket) return "";
    const quiet = now - Math.max(socket.lastMessageAt ?? 0, this.startedAt);
    const cut = socket.cuts[socket.cuts.length - 1];
    if (!e.desk.stream.healthy && quiet > 8000) {
      return say(`Plus de nouvelles de Solana depuis ${lasting(quiet)}.`, `L'app se reconnecte toute seule.${cut ? ` Dernière coupure : ${esc(cut.reason)}${cut.code ? `, code ${cut.code}` : ""}.` : ""}${quiet > 60_000 ? " Vérifie la connexion internet, puis la clé dans les réglages." : ""}`);
    }
    const refused = e.desk.stream.refused;
    if (refused.length) return say("Helius refuse un abonnement.", `${esc(refused[refused.length - 1])}. Les nouveaux tokens n'arrivent pas : vérifie ton forfait Helius.`);
    const cap = e.desk.credits.budget(1);
    if (cap) return say("Pause pour économiser tes crédits Helius.", `${esc(cap[0]!.toUpperCase() + cap.slice(1))}. Les positions ouvertes restent suivies.`);
    if (this.dim) return say("L'écran risque de se verrouiller.", "Ce téléphone refuse de le garder allumé. Dans ses réglages, mets le verrouillage automatique sur « Jamais » le temps de la mesure.");
    return "";
  }

  /** Vrai marché, mesure arrêtée : une seule chose à faire à la fois. */
  private welcome(): string {
    const card = (title: string, text: string, action: string) => `<section class="verdict plein"><h2>${title}</h2><p>${text}</p><div class="rang">${action}</div></section>`;
    if (caged) return card("Ici, pas de vrai marché", CAGE, `<button class="bouton" type="button" data-do="demo">Revenir à la démonstration</button>`);
    if (!this.rpcUrl) return card("Il manque ta clé Helius", "Elle permet de lire les vrais tokens pump.fun. Elle reste dans ce navigateur, sur cet appareil.", `<button class="bouton fort" type="button" data-do="reglages">Entrer ma clé</button>`);
    if (!this.settings.proof) {
      return card(
        this.settings.proof === false ? "La preuve a échoué" : "D'abord, vérifie les données",
        this.settings.proof === false
          ? "Certains trades sont mal lus : une mesure ne vaudrait rien. Copie le texte de la preuve et envoie-le à Claude, ou relance-la."
          : "L'app relit 10 vrais tokens pump.fun en entier et contrôle chaque trade. Compte 2 à 5 minutes, écran ouvert.",
        `<button class="bouton fort" type="button" data-do="preuve"${this.tool.busy ? " disabled" : ""}>Lancer la preuve</button><button class="bouton leger" type="button" data-do="demarrer">Démarrer la mesure</button>`,
      );
    }
    return card("Prêt à mesurer", "L'app achète et vend avec 1 SOL fictif sur les vrais tokens pump.fun. Garde cette page ouverte, l'appareil branché et en Wi-Fi : si l'écran se verrouille, la mesure se met en pause.", `<button class="bouton fort" type="button" data-do="demarrer">Démarrer la mesure</button>`);
  }

  private ticket(p: Position, now: number): string {
    const e = this.engine!;
    const c = e.find(p.mint);
    if (p.openedAt === null) {
      return `<article class="ticket" data-k="${esc(p.mint)}"><p class="haut"><b>${esc(p.symbol)}</b><span>${esc(p.name)}</span></p><p>Achat en cours, ${sol(p.stake, 3)}…</p></article>`;
    }
    const gain = e.trader.gain(p);
    const change = (gain / p.stake) * 100;
    const { stopPct, maxHoldS, partialAtPct } = e.rules.exit;
    const left = maxHoldS > 0 ? p.openedAt + maxHoldS * 1000 - now : 0;
    const from = c ? p.openedAt - c.bornAt - 20_000 : 0;
    const prices = (c?.ticks ?? []).filter((k) => k.t >= from).map(price);
    const what = p.order?.kind === "vente" ? "Vente en cours…" : maxHoldS > 0 ? `Vente au plus tard dans ${lasting(left)}` : "Sans durée maximale";
    return `<article class="ticket" data-k="${esc(p.mint)}">
      <button class="haut" type="button" data-do="token" data-id="${esc(p.mint)}"><b>${esc(p.symbol)}</b><span>${esc(p.name)}</span><strong class="n">${arrow(change)}${spct(change)}</strong></button>
      ${guided(prices, [{ v: p.entryPrice, name: "achat" }, { v: p.entryPrice * (1 - stopPct / 100), name: "stop" }])}
      <div class="jauge"><i style="width:${maxHoldS > 0 ? Math.max(0, Math.min(100, (left / (maxHoldS * 1000)) * 100)).toFixed(1) : 100}%"></i></div>
      <div class="fin"><span><span class="n">${ssol(gain)}</span><small>${what}${p.halfDone ? `, moitié vendue à +${partialAtPct}\u00a0%` : ""}</small></span>
      <button type="button" data-do="vendre" data-id="${esc(p.mint)}"${p.order?.kind === "vente" ? " disabled" : ""}>Vendre</button></div></article>`;
  }

  private row(c: Candidate, now: number): string {
    const held = this.engine?.trader.find(c.mint);
    const result = c.trade
      ? `<span class="n">${arrow(c.trade.pnl)}${spct(c.trade.pnlPct)}</span><small>${c.trade.reason}</small>`
      : held ? `<span class="puce achat">En position</span>`
      : c.outcome ? `<span class="puce">${NAMES[c.outcome]}</span>`
      : `<span class="puce vif n">${c.signal ? `${c.signal.score} sur 100` : "Lecture"}</span>`;
    const why = c.trade ? `acheté puis vendu` : c.outcome ? c.reason : c.stage === "vérification" ? "vérification des trades" : c.reason || (c.signal ? `${many(c.signal.buyers, "acheteur")}, courbe à ${pct(c.signal.curvePct, 1)}` : "");
    return `<li data-k="${esc(c.signature)}"><button type="button" data-do="token" data-id="${esc(c.mint)}"><span><span class="qui"><b>${esc(c.symbol)}</b><small>${esc(c.name)}, ${ago(c.bornAt, now)}</small></span><span class="pourquoi">${esc(why)}</span></span>${c.ticks.length > 7 ? spark(c.ticks.map(price), 76, 30) : ""}<span class="res">${result}</span></button></li>`;
  }

  private tokensHtml(now: number): string {
    const e = this.engine;
    if (!e) return EMPTY;
    const o = e.desk.outcomes.state;
    const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
    const { trades, positions, misses } = e.trader.state;
    const bought = trades.length + positions.filter((p) => p.openedAt !== null).length;
    const rows = [
      { name: "Vus", n: sum(o.excluded) + sum(o.killedAtCreation) + sum(o.killedOnFlow) + sum(o.blind) + o.passed + o.quiet + o.ignored, css: "tout" },
      ...(o.ignored ? [{ name: "Non suivis", n: o.ignored, css: "" }] : []),
      { name: "Exclus", n: sum(o.excluded), css: "" },
      { name: "Refusés", n: sum(o.killedAtCreation) + sum(o.killedOnFlow), css: "" },
      { name: "Illisibles", n: sum(o.blind), css: "" },
      { name: "Sans signal", n: Math.max(0, o.passed + o.quiet - bought - misses.length), css: "" },
      { name: "Achats ratés", n: misses.length, css: "" },
      { name: "Achetés", n: bought, css: "on" },
    ];
    const max = Math.max(1, rows[0]!.n);
    const reasons = Object.entries({ ...o.excluded, ...merge(o.killedAtCreation, o.killedOnFlow) }).sort((a, b) => b[1] - a[1]).slice(0, 4);
    const filters: [typeof this.filter, string][] = [["tous", "Tous"], ["en cours", "En cours"], ["acheté", "Achetés"], ["sans signal", "Sans signal"], ["refusé", "Refusés"], ["illisible", "Illisibles"], ["exclu", "Exclus"]];
    const list = e.candidates.filter((c) => {
      if (this.filter === "en cours" ? c.outcome !== null : this.filter !== "tous" && c.outcome !== this.filter) return false;
      return !this.search || `${c.symbol} ${c.name} ${c.mint}`.toLowerCase().includes(this.search);
    });
    return `<section class="o1"><h2>${many(bought, "token acheté", "tokens achetés")} sur ${num(rows[0]!.n)} vus</h2>
        <ul class="entonnoir">${rows.map((r) => `<li class="${r.css}">${r.name}<span class="n"><i style="width:${((r.n / max) * 78).toFixed(1)}%"></i>${num(r.n)}</span></li>`).join("")}</ul>
        <p class="note">Premières raisons de rejet : ${reasons.map(([k, n]) => `${esc(k)} (${num(n)})`).join(", ") || "aucune"}.${o.ignored ? " Non suivis : laissés de côté au hasard, pour économiser tes crédits Helius." : ""}</p></section>
      <section class="o2"><div class="filtres" role="group" aria-label="Filtrer">${filters.map(([id, name]) => `<button type="button" data-do="filtre" data-id="${id}" aria-pressed="${this.filter === id}">${name}</button>`).join("")}</div>
        <input class="champ" id="chercher" type="search" placeholder="Nom, symbole ou adresse" aria-label="Chercher un token" value="${esc(this.search)}" autocomplete="off">
        ${list.length ? `<ul class="liste">${list.slice(0, 60).map((c) => this.row(c, now)).join("")}</ul>` : `<p class="libre">Aucun token ne correspond. ${this.filter !== "tous" ? "Essaie le filtre « Tous »." : "Les nouveaux arrivent en quelques secondes."}</p>`}
        ${list.length > 60 ? `<p class="note">Les 60 plus récents sur ${list.length}.</p>` : ""}</section>`;
  }

  private journal(): void {
    const e = this.engine;
    if (!e) return morph($("c-journal"), EMPTY);
    const { trades, start, misses, positions } = e.trader.state;
    const s = statsOf(trades, start, misses);
    const j = judge(s);
    const about = [
      s.misses ? `Frais de ${many(s.misses, "achat raté", "achats ratés")} compris : ${ssol(-s.missedCost, 3)}.` : "",
      positions.length ? "Les positions ouvertes ne comptent pas encore." : "",
    ].join(" ").trim();
    const title = { "trop tôt": "Trop tôt pour juger", perdant: "Ces règles perdent", "pas prouvé": "Pas encore prouvé", prometteur: "Prometteur, mais fictif" }[j.state];
    const goal = s.count < 200 ? 200 : 500;
    const big = Math.max(0.0001, ...s.reasons.map((r) => Math.abs(r.pnl)));
    const list = [...trades].reverse().slice(0, 40);
    morph($("c-journal"), `<div class="col"><section class="verdict o1"><h2>${title}</h2><p>${j.text}</p><div class="jalon" role="img" aria-label="${s.count} trades sur ${goal}"><i style="width:${Math.min(100, (s.count / goal) * 100).toFixed(1)}%"></i></div></section>
      <section class="o3"><dl class="chiffres">
        <div><dt>Trades gagnants</dt><dd>${s.count ? pct((s.wins / s.count) * 100) : "–"}<small>${num(s.wins)} sur ${num(s.count)}</small></dd></div>
        <div><dt>Moyenne par trade</dt><dd>${s.count ? ssol(s.mean) : "–"}<small>${s.margin === null ? "marge d'erreur après 10 trades" : `à ${num(s.margin, 4)} près`}</small></dd></div>
        <div><dt>Sans les 5 meilleurs</dt><dd>${s.count ? ssol(s.withoutBest5, 3) : "–"}<small>un gain doit survivre à ce test</small></dd></div>
        <div><dt>Frais payés</dt><dd>${sol(s.fees, 3)}<small>pump.fun et transactions</small></dd></div>
        <div><dt>Plus forte baisse</dt><dd>${sol(s.drawdown, 3)}<small>depuis un sommet</small></dd></div>
        <div><dt>Gains pour 1 SOL perdu</dt><dd>${s.factor === null ? "–" : num(s.factor, 2)}<small>au-dessus de 1, on gagne</small></dd></div></dl></section></div>
      <div class="col"><section class="o2"><h2>${s.count === 0 ? "Aucun trade terminé" : `${ssol(s.pnl, 3)} en ${many(s.count, "trade")}`}</h2>${about ? `<p class="note">${about}</p>` : ""}<div id="g-solde" class="graphe" data-keep></div></section>
      ${s.reasons.length ? `<section class="o4"><h2>Comment les trades se terminent</h2><ul class="barres">${s.reasons.map((r) => `<li><span>${esc(r.reason)} <small class="n">(${r.count})</small></span>${bar(r.pnl, big, ssol(r.pnl, 3))}</li>`).join("")}</ul></section>` : ""}</div>
      <section class="plein o9"><h2>Tous les trades</h2>${s.dropped ? `<p class="note">${many(s.dropped, "trade écarté", "trades écartés")} des résultats (${ssol(s.droppedPnl, 3)}) : prix absent trop longtemps, ou app fermée.</p>` : ""}
        <ul class="liste">${list.map((t) => this.tradeRow(t)).join("") || `<li class="libre">Le premier trade apparaîtra ici.</li>`}</ul>
        <div class="rang"><button class="bouton" type="button" data-do="rapport">Copier le rapport</button><button class="bouton leger" type="button" data-do="csv">Copier le tableau CSV</button></div></section>`);
    const first = Math.min(trades[0]?.openedAt ?? e.startedAt, misses[0]?.at ?? Infinity);
    this.chart("g-solde")?.set({
      series: [{ name: "SOL fictifs", color: "jeuB", points: s.count ? [[first, start], ...s.curve.map((p) => [p.at, p.value] as [number, number])] : [] }],
      refs: [{ y: start, label: `départ ${num(start)}\u00a0SOL` }],
      x: (v) => `${day(v)} ${clock(v)}`.replace(/^(\d+) \S+ /, Date.now() - first < 30 * 3_600_000 ? "" : "$&"), y: (v) => num(v, 3),
      title: "Solde fictif après chaque trade", empty: "La courbe commence au premier trade.",
    });
  }

  private tradeRow(t: Trade): string {
    return `<li data-k="${esc(t.mint)}${t.closedAt}"><button type="button" data-do="token" data-id="${esc(t.mint)}"><span><span class="qui"><b>${esc(t.symbol)}</b><small>${day(t.closedAt)} à ${clock(t.closedAt)}</small></span><span class="pourquoi">${t.reason} après ${lasting(t.closedAt - t.openedAt)}${t.half ? ", moitié vendue avant" : ""}${t.clean ? "" : ", écarté"}</span></span><span class="res n">${arrow(t.pnl)}${spct(t.pnlPct)}<small>${ssol(t.pnl)}</small></span></button></li>`;
  }

  private labo(): void {
    const usable = this.recordings.filter((r) => r.allowed);
    const key = `${usable.length}|${fingerprint(this.draft)}`;
    if (this.lab?.key !== key) {
      const costs = this.settings.rules.costs;
      this.lab = {
        key,
        rows: [
          { id: "jeuB", name: "Jeu B", r: replay(usable, { ...RULES_B, costs, dailyStopPct: 100 }, CAPITAL) },
          { id: "jeuA", name: "Jeu A", r: replay(usable, { ...RULES_A, costs, dailyStopPct: 100 }, CAPITAL) },
          { id: "perso", name: "Ton réglage", r: replay(usable, { ...this.draft, id: "perso", costs, dailyStopPct: 100 }, CAPITAL) },
        ],
      };
    }
    // Tant que rien n'a bougé, « Ton réglage » serait une copie : inutile de la dessiner deux fois.
    const twin = [RULES_B, RULES_A].find((r) => fingerprint({ ...r, id: "" }) === fingerprint({ ...this.draft, id: "" }));
    const rows = this.lab.rows.filter((r) => r.id !== "perso" || !twin);
    const x = this.draft.exit;
    const big = Math.max(0.001, ...rows.flatMap(({ r }) => [Math.abs(r.search.pnl), Math.abs(r.check.pnl)]));
    const slider = (id: string, name: string, v: number, min: number, max: number, step: number, text: string) =>
      `<div class="reglage"><label for="s-${id}">${name}</label><output class="n">${text}</output><input id="s-${id}" data-regle="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${v}" aria-valuetext="${text}"></div>`;
    const same = fingerprint({ ...this.draft, id: "" }) === fingerprint({ ...this.settings.rules, id: "" });
    morph($("c-labo"), `<section class="plein"><h2>Et avec d'autres règles ?</h2><p class="note">Le labo rejoue ${num(usable.length)} tokens enregistrés, avec les mêmes frais, le même délai et les mêmes échecs que le direct, mais sans l'arrêt du jour. ${this.settings.mode === "demo" ? "Ici, ces tokens sont inventés." : ""}</p></section>
      <div class="col"><section class="duel o1">${rows.map(({ id, name, r }) => `<div style="--c:var(--${id})"><h3><i style="background:var(--c)"></i>${name} <small class="n">${r.all.count} trades, ${r.all.count ? pct((r.all.wins / r.all.count) * 100) : "–"} gagnants</small></h3>
          <ul class="barres" style="margin-top:8px"><li><span>Recherche</span>${bar(r.search.pnl, big, ssol(r.search.pnl, 3))}</li><li><span>Vérification</span>${bar(r.check.pnl, big, ssol(r.check.pnl, 3))}</li></ul></div>`).join("")}
        <p class="note">Recherche : les 70\u00a0% les plus anciens, pour choisir. Vérification : les 30\u00a0% les plus récents, pour savoir si le choix tient sur des tokens jamais vus.${twin ? ` Bouge un curseur pour comparer ton propre réglage.` : ""}</p></section>
      <section class="o3"><h2>Ton réglage</h2><div class="rang"><button class="bouton leger petit" type="button" data-do="jeu" data-id="B">Partir du Jeu B</button><button class="bouton leger petit" type="button" data-do="jeu" data-id="A">Partir du Jeu A</button></div>
        <div>${slider("stop", "Vendre si le prix perd", x.stopPct, 5, 50, 1, pct(x.stopPct))}
        ${slider("moitie", "Vendre la moitié à", x.partialAtPct, 0, 200, 10, x.partialAtPct ? `+${pct(x.partialAtPct)}` : "jamais")}
        ${slider("reflexe", "Stop qui suit le plus haut", x.reflexPct, 0, 30, 1, x.reflexPct ? `−${pct(x.reflexPct)}` : "sans")}
        ${slider("duree", "Garder au maximum", x.maxHoldS, 0, 600, 30, x.maxHoldS ? lasting(x.maxHoldS * 1000) : "sans limite")}
        ${slider("score", "Score minimal pour acheter", this.draft.entry.minScore, 40, 90, 1, `${this.draft.entry.minScore} sur 100`)}</div>
        <p class="note">${this.settings.trials < 2 ? "Attention au hasard : en essayant beaucoup de réglages, l'un d'eux paraîtra toujours bon." : `${num(this.settings.trials)} réglages essayés. Plus tu en essaies, plus le meilleur doit sa place au hasard : seule la vérification compte.`}</p>
        <div class="rang"><button class="bouton" type="button" data-do="adopter"${same ? " disabled" : ""}>${same ? "Réglage déjà utilisé" : "Utiliser ce réglage"}</button></div></section></div>
      <div class="col"><section class="colle o2"><div id="g-labo" class="graphe" data-keep></div><p class="legende">${rows.map(({ id, name }) => `<span><i style="background:var(--${id})"></i>${name}</span>`).join("")}</p></section>
      ${this.settings.mode === "reel" ? `<section class="o4"><h2>Chercher de meilleures règles</h2><p class="note">Envoie ces tokens à Claude : il essaie d'autres règles dessus, puis les vérifie sur des tokens qu'elles n'ont jamais vus. ${usable.length < 300 ? `Mieux vaut en avoir 300 : il y en a ${num(usable.length)}.` : ""} Le fichier contient aussi le rapport et les trades, jamais ta clé.</p>
        <div class="rang"><button class="bouton${usable.length < 300 ? " leger" : ""}" type="button" data-do="envoyer"${usable.length ? "" : " disabled"}>Préparer le fichier pour Claude</button></div></section>` : ""}</div>`);
    const first = usable[0]?.createdAt ?? 0;
    this.chart("g-labo")?.set({
      series: rows.map(({ id, name, r }) => ({ name, color: id, points: r.all.count ? [[first, CAPITAL], ...r.all.curve.map((p) => [p.at, p.value] as [number, number])] : [] })),
      refs: [{ y: CAPITAL, label: "départ" }], x: (v) => (Date.now() - first < 30 * 3_600_000 ? clock(v) : day(v)), y: (v) => num(v, 2),
      title: "Solde fictif des trois réglages sur les mêmes tokens", empty: "Le labo se remplit après quelques minutes de vrai marché.",
    });
  }

  private trustHtml(now: number): string {
    const e = this.engine;
    if (!e) return this.toolsHtml();
    const { desk } = e;
    const s = statsOf(e.trader.state.trades, e.trader.state.start, e.trader.state.misses);
    const needed = desk.outcomes.needed;
    const blind = (desk.outcomes.blindRate ?? 1) * 100;
    const started = s.count + s.dropped;
    const lost = started ? (s.dropped / started) * 100 : 0;
    const { free, mended } = desk.feed.facts;
    const born = desk.outcomes.followed + desk.outcomes.state.ignored;
    const spent = desk.credits.usedToday(now);
    const { ok, mismatch } = desk.feed.checks;
    const first = [
      crit("Tokens actifs vérifiés", num(needed), "au moins 200", needed / 200, needed >= 200),
      crit("Tokens illisibles", needed ? pct(blind, 1) : "–", `moins de ${pct(10)}`, needed ? 1 - blind / 100 : 0, needed > 0 && blind < 10),
      crit("Trades recoupés sans écart", mismatch ? many(mismatch, "écart") : num(ok), "au moins 20", ok / 20, ok >= 20 && mismatch === 0),
      crit("Trades écartés, app en pause", started ? pct(lost) : "–", `moins de ${pct(10)}`, started ? 1 - lost / 100 : 0, started > 0 && lost < 10),
      crit("Crédits Helius aujourd'hui", num(spent), "moins de 33\u00a0000", Math.min(1, 33_000 / Math.max(1, spent)), spent < 33_000),
    ];
    const solid = first.every((c) => c.ok);
    const hours = desk.uptime.state.activeMs / 3_600_000;
    const weeks = (now - e.startedAt) / 604_800_000;
    const steps = [
      { name: "Des données fiables", done: solid, html: first.map((c) => c.html).join("") },
      { name: "Une mesure de 24 heures", done: solid && hours >= 24, html: crit("Heures de marche", num(hours, 1), "au moins 24", hours / 24, hours >= 24).html },
      { name: "De meilleures règles, trouvées au labo", done: false, html: crit("Tokens enregistrés", num(this.recordings.length), "au moins 500", this.recordings.length / 500, this.recordings.length >= 500).html },
      { name: "La preuve", done: judge(s).state === "prometteur" && weeks >= 4, html: crit("Trades avec des règles figées", num(s.count), "au moins 500", s.count / 500, s.count >= 500).html + crit("Semaines de mesure", num(weeks, 1), "au moins 4", weeks / 4, weeks >= 4).html },
      { name: "Ta décision", done: false, html: `<li><span>Cette app ne touche jamais à de l'argent réel. Elle n'a ni portefeuille ni clé privée.</span></li>` },
    ];
    const here = steps.findIndex((x) => !x.done);
    return `<div class="col"><section class="o1"><h2>${solid ? "Les données sont fiables" : "Les données ne sont pas encore fiables"}</h2><p class="note">Cinq étapes avant de croire à un résultat. Une étape ne compte que si la précédente est validée.${this.settings.mode === "demo" ? " En démonstration, ces chiffres sont inventés." : ""}</p>
        <ol class="etapes">${steps.map((x, i) => `<li class="${i < here ? "fait" : i === here ? "ici" : ""}"><span class="rond">${i + 1}</span><h3>${x.name}</h3><ul class="criteres">${x.html}</ul></li>`).join("")}</ol></section></div>
      <div class="col"><section class="o2"><h2>Connexion</h2><div>${desk.sockets().map((k) => `<p class="lien"><b class="${k.open ? "ok" : ""}"><i></i>${k.name === "pumpportal" ? "PumpPortal" : k.name === "helius" ? "Helius" : "Solana"} ${k.open ? "connecté" : "coupé"}</b><span>${many(k.messages, "message")}, ${many(k.cuts.length, "coupure")}${k.cuts.length ? `. Dernière à ${clock(k.cuts[k.cuts.length - 1]!.at)} : code ${k.cuts[k.cuts.length - 1]!.code ?? "aucun"}, ${esc(k.cuts[k.cuts.length - 1]!.reason)}` : ""}</span></p>`).join("")}
        <p class="lien"><b class="${desk.rpc.throttled ? "" : "ok"}"><i></i>${many(desk.rpc.counts.ok, "lecture réussie", "lectures réussies")}</b><span>${desk.rpc.throttled ? `${desk.rpc.throttled} refus pour excès de vitesse` : "Aucun refus pour excès de vitesse"}. ${many(desk.feed.sources.logs, "transaction lue", "transactions lues")} gratuitement, ${num(desk.feed.sources.rpc)} avec des crédits.</span></p>
        <p class="lien"><b class="ok"><i></i>${born ? `${pct((desk.outcomes.followed / born) * 100)} des nouveaux tokens suivis` : "Suivi des nouveaux tokens"}</b><span>Tirés au hasard, pour ne jamais dépasser les crédits gratuits d'Helius. ${many(free, "vérification gratuite", "vérifications gratuites")}, ${num(mended)} avec des crédits.</span></p></div></section>
      ${this.toolsHtml()}</div>`;
  }

  /** Contrôles à la demande : la preuve n'a besoin que de la clé, le diagnostic d'une mesure en cours. En tête de page dès qu'il y a un résultat. */
  private toolsHtml(): string {
    const { busy, name, text } = this.tool;
    const off = busy ? " disabled" : "";
    const result = name
      ? `<h3>${esc(name)}</h3><pre>${esc(text)}</pre>${busy ? "" : `<div class="rang"><button class="bouton" type="button" data-do="copier">Copier ce texte</button></div><p class="note">Il ne contient pas ta clé : tu peux l'envoyer à Claude pour le faire vérifier.</p>`}`
      : "";
    return `<section class="o${name ? 0 : 3}"><h2>Vérifier par toi-même</h2>${result}
        <p class="note">La preuve relit 10 vrais tokens en entier et compare chaque trade aux soldes de la blockchain.${this.engine ? " Le diagnostic observe la connexion pendant 2 minutes." : ""}</p>
        <div class="rang"><button class="bouton${name ? " leger" : ""}" type="button" data-do="preuve"${off}>${name && !busy ? "Relancer" : "Lancer"} la preuve</button>${this.engine ? `<button class="bouton leger" type="button" data-do="diagnostic"${off}>Lancer le diagnostic</button>` : ""}</div></section>`;
  }

  // ---------------------------------------------------------------- fiches

  private paintSheet(now: number): void {
    const s = this.sheet!;
    if (s.kind === "reglages") return morph($("fiche"), this.settingsHtml());
    if (s.kind === "agent" || s.kind === "jeton") {
      morph($("fiche"), s.kind === "agent" ? this.robot.agentHtml(s.id, now, head) : this.robot.tokenHtml(s.id, now, head));
      const data = s.kind === "agent" ? this.robot.state?.agents[s.id] && this.robot.agentChart(s.id) : this.robot.tokenChart(s.id);
      if (data) this.chart("fiche-prix")?.set(data);
      return;
    }
    if (s.kind === "activite") {
      return morph($("fiche"), `${head("Toute l'activité")}<section><ul class="liste">${(this.engine?.notes ?? []).slice(0, 120).map((n) => `<li class="controle" style="padding:9px 0"><span>${n.tone ? arrow(n.tone === "bien" ? 1 : -1) : ""}${esc(n.text)}</span><small>${n.who}, ${ago(n.at, now)}</small></li>`).join("") || `<li class="libre">Rien pour l'instant.</li>`}</ul></section>`);
    }
    const c = this.engine?.find(s.mint) ?? this.fromRecording(s.mint);
    if (!c) return morph($("fiche"), `${head("Token oublié")}<p>Ce token est trop ancien : ses détails ne sont plus en mémoire.</p>`);
    morph($("fiche"), this.tokenHtml(c, now));
    const p = this.engine?.trader.find(c.mint);
    const t = c.trade;
    const entry = p?.entryPrice || t?.entryPrice || 0;
    const start = c.ticks[0] ? price(c.ticks[0]) : 1;
    const rel = (x: number) => (x / start - 1) * 100;
    const marks = (p?.marks ?? t?.marks ?? []).map((m) => ({ x: (m.at - c.bornAt) / 1000, y: rel(m.price), up: m.kind === "achat", text: m.kind }));
    const line = c.ticks.map((k): [number, number] => [k.t / 1000, rel(price(k))]);
    const end = line[line.length - 1];
    const until = Math.max(0, ...marks.map((m) => m.x));
    // Sans nouveau trade, le prix ne bouge plus : la courbe continue à plat jusqu'à la vente.
    if (end && until > end[0]) line.push([until, end[1]]);
    const stop = this.engine!.rules.exit.stopPct;
    this.chart("fiche-prix")?.set({
      series: [{ name: "depuis le premier trade", color: "jeuA", points: line }],
      ...(entry ? { refs: [{ y: rel(entry), label: "achat" }, { y: rel(entry * (1 - stop / 100)), label: `stop −${pct(stop)}` }] } : {}),
      marks,
      x: (v) => lasting(v * 1000), y: (v) => `${signed(v)}\u00a0%`, title: `Prix de ${c.symbol} depuis sa création`, empty: "Pas encore de trade.",
    });
  }

  /** Un vieux trade du journal : le token n'est plus en direct, mais sa courbe est enregistrée. */
  private fromRecording(mint: string): Candidate | null {
    const r = this.recordings.find((x) => x.mint === mint);
    if (!r) return null;
    const trade = this.engine?.trader.state.trades.find((t) => t.mint === mint) ?? null;
    const last = r.ticks[r.ticks.length - 1];
    return {
      signature: mint, mint, curve: "", symbol: r.symbol, name: r.name, bornAt: r.createdAt, stage: "fini", outcome: trade ? "acheté" : "sans signal", reason: "",
      signal: null, best: 0, ticks: r.ticks, reserves: last ?? null, snapshot: null, trade, doneAt: r.createdAt, recording: false,
    };
  }

  private tokenHtml(c: Candidate, now: number): string {
    const e = this.engine!;
    const real = this.settings.mode === "reel";
    const p = e.trader.find(c.mint);
    const gain = p && p.openedAt !== null ? e.trader.gain(p) : (c.trade?.pnl ?? null);
    const stake = p?.stake ?? c.trade?.stake ?? 1;
    const line = gain !== null ? `<p class="gros n" style="font-size:46px">${arrow(gain)}${spct((gain / stake) * 100)}</p><p>${ssol(gain)} ${p ? "si on vendait maintenant" : `net de frais. ${SOLD[c.trade!.reason]}.`}</p>` : `<p>${c.outcome ? `<span class="puce">${NAMES[c.outcome]}</span> ${esc(c.reason)}` : "En cours d'observation"}</p>`;
    const s = c.snapshot;
    const limit = (name: string, v: number, max: number) => `<li class="controle ${v > max ? "trop" : ""}"><span>${name}</span><b class="n">${pct(v, 1)} sur ${pct(max)} permis</b><div class="jalon"><i style="width:${Math.min(100, (v / max) * 100).toFixed(1)}%"></i></div></li>`;
    const last = [...c.ticks].reverse().slice(0, 14);
    return `${head(c.symbol)}<section><p><b>${esc(c.name)}</b>, créé ${ago(c.bornAt, now)}</p>${line}
        ${p && p.openedAt !== null ? `<div class="rang"><button class="bouton fort" type="button" data-do="vendre" data-id="${esc(c.mint)}"${p.order?.kind === "vente" ? " disabled" : ""}>Vendre maintenant (fictif)</button></div>` : ""}</section>
      ${c.ticks.length ? `<section><h3>Prix depuis la création</h3><div id="fiche-prix" class="graphe" data-keep></div></section>` : ""}
      ${s ? `<section><h3>Contrôles de sécurité</h3><ul class="criteres">${limit("Part du créateur", s.devPct, LIMITS.dev)}${limit("Dix plus gros wallets", s.top10Pct, LIMITS.top10)}${limit("Achats groupés au lancement", s.bundlePct, LIMITS.bundle)}</ul><p class="note">${many(s.uniqueBuyers, "acheteur différent", "acheteurs différents")}, ${many(s.trades, "trade vérifié", "trades vérifiés")}${s.complete ? ", aucun ne manque" : ""}.</p></section>` : ""}
      ${c.signal ? `<section><h3>Score : ${c.signal.score} sur 100</h3><ul class="criteres">${c.signal.parts.map((q) => `<li class="controle"><span>${q.label} <small>${q.detail}</small></span><b class="n">${num(q.points)} sur ${q.max}</b><div class="jalon"><i style="width:${((q.points / q.max) * 100).toFixed(1)}%"></i></div></li>`).join("")}</ul></section>` : ""}
      ${last.length ? `<section><h3>Derniers mouvements</h3><table><thead><tr><th>Âge</th><th>Sens</th><th>Montant</th></tr></thead><tbody>${last.map((k) => `<tr><td>${lasting(k.t)}</td><td>${arrow(k.side)}${k.side === 1 ? "achat" : "vente"}${k.who === 0 ? " du créateur" : ""}</td><td>${sol(k.sol, 3)}</td></tr>`).join("")}</tbody></table></section>` : ""}
      ${c.mint ? `<section><p class="adresse">${esc(c.mint)}</p><div class="rang"><button class="bouton leger petit" type="button" data-do="adresse" data-id="${esc(c.mint)}">Copier l'adresse</button>${real ? `<a class="bouton leger petit" target="_blank" rel="noopener" href="https://pump.fun/coin/${encodeURIComponent(c.mint)}">Voir sur pump.fun</a><a class="bouton leger petit" target="_blank" rel="noopener" href="https://solscan.io/token/${encodeURIComponent(c.mint)}">Voir sur Solscan</a>` : ""}</div></section>` : ""}`;
  }

  private settingsHtml(): string {
    const { mode, rules, awake } = this.settings;
    const running = mode === "reel" && !!this.engine?.running;
    const x = rules.exit;
    return `${head("Réglages")}
      <section><h3>Marché</h3><div class="filtres" role="group" aria-label="Marché"><button type="button" data-do="demo" aria-pressed="${mode === "demo"}">Démonstration</button><button type="button" data-do="reel" aria-pressed="${mode === "reel"}">Vrai marché</button></div>
        <p class="note">${mode === "demo" ? "Marché inventé, pour découvrir l'app. Rien n'est enregistré." : caged ? CAGE : "Vrais tokens pump.fun, toujours en argent fictif."}</p></section>
      ${mode === "reel" && !caged ? `<section><h3>Clé Helius</h3>
        <label for="cle">${this.rpcUrl ? "Remplacer la clé enregistrée" : "Colle ici ta clé, ou l'adresse RPC complète"}</label>
        <input class="champ" id="cle" type="password" placeholder="Clé Helius" autocomplete="off" autocapitalize="off" spellcheck="false">
        <div class="rang"><button class="bouton petit" type="button" data-do="tester">${this.rpcUrl ? "Tester la connexion" : "Enregistrer et tester"}</button>${this.rpcUrl ? `<button class="bouton leger petit" type="button" data-do="oublier">Oublier la clé</button>` : ""}</div>
        <p class="note" role="status">${esc(this.keyNote) || (this.rpcUrl ? "Une clé est enregistrée sur cet appareil. Elle n'apparaît nulle part." : "Elle reste dans ce navigateur, sur cet appareil. Ne l'envoie à personne.")}</p></section>
      <section><h3>Mesure</h3>${running ? `<p>En cours depuis ${lasting(Date.now() - this.engine!.startedAt)}.</p><div class="rang"><button class="bouton fort" type="button" data-do="arreter">Arrêter la mesure</button></div>` : `${this.settings.proof ? "" : `<p>Vérifie d'abord les données sur 10 vrais tokens. La mesure vient ensuite.</p>`}<div class="rang">${this.settings.proof ? "" : `<button class="bouton fort" type="button" data-do="preuve"${this.rpcUrl && !this.tool.busy ? "" : " disabled"}>Lancer la preuve</button>`}<button class="bouton ${this.settings.proof ? "fort" : "leger"}" type="button" data-do="demarrer"${this.rpcUrl ? "" : " disabled"}>Démarrer une nouvelle mesure</button></div><p class="note">Une mesure repart de 1 SOL fictif.${this.engine ? " La mesure précédente est remplacée : copie d'abord son rapport si tu veux le garder." : ""}</p>`}</section>` : ""}
      <section><h3>Règles utilisées : ${esc(rules.label)}</h3><dl class="regles">${[
          ["Score pour acheter", `${rules.entry.minScore} sur 100 au moins`],
          ["Mise", `${pct(rules.stakePct)} du solde`],
          ["Positions en même temps", `${rules.maxPositions} au plus`],
          ["Stop", `−${pct(x.stopPct)}`],
          ["Stop qui suit le plus haut", x.reflexPct ? `−${pct(x.reflexPct)}` : "sans"],
          ["Vente de la moitié", x.partialAtPct ? `à +${pct(x.partialAtPct)}` : "jamais"],
          ["Vente au plus tard", x.maxHoldS ? `après ${lasting(x.maxHoldS * 1000)}` : "sans limite"],
          ["Arrêt du jour", `−${pct(rules.dailyStopPct)}`],
          ["Frais simulés", `${pct(rules.costs.feePct, 2)} par sens`],
          ["Coût d'une transaction", sol(rules.costs.prioritySol, 3)],
          ["Délai d'exécution", `${num(rules.costs.delayMs / 1000, 1)}\u00a0s`],
          ["Transactions ratées", pct(rules.costs.failPct)],
        ].map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>
        <div class="rang"><a class="bouton leger petit" href="#labo" data-do="fermer">Comparer d'autres règles</a></div></section>
      <section><h3>Appareil</h3><div class="bascule"><label for="allume">Garder l'écran allumé pendant une mesure</label><input id="allume" type="checkbox" role="switch" ${awake ? "checked" : ""}></div>
        <p class="note">${this.store.durable ? `${many(this.recordings.length, "token")} ${mode === "demo" ? "inventés" : "en mémoire"} pour le labo.` : "Ce navigateur refuse la mémoire : tout sera oublié à la fermeture."}</p>
        <div class="rang"><button class="bouton leger petit" type="button" data-do="effacer">${this.confirmErase ? "Confirmer : tout effacer" : "Tout effacer"}</button></div>
        ${this.confirmErase ? `<p class="note">Efface la clé, la mesure et les tokens enregistrés sur cet appareil. Impossible à annuler.</p>` : ""}</section>
      <p class="note">Version ${__VERSION__}. Cette app ne peut pas dépenser d'argent réel : elle n'a ni portefeuille, ni clé privée, ni moyen d'envoyer une transaction.</p>`;
  }

  // ---------------------------------------------------------------- textes à copier

  private report(): string {
    const e = this.engine;
    if (!e) return "Aucune mesure.";
    const s = e.trader.state;
    const all: Stats = statsOf(s.trades, s.start, s.misses);
    return [
      `RAPPORT pumpfun-desk ${__VERSION__}, ${this.settings.mode === "demo" ? "DÉMONSTRATION, chiffres inventés" : "vrai marché, argent fictif"}`,
      `Début ${new Date(e.startedAt).toISOString()}, rapport ${new Date().toISOString()}`,
      `Règles ${fingerprint(e.rules)}`,
      `Solde ${num(e.trader.equity(), 6)} SOL pour ${num(s.start, 3)} au départ, ${s.positions.length} position(s) ouverte(s)`,
      `Trades ${all.count} comptés, ${all.dropped} écartés (${signed(all.droppedPnl, 6)}), ${all.wins} gagnants, ${all.misses} achats ratés (${signed(-all.missedCost, 6)}, compris dans la suite)`,
      `Résultat ${signed(all.pnl, 6)} SOL, moyenne ${signed(all.mean, 6)} (marge ${all.margin === null ? "–" : num(all.margin, 6)}), sans les 5 meilleurs ${signed(all.withoutBest5, 6)}, frais ${num(all.fees, 6)}, baisse maximale ${num(all.drawdown, 6)}`,
      `Sorties : ${all.reasons.map((r) => `${r.reason} ${r.count} (${signed(r.pnl, 4)})`).join(", ") || "aucune"}`,
      `Jugement : ${judge(all).text}`,
      `Tokens enregistrés pour le labo : ${this.recordings.length}`,
      `Crédits du jour : ${Math.round(e.desk.credits.usedToday())} sur ${DAILY_CREDITS}. Part suivie en ce moment : ${pct(e.share * 100)} des tokens achetables, ` +
        `et pour le labo seulement ${pct(e.study.refused * 100)} des refusés, ${pct(e.study.mayhem * 100, 1)} des Mayhem`,
      e.desk.report(),
    ].join("\n");
  }

  private tradeRows(): Cell[][] {
    return [
      ["ouvert", "ferme", "mint", "symbole", "mise", "prix_achat", "prix_vente", "plus_haut", "resultat_sol", "resultat_pct", "frais", "echecs", "moitie_vendue", "raison", "compte"],
      ...(this.engine?.trader.state.trades ?? []).map((t): Cell[] => [
        new Date(t.openedAt).toISOString(), new Date(t.closedAt).toISOString(), t.mint, t.symbol, t.stake, t.entryPrice, t.exitPrice, t.peakPrice,
        t.pnl, t.pnlPct, t.fees, t.failures, String(t.half), t.reason, String(t.clean),
      ]),
    ];
  }

  private csv(): string {
    // Un nom de token ne doit pas pouvoir devenir une formule dans un tableur.
    const quote = (name: string): string => `"${name.replace(/"/g, "'").replace(/^[=+\-@]/, "'$&")}"`;
    return this.tradeRows().map((r, i) => r.map((c, j) => (i > 0 && j === 3 ? quote(String(c)) : c)).join(",")).join("\n");
  }
}

// ---------------------------------------------------------------- morceaux communs

const NAMES: Record<Outcome, string> = { exclu: "Exclu", refusé: "Refusé", illisible: "Illisible", "sans signal": "Sans signal", raté: "Achat raté", acheté: "Acheté" };
const SOLD: Record<Trade["reason"], string> = {
  stop: "Vendu au stop", "stop réflexe": "Vendu au stop qui suit le plus haut", "temps écoulé": "Vendu à la durée maximale", "courbe terminée": "Vendu à la fin de la courbe",
  "vente manuelle": "Vendu à la main", interruption: "Interrompu : l'app a été fermée",
};
const CAGE = "Claude bloque toute connexion de cette page vers l'extérieur. Le vrai marché marche dès que la page est ouverte en dehors de Claude, avec ta clé Helius.";
const EMPTY = `<p class="libre">Aucune mesure pour l'instant. Démarre-la depuis l'écran Direct.</p>`;

const icon = (d: string): string => `<svg viewBox="0 0 32 32" aria-hidden="true">${d}</svg>`;
const AGENTS: { who: Agent; name: string; role: string; icon: string }[] = [
  { who: "éclaireur", name: "L'éclaireur", role: "Repère chaque nouveau token.", icon: icon(`<circle class="c" cx="13" cy="13" r="6"/><circle cx="13" cy="13" r="8.500"/><path d="M19.500 19.500 27 27"/>`) },
  { who: "enquêteur", name: "L'enquêteur", role: "Écarte les arnaques visibles dès la création.", icon: icon(`<path class="c" d="M16 4l10 4v7c0 6.500-4 10.500-10 13z"/><path d="M16 4l10 4v7c0 6.500-4 10.500-10 13-6-2.500-10-6.500-10-13V8z"/>`) },
  { who: "comptable", name: "Le comptable", role: "Vérifie qu'aucun trade ne manque.", icon: icon(`<rect class="c" x="7" y="6" width="18" height="7"/><rect x="6" y="4" width="20" height="24" rx="2"/><path d="M11 18h.1M16 18h.1M21 18h.1M11 23h.1M16 23h.1M21 23h.1M6 13h20"/>`) },
  { who: "analyste", name: "L'analyste", role: "Note l'élan de chaque token, de 0 à 100.", icon: icon(`<rect class="c" x="19" y="7" width="6" height="19"/><path d="M4 27h24M7 27v-7h6v7M13 27V14h6v13M19 27V7h6v20"/>`) },
  { who: "trader", name: "Le trader", role: "Achète et vend, en argent fictif.", icon: icon(`<circle class="c" cx="16" cy="16" r="8"/><circle cx="16" cy="16" r="12"/><path d="M12 13h8l-2-2M20 19h-8l2 2"/>`) },
  { who: "gardien", name: "Le gardien", role: "Fait respecter les limites de risque.", icon: icon(`<path class="c" d="M11 5h10l6 6v10l-6 6H11l-6-6V11z"/><path d="M11 5h10l6 6v10l-6 6H11l-6-6V11zM10.500 16h11"/>`) },
];

const head = (title: string): string =>
  `<div class="entete"><h2 id="titre-feuille">${esc(title)}</h2><button type="button" data-do="fermer" aria-label="Fermer"><svg viewBox="0 0 18 18" aria-hidden="true"><path d="M3 3l12 12M15 3 3 15"/></svg></button></div>`;

/** Clé seule, adresse HTTPS ou adresse WebSocket : on en fait l'adresse RPC. */
function rpcFrom(text: string): string | null {
  if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(text)) return `https://mainnet.helius-rpc.com/?api-key=${text}`;
  const url = text.replace(/^wss:/, "https:");
  return /^https:\/\/[^\s/]+\.?[^\s]*$/.test(url) ? url : null;
}

/** Copie immédiate, pour les cadres où l'API de copie moderne est interdite. */
function copyNow(text: string): boolean {
  const back = document.activeElement as HTMLElement | null;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
  (document.querySelector("dialog[open]") ?? document.body).append(area);
  area.select();
  area.setSelectionRange(0, text.length);
  const ok = document.execCommand("copy");
  area.remove();
  back?.focus({ preventScroll: true });
  return ok;
}

function bar(v: number, max: number, text: string): string {
  return `<div class="axe2"><i class="${v >= 0 ? "g" : "p"}" style="width:${((Math.abs(v) / max) * 50).toFixed(1)}%"></i></div><b class="n">${text}</b>`;
}

function crit(name: string, value: string, goal: string, share: number, ok: boolean): { ok: boolean; html: string } {
  const tick = ok ? `<svg viewBox="0 0 16 16" role="img" aria-label="atteint"><path d="M2.500 8.500l3.500 3.500 7.500-8"/></svg>` : "";
  return { ok, html: `<li class="${ok ? "ok" : ""}"><span>${name}</span><b class="n">${value} <small>(${goal})</small>${tick}</b><div class="jalon"><i style="width:${(Math.max(0, Math.min(1, share || 0)) * 100).toFixed(1)}%"></i></div></li>` };
}

function merge(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a };
  for (const [k, n] of Object.entries(b)) out[k] = (out[k] ?? 0) + n;
  return out;
}

const app = new App();
void app.boot().then(() => {
  // Nouvelle version publiée pendant la lecture : la recherche et le réglage en cours sont rendus. Jamais la clé.
  const hot = (window as unknown as { claude?: { hot?: { snapshot?: (f: () => object) => void; ready?: (f: (data: unknown) => void) => void } } }).claude?.hot;
  hot?.snapshot?.(() => app.keep());
  hot?.ready?.((data) => app.restore(data));
});
