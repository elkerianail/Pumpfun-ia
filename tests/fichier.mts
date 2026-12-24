// Le fichier à joindre à une conversation : complet, lisible, et sans la clé.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { chromium } from "playwright";

const SECRET = "c1e5ecre-7e57-4000-8000-0123456789ab";
const here = new URL(".", import.meta.url).pathname;
const site = createServer((_q, r) => void r.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(`${here}../index.html`)));
await new Promise<void>((r) => site.listen(0, r));
const browser = await chromium.launch({ ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}), args: ["--no-sandbox"] });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "fr-FR" });
const errors: string[] = [];
page.on("pageerror", (e: any) => errors.push(String(e)));
await page.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/#direct`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("#solde .gros");
assert.equal(await page.$('[data-do="envoyer"]'), null, "rien à envoyer en démonstration");

// Une mesure arrêtée, avec deux tokens enregistrés, dont un par la version 1.2 et un refusé, gardé pour l'étude.
await page.click("#roue");
await page.click('[data-do="reel"]');
await page.waitForTimeout(400);
await page.evaluate(async (secret: string) => {
  const db: IDBDatabase = await new Promise((ok) => {
    const r = indexedDB.open("pumpfun-desk");
    r.onsuccess = () => ok(r.result);
  });
  const t = db.transaction(["kv", "recordings"], "readwrite");
  t.objectStore("kv").put(`https://mainnet.helius-rpc.com/?api-key=${secret}`, "rpc");
  const data = new Float32Array([0, 30.5, 1.055e9, 1, 0.5, 0, 1200, 31.25, 1.03e9, 1, 0.75, 1, 4000, 30.75, 1.047e9, -1, 0.5, 1]);
  const store = t.objectStore("recordings");
  store.put({ mint: "Mint1", symbol: "ÉTÉ\u0007 & <b>", name: "Un", createdAt: 1000, allowed: true, data });
  store.put({ mint: "Mint2", symbol: "DEUX", name: "Deux", createdAt: 2000, allowed: false, study: "dev", host: "ipfs.io", robots: [4, 3, 2, 1], data });
  await new Promise((ok) => (t.oncomplete = ok));
  db.close();
}, SECRET);
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector("#solde .gros");
await page.click("#o-labo");
await page.waitForTimeout(500);
const [file] = await Promise.all([page.waitForEvent("download"), page.click('[data-do="envoyer"]')]);
const dir = mkdtempSync(`${tmpdir()}/fichier-`);
await file.saveAs(`${dir}/a.xlsx`);
assert.match(file.suggestedFilename(), /^pumpfun-desk-[\d-]+\.xlsx$/);
execFileSync("unzip", ["-t", `${dir}/a.xlsx`]);
// Relu par une vraie bibliothèque de tableur, pas par notre propre code.
const book = JSON.parse(execFileSync("python3", ["-I", "-c", `
import json, sys, openpyxl
b = openpyxl.load_workbook(sys.argv[1])
print(json.dumps({s.title: [list(r) for r in s.iter_rows(values_only=True)] for s in b}))`, `${dir}/a.xlsx`]).toString());
assert.deepEqual(Object.keys(book), ["rapport", "trades", "tokens"]);
assert.equal(book.rapport[0][0], "Aucune mesure.");
assert.equal(book.trades[0][0], "ouvert");
assert.equal(book.tokens.length, 3);
assert.deepEqual(book.tokens[1].slice(0, 8), ["Mint1", "ÉTÉ & <b>", 1000, 1, null, null, null, 3]);
assert.deepEqual(book.tokens[2].slice(3, 8), [0, "dev", "ipfs.io", "4 3 2 1", 3]);
assert.equal(book.tokens[2][8], "0 30.5 1055000000 0.5 0;1200 31.25 1030000000 0.75 1;4000 30.75 1047000000 -0.5 1");
const all = JSON.stringify(book);
assert.ok(!all.includes(SECRET) && !/api-key/.test(all), "la clé ne sort pas");
assert.deepEqual(errors, []);
await browser.close();
site.close();
console.log(file.suggestedFilename(), "TOUT EST BON");
process.exit(0);
