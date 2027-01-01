import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { UploadError } from "./adminPhoto.js";

export const sessionLifetime = 24 * 60 * 60 * 1000;
export const photoReauthMargin = 65_000;
const format = Buffer.from("clevervet-photo-sessions-v1\n");
const maxSessions = 2000;
const maxFileBytes = maxSessions * 18_000;
export function isPhotoToken(value: unknown): value is string {
  return typeof value === "string" && value.length <= 8192 && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value);
}

export const isClientSessionId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const sessionKey = (subject: string, clientId?: string) => JSON.stringify([subject, clientId ?? null]);

interface SessionInput {
  subject: string;
  clientId?: string;
  accessToken: string;
  idToken: string;
  accessExpiresAt: number;
  idExpiresAt: number;
  storageExpiresAt: number | null;
}
interface Session extends SessionInput {
  createdAt: number;
  updatedAt: number;
}

export function sessionStatus(session: Session) {
  const { createdAt, updatedAt, accessExpiresAt, idExpiresAt, storageExpiresAt } = session;
  const expiresAt = updatedAt + sessionLifetime;
  const usableUntil = Math.min(expiresAt, accessExpiresAt, idExpiresAt, storageExpiresAt ?? Infinity);
  return { active: true, createdAt, updatedAt, expiresAt, accessExpiresAt, idExpiresAt, storageExpiresAt, usableUntil };
}

const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
function validSession(value: unknown): value is Session {
  const row = value as Partial<Session> | null;
  return !!row && typeof row.subject === "string" && /^[A-Za-z0-9|@._:-]{1,256}$/.test(row.subject) &&
    (row.clientId === undefined || isClientSessionId(row.clientId)) &&
    isPhotoToken(row.accessToken) && isPhotoToken(row.idToken) &&
    timestamp(row.createdAt) && timestamp(row.updatedAt) && row.createdAt <= row.updatedAt &&
    timestamp(row.accessExpiresAt) && timestamp(row.idExpiresAt) &&
    (row.storageExpiresAt === null || timestamp(row.storageExpiresAt));
}

export class PhotoSessions {
  private rows = new Map<string, Session>();
  private available = true;
  private fingerprint?: string;

  constructor(private readonly file: string, private readonly key: Buffer, private readonly now = Date.now) {
    if (key.length !== 32) throw Error("Invalid photo session encryption key");
    try {
      const fd = openSync(file, "r");
      let data: Buffer;
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.size > maxFileBytes || (process.platform !== "win32" && info.mode & 0o077))
          throw Error();
        this.fingerprint = this.fileVersion(info);
        data = readFileSync(fd);
      } finally { closeSync(fd); }
      if (data.length <= format.length + 28 || !data.subarray(0, format.length).equals(format)) throw Error();
      const start = format.length;
      const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(start, start + 12));
      cipher.setAAD(format);
      cipher.setAuthTag(data.subarray(start + 12, start + 28));
      const plaintext = Buffer.concat([cipher.update(data.subarray(start + 28)), cipher.final()]);
      try {
        const records: unknown = JSON.parse(plaintext.toString("utf8"));
        if (!Array.isArray(records) || records.length > maxSessions) throw Error();
        for (const row of records) {
          if (!validSession(row)) throw Error();
          const recordKey = sessionKey(row.subject, row.clientId);
          if (this.rows.has(recordKey)) throw Error();
          this.rows.set(recordKey, row);
        }
      } finally { plaintext.fill(0); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || this.fingerprint !== undefined) this.disable();
    }
  }

  get(subject: string, accessToken: string, clientId?: string) {
    this.prune();
    const row = this.rows.get(sessionKey(subject, clientId));
    return row?.accessToken === accessToken ? row : undefined;
  }

  register(data: SessionInput) {
    this.prune();
    const now = this.now();
    const recordKey = sessionKey(data.subject, data.clientId);
    const previous = this.rows.get(recordKey);
    if (previous?.accessToken === data.accessToken && previous.idToken === data.idToken) return previous;
    if (previous && (data.accessExpiresAt < previous.accessExpiresAt || data.idExpiresAt < previous.idExpiresAt ||
      (data.accessExpiresAt === previous.accessExpiresAt && data.idExpiresAt === previous.idExpiresAt)))
      throw new UploadError("SESSION_STALE", 409);
    const row = { ...data, createdAt: previous?.createdAt ?? now, updatedAt: now };
    if (!validSession(row)) throw new UploadError("AUTH_INVALID", 401);
    if (!previous && this.rows.size >= maxSessions) throw new UploadError("SESSION_LIMIT", 503);
    const updated = new Map(this.rows).set(recordKey, row);
    this.save(updated);
    return row;
  }

  remove(subject: string, accessToken: string, clientId?: string) {
    const removed = this.get(subject, accessToken, clientId);
    if (!removed) return;
    const updated = new Map(this.rows);
    updated.delete(sessionKey(subject, clientId));
    this.save(updated);
    return removed;
  }

  prune() {
    this.checkFile();
    const now = this.now();
    const updated = new Map([...this.rows].filter(([, row]) => sessionStatus(row).usableUntil > now));
    if (updated.size !== this.rows.size) this.save(updated);
  }

  private checkFile() {
    if (!this.available) throw new UploadError("SESSION_STORAGE_UNAVAILABLE", 503);
    try {
      if (this.fileVersion(statSync(this.file)) === this.fingerprint) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && this.fingerprint === undefined) return;
    }
    this.disable();
    throw new UploadError("SESSION_STORAGE_UNAVAILABLE", 503);
  }

  private fileVersion(info: ReturnType<typeof fstatSync>) {
    return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
  }

  private save(updated: Map<string, Session>) {
    const nonce = randomBytes(12);
    const temporary = `${this.file}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
      cipher.setAAD(format);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify([...updated.values()]), "utf8"), cipher.final()]);
      const fd = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(fd, Buffer.concat([format, nonce, cipher.getAuthTag(), ciphertext]));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temporary, this.file);
      if (process.platform !== "win32") {
        const directory = openSync(dirname(this.file), "r");
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
      this.fingerprint = this.fileVersion(statSync(this.file));
      this.rows = updated;
    } catch {
      try { unlinkSync(temporary); } catch { /* missing temporary file */ }
      this.disable();
      throw new UploadError("SESSION_STORAGE_UNAVAILABLE", 503);
    }
  }

  private disable() {
    this.available = false;
    this.rows.clear();
  }
}
