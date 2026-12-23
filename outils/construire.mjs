// Assemble src/ en une seule page, index.html, sans rien d'autre à charger que les polices.
// node outils/construire.mjs <version> [sortie]
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";

const here = new URL("..", import.meta.url).pathname;
const [version = "essai", out = `${here}index.html`] = process.argv.slice(2);
const { outputFiles } = await build({
  entryPoints: [`${here}src/ui/app.ts`], bundle: true, write: false, format: "esm", target: ["es2022", "safari16.4"], charset: "utf8",
  legalComments: "none", define: { __VERSION__: JSON.stringify(version) },
});
const read = (name) => readFileSync(`${here}src/ui/${name}`, "utf8");
const site = `<link rel="icon" href="icone-180.png">\n<link rel="apple-touch-icon" href="icone-180.png">\n<link rel="manifest" href="manifest.webmanifest">\n`;
const html = read("index.html")
  .replace("<!--SITE-->", () => site)
  .replace("/*STYLE*/", () => read("style.css").trim())
  .replace("/*SCRIPT*/", () => outputFiles[0].text.replaceAll("</script", "<\\/script").trim());
writeFileSync(out, html);
console.log(`${out} : ${Math.round(html.length / 1024)} Ko, version ${version}`);
