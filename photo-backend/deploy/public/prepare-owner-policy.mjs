import { lstatSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { uuid } from "../../dist/adminPhoto.js";
import { parsePhotoPolicy, verifyPhotoIdentity } from "../../dist/publicServer.js";

const socketPath = "/dev/shm/clevervet-browser-control.sock";
const branchesUrl = "https://backend.clevervet.tech/api/branches";
const unavailable = ["NO_SESSION", "AMBIGUOUS_SESSION", "TOKEN_FORMAT_UNEXPECTED", "STORAGE_UNAVAILABLE"];

async function browserTokens() {
  const info = lstatSync(socketPath, { throwIfNoEntry: false });
  if (!info?.isSocket() || info.uid !== process.getuid() || (info.mode & 0o077))
    throw Error("BROWSER_SESSION_UNAVAILABLE");
  const socket = createConnection(socketPath);
  socket.on("connect", () => socket.write("snapshot\n"));
  socket.setTimeout(7_000, () => socket.destroy());
  socket.setEncoding("utf8");
  let payload = "";
  for await (const chunk of socket) {
    payload += chunk;
    if (payload.length > 32_000) throw Error("BROWSER_RESPONSE_INVALID");
  }
  const value = JSON.parse(payload);
  if (value?.ok !== true || typeof value.accessToken !== "string" || typeof value.idToken !== "string")
    throw Error(unavailable.includes(value?.error) ? value.error : "BROWSER_RESPONSE_INVALID");
  return value;
}

async function intensiveCareLocation(accessToken, selectedBranch) {
  const response = await fetch(branchesUrl, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Error("BRANCH_LIST_UNAVAILABLE");
  }
  const branches = await response.json();
  if (!Array.isArray(branches)) throw Error("BRANCH_LIST_UNAVAILABLE");
  const matches = [];
  for (const branch of branches) {
    if (typeof branch?.id !== "string" || !uuid.test(branch.id) || !Array.isArray(branch.departments)) continue;
    if (selectedBranch && branch.id.toLowerCase() !== selectedBranch.toLowerCase()) continue;
    for (const department of branch.departments) {
      if (typeof department?.id !== "string" || !uuid.test(department.id) || typeof department.name !== "string") continue;
      const name = department.name.trim().replace(/\s+/g, " ").toUpperCase();
      if (["ОРИТ", "ОТДЕЛЕНИЕ РЕАНИМАЦИИ И ИНТЕНСИВНОЙ ТЕРАПИИ"].includes(name))
        matches.push({ branchId: branch.id, departmentId: department.id });
    }
  }
  if (!matches.length) throw Error("ORIT_NOT_FOUND");
  if (matches.length !== 1) throw Error("ORIT_AMBIGUOUS");
  return matches[0];
}

const [output, selectedBranch, ...extra] = process.argv.slice(2);
if (!output || !isAbsolute(output) || (selectedBranch && !uuid.test(selectedBranch)) || extra.length) {
  console.error("Usage: node prepare-owner-policy.mjs /absolute/private/owner-policy.json [branch-uuid]");
  process.exitCode = 1;
} else {
  try {
    const { accessToken, idToken } = await browserTokens();
    const { subject } = await verifyPhotoIdentity(accessToken, idToken).catch(() => { throw Error("BROWSER_TOKEN_INVALID"); });
    const location = await intensiveCareLocation(accessToken, selectedBranch);
    const policy = parsePhotoPolicy(JSON.stringify([{ subject, ...location }]));
    writeFileSync(output, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    console.log("Owner policy candidate saved with one ORIT department");
  } catch (error) {
    const reported = [...unavailable, "BROWSER_SESSION_UNAVAILABLE", "BROWSER_RESPONSE_INVALID", "BROWSER_TOKEN_INVALID",
      "BRANCH_LIST_UNAVAILABLE", "ORIT_NOT_FOUND", "ORIT_AMBIGUOUS"];
    console.error(reported.includes(error?.message) ? error.message : "OWNER_POLICY_PREPARATION_FAILED");
    process.exitCode = 1;
  }
}
