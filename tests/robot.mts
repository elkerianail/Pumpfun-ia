// L'écran Robot dans un vrai navigateur : GitHub, DexScreener et GeckoTerminal sont imités.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import type { RobotState } from "../src/core/robot";
import { fakeState, priceAt } from "./robotEtat";

const here = new URL(".", import.meta.url).pathname;
mkdirSync("captures", { recursive: true });
const site = createServer((_q, r) => void r.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(`${here}../index.html`)));
await new Promise<void>((r) => site.listen(0, r));
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), args: ["--no-sandbox"] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "fr-FR", timezoneId: "Europe/Paris" });
const page = await context.newPage();
const errors: string[] = [];
page.on("console", (m: any) => m.type() === "error" && !/fonts|ERR_|404|429|503/.test(m.text()) && errors.push(m.text()));
page.on("pageerror", (e: any) => errors.push(String(e)));

let state: RobotState | null = fakeState(Date.now());
let down = false;
const hits = { github: 0, prix: 0, courbes: 0, autres: [] as string[] };
const cors = { "access-control-allow-origin": "*" };
await context.route(/^https:/, (r: any) => {
  const u = new URL(r.request().url());
  if (/fonts\.g/.test(u.host)) return r.abort();
  if (u.host === "raw.githubusercontent.com") {
    hits.github++;
    assert.equal(u.pathname, "/elkerianail/Pumpfun-ia/donnees/etat.json");
    return state ? r.fulfill({ headers: cors, contentType: "text/plain", body: JSON.stringify(state) }) : r.fulfill({ status: 404, headers: cors, body: "404" });
  }
  if (down) return r.fulfill({ status: 503, headers: cors, body: "" });
  const pools = u.pathname.split("/");
  if (u.host === "api.dexscreener.com") {
    hits.prix++;
    const now = Date.now() / 1000;
    return r.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify(pools.at(-1)!.split(",").map((m: string) => ({ pairAddress: `R${m.match(/\d+/)![0]}`, priceNative: String(priceAt(`R${m.match(/\d+/)![0]}`, now)), priceChange: { m5: 1, h1: 7 } }))) });
  }
  if (u.host === "api.geckoterminal.com") {
    hits.courbes++;
    const until = Math.floor(Number(u.searchParams.get("before_timestamp")) / 60) * 60;
    return r.fulfill({ headers: cors, contentType: "application/json", body: JSON.stringify({ data: { attributes: { ohlcv_list: Array.from({ length: 420 }, (_, i) => { const p = priceAt(pools[6]!, until - i * 60); return [until - i * 60, p, p, p, p, 1]; }) } } }) });
  }
  hits.autres.push(u.host);
  return r.abort();
});

const text = (sel: string): Promise<string> => page.evaluate((s: string) => document.querySelector(s)?.textContent?.replace(/\s+/g, " ").trim() ?? "", sel);
const count = (sel: string): Promise<number> => page.evaluate((s: string) => document.querySelectorAll(s).length, sel);
const step = (name: string) => console.log(`— ${name}`);
const until = async (what: string, ok: () => Promise<boolean>, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(100)) if (await ok()) return;
  await page.screenshot({ path: "captures/echec.png" });
  throw new Error(`trop long : ${what}`);
};

step("premier lancement : le robot, sans clé ni réglage");
await page.goto(url);
await until("cinq agents en course", async () => (await count(".course li")) === 5);
assert.equal(await text("#etat"), "Robot actif");
await until("prix en direct", async () => /Prix en direct/.test(await text("#c-robot .o2")));
assert.match(await text("#c-robot .verdict"), /Trop tôt pour juger.*12 trades.*200/);
assert.match(await text(".passage"), /il y a 1\d min, prochain vers \d\d:\d\d\./);
assert.equal(await count(".marges li"), 6, "cinq agents et le marché entier");
assert.equal(await count(".stops tbody tr"), 6);
assert.match(await text(".stops tbody"), /Tous les tokens.*−10,0 %/);
assert.equal(await count(".stops .mieux"), 6, "une seule des deux façons de vendre est en gras");
// Deux agents ont acheté le même token au même passage : une seule ligne.
assert.match(await text("#c-robot .o2 h2"), /^19 positions/);
assert.match(await text("#c-robot .o2 .liste"), /Peu de vendeurs, Élan/);
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
assert.equal(overflow, 0, "rien ne dépasse de l'écran");
await page.screenshot({ path: "captures/robot.png", fullPage: true });

step("un nom de token n'est jamais du code");
assert.equal(await count("#v-robot img"), 0);
assert.ok((await page.evaluate(() => document.getElementById("c-robot")!.textContent)).includes("<img src=x"));

step("listes repliées, fiche d'un agent, fiche d'un token");
assert.equal(await count("#c-robot .o2 .liste li"), 6);
await page.click('#c-robot [data-do="deplier"][data-id="positions"]');
await until("liste dépliée", async () => (await count("#c-robot .o2 .liste li")) === 19);
await page.click('.course [data-id="elan"]');
await until("fiche de l'agent", async () => (await count("#fiche-prix .serie")) === 2);
assert.match(await text("#fiche"), /^Élan.*SOL fictifs.*Gagnants.*4 positions ouvertes.*Derniers trades/);
await page.screenshot({ path: "captures/robot-agent.png" });
await page.click('#fiche [data-do="jeton"]');
await until("courbe du token", async () => (await count("#fiche-prix .serie")) === 1 && (await count("#fiche-prix .repere")) === 1);
assert.match(await text("#fiche"), /Achat fictif il y a .*frais compris.*Voir sur pump\.fun/);
assert.equal(hits.courbes, 1, "une seule courbe demandée");
await page.screenshot({ path: "captures/robot-token.png" });
assert.match((await page.getAttribute('#fiche a[href*="pump.fun"]', "href"))!, /^https:\/\/pump\.fun\/coin\/M\d+pump$/);
await page.click('#fiche [data-do="fermer"]');
await page.click('#c-robot .o4 [data-do="jeton"]');
await until("achat et vente marqués", async () => (await count("#fiche-prix .repere")) === 2);
assert.match(await text("#fiche"), /Vendu .* après 4 h 59\. Résultat net de frais.*Avec le stop suiveur : −10,0 %, vendu à \d\d:\d\d/);
await page.click('#fiche [data-do="fermer"]');
await page.click('#c-robot .o5 [data-do="jeton"]');
await until("fiche d'un token du moment", async () => /Valeur totale/.test(await text("#fiche")));
assert.match(await text("#fiche"), /99 000 \$.*En 1 heure\+7 %/);
await page.click('#fiche [data-do="fermer"]');

step("robot muet, puis GitHub en panne : dit clairement, dernier état gardé");
const later = (options: object, minutes: number): RobotState => ({ ...fakeState(Date.now(), options), maj: Math.floor(Date.now() / 1000) + minutes * 60 });
state = later({ quiet: 4 * 3600 }, 1);
await page.reload();
await until("robot muet", async () => (await text("#etat")) === "Robot muet");
assert.match(await text("#c-robot .avis"), /ne passe plus depuis 4 h.*Actions/);
state = later({}, 2);
await page.reload();
await until("robot de retour", async () => (await text("#etat")) === "Robot actif");
// Le cache de GitHub rend parfois un fichier plus ancien : il ne remplace pas le plus récent.
state = later({ quiet: 4 * 3600 }, 0);
const before = hits.github;
await page.reload();
await until("fichier ancien lu", async () => hits.github > before);
await page.waitForTimeout(600);
assert.equal(await text("#etat"), "Robot actif", "un vieux fichier ne remplace pas le plus récent");
state = later({ gain: -70, spread: 15 }, 3);
await page.reload();
await until("nouvel état lu", async () => /−[678]\d(,\d)? %/.test(await text("#c-robot .o4")));
await page.click('#c-robot .o4 [data-do="jeton"]');
await until("effondrement expliqué", async () => /effondré trop vite pour sortir à −35 %/.test(await text("#fiche")));
await page.click('#fiche [data-do="fermer"]');
state = later({ trades: 80, gain: -40, spread: 20 }, 4);
state.agents.calme = fakeState(Date.now(), { trades: 30, gain: 0 }).agents.calme!;
await page.reload();
await until("agents éliminés", async () => /Trois agents éliminés/.test(await text("#c-robot .verdict")));
assert.match(await text("#c-robot .verdict"), /« Élan », « Repli » et « Foule » perdent de façon sûre.*« Peu de vendeurs » reste en course : 30 trades finis sur les 200 nécessaires, premier avis vers le \d+/);
state = null;
down = true;
await page.reload();
await until("panne dite", async () => /GitHub a répondu 404.*dernier état connu/.test(await text("#c-robot .avis")));
assert.equal(await count(".course li"), 5);
assert.match(await text("#c-robot .o2"), /Prix du dernier passage/);
await page.click('#c-robot .o2 [data-do="jeton"]');
await until("courbe en panne", async () => /GeckoTerminal a répondu 503/.test(await text("#fiche")));
await page.click('#fiche [data-do="fermer"]');

step("les autres écrans marchent toujours");
for (const v of ["direct", "tokens", "journal", "labo", "fiabilite", "robot"]) {
  await page.click(`#o-${v}`);
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate((x: string) => document.getElementById(`v-${x}`)!.hidden, v), false);
}
await page.click("#o-direct");
await page.waitForTimeout(400);
assert.equal(await text("#etat"), "Démo");

assert.deepEqual(errors, []);
assert.deepEqual(hits.autres, [], "aucune autre adresse contactée");
console.log("écran Robot : tout est bon", JSON.stringify(hits));
await browser.close();
site.close();
