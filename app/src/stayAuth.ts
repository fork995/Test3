export const STAY_READY_EVENT = "clevervet-mobile:test3-stay-ready:v1";
export const STAY_BRIDGE_READY_EVENT = "clevervet-mobile:test3-stay-bridge-ready:v1";
export const STAY_TOKEN_EVENT = "clevervet-mobile:test3-stay-token:v1";
export const STAY_LOGOUT_EVENT = "clevervet-mobile:test3-stay-logout:v1";
export const STAY_TRANSFER_MAX_AGE_MS = 3 * 60 * 1000;

export type StayAuthTransfer = {
  version: 1;
  token: string;
  idToken?: string;
  capturedAt: number;
  expiresAt: number;
};

export function parseStayAuthTransfer(
  value: unknown,
  now = Date.now(),
): StayAuthTransfer | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  const token =
    typeof candidate.token === "string" ? candidate.token.trim() : "";
  const capturedAt = candidate.capturedAt;
  const expiresAt = candidate.expiresAt;
  if (
    candidate.version !== 1 ||
    !token ||
    token.length > 16_384 ||
    /\s/.test(token) ||
    typeof capturedAt !== "number" ||
    !Number.isFinite(capturedAt) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  )
    return null;
  if (
    capturedAt > now + 30_000 ||
    now - capturedAt > STAY_TRANSFER_MAX_AGE_MS ||
    expiresAt <= now
  )
    return null;
  const idToken = typeof candidate.idToken === "string" && candidate.idToken.length <= 8192 ? candidate.idToken : undefined;
  return { version: 1, token, capturedAt, expiresAt, ...(idToken ? { idToken } : {}) };
}

export function requestStayAuth() {
  window.dispatchEvent(
    new CustomEvent(STAY_READY_EVENT, { detail: { version: 1 } }),
  );
}

// Correlation marker for an explicit handoff. It is not a credential.
export function stayLaunchId(): string | null {
  const id = new URLSearchParams(window.location.search).get("stayLaunch");
  return id && /^[a-f0-9]{32}$/.test(id) ? id : null;
}

export function clearStayLaunch() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("stayLaunch")) return;
  url.searchParams.delete("stayLaunch");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}
