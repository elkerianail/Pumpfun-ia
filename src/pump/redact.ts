// Retire l'URL du fournisseur et toute clé d'un texte, avant affichage, journal ou copie.

export function secretsOf(...urls: (string | undefined)[]): string[] {
  const found = new Set<string>();
  for (const raw of urls) {
    if (!raw) continue;
    found.add(raw);
    try {
      const url = new URL(raw);
      const parts = [...url.searchParams.values(), url.username, url.password];
      for (const part of parts) if (part.length >= 6) found.add(part);
      for (const part of url.pathname.split("/")) if (part.length >= 16) found.add(part);
    } catch {
      // URL invalide : elle est déjà masquée en entier.
    }
  }
  return [...found].sort((a, b) => b.length - a.length);
}

export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[masqué]");
  return out
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/(api[-_]?key)(["'\s:=]+)[^\s&"',}]+/gi, "$1$2[masqué]");
}
