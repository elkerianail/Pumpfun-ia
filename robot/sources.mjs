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
const DUREES = ["m5", "h1", "h6", "h24"];

/** Une réserve de GeckoTerminal, réduite à ce qui sert. null : ce n'est pas un token pump.fun coté en SOL. */
export function reserve(p) {
  const a = p?.attributes, r = p?.relationships;
  const dex = r?.dex?.data?.id, mint = r?.base_token?.data?.id?.replace("solana_", ""), contre = r?.quote_token?.data?.id?.replace("solana_", "");
  if (!a || !mint || contre !== SOL || (dex !== "pump-fun" && dex !== "pumpswap")) return null;
  const par = (o, f) => PERIODES.map((k) => f(o?.[k]));
  return {
    mint, pool: a.address, dex, nom: String(a.name ?? "").split(" / ")[0].slice(0, 24), ne: Math.round(Date.parse(a.pool_created_at) / 1000),
    prix: court(nombre(a.base_token_price_quote_token)), sol: court(nombre(a.quote_token_price_usd)),
    capi: court(nombre(a.fdv_usd)), liq: court(nombre(a.reserve_in_usd)), verrou: nombre(a.locked_liquidity_percentage),
    var: par(a.price_change_percentage, (x) => court(nombre(x))), vol: par(a.volume_usd, (x) => court(nombre(x))),
    // achats, ventes, acheteurs différents, vendeurs différents
    tx: par(a.transactions, (t) => (t ? [t.buys, t.sells, t.buyers, t.sellers] : null)),
  };
}

/**
 * Où chaque token pump.fun s'échange après son diplôme : l'adresse de la réserve créée par pump.fun, ou null s'il est encore sur sa courbe.
 * N'importe qui peut ouvrir une autre réserve pour le même token, et vider la sienne : celles-là ne comptent pas.
 */
export async function officielles(mints, finAvant) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 30) {
    const r = await gecko(`/tokens/multi/${mints.slice(i, i + 30).join(",")}`, finAvant);
    for (const { attributes: a } of r?.data ?? []) if (a?.launchpad_details) out.set(a.address, a.launchpad_details.migrated_destination_pool_address ?? null);
  }
  return out;
}

/** Les chiffres du moment de quelques réserves. */
export async function relire(pools, finAvant) {
  const out = [];
  for (let i = 0; i < pools.length; i += 30) {
    const r = await gecko(`/pools/multi/${pools.slice(i, i + 30).join(",")}`, finAvant);
    out.push(...(r?.data ?? []).map(reserve).filter(Boolean));
  }
  return out;
}

/** Les 300 derniers échanges d'au moins `usd` dollars, du plus ancien au plus récent : [heure, montant en dollars (négatif pour une vente), numéro du wallet]. */
export async function echanges(pool, usd, finAvant) {
  const r = await gecko(`/pools/${pool}/trades?trade_volume_in_usd_greater_than=${usd}`, finAvant);
  if (!Array.isArray(r?.data)) return null;
  const wallets = new Map();
  return r.data.map(({ attributes: a }) => a).reverse().map((a) => {
    if (!wallets.has(a.tx_from_address)) wallets.set(a.tx_from_address, wallets.size);
    const montant = Number(Number(a.volume_in_usd).toPrecision(4));
    return [Math.round(Date.parse(a.block_timestamp) / 1000), a.kind === "sell" ? -montant : montant, wallets.get(a.tx_from_address)];
  });
}

/** Bougies d'une minute, prix en SOL, de la plus ancienne à la plus récente : [heure, ouverture, haut, bas, clôture, volume]. */
export async function bougies(pool, avant, combien, finAvant) {
  const r = await gecko(`/pools/${pool}/ohlcv/minute?aggregate=1&currency=token&limit=${combien}&before_timestamp=${avant}`, finAvant);
  const list = r?.data?.attributes?.ohlcv_list;
  return Array.isArray(list) ? list.map((x) => x.map(Number)).sort((x, y) => x[0] - y[0]) : null;
}

/** Prix actuels de DexScreener, 30 tokens par demande. Rend, par token, toutes ses réserves pump.fun cotées en SOL. */
export async function prix(mints) {
  const out = new Map();
  for (let i = 0; i < mints.length; i += 30) {
    try {
      const list = await json(`${DS}/tokens/v1/solana/${mints.slice(i, i + 30).join(",")}`);
      usage.ds++;
      for (const p of Array.isArray(list) ? list : []) {
        const mint = p.baseToken?.address;
        if (!mint || p.quoteToken?.address !== SOL || (p.dexId !== "pumpfun" && p.dexId !== "pumpswap")) continue;
        const one = {
          pool: p.pairAddress, dex: p.dexId === "pumpfun" ? "pump-fun" : "pumpswap", prix: nombre(p.priceNative), liq: nombre(p.liquidity?.usd), capi: nombre(p.fdv),
          liens: (p.info?.websites?.length ?? 0) + (p.info?.socials?.length ?? 0), boost: p.boosts?.active ?? 0,
          var: DUREES.map((k) => nombre(p.priceChange?.[k])), vol: DUREES.map((k) => nombre(p.volume?.[k])),
          tx: DUREES.map((k) => (p.txns?.[k] ? [p.txns[k].buys, p.txns[k].sells] : null)),
        };
        out.set(mint, [...(out.get(mint) ?? []), one]);
      }
    } catch (e) {
      usage.erreurs.push(`prix : ${e.message}`);
    }
    await sleep(300);
  }
  return out;
}
