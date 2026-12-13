import { afterEach, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApi } from "../src/api";
import { resolveWriteScope, surgery } from "../src/writeScope";

const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: "fixture" };
const issuer = "https://dev-l4aq9wjx.eu.auth0.com/";
const audience = "https://api.clevervet.tech";
const owner = "fixture|owner";
async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
const fingerprint = await sha256("CleverVet Test3 write policy v1:" + await sha256(owner));
const realPair = {
  id: surgery.branchId, name: "ИВЦ Запад",
  departments: [{ id: surgery.departmentId, name: "Хирургическое" }],
};
const otherPair = { ...realPair, id: "another-branch" };

async function token(subject = owner, expiry = "1h") {
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(issuer).setAudience(audience).setSubject(subject).setExpirationTime(expiry)
    .sign(privateKey);
}

function fixture(branches: unknown[], useKey = jwk) {
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    switch (String(url)) {
      case issuer + ".well-known/jwks.json": return Response.json({ keys: [useKey] });
      case "https://backend.clevervet.tech/api/branches": return Response.json(branches);
      default: throw new Error("Unapproved URL");
    }
  });
  const verify = (jwt: string) =>
    resolveWriteScope(jwt, createApi(jwt, fetcher), fetcher, new AbortController().signal);
  return { verify, fetcher };
}

afterEach(() => vi.unstubAllEnvs());

it("uses the signed account and the exact IDs in the official directory", async () => {
  vi.stubEnv("VITE_TEST3_OWNER_TAG", fingerprint);
  const { verify, fetcher } = fixture([otherPair, realPair]);
  await expect(verify(await token())).resolves.toMatchObject(surgery);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
    issuer + ".well-known/jwks.json",
    "https://backend.clevervet.tech/api/branches",
  ]);
});

it("fails closed when the owner, expiry or directory pair cannot be confirmed", async () => {
  vi.stubEnv("VITE_TEST3_OWNER_TAG", fingerprint);
  const correct = fixture([realPair]);
  await expect(correct.verify(await token("fixture|different"))).resolves.toBeNull();
  await expect(correct.verify(await token(owner, "-1h"))).resolves.toBeNull();
  await expect(fixture([otherPair]).verify(await token())).resolves.toBeNull();
  await expect(fixture([realPair, realPair]).verify(await token())).resolves.toBeNull();

  const wrongKey = await generateKeyPair("RS256", { extractable: true });
  const anotherJwk = { ...await exportJWK(wrongKey.publicKey), kid: "fixture" };
  await expect(fixture([realPair], anotherJwk).verify(await token())).resolves.toBeNull();
  vi.stubEnv("VITE_TEST3_OWNER_TAG", "");
  await expect(correct.verify(await token())).resolves.toBeNull();
});
