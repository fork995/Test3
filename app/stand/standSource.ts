import { ApiError } from "../src/api";
import { archivePredicate, ARCHIVE_PAGE_SIZE, type ArchiveRecord } from "../src/archiveModel";
import type { ArchiveApi } from "../src/archiveApi";
import { normalizeBelongings } from "../src/belongings";
import { normalizeBranches, normalizeChains, normalizePatients, type Patient } from "../src/model";
import { compose } from "../src/session";
import { markFetched, type Source } from "../src/source";
import type { Location } from "../src/transferApi";

export interface StandSession {
  expiresAt: number;
  writeScope: Location;
}

export async function standRequest<T>(
  path: string, token: string | null, signal: AbortSignal | undefined,
  parse: (response: Response) => Promise<T>, body?: unknown,
): Promise<T> {
  const headers = new Headers();
  if (import.meta.env.LOCAL_BUILD) headers.set("X-Local-Fixture", "1");
  if (token) headers.set("Authorization", "Bearer " + token);
  if (body !== undefined) headers.set("Content-Type", body instanceof Blob ? "image/jpeg" : "application/json");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) throw new ApiError("Cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 15_000);
  try {
    const response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
      referrerPolicy: body === undefined ? "no-referrer" : "same-origin",
      headers, signal: controller.signal,
      body: body === undefined || body instanceof Blob ? body : JSON.stringify(body),
    });
    if (!response.ok) {
      throw new ApiError(response.status === 401 ? "Unauthorized" : response.status === 403 ? "Forbidden" : "Http",
        response.status);
    }
    return await parse(response);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(signal?.aborted ? "Cancelled" : controller.signal.aborted ? "Timeout" : "NetworkOrCors");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

function onePatient(value: unknown): Patient {
  const [patient] = normalizePatients([value]);
  if (!patient?.cardId) throw new ApiError("InvalidResponse");
  return patient;
}

type ArchiveEntry = {
  patient: unknown;
  finish: string;
  location: Location;
  arrival: Location;
};

export function createStandSource(token: string, session: StandSession, onExpire: () => void) {
  if (!token) throw new ApiError("Unauthorized");
  return fixtureClient("/api/stand/", token, session, onExpire);
}

export function createLocalFixtureSource(writeScope: Location) {
  if (!import.meta.env.LOCAL_BUILD) throw new ApiError("Forbidden");
  return fixtureClient("/fixtures/", null, { writeScope, expiresAt: Infinity });
}

function fixtureClient(prefix: string, token: string | null, session: StandSession, onExpire?: () => void) {
  const pending = new Set<AbortController>();
  let closed = false;
  const end = () => {
    closed = true;
    token = null;
    pending.forEach(controller => controller.abort());
    pending.clear();
  };
  async function load<T>(
    resource: string, args: string[], signal: AbortSignal | undefined,
    parse: (response: Response) => Promise<T>, body?: unknown,
  ): Promise<T> {
    if (closed || signal?.aborted) throw new ApiError("Cancelled");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    pending.add(controller);
    try {
      const path = [resource, ...args.map(encodeURIComponent)].join("/");
      return await standRequest(prefix + path, token, controller.signal, parse, body);
    } catch (error) {
      if (error instanceof ApiError && error.kind === "Unauthorized" && !closed) onExpire?.();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      pending.delete(controller);
    }
  }
  const read = <T>(resource: string, parts: string[], signal?: AbortSignal) =>
    load<T>(resource, parts, signal, response => response.json());
  const change = async (action: string, body: unknown, signal: AbortSignal) => {
    await load("change", [action], signal, response => response.json(), body);
  };
  const chains: Source["chains"] = async (card, signal) =>
    markFetched(normalizeChains(await read("chains", [card], signal)));
  const patient = async (branch: string, id: string, signal: AbortSignal) =>
    onePatient(await read("patient", [branch, id], signal));
  const belongings = (id: string, signal: AbortSignal) => read<unknown[]>("belongings", [id], signal);
  const archive: ArchiveApi = {
    async page(branch, query, page, zone, signal, progress) {
      const [entries, directory] = await Promise.all([
        read<ArchiveEntry[]>("archive", [branch], signal),
        reader.branches(signal),
      ]);
      const department = (location: Location) => directory.find(b => b.id === location.branchId)
        ?.departments.find(d => d.id === location.departmentId)?.name ?? "";
      const rows = entries.map((entry): ArchiveRecord => {
        const p = onePatient(entry.patient);
        return {
          id: p.cardId, patientId: p.id, name: p.name, number: p.cardId,
          owner: p.ownerName ?? "", hospital: p.hospital, diagnoses: p.diagnoses,
          start: p.admissionStart ?? p.treatmentStart ?? null, end: p.treatmentEnd ?? null, result: entry.finish,
          departmentId: entry.location.departmentId, department: department(entry.location),
          arrivalDepartment: department(entry.arrival),
        };
      }).filter(archivePredicate(query, zone)).sort((a, b) => (b.end ?? 0) - (a.end ?? 0));
      const counts = { bytes: 0, scanned: entries.length, matched: rows.length };
      progress?.(counts);
      return { ...counts, rows: rows.slice(page * ARCHIVE_PAGE_SIZE, (page + 1) * ARCHIVE_PAGE_SIZE),
        page, complete: true };
    },
    patient: (branch, record, signal) => patient(branch, record.patientId, signal),
    chains,
    belongings: async (id, signal) => normalizeBelongings(await belongings(id, signal)),
    close() {},
  };
  const reader: Source = {
    demo: false, stand: true,
    branches: async signal => normalizeBranches(await read("branches", [], signal)),
    patients: async (branch, department, signal) =>
      markFetched(normalizePatients(await read("patients", [branch, department], signal))),
    chains,
    close: end,
  };
  const source = compose(reader, {
    put: (card, revision, value, signal) => change("put-result", { card, revision, value }, signal),
    remove: (card, revision, id, signal) => change("remove-result", { card, revision, id }, signal),
    close() {},
  }, {
    patient,
    finish: (card, end, signal, finish = "DISCHARGED") => change("discharge", { card, end, finish }, signal),
    close() {},
  }, {
    move: (from, patient, { branchId, departmentId }, signal) =>
      change("move", { from, patient, to: { branchId, departmentId } }, signal),
    close() {},
  }, {
    belongings,
    addBelonging: (patient, value, signal) => change("put-belonging", { patient, value }, signal),
    updateBelonging: (patient, value, signal) => change("put-belonging", { patient, value }, signal),
    deleteBelonging: (patient, id, signal) => change("delete-belonging", { patient, id }, signal),
    finishBelonging: (patient, id, status, date, signal) => change("change-belonging", { patient, id, status, date }, signal),
    receiveBelonging: (patient, id, signal) => change("change-belonging", { patient, id, status: "RECEIVED" }, signal),
    createPatient: (location, value, signal) => change("create-patient", { location, value }, signal),
    deletePatient: (location, patient, signal) => change("delete-patient", { location, patient }, signal),
    close() {},
  }, archive, {
    create: (card, value, signal) => change("create-chain", { card, value }, signal),
    addRevision: (card, chain, value, signal) => change("add-revision", { card, chain, value }, signal),
    finish: (card, chain, revision, end, signal) => change("end-revision", { card, chain, revision, end }, signal),
    adjustEndDate: (card, chain, revision, end, signal) => change("end-revision", { card, chain, revision, end }, signal),
    deleteRevision: (card, chain, revision, signal) => change("delete-revision", { card, chain, revision }, signal),
    deleteChain: (card, chain, signal) => change("delete-chain", { card, chain }, signal),
    close() {},
  });
  source.writeAccess = {
    scope: async signal => signal?.aborted || closed ? null : { ...session.writeScope, expiresAt: session.expiresAt * 1000 },
    select() {},
  };
  source.uploadPhoto = async (id, jpeg) => load<string>("photo", [id], undefined, response => response.json(), jpeg);
  return {
    source,
    photo: (id: string, signal: AbortSignal) => load("photo", [id], signal, response => response.blob()),
  };
}
