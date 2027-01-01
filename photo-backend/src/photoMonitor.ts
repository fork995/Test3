import { createHmac } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { isIP } from "node:net";
import { basename, isAbsolute } from "node:path";

export type MonitorRoute = "session" | "photo" | "other";
export type MonitorKind = "session_registered" | "session_checked" | "session_deleted" | "photo_uploaded"
  | "request_denied" | "request_error";

const kinds = new Set(["session_registered", "session_checked", "session_deleted", "photo_uploaded", "request_denied", "request_error"]);
const routes = new Set(["session", "photo", "other"]);
const reasonCodes = new Set([
  "AUTH_INVALID", "AUTH_REQUIRED", "AUTH_EXPIRING", "SESSION_REQUIRED", "SESSION_REAUTH_REQUIRED",
  "SESSION_STALE", "SESSION_STORAGE_UNAVAILABLE", "SESSION_LIMIT", "RATE_LIMIT", "NOT_FOUND",
  "ORIGIN_DENIED", "PREFLIGHT_DENIED", "METHOD_DENIED", "BODY_NOT_ALLOWED", "PATIENT_DENIED",
  "PATIENT_CARD_NOT_ACTIVE", "PATIENT_CHANGED", "JPEG_INVALID", "JPEG_REQUIRED", "TOO_LARGE",
  "REQUEST_ID_REQUIRED", "REQUEST_ID_CONFLICT", "UPLOAD_IN_PROGRESS", "CONFLICT_RISK_NOT_CONFIRMED",
  "UPLOAD_FAILED", "S3_CREDENTIALS_EXPIRED", "S3_CREDENTIALS_UNAVAILABLE", "S3_SIGNATURE_INVALID",
  "S3_HEAD_MISMATCH", "S3_PUT_RESULT_UNCERTAIN", "PATIENT_PUT_UNCONFIRMED", "UPSTREAM_ERROR"
]);

// Never serialize the raw error, response body or request. Only known enums leave this module.
export function reasonFor(status: number, code: unknown): string | null {
  if (status < 400) return null;
  if (typeof code === "string" && reasonCodes.has(code)) return code;
  if (typeof code === "string" && /^(?:BRANCH_GET|PATIENT_LIST|PATIENT_GET|S3_PUT|S3_HEAD)_HTTP_[1-5][0-9]{2}$/.test(code))
    return "UPSTREAM_ERROR";
  return status >= 500 ? "REQUEST_FAILED" : "OTHER_DENIAL";
}

// Accept this field only from the fixed loopback Caddy reverse_proxy with an explicit
// header_up overwrite (not a user-controlled X-Forwarded-For chain).
export function proxyIp(request: { socket: { remoteAddress?: string }; headers: IncomingHttpHeaders }): string | null {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "")) return null;
  const ip = request.headers["x-clevervet-monitor-ip"];
  return typeof ip === "string" && ip.length <= 45 && !ip.includes("%") && isIP(ip) !== 0 ? ip : null;
}

type SessionMeta = { createdAt: number; updatedAt: number; usableUntil: number };
type VerifiedClient = { subject: string; clientId?: string; session?: SessionMeta };
interface RecordInput {
  kind: MonitorKind;
  route: MonitorRoute;
  status: number;
  reason?: unknown;
  ip?: string | null;
  verified?: VerifiedClient;
}
const timestamp = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

const DAY = 86_400_000;
const maxFileBytes = 2 * 1024 * 1024;
// Together with the current segment, <32 MiB of journal on disk.
const backups = 15;
const maxQueueBytes = 256 * 1024;
const maxAge = 14 * DAY;
const day = (t: number) => Math.floor(t / DAY);

const ENOENT = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

export class PhotoMonitor {
  private queue: string[] = [];
  private queueBytes = 0;
  private running?: Promise<void>;
  private closed = false;
  private closing?: Promise<void>;
  private lastPurge = 0;
  private lastWarning = -Infinity;
  private timer: NodeJS.Timeout;
  private readonly key: Buffer;

  constructor(private readonly file: string, key: Buffer,
    private readonly now = Date.now, flushMs = 1000) {
    if (!isAbsolute(file) || basename(file) !== "events.jsonl" || key.length !== 32)
      throw Error("Invalid photo monitoring configuration");
    // This is a separate 32-byte credential, never a phototoken/encryption key.
    this.key = Buffer.from(key);
    this.timer = setInterval(() => { void this.flush(); }, flushMs);
    this.timer.unref();
  }

  private alias(domain: string, values: readonly unknown[]): string {
    return createHmac("sha256", this.key).update("clevervet-monitor-v1\0" + domain + "\0")
      .update(JSON.stringify(values)).digest("hex").slice(0, 32);
  }

  record(input: RecordInput) {
    // All journal helpers are optional; nothing here may change an API result.
    if (this.closed) return;
    try {
      if (!kinds.has(input.kind) || !routes.has(input.route) || !Number.isInteger(input.status) || input.status < 100 || input.status > 599) return;
      const { verified } = input;
      const subject = verified?.subject;
      const valid = typeof subject === "string" && subject.length > 0 && subject.length <= 256;
      const clientId = valid && typeof verified?.clientId === "string" && verified.clientId.length <= 64
        ? verified.clientId : undefined;
      const ip = typeof input.ip === "string" && input.ip.length <= 45 &&
        !input.ip.includes("%") && isIP(input.ip) !== 0 ? input.ip : null;
      const row = {
        v: 1, at: this.now(), kind: input.kind, route: input.route, status: input.status,
        reason: reasonFor(input.status, input.reason),
        account: valid ? this.alias("account", [subject]) : null,
        client: valid ? this.alias("client", [subject, clientId ?? null]) : null,
        ip, legacy: valid && clientId === undefined,
        createdAt: valid ? timestamp(verified?.session?.createdAt) : null,
        updatedAt: valid ? timestamp(verified?.session?.updatedAt) : null,
        expiresAt: valid ? timestamp(verified?.session?.usableUntil) : null
      };
      const line = JSON.stringify(row) + "\n";
      const size = Buffer.byteLength(line);
      if (size > 1024 || this.queueBytes + size > maxQueueBytes) {
        this.warning();
        return;
      }
      this.queue.push(line);
      this.queueBytes += size;
    } catch { this.warning(); }
  }

  private warning() {
    // Never log a filesystem path, IP, raw exception, credential or request input.
    if (this.now() - this.lastWarning >= 60_000) {
      this.lastWarning = this.now();
      console.warn("Photo monitoring events may be incomplete");
    }
  }

  private async info(file: string) {
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1 || (process.platform !== "win32" && (info.mode & 0o007) !== 0))
        throw Error("Unsafe monitoring segment");
      return info;
    } catch (error) {
      if (ENOENT(error)) return undefined;
      throw error;
    }
  }

  private async remove(file: string) {
    if (await this.info(file)) await unlink(file);
  }

  private async purge(now: number) {
    for (let i = 0; i <= backups; i++) {
      const file = i ? `${this.file}.${i}` : this.file;
      const info = await this.info(file);
      if (info && now - info.mtimeMs >= maxAge) await unlink(file);
    }
    this.lastPurge = now;
  }

  private async rotate() {
    await this.remove(`${this.file}.${backups}`);
    for (let i = backups - 1; i >= 0; i--) {
      const from = i ? `${this.file}.${i}` : this.file;
      if (await this.info(from)) await rename(from, `${this.file}.${i + 1}`);
    }
  }

  // Bounded batching, one writer, no overlapping disk operations. Lost batches on
  // IO failure are intentionally not retried indefinitely; the clinical service
  // remains available and an informational warning is emitted at most once/minute.
  flush(): Promise<void> {
    if (this.running) return this.running;
    const batch = this.queue.join("");
    this.queue = [];
    this.queueBytes = 0;
    this.running = this.write(batch).catch(() => this.warning())
      .finally(() => { this.running = undefined; });
    return this.running;
  }

  private async write(batch: string) {
    const now = this.now();
    if (now - this.lastPurge >= 60 * 60 * 1000) await this.purge(now);
    if (!batch.length) return;
    const info = await this.info(this.file);
    if (info && (info.size + Buffer.byteLength(batch) > maxFileBytes || day(info.mtimeMs) !== day(now)))
      await this.rotate();
    const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
      constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = await open(this.file, flags, 0o660);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== "win32" && (stat.mode & 0o007) !== 0) ||
        stat.size + Buffer.byteLength(batch) > maxFileBytes) throw Error("Unsafe monitoring file");
      await handle.writeFile(batch);
    } finally { await handle.close(); }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.timer);
    this.closing = (async () => {
      await this.running;
      await this.flush();
      this.key.fill(0);
    })();
    return this.closing;
  }
}
