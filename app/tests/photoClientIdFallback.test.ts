// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("photo client ID when browser storage is blocked", () => {
  it.each(["read", "write"])("keeps one volatile UUID for the current context when %s fails", async operation => {
    vi.resetModules();
    const storage = {
      getItem: vi.fn(() => {
        if (operation === "read") throw new DOMException("Blocked", "SecurityError");
        return null;
      }),
      setItem: vi.fn(() => { throw new DOMException("Blocked", "QuotaExceededError"); }),
    };
    vi.stubGlobal("localStorage", storage);
    const { photoClientId } = await import("../src/authSession");
    const first = photoClientId();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(photoClientId()).toBe(first);

    // A fresh JavaScript context cannot recover this memory-only identifier.
    vi.resetModules();
    const fresh = await import("../src/authSession");
    expect(fresh.photoClientId()).not.toBe(first);
  });
});
