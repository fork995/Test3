import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PhotoSessions, sessionStatus } from "./photoSessions.js";
import type { PatientLocation } from "./patientApi.js";

export type Device = { subject: string; keyHash: string };
type Verify = (access: string, identity: string) => Promise<{subject: string}>;
const api = "https://backend.clevervet.tech/api";
const hash = (value: string) => createHash("sha256").update(value).digest();
const surgery = { branchId: "4e179c75-70ec-4bd8-86c5-4d7e4e11a932", departmentId: "e663b744-245a-4fd1-a290-77f407e0cbb8" };
const owner = "94a22ac2a77cdf8c116941a6cd9087ca572cc0bb267075530639f612fa85974e";
const same = (l: PatientLocation) => l.branchId === surgery.branchId && l.departmentId === surgery.departmentId;
const ward = "/branches/:/departments/:/patients";
const record = "/medical-records/:";
const chain = record + "/prescription-chains";
const things = "/patients/:/personal-belongings";
const result = record + "/prescriptions/:/execution-results/:";
const routes = Object.entries({
  GET: ["/branches", "/branches/:/archive/medical-records", "/branches/:/patients/:", ward, ward + "/:", things, chain],
  POST: [ward, things, chain, chain + "/:", "/photo"],
  PUT: [things + "/:", result],
  PATCH: [record + "/finish", ward + "/:/branch", things + "/:/finish", things + "/:/rollback-to-received",
    chain + "/:/:/finish", chain + "/:/:/adjust-end-date"],
  DELETE: [ward + "/:", result, things + "/:", chain + "/:", chain + "/:/:",
  ],
}).map(([verb, paths]) => [verb, new RegExp("^(" + paths.join("|").replaceAll(":", "[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}") + ")$")] as const);

export function mobileRoutes(device: Device, sessions: PhotoSessions, locations: PatientLocation[],
  verify: Verify, transport: typeof fetch = fetch) {
  if (!/^[a-f0-9]{64}$/.test(device.keyHash)) throw Error("Invalid device configuration");
  const authorized = Buffer.from(device.keyHash, "hex");
  const writable = locations.some(same) &&
    hash("CleverVet Test3 write policy v1:" + hash(device.subject).toString("hex")).toString("hex") === owner;
  // Grants never survive a service restart. Bind to the exact registered row, not just its subject.
  const grants = new Map<string, { row: WeakRef<object>; expiry: number }>();
  let attempts = 0, resetAt = 0;
  return async (req: IncomingMessage, res: ServerResponse): Promise<string | void> => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const finish = (status: number, body?: object) => {
      res.writeHead(status, {"Content-Type": "application/json"});
      res.end(body && JSON.stringify(body));
    };
    const method = req.method!;
    const path = req.url!.slice("/api/mobile".length);
    if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.origin || req.headers["x-clevervet-id-token"])
      return finish(403);
    const key = req.headers["x-mobile-device"];
    if (typeof key !== "string" || !/^[\da-f]{64}$/.test(key) || !timingSafeEqual(hash(key), authorized))
      return finish(403);
    const now = Date.now();
    if (now >= resetAt) { attempts = 0; resetAt = now + 60_000; }
    for (const [k,v] of grants) if (v.expiry <= now || !v.row.deref()) grants.delete(k);
    const tokenRoute = path === "/client-token";
    if (tokenRoute && (Number(req.headers["content-length"] ?? 0) || req.headers["transfer-encoding"]))
      return finish(400);
    if (tokenRoute && method === "POST") {
      if (++attempts > 30) return finish(429);
      const row = sessions.currentForDevice(device.subject);
      if (!row) return finish(401);
      const identity = await verify(row.accessToken, row.idToken);
      const expiresAt = sessionStatus(row).usableUntil;
      if (identity.subject !== device.subject || expiresAt <= Date.now() ||
        sessions.currentForDevice(device.subject) !== row) return finish(401);
      const token = randomBytes(32).toString("base64url");
      if (grants.size >= 32) grants.delete(grants.keys().next().value!);
      grants.set(hash(token).toString("hex"), {row: new WeakRef(row), expiry: expiresAt});
      return finish(200, {token, expiresAt, writeScope: writable ? surgery : null});
    }
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return finish(401);
    const lookup = hash(token).toString("hex");
    const grant = grants.get(lookup);
    if (!grant) return finish(401);
    if (tokenRoute && method === "DELETE") { grants.delete(lookup); return finish(204); }
    const row = sessions.currentForDevice(device.subject);
    if (!row || grant.row.deref() !== row) { grants.delete(lookup); return finish(401); }
    if (!routes.some(([verb, regexp]) => method === verb && regexp.test(path))) return finish(404);
    const valid = () => grants.get(lookup) === grant && grant.expiry > Date.now() &&
      sessions.currentForDevice(device.subject) === row;
    const signal = AbortSignal.timeout(60000);
    const headers = {authorization: "Bearer " + row.accessToken, accept: "application/json"};
    const read = async (target: string) => {
      const response = await transport(api + target, {headers, redirect:"error", signal});
      if (!response.ok) { await response.body?.cancel(); return []; }
      const list = await response.json();
      return Array.isArray(list) ? list : [];
    };
    let body: string | undefined;
    if (method !== "GET") {
      if (!writable) return finish(403);
      const branches = (await read("/branches")).filter(b => b?.id === surgery.branchId);
      if (branches.length !== 1 || branches[0]?.departments?.filter((d: {id:string}) =>
        d.id === surgery.departmentId).length !== 1) return finish(403);
      const [,resource, key, , department, , patient] = path.split("/");
      if (resource === "branches" && !same({branchId: key, departmentId: department})) return finish(403);
      if (!(resource === "branches" && method === "POST")) {
        const list = await read("/branches/" + surgery.branchId + "/departments/" + surgery.departmentId + "/patients");
        const patientId = resource === "patients" ? key : resource === "photo" ? req.headers["x-patient-id"] : patient;
        const matches = list.filter(p => p?.card?.id && (resource === "medical-records"
          ? p.card.id === key : p.id === patientId));
        if (matches.length !== 1) return finish(403);
      }
      if (!valid()) return finish(401);
      if (path === "/photo") return row.accessToken;
      const length = Number(req.headers["content-length"] ?? 0);
      if (req.headers["transfer-encoding"] || length > 1024 * 1024) return finish(413);
      if (length) {
        if (req.headers["content-type"] !== "application/json") return finish(415);
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        body = Buffer.concat(chunks).toString("utf8");
        try { JSON.parse(body); } catch { return finish(400); }
      }
    }
    if (!valid()) return finish(401);
    const response = await transport(api + path, { method, signal, redirect: "error", body,
      headers: { ...headers, ...(body ? {"content-type": "application/json"} : {}) } });
    if (method !== "GET" || response.status !== 200 || !response.body || !valid()) {
      await response.body?.cancel();
      if (response.status === 401) grants.delete(lookup);
      return finish(response.status === 401 || !valid() ? 401 : response.status);
    }
    res.writeHead(200, {"Content-Type": "application/json"});
    await pipeline(Readable.fromWeb(response.body as any), res);
  };
}
