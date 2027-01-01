import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCredential,verifyPassword,parseCredential,SessionStore,COOKIE,LoginLimiter,sessionCookie,readCredential } from './auth.mjs';
import { mkdtemp, writeFile, chmod, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const pw='test only twelve random words and some digits 9827';
test('scrypt salted credential, correct/incorrect passwords and no plaintext',async()=>{
  const a=await makeCredential(pw),b=await makeCredential(pw);
  assert.notEqual(a.salt,b.salt);
  assert.notEqual(a.hash,b.hash);
  assert(!JSON.stringify(a).includes(pw));
  assert.equal(await verifyPassword(pw,parseCredential(JSON.stringify(a))),true);
  assert.equal(await verifyPassword('wrong but long enough',parseCredential(JSON.stringify(a))),false);
  assert.equal(await verifyPassword('',parseCredential(JSON.stringify(a))),false);
  await assert.rejects(makeCredential('tiny'));
  assert.throws(()=>parseCredential('{"v":1}'));
});
test('credential rejects world-readable files, symlinks, missing',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orange-monitor-auth-'));
  try{
    const file=join(dir,'secret.json');await writeFile(file,JSON.stringify(await makeCredential(pw)),{mode:0o600});
    const c=await readCredential(file);assert.equal(c.hash.length,32);
    await chmod(file,0o644);await assert.rejects(readCredential(file));
    await chmod(file,0o600);await symlink(file,join(dir,'link'));await assert.rejects(readCredential(join(dir,'link')));
    await assert.rejects(readCredential());
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('opaque sessions expire on idle and absolute deadlines and logout',()=>{
  let t=1000;
  const s=new SessionStore({now:()=>t,idleMs:20,absoluteMs:50,max:2});
  const first=s.issue(),header=COOKIE+'='+first;
  assert.equal(first.length,43);assert(!s.map.has(first));
  assert(s.authenticate(header));assert(!s.authenticate(header+'; '+header));
  assert.match(sessionCookie(first),/Secure; HttpOnly; SameSite=Strict/);
  t+=19;assert(s.authenticate(header));
  t+=19;assert(s.authenticate(header));
  t+=12;assert(!s.authenticate(header)); // absolute cap despite activity
  const second=s.issue();t+=21;assert(!s.authenticate(COOKIE+'='+second));
  const third=s.issue();s.remove(COOKIE+'='+third);assert(!s.authenticate(COOKIE+'='+third));
  const initial=s.issue();s.issue();s.issue();assert(!s.authenticate(COOKIE+'='+initial)); // bounded
});
test('limiter bounds concurrency, number of attempts and recovers after window',()=>{
  let t=0;const limiter=new LoginLimiter({now:()=>t,maxAttempts:3,maxConcurrent:2,windowMs:100});
  assert(limiter.begin());assert(limiter.begin());assert(!limiter.begin());
  limiter.end();assert(limiter.begin());limiter.end();limiter.end();assert(!limiter.begin());
  assert(limiter.retryAfter()>0);t+=101;assert(limiter.begin());limiter.end();
});
