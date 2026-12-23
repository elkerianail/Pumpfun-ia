// La démonstration telle que dans Claude : cadre isolé, aucune connexion permise, mémoire refusée.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
const here = new URL(".", import.meta.url).pathname;
mkdirSync("captures", { recursive: true });
const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data: 'self'; manifest-src 'self'; connect-src 'none'";
const site = createServer((q, r) => {
  if (q.url === "/app") return void r.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": csp }).end(readFileSync(`${here}../index.html`));
  r.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><meta name=viewport content="width=device-width"><style>body{margin:0}iframe{border:0;width:100vw;height:100vh;display:block}</style><iframe sandbox="allow-scripts" src="/app"></iframe>`);
});
await new Promise<void>((r) => site.listen(0, r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, locale: "fr-FR" });
const errors: string[] = [];
page.on("console", (m: any) => m.type() === "error" && !/fonts|ERR_/.test(m.text()) && errors.push(m.text()));
page.on("pageerror", (e: any) => errors.push(String(e)));
await page.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`);
const f = page.frames()[1]!;
const text = (sel: string): Promise<string> => f.evaluate((s: string) => document.querySelector(s)?.textContent?.replace(/\s+/g, " ").trim() ?? "", sel);
const go = async (h: string) => (await f.click(`#o-${h}`), await page.waitForTimeout(350));
const until = async (what: string, ok: () => Promise<unknown>, ms: number) => {
  for (const end = Date.now() + ms; Date.now() < end; await page.waitForTimeout(150)) if (await ok()) return;
  await page.screenshot({ path: "captures/echec.png" });
  throw new Error(`trop long : ${what}`);
};
await f.waitForSelector("#solde .gros");
console.log("démo ouverte dans le cadre :", await text("#solde .gros"));

// Vrai marché : expliqué, sans demander la clé pour rien.
await f.click(".avis [data-do=reglages]");
await f.click('#fiche [data-do="reel"]');
await page.waitForTimeout(300);
assert.match(await text("#fiche"), /Claude bloque toute connexion/);
assert.equal(await f.$("#cle"), null);
await page.screenshot({ path: "captures/cage-reglages.png" });
await f.click('#fiche [data-do="fermer"]');
assert.match(await text("#c-direct"), /Ici, pas de vrai marché/);
await page.screenshot({ path: "captures/cage-direct.png" });
await f.click('#c-direct [data-do="demo"]');
await page.waitForTimeout(300);
assert.equal(await text("#etat"), "Démo");
console.log("vrai marché expliqué, retour à la démonstration");

// Vente à la main.
await until("un ticket avec un prix", () => f.$('.ticket [data-do="vendre"]'), 15_000);
await page.waitForTimeout(3000);
const symbol = await text(".ticket .haut b");
await f.click('.ticket [data-do="vendre"]');
assert.equal(await text("#toast"), "Vente fictive demandée");
await page.waitForTimeout(300);
await f.evaluate(() => scrollTo(0, 0));
await until("vente faite", async () => !(await f.evaluate(() => [...document.querySelectorAll(".ticket .haut b")].map((b) => b.textContent))).includes(symbol), 12_000);
await page.waitForTimeout(600);
await page.screenshot({ path: "captures/vendu.png" });
await go("journal");
const lastTrade = await text("#c-journal .o9 .liste li");
assert.ok(lastTrade.startsWith(symbol) && /vente manuelle/.test(lastTrade), lastTrade);
console.log("vendu à la main :", lastTrade);
await go("direct");

// Un wagon s'ouvre au doigt.
const box = (await (await f.$("#piste"))!.boundingBox())!;
let opened = false;
for (let y = box.y + box.height * 0.45; y < box.y + box.height * 0.86 && !opened; y += 22) {
  for (let x = box.x + 95; x < box.x + 340 && !opened; x += 30) {
    await page.touchscreen.tap(x, y);
    opened = await f.evaluate(() => (document.getElementById("feuille") as HTMLDialogElement).open);
  }
}
assert.ok(opened, "aucun wagon ne s'ouvre");
await page.waitForTimeout(500);
console.log("wagon ouvert :", (await text("#fiche")).slice(0, 90));
await page.screenshot({ path: "captures/wagon.png" });
await f.click('#fiche [data-do="fermer"]');

// Filtres et recherche : la saisie n'est jamais perdue pendant que la page bouge.
await go("tokens");
await f.click('.filtres [data-id="acheté"]');
await page.waitForTimeout(200);
const kinds = await f.evaluate(() => [...document.querySelectorAll("#c-tokens .liste .res")].map((e) => e.textContent!.trim()));
assert.ok(kinds.length > 3 && kinds.every((k: string) => /%/.test(k)), kinds.join());
await f.click('.filtres [data-id="tous"]');
await f.focus("#chercher");
await page.keyboard.type("moust", { delay: 160 });
await page.waitForTimeout(1300);
const found = await f.evaluate(() => ({ typed: (document.getElementById("chercher") as HTMLInputElement).value, focus: document.activeElement?.id, names: [...document.querySelectorAll("#c-tokens .liste b")].map((e) => e.textContent) }));
assert.equal(found.typed, "moust");
assert.equal(found.focus, "chercher");
assert.ok(found.names.length > 0 && found.names.every((n: string) => n === "MOUST"), JSON.stringify(found));
await page.keyboard.type("zzz");
await page.waitForTimeout(400);
assert.match(await text("#c-tokens"), /Aucun token ne correspond/);
console.log("filtres et recherche : bons");

// Labo : un curseur ajoute un troisième réglage, puis l'adopte.
await go("labo");
assert.equal(await f.evaluate(() => document.querySelectorAll("#g-labo .serie").length), 2);
await f.evaluate(() => {
  const s = document.getElementById("s-stop") as HTMLInputElement;
  for (const v of ["30", "35", "40"]) {
    s.value = v;
    s.dispatchEvent(new Event("input", { bubbles: true }));
  }
  s.dispatchEvent(new Event("change", { bubbles: true }));
});
await page.waitForTimeout(500);
assert.equal(await f.evaluate(() => document.querySelectorAll("#g-labo .serie").length), 3);
assert.equal(await text(".reglage output"), "40 %");
await page.screenshot({ path: "captures/labo-perso.png" });
const t0 = Date.now();
await f.evaluate(() => {
  const s = document.getElementById("s-score") as HTMLInputElement;
  s.value = "70";
  s.dispatchEvent(new Event("input", { bubbles: true }));
});
console.log("curseur → nouveau résultat :", await f.evaluate(() => 1) && `${Date.now() - t0} ms`, "|", await text("#c-labo .duel > div:nth-child(3)"));
await f.click('[data-do="adopter"]');
await page.waitForTimeout(600);
await f.click("#roue");
assert.match(await text("#fiche"), /Règles utilisées : Ton réglage.*Stop−40 %/);
await f.click('#fiche a[href="#labo"]');
await page.waitForTimeout(300);
assert.equal(await f.evaluate(() => (document.getElementById("feuille") as HTMLDialogElement).open), false);
assert.equal(await text('[data-do="adopter"]'), "Réglage déjà utilisé");
console.log("réglage adopté");

// Copie refusée par le cadre : le texte s'affiche pour être copié à la main.
await go("journal");
await f.click('[data-do="rapport"]');
await page.waitForTimeout(500);
console.log("copie :", await text("#toast"));
assert.match(await text("#toast"), /Rapport copié|Copie bloquée/);

// Toucher l'onglet ouvert ramène en haut. Puis lecture de la courbe au doigt.
await go("journal");
await until("retour en haut", async () => (await f.evaluate(() => scrollY)) === 0, 3000);
const g = (await (await f.$("#g-solde"))!.boundingBox())!;
await page.mouse.move(g.x + g.width * 0.6, g.y + 60);
await page.waitForTimeout(200);
assert.match(await text("#g-solde .bulle"), /SOL fictifs/);
console.log("lecture de la courbe :", await text("#g-solde .bulle"));
for (let i = 0; i < 3; i++) for (const v of ["direct", "tokens", "journal", "labo", "fiabilite"]) await f.click(`#o-${v}`);
await page.waitForTimeout(500);
console.log("erreurs :", errors);
assert.deepEqual(errors, []);
await browser.close();
site.close();
console.log("TOUT EST BON");
process.exit(0);
