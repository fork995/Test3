import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PhotoMonitor, proxyIp, reasonFor } from "./photoMonitor.js";

const scratch = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "photo-monitor-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const deny = { kind: "request_denied" as const, route: "session" as const, status: 401, reason: "AUTH_REQUIRED" };

test("monitor rejects arbitrary reasons, requires exact loopback and valid single IP", () => {
  assert.equal(reasonFor(401, "VERY_SECRET_DATA"), "OTHER_DENIAL");
  assert.equal(reasonFor(503, "VERY_SECRET_DATA"), "REQUEST_FAILED");
  assert.equal(reasonFor(503, "SESSION_STORAGE_UNAVAILABLE"), "SESSION_STORAGE_UNAVAILABLE");
  assert.equal(reasonFor(502, "PATIENT_GET_HTTP_503"), "UPSTREAM_ERROR");
  const address = (remoteAddress: string, value: string | string[]) =>
    proxyIp({ socket: { remoteAddress }, headers: { "x-clevervet-monitor-ip": value } });
  assert.equal(address("192.0.2.1", "198.51.100.1"), null);
  assert.equal(address("127.0.0.1", "198.51.100.1"), "198.51.100.1");
  assert.equal(address("::1", "2001:db8::1"), "2001:db8::1");
  assert.equal(address("127.0.0.1", "1.1.1.1, 2.2.2.2"), null);
  assert.equal(address("127.0.0.1", ["1.1.1.1"]), null);
  assert.equal(address("127.0.0.1", "fe80::1%eth0"), null);
});

test("bounded queue, byte rotation, private files and stale segment eviction", async t => {
  const dir = scratch(t);
  const file = join(dir, "events.jsonl");
  const cap = 2 * 1024 * 1024;
  writeFileSync(file, Buffer.alloc(cap), { mode: 0o660 });
  const expired = file + ".12";
  writeFileSync(expired, "obsolete", { mode: 0o660 });
  const old = new Date(Date.now() - 15 * 86_400_000);
  utimesSync(expired, old, old);
  const monitor = new PhotoMonitor(file, randomBytes(32), Date.now, 60_000);
  for (let i = 0; i < 10_000; i++) monitor.record(deny);
  await monitor.close();
  const names = readdirSync(dir);
  assert.deepEqual(names.sort(), ["events.jsonl", "events.jsonl.1"]);
  assert.equal(statSync(file + ".1").size, cap);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o007, 0);
  assert.ok(statSync(file).size <= 256 * 1024);
  const rows = readFileSync(file, "utf8").trim().split("\n");
  assert.ok(rows.length > 0 && rows.length < 10_000);
  for (const row of rows) assert.equal(JSON.parse(row).reason, "AUTH_REQUIRED");
});

test("rejects a symlink rather than following it and leaves target unchanged", { skip: process.platform === "win32" }, async t => {
  const dir = scratch(t);
  const target = join(dir, "target");
  writeFileSync(target, "synthetic-sentinel", { mode: 0o600 });
  const file = join(dir, "events.jsonl");
  symlinkSync(target, file);
  const monitor = new PhotoMonitor(file, randomBytes(32));
  monitor.record(deny);
  await monitor.close();
  assert.equal(readFileSync(target, "utf8"), "synthetic-sentinel");
});
