import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

const credentialClaim = "https://storage.yandexcloud.net/credentials";
export interface StorageCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
export interface OidcConfig { issuer: string; audience: string; jwksUrl: string }
export async function verifyToken(token: string, config: OidcConfig, keyResolver?: JWTVerifyGetKey): Promise<JWTPayload> {
  if (!config.issuer.startsWith("https://") || !config.jwksUrl.startsWith("https://"))
    throw Error("OIDC configuration requires HTTPS");
  const jwks = keyResolver ?? createRemoteJWKSet(new URL(config.jwksUrl));
  const { payload } = await jwtVerify(token, jwks, {
    issuer: config.issuer, audience: config.audience,
    algorithms: ["RS256", "ES256"], clockTolerance: 5,
  });
  if (!payload.sub || !payload.exp) throw Error("Missing identity or expiration");
  return payload;
}
function storageClaim(payload: JWTPayload): Record<string, unknown> {
  const raw = payload[credentialClaim];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Storage claim absent");
  return raw as Record<string, unknown>;
}
export function storageCredentials(payload: JWTPayload): StorageCredentials {
  const value = storageClaim(payload);
  if (typeof value.accessKeyId !== "string" || !value.accessKeyId ||
      typeof value.secretAccessKey !== "string" || !value.secretAccessKey)
    throw Error("Storage claim invalid");
  if (value.sessionToken !== undefined && typeof value.sessionToken !== "string")
    throw Error("Storage session token invalid");
  return { accessKeyId: value.accessKeyId, secretAccessKey: value.secretAccessKey,
    ...(value.sessionToken ? { sessionToken: value.sessionToken } : {}) };
}
export function storageExpiration(payload: JWTPayload): number | null {
  const { expiration } = storageClaim(payload);
  if (expiration === undefined) return null;
  const expiresAt = typeof expiration === "string" && /^\d{4}-\d\d-\d\dT/.test(expiration)
    ? Date.parse(expiration)
    : typeof expiration === "number" ? expiration * (expiration < 1e12 ? 1000 : 1) : NaN;
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw Error("Invalid storage expiration");
  return expiresAt;
}
export function allowedCaller(payload: JWTPayload, subject: string): boolean {
  return !!subject && payload.sub === subject && !!payload.exp && payload.exp > Date.now() / 1000;
}
