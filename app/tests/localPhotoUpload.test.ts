import { describe, expect, it, vi } from "vitest";
import { createLocalPhotoUpload } from "../src/photoBackend";
import { createSessionApi } from "../src/session";

const id = "0199b348-7e74-74bd-a1db-9988380ed670";
const photo = "https://storage.yandexcloud.net/clevervet-patient-photos/0199b348-7e74-74bd-a1db-9988380ed674.jpg";
const jpeg = new Blob([Uint8Array.from([255, 216, 255, 217])], { type: "image/jpeg" });

describe("local photo adapter", () => {
  it("sends one confirmed POST with current patient and caller JWT, then closes", async () => {
    const fetchImpl = vi.fn(async (_url: unknown) => Response.json({ confirmed: true, photo })) as unknown as typeof fetch;
    const adapter = createLocalPhotoUpload("synthetic-token", fetchImpl);
    expect(await adapter.upload(id, jpeg)).toBe(photo);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://192.168.3.108:8443/api/test/photo");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    expect(init.headers).toMatchObject({ Authorization: "Bearer synthetic-token", "X-Patient-Id": id,
      "X-Confirm-Conflict-Risk": "yes", "Content-Type": "image/jpeg" });
    adapter.close();
    await expect(adapter.upload(id, jpeg)).rejects.toThrow("завершена");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it("never retries after an unknown network result or unconfirmed response", async () => {
    const failed = vi.fn(async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
    await expect(createLocalPhotoUpload("token", failed).upload(id, jpeg)).rejects.toThrow("локальную сеть");
    expect(failed).toHaveBeenCalledTimes(1);
    const unconfirmed = vi.fn(async () => Response.json({ confirmed: false, photo })) as unknown as typeof fetch;
    await expect(createLocalPhotoUpload("token", unconfirmed).upload(id, jpeg)).rejects.toThrow("не подтвердил");
    expect(unconfirmed).toHaveBeenCalledTimes(1);
  });
  it("updates only after a fresh CleverVet GET confirms the same patient's photo", async () => {
    let remotePhoto = "";
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/api/test/photo")) {
        calls.push("POST");
        return Response.json({ confirmed: true, photo });
      }
      calls.push("GET");
      return Response.json([{ id, photo: remotePhoto }]);
    }) as unknown as typeof fetch;
    const source = createSessionApi("synthetic-token", fetchImpl);
    await expect(source.uploadPhoto!(id, jpeg, "branch", "department")).rejects.toThrow("GET");
    expect(calls).toEqual(["POST", "GET"]);
    remotePhoto = photo;
    expect(await source.uploadPhoto!(id, jpeg, "branch", "department")).toBe(photo);
    expect(calls).toEqual(["POST", "GET", "POST", "GET"]);
    source.close();
  });
});
