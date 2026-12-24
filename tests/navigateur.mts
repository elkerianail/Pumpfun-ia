// L'app en « vrai marché », dans un vrai navigateur, contre un faux fournisseur Solana qui parle HTTPS et WSS.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecure } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import { WebSocketServer } from "ws";
import { DemoMarket } from "../src/core/demo";
import { seeded } from "../src/core/demoHistory";

const SECRET = "c1e5ecre-7e57-4000-8000-0123456789ab";
const here = new URL(".", import.meta.url).pathname;
mkdirSync("captures", { recursive: true });
// Certificat jetable : le navigateur exige HTTPS et WSS, comme pour le vrai fournisseur.
const cert = mkdtempSync(`${tmpdir()}/desk-`);
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${cert}/k.pem`, "-out", `${cert}/c.pem`, "-days", "2", "-subj", "/CN=localhost"], { stdio: "ignore" });

const market = new DemoMarket({ random: seeded(9), perMinute: 14, headStartS: 600 });
market.start();
let refuse = 0; // nombre de réponses 429 à donner
let calls = 0;
const secure = createSecure({ key: readFileSync(`${cert}/k.pem`), cert: readFileSync(`${cert}/c.pem`) }, (req, res) => {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST, OPTIONS" };
  if (req.method === "OPTIONS") return void res.writeHead(204, cors).end();
  if (!req.url!.includes(SECRET)) return void res.writeHead(401, cors).end("{}");
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    calls++;
    if (refuse > 0) {
      refuse--;
      return void res.writeHead(429, cors).end("{}");
    }
    const m = JSON.parse(body);
    if (m.method === "getSlot") return void res.writeHead(200, cors).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: market.slot }));
    try {
      const r = await market.fetchFn("", { body } as RequestInit);
      res.writeHead(200, { ...cors, "content-type": "application/json" }).end(await r.text());
    } catch {
      res.destroy();
    }
  });
});
const wss = new WebSocketServer({ server: secure });
wss.on("connection", (ws: any, req: any) => {
  if (!req.url.includes(SECRET)) return ws.close(4001, "clé refusée");
  const s = market.connect("") as any;
  const queue: string[] = [];
  let open = false;
  s.onopen = () => {
    open = true;
    for (const q of queue) s.send(q);
  };
  s.onmessage = (e: any) => ws.readyState === 1 && ws.send(e.data);
  s.onclose = () => ws.terminate();
  ws.on("message", (d: any) => (open ? s.send(String(d)) : queue.push(String(d))));
  ws.on("close", () => s.close());
});
await new Promise<void>((r) => secure.listen(0, r));
const rpc = `https://localhost:${(secure.address() as AddressInfo).port}/?api-key=${SECRET}`;
const site = createServer((_q, r) => void r.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(`${here}../index.html`)));
await new Promise<void>((r) => site.listen(0, r));
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;

const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), args: ["--no-sandbox", "--ignore-certificate-errors"] });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "fr-FR", permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
const errors: string[] = [];
page.on("console", (m: any) => m.type() === "error" && !/fonts|ERR_|429|401/.test(m.text()) && errors.push(m.text()));
page.on("pageerror", (e: any) => errors.push(String(e)));
const text = (sel: string): Promise<string> => page.evaluate((s: string) => document.querySelector(s)?.textContent?.replace(/\s+/g, " ").trim() ?? "", sel);
const go = (h: string) => page.evaluate((x: string) => void (location.hash = x), h).then(() => page.waitForTimeout(400));
const step = (name: string) => console.log(`\n— ${name}`);
const until = async (what: string, ok: () => Promise<boolean>, ms: number) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ok()) return;
    await page.waitForTimeout(300);
  }
  await page.screenshot({ path: "captures/echec.png" });
  throw new Error(`trop long : ${what}`);
};
const noSecret = async (where: string) => {
  const found = await page.evaluate((s: string) => document.documentElement.outerHTML.includes(s) || [...document.querySelectorAll("input")].some((i) => i.value.includes(s)), SECRET);
  assert.equal(found, false, `la clé apparaît : ${where}`);
};

step("premier lancement : démonstration");
await context.route(/githubusercontent|dexscreener|geckoterminal/, (r: any) => r.abort()); // le robot a son propre essai
await page.goto(url, { waitUntil: "domcontentloaded" });
await until("le robot d'abord", async () => /GitHub est injoignable/.test(await text("#c-robot")), 5000);
await page.click("#o-direct");
await page.waitForSelector("#solde .gros");
assert.equal(await text("#etat"), "Démo");

step("vrai marché : la clé manque, puis est refusée, puis acceptée");
await page.click("#roue");
await page.click('[data-do="reel"]');
await page.waitForSelector("#cle");
await page.fill("#cle", "bonjour");
await page.click('[data-do="tester"]');
await until("message d'adresse fausse", async () => /pas une clé Helius/.test(await text('#fiche [role="status"]')), 3000);
await page.fill("#cle", rpc.replace(SECRET, "fausse"));
await page.click('[data-do="tester"]');
await until("clé fausse refusée", async () => /Échec.*401/.test(await text('#fiche [role="status"]')), 8000);
console.log("  ", await text('#fiche [role="status"]'));
await page.fill("#cle", rpc);
await page.click('[data-do="tester"]');
await until("connexion réussie", async () => /réussie/.test(await text('#fiche [role="status"]')), 8000);
console.log("  ", await text('#fiche [role="status"]'));
await noSecret("réglages");
await page.screenshot({ path: "captures/reel-reglages.png" });

step("la preuve d'abord, sans mesure");
await page.click('#fiche [data-do="preuve"]');
assert.equal(await page.evaluate(() => (document.getElementById("feuille") as HTMLDialogElement).open), false);
assert.equal(await page.evaluate(() => location.hash), "#fiabilite");
await until("première preuve finie", async () => (await page.$('[data-do="copier"]')) !== null, 280_000);
console.log("  ", (await text("#c-fiabilite pre")).slice(0, 200));
assert.match(await text("#c-fiabilite pre"), /^PREUVE RÉUSSIE/);
await page.screenshot({ path: "captures/preuve.png" });
await noSecret("preuve");
await go("direct");
assert.match(await text("#c-direct h2"), /Prêt à mesurer/);

step("mesure : 95 secondes, avec une coupure et des refus 429");
await page.click('#c-direct [data-do="demarrer"]');
await until("en direct", async () => (await text("#etat")) === "En direct", 10_000);
await page.waitForTimeout(40_000);
market.cut();
await until("coupure visible", async () => (await text("#etat")) === "Reconnexion", 8000);
await until("retour en direct", async () => (await text("#etat")) === "En direct", 15_000);
refuse = 3;
await page.waitForTimeout(50_000);
await page.screenshot({ path: "captures/reel-direct.png" });
await go("tokens");
const seen = await text("#c-tokens h2");
console.log("  ", seen, "|", await text("#c-tokens .entonnoir"));
assert.ok(!/^0 token acheté sur [0-9] /.test(seen));
await go("fiabilite");
console.log("  ", await text("#c-fiabilite .criteres"));
console.log("  ", (await text("#c-fiabilite .col:last-child")).slice(0, 330));
assert.match(await text("#c-fiabilite .col:last-child"), /1 coupure/);
await noSecret("fiabilité");

step("crédits du jour");
await go("fiabilite");
assert.match((await text("#c-fiabilite")).replace(/\s/g, " "), /Crédits Helius aujourd'hui ?\d[\d ]* ?\(?moins de 33 000/);

step("téléphone verrouillé 30 secondes");
// Rien ne s'exécute pendant ce temps, comme sur un téléphone en veille. Le réseau tombe au milieu.
await go("direct");
await until("une position ouverte", async () => (await page.$('#c-direct [data-do="vendre"]')) !== null, 90_000);
setTimeout(() => market.cut(), 15_000);
await page.evaluate(() => {
  const end = Date.now() + 30_000;
  while (Date.now() < end);
});
await until("reprise après verrouillage", async () => (await text("#etat")) === "En direct", 20_000);
await page.waitForTimeout(1500);
await go("fiabilite");
console.log("  ", await text("#c-fiabilite .col:last-child .lien"));

step("page rechargée : la mesure reprend seule");
await go("journal");
const before = await text("#c-journal .o2 h2");
await page.reload({ waitUntil: "domcontentloaded" });
await until("reprise après rechargement", async () => (await text("#etat")) === "En direct", 15_000);
await page.waitForTimeout(1500);
console.log("   avant :", before, "| après :", await text("#c-journal .o2 h2"));
await page.goto("about:blank");
await page.goto(url, { waitUntil: "domcontentloaded" });
await until("mesure en cours : l'app s'ouvre dessus, pas sur le robot", async () => (await text("#etat")) === "En direct" && (await page.evaluate(() => !document.getElementById("v-direct")!.hidden)), 15_000);
await noSecret("après rechargement");

step("preuve et copie");
await go("fiabilite");
await page.click('#c-fiabilite [data-do="preuve"]');
await until("preuve en cours", async () => (await page.$('[data-do="copier"]')) === null, 3000);
await until("preuve finie", async () => (await page.$('[data-do="copier"]')) !== null, 280_000);
const proof = await text("#c-fiabilite pre");
console.log("  ", proof.slice(0, 900));
await page.click('[data-do="copier"]');
await page.waitForTimeout(300);
const copied = await page.evaluate(() => navigator.clipboard.readText());
assert.equal(copied.replace(/\s+/g, " ").trim(), proof);
assert.ok(!copied.includes(SECRET));

step("rapport, puis arrêt");
await go("journal");
await page.click('[data-do="rapport"]');
await page.waitForTimeout(300);
const report: string = await page.evaluate(() => navigator.clipboard.readText());
console.log(report.split("\n").map((l) => `   | ${l}`).join("\n"));
assert.ok(!report.includes(SECRET) && !report.includes("localhost:"));
assert.match(report, /Crédits du jour : [1-9]\d* sur 31200/);
// La page a été rechargée juste avant : ces chiffres doivent venir de la mesure enregistrée.
assert.match(report, /Transactions lues : [1-9]\d* dans les logs/);
assert.match(report, /Frais relevés par trade : 1,25 % : [1-9]/);
await page.click("#roue");
await page.click('#fiche [data-do="arreter"]');
await until("arrêt", async () => (await text("#etat")) === "À l'arrêt", 25_000);
await page.evaluate(() => (document.getElementById("feuille") as HTMLDialogElement).close());
await page.screenshot({ path: "captures/reel-arret.png" });
const idle = calls;
await page.waitForTimeout(3000);
assert.equal(calls, idle, "plus aucun appel après l'arrêt");
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(2500);
assert.equal(await text("#etat"), "À l'arrêt", "une mesure arrêtée ne redémarre pas seule");

step("mémoire coupée par le téléphone : l'app la rouvre");
await page.evaluate(() => new Promise<void>((ok) => {
  const r = indexedDB.deleteDatabase("pumpfun-desk");
  r.onsuccess = () => ok();
}));
await page.click("#roue");
await page.click("#allume");
await page.waitForTimeout(600);
const kept = await page.evaluate(() => new Promise<string>((ok) => {
  const r = indexedDB.open("pumpfun-desk");
  r.onsuccess = () => {
    const g = r.result.transaction("kv").objectStore("kv").get("settings");
    g.onsuccess = () => (ok(JSON.stringify(g.result)), r.result.close());
  };
}));
assert.match(kept, /"awake":false/);
await page.evaluate(() => (document.getElementById("feuille") as HTMLDialogElement).close());

step("tout effacer");
await page.click("#roue");
await page.click('[data-do="effacer"]');
await page.click('[data-do="effacer"]');
await page.waitForTimeout(800);
assert.equal(await text("#etat"), "Démo");
const left = await page.evaluate(async () => {
  const db: IDBDatabase = await new Promise((ok, ko) => {
    const r = indexedDB.open("pumpfun-desk");
    r.onsuccess = () => ok(r.result);
    r.onerror = () => ko(r.error);
  });
  const all: string[] = [];
  for (const name of db.objectStoreNames) {
    const rows = await new Promise<unknown[]>((ok) => {
      const r = db.transaction(name).objectStore(name).getAll();
      r.onsuccess = () => ok(r.result);
    });
    all.push(`${name} ${JSON.stringify(rows).length}`, JSON.stringify(rows));
  }
  return all.join("\n");
});
assert.ok(!left.includes(SECRET), "la clé est effacée");
console.log("\nerreurs de page :", errors);
assert.deepEqual(errors, []);
await browser.close();
market.stop();
secure.close();
site.close();
console.log("TOUT EST BON");
process.exit(0);
