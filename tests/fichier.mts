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
await page.goto(`http://127.0.0.1:${(site.address() as AddressInfo).port}/`, { waitUntil: "domcontentloaded" });
await page.waitForSelector("#solde .gros");
assert.equal(await page.$('[data-do="envoyer"]'), null, "rien à envoyer en démonstration");

// Une mesure arrêtée, avec deux tokens enregistrés, dont un par la version 1.2.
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
  store.put({ mint: "Mint1", symbol: "ÉTÉ", name: "Un", createdAt: 1000, allowed: true, data });
  store.put({ mint: "Mint2", symbol: "DEUX", name: "Deux", createdAt: 2000, allowed: true, host: "ipfs.io", robots: [4, 3, 2, 1], data });
  await new Promise((ok) => (t.oncomplete = ok));
  db.close();
}, SECRET);
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForSelector("#solde .gros");
await page.click("#o-labo");
await page.waitForTimeout(500);
const [file] = await Promise.all([page.waitForEvent("download"), page.click('[data-do="envoyer"]')]);
const dir = mkdtempSync(`${tmpdir()}/fichier-`);
await file.saveAs(`${dir}/a.zip`);
assert.match(file.suggestedFilename(), /^pumpfun-desk-[\d-]+\.zip$/);
const read = (name: string) => execFileSync("unzip", ["-p", `${dir}/a.zip`, name]).toString();
execFileSync("unzip", ["-t", `${dir}/a.zip`]);
const lines = read("tokens.jsonl").split("\n").map((l) => JSON.parse(l));
assert.equal(lines.length, 2);
assert.deepEqual(lines[0].slice(0, 5), ["Mint1", "ÉTÉ", 1000, "", []]);
assert.deepEqual(lines[1].slice(3, 5), ["ipfs.io", [4, 3, 2, 1]]);
assert.deepEqual(lines[1][5].slice(0, 10), [0, 30.5, 1.055e9, 0.5, 0, 1200, 31.25, 1.03e9, 0.75, 1]);
const all = ["rapport.txt", "trades.csv", "tokens.jsonl"].map(read).join("\n");
assert.ok(!all.includes(SECRET) && !/api-key/.test(all), "la clé ne sort pas");
assert.deepEqual(errors, []);
await browser.close();
site.close();
console.log(file.suggestedFilename(), "TOUT EST BON");
process.exit(0);
