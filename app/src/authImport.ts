const IMPORT_PARAMETER = "importAuth";

export function authImportRequested(search = location.search): boolean {
  return new URLSearchParams(search).get(IMPORT_PARAMETER) === "1";
}

export function clearAuthImportParameter() {
  const url = new URL(location.href);
  if (!url.searchParams.has(IMPORT_PARAMETER)) return;
  url.searchParams.delete(IMPORT_PARAMETER);
  history.replaceState(
    history.state,
    "",
    `${url.pathname}${url.search}${url.hash}`,
  );
}

function jwtClaims(token: string): { sub?: unknown; iss?: unknown; exp?: unknown } | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[1]) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

export function jwtExpiresAt(token: string): number | null {
  const exp = jwtClaims(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) && exp > 0
    ? Math.trunc(exp * 1000)
    : null;
}

/** The backend independently verifies signatures, claims, and permissions. */
export function cleverVetSubject(token: string) {
  const claims = jwtClaims(token);
  if (claims?.iss === "https://dev-l4aq9wjx.eu.auth0.com/" && typeof claims.sub === "string" && claims.sub)
    return claims.sub;
}

export function sameCleverVetIdentity(left: string, right: string) {
  const subject = cleverVetSubject(left);
  return !!subject && subject === cleverVetSubject(right);
}

export function currentPhotoIdToken(accessToken: string, value: unknown, now = Date.now()) {
  if (typeof value !== "string" || value.length > 8192 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value))
    return undefined;
  if (!sameCleverVetIdentity(accessToken, value) ||
    (jwtExpiresAt(value) ?? 0) <= now + 65_000)
    return undefined;
  return value;
}

export function readAuthInput(text: string): { token: string; idToken?: string } {
  try {
    const data = JSON.parse(text);
    if (typeof data?.accessToken === "string")
      return { token: data.accessToken, idToken: typeof data.idToken === "string" ? data.idToken : undefined };
  } catch { /* The existing input also accepts a single access token. */ }
  return { token: text };
}

export function tokenExpiryWarning(expiresAt: number | null, now = Date.now()) {
  if (expiresAt === null) return "";
  const remaining = expiresAt - now;
  if (remaining <= 0)
    return "Срок действия токена истёк. Откройте оригинальный CleverVet и снова запустите команду.";
  if (remaining <= 30 * 60 * 1000)
    return `Токен истекает менее чем через ${Math.max(1, Math.ceil(remaining / 60000))} мин. Приготовьтесь повторно запустить команду CleverVet.`;
  return "";
}

export function clipboardReadMessage(error: unknown) {
  let name = "";
  try {
    if (error !== null && typeof error === "object" && "name" in error)
      name = String(error.name);
  } catch {
    /* Ignore unsafe error accessors and never expose their values. */
  }
  return name === "NotAllowedError"
    ? "Safari не разрешил чтение буфера. Разрешите доступ или выберите «Ввести токен вручную»."
    : "Не удалось прочитать буфер обмена. Выберите «Ввести токен вручную».";
}
