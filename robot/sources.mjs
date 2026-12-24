// Prix publics et gratuits, sans clé : GeckoTerminal (geckoterminal.com) et DexScreener (dexscreener.com).
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const DS = "https://api.dexscreener.com";
const AGENT = "Pumpfun-ia (simulation sans argent réel, github.com/elkerianail/Pumpfun-ia)";
const SOL = "So11111111111111111111111111111111111111112";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ce que les sources ont coûté pendant ce passage. */
export const usage = { gt: 0, gtRefus: 0, ds: 0, erreurs: [] };

/** Rend le JSON, ou null si la source ne répond pas. */
async function json(url) {
  const r = await fetch(url, { headers: { accept: "application/json", "user-agent": AGENT }, signal: AbortSignal.timeout(20_000) });
  if (r.status === 429) return { trop: true };
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/**
 * GeckoTerminal n'accepte que quelques demandes par minute, partagées avec d'autres machines.
 * `finAvant` : heure après laquelle on n'insiste plus.
 */
export async function gecko(path, finAvant) {
  for (let essai = 0; Date.now() < finAvant; essai++) {
    try {
      const body = await json(GT + path);
      if (!body.trop) {
        usage.gt++;
        await sleep(2500);
        return body;
      }
      usage.gtRefus++;
      await sleep(12_000);
    } catch (e) {
      usage.erreurs.push(`${path.slice(0, 60)} : ${e?.cause?.code ?? e.message}`);
      if (essai >= 2 || /HTTP 4/.test(e.message)) return null;
      await sleep(5000);
    }
  }
  return null;
}

const nombre = (x) => (x === null || x === undefined || x === "" || !Number.isFinite(Number(x)) ? null : Number(x));
const court = (x) => (x === null ? null : Number(x.toPrecision(6)));
const PERIODES = ["m5", "m15", "m30", "h1", "h6", "h24"];

/** Une réserve de GeckoTerminal, réduite à ce qui sert. null : ce n'est pas un token pump.fun coté en SOL. */
export function reserve(p) {
  const a = p?.attributes, r = p?.relationships;
  const dex = r?.dex?.data?.id, mint = r?.base_token?.data?.id?.replace("solana_", ""), contre = r?.quote_token?.data?.id?.replace("solana_", "");
  if (!a || !mint || contre !== SOL || (dex !== "pump-fun" && dex !== "pumpswap")) return null;
  const par = (o, f) => PERIODES.map((k) => f(o?.[k]));
  return {
    mint, pool: a.address, dex, nom: String(a.name ?? "").split(" / ")[0].slice(0, 24), ne: Math.round(Date.parse(a.pool_created_at) / 1000),
    prix: court(nombre(a.base_token_price_quote_token)), sol: court(nombre(a.quote_token_price_usd)),
    capi: court(nombre(a.fdv_usd)), liq: court(nombre(a.reserve_in_usd)),
    var: par(a.price_change_percentage, (x) => court(nombre(x))), vol: par(a.volume_usd, (x) => court(nombre(x))),
    // achats, ventes, acheteurs différents, vendeurs différents
    tx: par(a.transactions, (t) => (t ? [t.buys, t.sells, t.buyers, t.sellers] : null)),
  };
}

/** Bougies d'une minute, prix en SOL, de la plus ancienne à la plus récente : [heure, ouverture, haut, bas, clôture, volume]. */
export async function bougies(pool, avant, combien, finAvant) {
  const r = await gecko(`/pools/${pool}/ohlcv/minute?aggregate=1&currency=token&limit=${combien}&before_timestamp=${avant}`, finAvant);
  const list = r?.data?.attributes?.ohlcv_list;
  return Array.isArray(list) ? list.map((x) => x.map(Number)).sort((x, y) => x[0] - y[0]) : null;
}

/** Prix actuels de DexScreener, 30 tokens par demande : la réserve la plus liquide de chacun. */
export async function prix(mints) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 30) {
    try {
      const list = await json(`${DS}/tokens/v1/solana/${mints.slice(i, i + 30).join(",")}`);
      usage.ds++;
      if (Array.isArray(list)) {
        for (const p of list) {
          const mint = p.baseToken?.address, liq = Number(p.liquidity?.usd ?? 0);
          if (!mint || p.quoteToken?.address !== SOL) continue;
          const old = out.get(mint);
          if (old && old.liq > liq) continue;
          out.set(mint, {
            prix: nombre(p.priceNative), liq, dex: p.dexId, pool: p.pairAddress, capi: nombre(p.fdv), ne: Math.round((p.pairCreatedAt ?? 0) / 1000),
            liens: (p.info?.websites?.length ?? 0) + (p.info?.socials?.length ?? 0), boost: p.boosts?.active ?? 0,
            tx5: [p.txns?.m5?.buys ?? 0, p.txns?.m5?.sells ?? 0], tx60: [p.txns?.h1?.buys ?? 0, p.txns?.h1?.sells ?? 0], var60: nombre(p.priceChange?.h1),
          });
        }
      }
    } catch (e) {
      usage.erreurs.push(`prix : ${e.message}`);
    }
    await sleep(300);
  }
  return out;
}
