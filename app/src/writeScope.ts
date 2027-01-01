/// <reference types="vite/client" />
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { Branch } from "./model";
import type { Source } from "./source";
import type { Location } from "./transferApi";

const issuer = "https://dev-l4aq9wjx.eu.auth0.com/";
const audience = "https://api.clevervet.tech";
// This test3-specific verifier is derived from the approved account. The OIDC subject stays private.
const approvedOwnerTag = "94a22ac2a77cdf8c116941a6cd9087ca572cc0bb267075530639f612fa85974e";

// Confirmed in CleverVet GET /api/branches for ИВЦ Запад → Хирургическое.
export const surgery = {
  branchId: "4e179c75-70ec-4bd8-86c5-4d7e4e11a932",
  departmentId: "e663b744-245a-4fd1-a290-77f407e0cbb8",
} satisfies Location;

export interface WriteScope extends Location {
  expiresAt: number;
}

export function sameLocation(left?: Location | null, right?: Location | null) {
  return !!left && !!right && left.branchId === right.branchId &&
    left.departmentId === right.departmentId;
}

export function surgeryInDirectory(branches: Branch[]) {
  const branch = branches.filter(({ id }) => id === surgery.branchId);
  return branch.length === 1 &&
    branch[0].departments.filter(({ id }) => id === surgery.departmentId).length === 1;
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function resolveWriteScope(token: string, reader: Source, fetchImpl: typeof fetch,
  signal: AbortSignal): Promise<WriteScope | null> {
  const owner = import.meta.env.VITE_TEST3_OWNER_TAG ?? approvedOwnerTag;
  if (!owner || !/^[0-9a-f]{64}$/.test(owner) || signal.aborted) return null;
  try {
    const keys = new URL(".well-known/jwks.json", issuer);
    const jwks = createRemoteJWKSet(keys, { [customFetch]: fetchImpl, timeoutDuration: 8000 });
    const { payload } = await jwtVerify(token, jwks, {
      issuer, audience, algorithms: ["RS256"], requiredClaims: ["sub", "exp"],
    });
    if (signal.aborted || !payload.sub || !payload.exp) return null;
    const tag = await sha256("CleverVet Test3 write policy v1:" + await sha256(payload.sub));
    if (tag !== owner || signal.aborted) return null;
    const branches = await reader.branches(signal);
    const expiresAt = payload.exp * 1000;
    return !signal.aborted && expiresAt > Date.now() && surgeryInDirectory(branches)
      ? { ...surgery, expiresAt }
      : null;
  } catch {
    return null;
  }
}
