import { withWriteScope } from "./writeAccessFixture";
import { describe, expect, it, vi } from "vitest";
import { API, createApi } from "../src/api";
import { createWriteAccess } from "../src/writeAccess";
import { surgery } from "../src/writeScope";

const allowed = surgery;
const namesake = { ...surgery, branchId: "another-branch" };
const otherDepartment = { ...surgery, departmentId: "another-department" };
const patient = { id: "patient-fixture", card: { id: "card-fixture", status: "ACTIVE" } };
const patientList = ({ branchId, departmentId }: typeof surgery) =>
  `/branches/${branchId}/departments/${departmentId}/patients`;
const base = patientList(allowed);

function setup(confirmed = true) {
  let rows = [patient];
  const writes = vi.fn();
  const fetcher: typeof fetch = async (input, init) => {
    if (init?.method === "GET") return Response.json(rows);
    writes(input, init);
    return new Response(null, { status: 204 });
  };
  const reader = createApi("fixture", fetcher);
  const access = createWriteAccess("fixture", reader, withWriteScope(fetcher, confirmed ? allowed : null));
  access.select(allowed);
  return { access, writes, setRows: (next: typeof rows) => { rows = next; } };
}

const mutations = [
  ["POST", base],
  ["DELETE", base + "/patient-fixture"],
  ["POST", "/medical-records/card-fixture/prescription-chains"],
  ["PATCH", "/medical-records/card-fixture/prescription-chains/chain/r/finish"],
  ["DELETE", "/medical-records/card-fixture/prescription-chains/chain"],
  ["PUT", "/medical-records/card-fixture/prescriptions/r/execution-results/mark"],
  ["DELETE", "/medical-records/card-fixture/prescriptions/r/execution-results/mark"],
  ["PATCH", "/medical-records/card-fixture/finish"],
  ["POST", "/patients/patient-fixture/personal-belongings"],
  ["PUT", "/patients/patient-fixture/personal-belongings/item"],
  ["DELETE", "/patients/patient-fixture/personal-belongings/item"],
  ["PATCH", "/patients/patient-fixture/personal-belongings/item/finish"],
];

describe("Test3 write dispatch", () => {
  it.each(mutations)("blocks %s %s outside the pair and for another account", async (method, path) => {
    const { access, writes } = setup();
    for (const location of [namesake, otherDepartment]) {
      access.select(location);
      await expect(access.ordinary(API + path, { method })).rejects.toMatchObject({ kind: "Forbidden" });
    }
    const denied = setup(false);
    await expect(denied.access.ordinary(API + path, { method })).rejects.toMatchObject({ kind: "Forbidden" });
    expect(writes).not.toHaveBeenCalled();
    expect(denied.writes).not.toHaveBeenCalled();
  });

  it.each(mutations)("preserves dispatch for %s %s inside the pair", async (method, path) => {
    const { access, writes } = setup();
    await access.ordinary(API + path, { method });
    expect(writes).toHaveBeenCalledOnce();
  });

  it("blocks stale editors and photo outside the pair or without confirmed membership", async () => {
    const { access, writes, setRows } = setup();
    const upload = vi.fn(async () => "fixture photo");
    const save = () => access.ordinary(API + "/medical-records/card-fixture/finish", { method: "PATCH" });
    for (const rows of [[], [patient, patient]]) {
      setRows(rows);
      await expect(save()).rejects.toMatchObject({ kind: "Forbidden" });
      await expect(access.photo(patient.id, allowed, upload)).rejects.toMatchObject({ kind: "Forbidden" });
    }
    setRows([patient]);
    const pending = save();
    access.select(namesake);
    await expect(pending).rejects.toMatchObject({ kind: "Forbidden" });
    await expect(access.photo(patient.id, namesake, upload)).rejects.toMatchObject({ kind: "Forbidden" });
    expect(writes).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("checks the card origin independently of the visible department and isolates transfer", async () => {
    const { access, writes } = setup();
    const wrongUrl = API + patientList(namesake) + "/patient-fixture/branch";
    const moveUrl = API + base + "/patient-fixture/branch";
    const send = vi.fn(() => access.transfer(moveUrl, { method: "PATCH" }));
    await expect(access.move(namesake, send)).rejects.toMatchObject({ kind: "Disabled" });
    access.select(namesake);
    await expect(access.move(namesake, send)).rejects.toMatchObject({ kind: "Disabled" });
    await expect(access.move(allowed, send)).rejects.toMatchObject({ kind: "Disabled" });
    expect(send).not.toHaveBeenCalled();

    access.select(allowed);
    await access.move(allowed, async () => {
      await expect(access.transfer(wrongUrl, { method: "PATCH" })).rejects.toThrow("Forbidden");
      await expect(access.ordinary(API + base, { method: "POST" })).rejects.toThrow("Forbidden");
      await send();
    });
    await expect(access.transfer(moveUrl, { method: "PATCH" })).rejects.toThrow("Forbidden");
    expect(writes).toHaveBeenCalledOnce();
  });
});
