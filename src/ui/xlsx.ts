// Classeur Excel minimal. Un .xlsx est un ZIP de fichiers XML : l'app Claude l'accepte partout, un .zip pas toujours.
import type { Recording } from "../core/lab";
import { zip } from "./zip";

export type Cell = string | number;

export interface Sheet {
  name: string;
  rows: Cell[][];
}

const TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const LINKS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
/** Excel refuse plus de 32 767 caractères par case. */
const CELL_MAX = 32_000;

export async function workbook(sheets: readonly Sheet[]): Promise<Blob> {
  const list = sheets.map((s, i) => ({ ...s, id: i + 1 }));
  const blob = await zip([
    {
      name: "[Content_Types].xml",
      text: `${HEAD}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPE}.main+xml"/>${list.map((s) => `<Override PartName="/xl/worksheets/sheet${s.id}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`,
    },
    { name: "_rels/.rels", text: `${HEAD}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${LINKS}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    {
      name: "xl/workbook.xml",
      text: `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${LINKS}"><sheets>${list.map((s) => `<sheet name="${escape(s.name)}" sheetId="${s.id}" r:id="rId${s.id}"/>`).join("")}</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      text: `${HEAD}<Relationships xmlns="${PACKAGE}/relationships">${list.map((s) => `<Relationship Id="rId${s.id}" Type="${LINKS}/worksheet" Target="worksheets/sheet${s.id}.xml"/>`).join("")}</Relationships>`,
    },
    ...list.map((s) => ({ name: `xl/worksheets/sheet${s.id}.xml`, text: `${HEAD}<worksheet xmlns="${MAIN}"><sheetData>${s.rows.map(row).join("")}</sheetData></worksheet>` })),
  ]);
  return new Blob([blob], { type: TYPE });
}

const row = (cells: Cell[]): string => `<row>${cells.map(cell).join("")}</row>`;

function cell(value: Cell): string {
  if (typeof value === "number") return Number.isFinite(value) ? `<c><v>${value}</v></c>` : "<c/>";
  if (!value) return "<c/>";
  return `<c t="inlineStr"><is><t xml:space="preserve">${escape(value.slice(0, CELL_MAX))}</t></is></c>`;
}

/** Les noms de tokens contiennent n'importe quoi : ce que le XML interdit est retiré. */
function escape(text: string): string {
  return text
    .replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Un token par ligne. Les points de sa courbe sont à la suite : temps, SOL, tokens, montant signé, wallet. */
export function tokenRows(list: readonly Recording[]): Cell[][] {
  const short = (x: number): number => Number(x.toPrecision(9));
  return [
    ["mint", "symbole", "créé (ms)", "achetable", "filtre", "hébergeur", "robots", "points", "courbe : t, SOL, tokens, ±SOL, wallet"],
    ...list.map((r): Cell[] => {
      const curve = r.ticks.map((k) => [Math.round(k.t), short(k.vSol), short(k.vTokens), short(k.side * k.sol), k.who].join(" ")).join(";");
      return [
        r.mint, r.symbol, r.createdAt, r.allowed ? 1 : 0, r.study ?? "", r.host ?? "", (r.robots ?? []).join(" "), r.ticks.length,
        ...(curve.match(new RegExp(`[^]{1,${CELL_MAX}}`, "g")) ?? []),
      ];
    }),
  ];
}
