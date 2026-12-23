// Textes à copier, sans clé ni URL : diagnostic de 2 minutes et rapport de mesure.
import type { Creation } from "./feed";
import { sleep } from "./feed";
import type { Desk } from "./desk";
import { topOf } from "./proof";
import { redact, secretsOf } from "./redact";
import { describe } from "./rpcQueue";
import { screenCreation } from "./screen";

export interface DiagnosticOptions {
  tokens?: number;
  durationMs?: number;
  mintChecksMs?: readonly number[];
  verifyAfterMs?: number;
}

export async function runDiagnostic(desk: Desk, o: DiagnosticOptions = {}): Promise<string> {
  const wanted = o.tokens ?? 5;
  const durationMs = o.durationMs ?? 120_000;
  const checks = o.mintChecksMs ?? [2000, 5000, 10_000, 20_000];
  const verifyAfterMs = o.verifyAfterMs ?? 60_000;
  const wasStopped = !desk.running;
  if (wasStopped) desk.start();
  const startedAt = Date.now();
  const creditsBefore = desk.credits.state.total;
  const skipped: Record<string, number> = {};
  const blocks: string[] = [];
  const jobs: Promise<void>[] = [];
  let announced = 0;
  let taken = 0;

  const examine = async (creation: Extract<Creation, { ok: true }>, announcedAt: number): Promise<void> => {
    const { create, analysis } = creation;
    const rank = blocks.push("") - 1;
    desk.feed.follow(creation, { by: "diagnostic" });
    const mint = await Promise.all(
      checks.map(async (at) => {
        await sleep(Math.max(0, announcedAt + at - Date.now()));
        const r = await desk.feed.readMint(create.mint);
        if (!r.ok) return r.reason;
        const same =
          r.authorities.mintAuthorityRevoked === analysis.mintAuthorityRevoked &&
          r.authorities.freezeAuthorityAbsent === analysis.freezeAuthorityAbsent;
        return same ? "lu" : "lu, EN DÉSACCORD avec la création";
      }),
    );
    await sleep(Math.max(0, announcedAt + verifyAfterMs - Date.now()));
    const v = await desk.feed.verify(create.mint);
    const c = await desk.feed.audit(create.mint);
    desk.feed.unfollow(create.mint, "diagnostic");
    blocks[rank] = [
      `${rank + 1}. ${create.mint.slice(0, 6)}… création lue en ${seconds(creation.ms)}, ` +
        `émission bloquée : ${yes(analysis.mintAuthorityRevoked)}, gel impossible : ${yes(analysis.freezeAuthorityAbsent)}`,
      `   mint à ${checks.map((ms) => ms / 1000).join("/")} s : ${mint.join(" / ")}`,
      `   ${v.snapshot.trades} trades, ${v.complete ? "suite complète" : `INCOMPLET : ${v.reason}`}, ${v.paid} transaction(s) payée(s), ` +
        (c ? `${c.liveHeard} entendues en direct sur ${c.liveExpected}` : "liste non relue"),
      `   ${v.snapshot.uniqueBuyers} acheteurs, dev ${number(v.snapshot.devPct, 1)} %, top 10 ${number(v.snapshot.top10Pct, 1)} %, ` +
        `vérifié en ${seconds(v.ms)}`,
    ].join("\n");
  };

  const stopListening = desk.onNew((signature) => {
    announced++;
    if (taken >= wanted) return;
    const announcedAt = Date.now();
    const quick = desk.sort(signature)?.verdict;
    if (quick?.kind === "excluded") {
      skipped[quick.reason] = (skipped[quick.reason] ?? 0) + 1;
      return;
    }
    jobs.push(
      desk.feed.readCreation(signature).then(async (creation) => {
        const verdict = screenCreation(creation);
        if (!creation.ok || verdict.kind === "excluded") {
          const why = "reason" in verdict ? verdict.reason : "";
          skipped[why] = (skipped[why] ?? 0) + 1;
        } else if (taken < wanted) {
          taken++;
          await examine(creation, announcedAt);
        }
      }).catch((error: unknown) => {
        const why = `erreur interne ${error instanceof Error ? error.message : String(error)}`;
        skipped[why] = (skipped[why] ?? 0) + 1;
      }),
    );
  });
  const rent = await desk.rpc.call<number>("getMinimumBalanceForRentExemption", [170]);
  // On n'accepte plus de nouveau token quand il n'aurait plus le temps d'être vérifié.
  await sleep(Math.max(0, durationMs - verifyAfterMs - (Date.now() - startedAt)));
  stopListening();
  await Promise.all(jobs);
  await sleep(Math.max(0, durationMs - (Date.now() - startedAt)));

  const plumbingLines = plumbing(desk);
  if (wasStopped) desk.stop();
  const lines = [
    `DIAGNOSTIC ${desk.version} · ${new Date(startedAt).toISOString().slice(0, 16).replace("T", " ")} UTC · ${seconds(Date.now() - startedAt)}`,
    `Tokens annoncés pendant le test : ${announced}`,
    `Écartés : ${list(skipped)}`,
    ...(blocks.length > 0 ? blocks : ["Aucun token standard pendant le test : relancer."]),
    ...plumbingLines,
    `Dépôt de compte : ${rent.ok && rent.value !== null ? `${number(rent.value / 1e9, 6)} SOL` : describe(rent)}`,
    `Crédits : ${Math.round(desk.credits.state.total - creditsBefore)} pendant le test, ${Math.round(desk.credits.lastHour())} sur l'heure`,
  ];
  return redact(lines.join("\n"), secretsOf(...desk.urls));
}

/** Rapport de mesure : temps de marche réel, crédits par heure de marche, taux de BLIND. */
export function measureReport(desk: Desk, now = Date.now()): string {
  const { uptime, credits, outcomes } = desk;
  const { state } = outcomes;
  const active = uptime.state.activeMs;
  const rate = outcomes.blindRate;
  const lines = [
    `Temps de marche : ${duration(active)} sur ${duration(uptime.elapsedMs(now))} (${Math.round(uptime.ratio(now) * 100)} %), ` +
      `${uptime.state.gaps.length} interruption(s)`,
    `Crédits : ${Math.round(credits.perActiveHour(active))} par heure de marche, ${Math.round(credits.state.total)} au total`,
    `BLIND : ${rate === null ? "aucun token à juger" : `${number(rate * 100, 1)} % de ${outcomes.needed} token(s) à lire`}. Motifs : ${list(state.blind)}`,
    `Exclus : ${list(state.excluded)}. Refusés dès la création : ${list(state.killedAtCreation)}. ` +
      `Refusés sur leurs trades : ${list(state.killedOnFlow)}. Retenus : ${state.passed}`,
    `Suivis : ${outcomes.followed} token(s), dont ${state.quiet} sans activité. Laissés de côté au hasard : ${state.ignored}`,
    ...plumbing(desk),
  ];
  return redact(lines.join("\n"), secretsOf(...desk.urls));
}

function plumbing(desk: Desk): string[] {
  const { counts, throttled } = desk.rpc;
  const { checks, callbackErrors, undecoded, sources, logs, facts } = desk.feed;
  const failures = Object.entries(counts).filter(([kind, n]) => kind !== "ok" && kind !== "absent" && n > 0);
  const { refused } = desk.stream;
  return [
    `Créations vues : ${list(desk.creations.first)}. Retrouvées trop tard : ${desk.creations.tooLate}`,
    ...desk.sockets().flatMap((s) => [
      `WebSocket ${s.name} : ${s.open ? "ouvert" : "FERMÉ"}, ${s.connections} connexion(s), ${s.messages} messages, ` +
        `${s.cuts.length} coupure(s)${s.lastError ? `, dernière erreur : ${s.lastError}` : ""}`,
      ...s.cuts.slice(-5).map((cut) => {
        const by = cut.code === null ? "coupé par l'app" : `code ${cut.code}`;
        return `   ${new Date(cut.at).toISOString().slice(11, 19)} après ${seconds(cut.openForMs)} : ${by}, ${cut.reason}`;
      }),
    ]),
    `Abonnements refusés : ${refused.length === 0 ? "aucun" : refused.slice(-3).join(" ; ")}`,
    `Appels : ${counts.ok} lus, ${counts.absent} absents, échecs : ${list(Object.fromEntries(failures))}. Réponses 429 : ${throttled}`,
    `Transactions lues : ${sources.logs} dans les logs (gratuit), ${sources.rpc} en entier, ${sources.truncated} logs tronqués, ` +
      `${sources.noise} sans trade`,
    `Vérifications : ${facts.free} gratuites, ${facts.mended} avec réparation, ${facts.lost} perdues, ${facts.reads} transactions payées. ` +
      `Abonnement à temps : ${facts.inTime}, trop tard : ${facts.late}`,
    `Même bloc / blocs 1 à 2 / 3 à 10 / ensuite : trades ${facts.tradesAt.join(" / ")}, sans trade ${facts.noiseAt.join(" / ")}`,
    `Programmes sans trade : ${topOf(facts.programs, 5)}`,
    `Retard du direct : ${rank(facts.lag, 0.5)} bloc(s) la moitié du temps, ${rank(facts.lag, 0.9)} au plus neuf fois sur dix. ` +
      `Frais relevés par trade : ${topOf(new Map([...facts.fees].map(([bps, n]) => [`${number(bps / 100, 2)} % :`, n])), 4)}`,
    `Reçu : ${Object.entries(desk.stream.traffic).map(([use, t]) => `${use} ${number(t.bytes / 1e6, 1)} Mo (${t.messages})`).join(", ")}`,
    `Logs comparés à la transaction : identiques ${logs.same}, sans trade ${logs.none}, tronqués ${logs.cut}, différents ${logs.different}`,
    `Contrôles des trades : ${checks.ok} d'accord, ${checks.mismatch} écart(s) ${checks.examples.slice(0, 3).join(" ")}`.trim(),
    `Événements indéchiffrables : ${undecoded}. Erreurs de l'app : ${callbackErrors.count}${callbackErrors.last ? `, dernière : ${callbackErrors.last}` : ""}`,
  ];
}

/** Valeur sous laquelle se trouve cette part des mesures. */
function rank(counts: ReadonlyMap<number, number>, share: number): string {
  const all = [...counts].sort((a, b) => a[0] - b[0]);
  let left = all.reduce((n, [, count]) => n + count, 0) * share;
  for (const [value, count] of all) if ((left -= count) <= 0) return String(value);
  return "?";
}

function duration(ms: number): string {
  const total = Math.floor(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min ${total % 60} s`;
}

function list(record: Record<string, number>): string {
  const parts = Object.entries(record).map(([name, n]) => `${name} ${n}`);
  return parts.length > 0 ? parts.join(", ") : "aucun";
}

function yes(value: boolean | null): string {
  return value === null ? "inconnu" : value ? "oui" : "NON";
}

function number(value: number, digits: number): string {
  return value.toFixed(digits).replace(".", ",");
}

function seconds(ms: number): string {
  return `${number(ms / 1000, ms < 10_000 ? 1 : 0)} s`;
}
