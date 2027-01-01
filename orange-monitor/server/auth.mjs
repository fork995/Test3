import { createHash, randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

const scrypt = promisify(derive);
const options = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
const HASH_BYTES = 32, SALT_BYTES = 16;
export const COOKIE = '__Host-orange-monitor';
const TOKEN_RE = /^[a-zA-Z0-9_-]{43}$/;
const HEX_SALT = /^[0-9a-f]{32}$/;
const HEX_HASH = /^[0-9a-f]{64}$/;
export function isPassword(value) {
  return typeof value === 'string' && Array.from(value).length >= 16 && Buffer.byteLength(value) <= 256;
}
export async function makeCredential(password) {
  if (!isPassword(password)) throw new Error('Password must be at least 16 characters, maximum 256 UTF-8 bytes');
  const salt = randomBytes(SALT_BYTES);
  const hash = await scrypt(password, salt, HASH_BYTES, options);
  return { v: 1, scheme: 'scrypt-32768-8-1', salt: salt.toString('hex'), hash: hash.toString('hex') };
}
export function parseCredential(raw) {
  let obj;
  try { obj = JSON.parse(raw); } catch { throw new Error('Invalid credential file'); }
  if (!obj || obj.v !== 1 || obj.scheme !== 'scrypt-32768-8-1' || typeof obj.salt !== 'string' || typeof obj.hash !== 'string' || !HEX_SALT.test(obj.salt) || !HEX_HASH.test(obj.hash)) {
    throw new Error('Invalid credential file');
  }
  return { salt: Buffer.from(obj.salt, 'hex'), hash: Buffer.from(obj.hash, 'hex') };
}
export async function readCredential(path) {
  if (!path) throw new Error('ADMIN_CREDENTIAL_FILE is required');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    // Readable by the service account, never world-readable or group-writable.
    if (!stat.isFile() || stat.size > 4096 || (stat.mode & 0o037) !== 0) throw new Error('Unsafe credential file permissions/size');
    return parseCredential(await file.readFile({encoding:'utf8'}));
  } finally { await file.close(); }
}
export async function verifyPassword(value, credential) {
  // Always derive for an invalid string too. No normalization/truncation of real passwords.
  const allowed = isPassword(value);
  const result = await scrypt(allowed ? value : 'invalid-password-placeholder', credential.salt, HASH_BYTES, options);
  return timingSafeEqual(result, credential.hash) && allowed;
}
function tokenHash(token) { return createHash('sha256').update(token).digest('hex'); }
function extractCookie(header) {
  if (typeof header !== 'string' || header.length > 4096) return null;
  const matches = header.split(';').map(x => x.trim()).filter(x => x.startsWith(COOKIE + '='));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(COOKIE.length + 1);
  return TOKEN_RE.test(token) ? token : null;
}
export class SessionStore {
  constructor({now = Date.now, absoluteMs=8*3600_000, idleMs=30*60_000, max=32}={}) {
    this.now=now; this.absoluteMs=absoluteMs; this.idleMs=idleMs; this.max=max; this.map=new Map();
  }
  purge() {
    const t=this.now();
    for (const [k,v] of this.map) if (t >= v.end || t >= v.idle) this.map.delete(k);
  }
  issue() {
    this.purge();
    while(this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    const token = randomBytes(32).toString('base64url');
    const t=this.now();
    this.map.set(tokenHash(token), {end:t+this.absoluteMs,idle:t+this.idleMs});
    return token;
  }
  authenticate(header) {
    this.purge(); const token=extractCookie(header);
    if (!token) return false;
    const k=tokenHash(token), v=this.map.get(k);
    if (!v) return false;
    v.idle=Math.min(v.end,this.now()+this.idleMs);
    return true;
  }
  remove(header) {
    const token=extractCookie(header);
    if (token) this.map.delete(tokenHash(token));
  }
}
export const sessionCookie = token => `${COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=28800`;
export const clearCookie = `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
export class LoginLimiter {
  constructor({now=Date.now,maxAttempts=8,windowMs=5*60_000,maxConcurrent=2}={}) {
    // All calls originate via local Caddy; deliberately no trust in spoofable IP headers.
    this.now=now;this.maxAttempts=maxAttempts;this.windowMs=windowMs;this.maxConcurrent=maxConcurrent;
    this.attempts=[];this.concurrent=0;
  }
  begin() {
    const at=this.now();
    this.attempts=this.attempts.filter(x => at-x < this.windowMs);
    if(this.attempts.length>=this.maxAttempts || this.concurrent>=this.maxConcurrent) return false;
    this.attempts.push(at);this.concurrent++;return true;
  }
  end(){this.concurrent=Math.max(0,this.concurrent-1);}
  // Do not reset a global abuse budget on successful authentication.
  retryAfter(){return this.attempts.length>=this.maxAttempts ? Math.max(1,Math.ceil((this.windowMs-(this.now()-this.attempts[0]))/1000)) : 2;}
}
