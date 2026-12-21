import { API, ApiError } from "./api";
import type { Source } from "./source";
import type { Location } from "./transferApi";
import { TransferError } from "./transfer";
import { resolveWriteScope, sameLocation, type WriteScope } from "./writeScope";

export { sameLocation, type WriteScope } from "./writeScope";

const denied = () => new ApiError("Forbidden", 403);

export function createWriteAccess(initialToken: string, reader: Source, fetchImpl: typeof fetch) {
  let token = initialToken;
  let view: Location | null = null;
  let moving: Location | null = null;
  let authorization: Promise<WriteScope | null> | undefined;
  let writes = 0;
  const lifetime = new AbortController();

  async function scope(signal?: AbortSignal): Promise<WriteScope | null> {
    if (!token || signal?.aborted) return null;
    authorization ??= resolveWriteScope(token, reader, fetchImpl, lifetime.signal);
    const grant = await authorization;
    return token && !signal?.aborted && grant && grant.expiresAt > Date.now() ? grant : null;
  }

  async function write<T>(target: { location?: Location; cardId?: string; patientId?: string },
    signal: AbortSignal | null | undefined, send: () => Promise<T>) {
    const current = view;
    if (!current || moving || (target.location && !sameLocation(current, target.location))) throw denied();
    const grant = await scope(signal ?? undefined);
    if (!grant || !sameLocation(current, grant) || view !== current || moving) throw denied();
    if (target.cardId || target.patientId) {
      const fresh = await reader.patients(current.branchId, current.departmentId, signal ?? undefined, true);
      const matches = fresh.filter(patient => target.cardId
        ? patient.cardId === target.cardId : patient.id === target.patientId);
      if (matches.length !== 1 || !matches[0].cardId) throw denied();
    }
    if (!token || view !== current || moving || signal?.aborted || grant.expiresAt <= Date.now()) throw denied();
    writes++;
    try { return await send(); }
    finally { writes--; }
  }

  const ordinary: typeof fetch = async (input, init) => {
    if (init?.method === "GET") return fetchImpl(input, init);
    const path = String(input);
    if (!path.startsWith(API + "/")) throw denied();
    const parts = path.slice(API.length + 1).split("/").map(decodeURIComponent);
    if (parts[0] === "medical-records" && parts[1]) {
      return write({ cardId: parts[1] }, init?.signal, () => fetchImpl(input, init));
    }
    if (parts[0] === "patients" && parts[1] && parts[2] === "personal-belongings") {
      return write({ patientId: parts[1] }, init?.signal, () => fetchImpl(input, init));
    }
    if (parts[0] === "branches" && parts[1] && parts[2] === "departments" && parts[3] && parts[4] === "patients") {
      const [ , branchId, , departmentId, , patientId ] = parts;
      if ((init?.method === "POST" && parts.length === 5) ||
          (init?.method === "DELETE" && parts.length === 6 && patientId)) {
        return write({ location: { branchId, departmentId }, patientId }, init.signal, () => fetchImpl(input, init));
      }
    }
    throw denied();
  };

  const transfer: typeof fetch = async (input, init) => {
    const current = view;
    const origin = moving;
    if (!origin || !current || init?.method !== "PATCH" || !String(input).startsWith(API + "/")) throw denied();
    const [resource, branchId, departments, departmentId, patients, patientId, action, ...rest] =
      String(input).slice(API.length + 1).split("/").map(decodeURIComponent);
    if (resource !== "branches" || departments !== "departments" || patients !== "patients" || !patientId ||
        action !== "branch" || rest.length || !sameLocation(origin, { branchId, departmentId })) throw denied();
    const grant = await scope(init.signal ?? undefined);
    if (!sameLocation(origin, grant) || !sameLocation(current, grant) ||
        moving !== origin || view !== current || init.signal?.aborted) throw new TransferError("Disabled");
    return fetchImpl(input, init);
  };

  return {
    scope,
    select(location: Location | null) { view = location; },
    ordinary,
    transfer,
    async move<T>(origin: Location | null, send: () => Promise<T>) {
      const current = view;
      if (!origin || !current || !sameLocation(origin, current)) throw new TransferError("Disabled");
      const grant = await scope();
      if (view !== current || !sameLocation(origin, grant)) throw new TransferError("Disabled");
      if (moving || writes) throw new TransferError("Busy");
      moving = origin;
      try { return await send(); }
      finally { moving = null; }
    },
    photo(patientId: string, location: Location, send: () => Promise<string>) {
      return write({ patientId, location }, undefined, send);
    },
    close() {
      token = "";
      view = null;
      lifetime.abort();
    },
  };
}
