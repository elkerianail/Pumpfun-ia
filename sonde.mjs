const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const H = { accept: "application/json", "user-agent": "Pumpfun-ia (simulation sans argent réel, github.com/elkerianail/Pumpfun-ia)" };
const M = { Stake: "H4ybC4UWvXsmsSPr4A5pwe23FVN85gyQf6Hpi5xwpump", SC: "5kxNGwybJRJzE5C588d7b5YjvgqLbjeJbzJ8VYaHpump", PAIR: "efqTwkdmewkW26CbrvMXuxBZSKcum2bjeiHHtvrpump" };
const P = { Stake: "AMRJLBRdMaBC2VGRHgPLYkZeH31VkR7JivGoRcoZ1FrK", SC: "BUcKnrRcmUqE88Gaj9gMCeuZihq9WnhCWAt3cQA1cq5m", PAIR: "DLmcggCMbDhkTk7SgQBbvnXMwNboFDXVdWhazzSXNG67" };
const plus = ["ToMBSVhfkq7xnkJRN4TfvHPBziq45AXizTwjxBcpump", "8bC2iRfhPZPNkpunPVEt8DGdVEL6YSe996p5HroJpump", "914Tr1q8QYfYdbFTfKUJDciQDgJ8NrXmdNHrdqFapump", "7HjqxRwAx9noxWrjustvTsNAqT8Tm79PMkDjgin1pump", "AmmAEMwjfQDcYBK1PkVmmeJMrmdaUmKT68hC7FeTpump", "4zNvaRvz75H8GvNEzKJ1vBoAgBJd7zvC4gqpNdxjpump", "4MXBHE2wsq96Yb8AWfTALkBnj61SrU69dKJQFNm5pump", "3hW85qbGH2b6niVUiMe67ffqQTBux45WuBEq8N6apump", "FNgFwfkiJ53UNgoMrQWvPnKP3cjHUbpuKVDCh7V1pump", "APhoqK3fsfckU3YjjUBbjNuuAU6XhXrMTpgqrgSCpump"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function lire(nom, url, coupe = 3500) {
  for (let i = 0; i < 10; i++) {
    const r = await fetch(url, { headers: { ...H, origin: "https://elkerianail.github.io" } });
    if (r.status === 429) { await sleep(12000); continue; }
    const t = await r.text();
    console.log(`=== ${nom} ${r.status} ${t.length} octets, origine permise : ${r.headers.get("access-control-allow-origin")}`);
    console.log(t.slice(0, coupe));
    await sleep(2500);
    try { return JSON.parse(t); } catch { return null; }
  }
  console.log(`=== ${nom} : trop de refus`);
}
const T = await lire("tokens/multi", `${GT}/tokens/multi/${[...Object.values(M), ...plus].join(",")}`, 5000);
for (const x of T?.data ?? []) console.log("LANCEMENT", x.attributes.symbol, JSON.stringify(x.attributes.launchpad_details), JSON.stringify(x.relationships?.top_pools?.data?.map((p) => p.id.slice(7))));
await lire("pools/multi", `${GT}/pools/multi/${Object.values(P).join(",")}`, 3000);
await lire("info", `${GT}/tokens/${M.Stake}/info`, 4000);
const tr = await lire("trades", `${GT}/pools/${P.Stake}/trades`, 1500);
if (tr?.data) { const a = tr.data.map((x) => x.attributes); console.log("TRADES", a.length, a[0].block_timestamp, a.at(-1).block_timestamp, new Set(a.map((x) => x.tx_from_address)).size, "wallets"); }
await lire("dexscreener", `https://api.dexscreener.com/tokens/v1/solana/${Object.values(M).join(",")}`, 2500);
