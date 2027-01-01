import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createAdminServer } from './server.mjs';
import { makeCredential,parseCredential,COOKIE } from './auth.mjs';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const password='synthetic only strong administrator password 98';
const credential=parseCredential(JSON.stringify(await makeCredential(password)));
const origin='https://install.vetbackend.space';
const host='install.vetbackend.space';
async function serve(opts,fn){
  const dir=await mkdtemp(join(tmpdir(),'orange-monitor-server-'));
  await writeFile(join(dir,'index.html'),'<!doctype html><title>demo</title>');
  const s=createAdminServer({credential,uiDir:dir,caddyPath:join(dir,'access.json'),eventPath:join(dir,'events.jsonl'),...opts});
  await new Promise((ok,fail)=>{s.once('error',fail);s.listen(0,'127.0.0.1',ok);});
  const port=s.address().port;
  const get=(path,{method='GET',headers={},body=null,target=host}={})=>new Promise((resolve,reject)=>{
    const payload=body===null?null:typeof body==='string'?body:JSON.stringify(body);
    const req=request({hostname:'127.0.0.1',port,path,method,headers:{Host:target,...(payload!==null?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}:{}),...headers}},res=>{
      const buf=[];res.on('data',x=>buf.push(x));res.on('end',()=>{
        const text=Buffer.concat(buf).toString('utf8');let data;try{data=JSON.parse(text);}catch{data=text;}
        resolve({status:res.statusCode,headers:res.headers,data});
      });
    }); req.on('error',reject);req.end(payload??undefined);
  });
  try{await fn(get,port,dir);}finally{await new Promise(ok=>{s.close(ok);s.closeAllConnections();});await rm(dir,{recursive:true,force:true});}
}
test('production requires credential and all metrics are protected',async()=>{
  assert.throws(()=>createAdminServer());
  await serve({},async(get,port,dir)=>{
    const me=await get('/api/me');assert.deepEqual(me.data,{authenticated:false,demo:false});
    assert.equal((await get('/api/overview')).status,401);
    assert.equal((await get('/api/overview',{target:'evil.example'})).status,403);
    const html=await get('/');assert.equal(html.status,200);assert.equal(html.headers['cache-control'],'no-store');
    assert.match(html.headers['content-security-policy'],/frame-ancestors 'none'/);
    assert.equal((await get('/package.json')).status,404);
    assert.equal((await get('/api/me',{method:'OPTIONS'})).headers['access-control-allow-origin'],undefined);
    assert.equal((await get('/api/login',{method:'POST',body:{password}})).status,403);
    assert.equal((await get('/api/login',{method:'POST',headers:{Origin:'https://app.vetbackend.space'},body:{password}})).status,403);
    assert.equal((await get('/api/login',{method:'POST',headers:{Origin:origin},body:'bad-json'})).status,400);
    assert.equal((await get('/api/login',{method:'POST',headers:{Origin:origin},body:{password:'x'.repeat(1025)}})).status,413);
    assert.equal((await get('/api/login',{method:'POST',headers:{Origin:origin},body:{password:'wrong password longer than 16'}})).status,401);
    const login=await get('/api/login',{method:'POST',headers:{Origin:origin},body:{password}});
    assert.equal(login.status,200);assert.equal(login.data.authenticated,true);
    const cookie=login.headers['set-cookie'][0];assert.match(cookie,new RegExp('^'+COOKIE+'='));
    assert.match(cookie,/Secure; HttpOnly; SameSite=Strict/);
    const headers={Cookie:cookie.split(';')[0]};
    assert.equal((await get('/api/me',{headers})).data.authenticated,true);
    const overview=await get('/api/overview?window=1h',{headers});
    assert.equal(overview.status,200);assert.equal(overview.data.demo,false);assert.equal(overview.data.coverage.traffic,false);
    assert.equal((await get('/api/overview?window=../../etc',{headers})).status,400);
    assert.equal((await get('/api/logout',{method:'POST',body:{},headers})).status,403);
    assert.equal((await get('/api/logout',{method:'POST',body:{},headers:{...headers,Origin:origin}})).status,200);
    assert.equal((await get('/api/overview',{headers})).status,401);
  });
});
test('login attempts globally bounded',async()=>{
  await serve({}, async(get)=>{
    for(let i=0;i<8;i++)assert.equal((await get('/api/login',{method:'POST',headers:{Origin:origin},body:{password:'incorrect long enough password'}})).status,401);
    const r=await get('/api/login',{method:'POST',headers:{Origin:origin},body:{password}});
    assert.equal(r.status,429);assert(Number(r.headers['retry-after'])>0);
  });
});
test('explicit synthetic demo binds local host only and reveals no prod state',async()=>{
  await serve({demo:true},async(get,port)=>{
    assert.equal((await get('/api/overview')).status,403); // production domain not accepted in demo
    const opts={target:'127.0.0.1:'+port};
    const me=await get('/api/me',opts);assert.deepEqual(me.data,{authenticated:true,demo:true});
    const r=await get('/api/overview?window=7d',opts);assert.equal(r.status,200);
    assert.equal(r.data.demo,true);assert(r.data.summary.requests>0);assert(r.data.clients.length>0);
  });
});
