import { vi } from "vitest";
import { createSessionApi } from "../src/session";
import type { Location } from "../src/transferApi";

export const fixtureLocation = { branchId: "b", departmentId: "d" };
const fixtureScopes = vi.hoisted(() => new WeakMap<typeof fetch, Location | null>());

vi.mock("../src/writeScope", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/writeScope")>(),
  async resolveWriteScope(_token: string, _reader: unknown, fetcher: typeof fetch) {
    const location = fixtureScopes.get(fetcher);
    return location ? { ...location, expiresAt: Date.now() + 365 * 86400000 } : null;
  },
}));

export function withWriteScope(fetcher: typeof fetch, location: Location | null = fixtureLocation): typeof fetch {
  fixtureScopes.set(fetcher, location);
  return fetcher;
}

export function fixtureWriteSession(token: string, fetcher: typeof fetch, location = fixtureLocation, idToken?: string) {
  const session = createSessionApi(token, withWriteScope(fetcher, location), idToken);
  session.writeAccess!.select(location);
  return session;
}

export function stubWriteFetch(fetcher: (...args: any[]) => Promise<Response>, location = fixtureLocation) {
  vi.stubGlobal("fetch", withWriteScope(fetcher as typeof fetch, location));
}
