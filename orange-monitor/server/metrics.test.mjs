import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTraffic,parseEvent,buildOverview,readRotated } from './metrics.mjs';
import { mkdtemp,writeFile,symlink,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const now=Date.now(),H=3600_000;
const account='a'.repeat(32),client='b'.repeat(32),other='c'.repeat(32);
const traffic=(delta=1000,extra={})=>JSON.stringify({ts:(now-delta)/1000,request:{host:'app.vetbackend.space',method:'GET',remote_ip:'192.0.2.1'},status:200,size:90,bytes_read:2,route:'assets',...extra});
const event=(delta=1000,extra={})=>JSON.stringify({v:1,at:now-delta,kind:'session_registered',route:'session',status:200,reason:null,client,account,ip:'192.0.2.1',legacy:false,createdAt:now-1e5,updatedAt:now-delta,expiresAt:now+H,...extra});
const overview=(tr,ev,w='1h')=>buildOverview({traffic:{records:tr.map(parseTraffic).filter(Boolean),available:true,partial:false},events:{records:ev.map(parseEvent).filter(Boolean).reverse().sort((a,b)=>b.at-a.at),available:true,partial:false},host:{stats:{},nicAvailable:false},window:w,now});
test('traffic accepts only owned domains, safe IP, no raw URL or headers',()=>{
  assert.equal(parseTraffic(traffic()).bytesOut,90);
  assert.equal(parseTraffic(traffic(1000,{request:{host:'original.clevervet.example',remote_ip:'192.0.2.1'}})),null);
  for(const request of [{host:'vetbackend.space',remote_ip:'not-an-ip'},{host:'vetbackend.space',remote_ip:'192.0.2.1',uri:'/patient?secret=1'},{host:'vetbackend.space',remote_ip:'192.0.2.1',headers:{Authorization:['secret']}}]){
    assert.equal(parseTraffic(traffic(1000,{request})),null);
  }
  assert.equal(parseTraffic(traffic(1000,{resp_headers:{}})),null);
  assert.equal(parseTraffic(traffic(1000,{route:'<script>evil</script>'})).route,'unknown');
});
test('backend event never exposes unknown fields or raw identity/reason',()=>{
  const r=parseEvent(event(1000,{kind:'request_denied',status:403,reason:'secret malicious html',client:'x.y.z',account:'private',token:'secret'}));
  assert.equal(r.reason,'OTHER_DENIAL');assert.equal(r.client,null);assert.equal(r.account,null);
  assert(!JSON.stringify(r).includes('secret'));assert.equal(parseEvent(event(1000,{client:'raw-id'})),null);
  assert.equal(parseEvent(event(1000,{kind:'request_error',status:200})),null);
  assert.equal(parseEvent(event(1000,{kind:'session_registered',status:401})),null);
});
test('summary counts Caddy only and preserves backend denial detail without double-count',()=>{
  const o=overview([traffic(),traffic(2000,{status:403,size:20}),traffic(3000,{status:502}),traffic(2*H)],
    [event(1000,{kind:'request_denied',status:403,reason:'AUTH_REQUIRED'})]);
  assert.equal(o.summary.requests,3);assert.equal(o.summary.denied,1);assert.equal(o.summary.errors,1);
  assert.equal(o.summary.bytesIn,6);assert.equal(o.summary.bytesOut,200);
  assert.equal(o.denials.length,3);assert(o.denials.some(r=>r.reason==='AUTH_REQUIRED'&&r.source==='backend'));
  assert.equal(o.ips[0].requests,3);assert.equal(o.series.reduce((a,b)=>a+b.requests,0),3);
  assert.equal(o.summary.activeClients,0);
});
test('independent verified client sessions, expiry and deletion do not resurrect',()=>{
  const o=overview([],[
    event(4*H),
    event(3*H,{client:other,expiresAt:now-10}),
    event(70000,{kind:'session_checked',updatedAt:now-70000}),
    event(10000,{kind:'session_deleted',status:204}),
    event(5000,{kind:'photo_uploaded',route:'photo'}),
    event(1000,{client:other,kind:'session_registered'}),
    event(100,{kind:'request_denied',status:401,client:'d'.repeat(32),reason:'SESSION_REQUIRED'})
  ]);
  assert.equal(o.summary.seenClients,2);assert.equal(o.summary.activeClients,1);assert.equal(o.summary.activeAccounts,1);
  assert.equal(o.clients.find(x=>x.id===client).active,false);
  assert.equal(o.clients.find(x=>x.id===other).active,true);
  assert.equal(overview([], [event(4000,{expiresAt:now-1})]).summary.activeClients,0);
  assert.equal(overview([], [event(3*H)]).summary.activeClients,1); // active inventory across retained logs
});
test('rotation includes exact siblings, bounded newest complete lines, no symlinks',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orange-monitor-logs-'));
  try{
    const file=join(dir,'access.json'),rot=join(dir,'access-2027-01-01T120000-size.json');
    await writeFile(file,[traffic(100000),traffic(90000),traffic(5000)].join('\n')+'\n{"part');
    await writeFile(rot,traffic(200000)+'\n');
    await writeFile(join(dir,'private.json'),traffic(2000)+'\n'); // unrelated ignored
    await symlink(join(dir,'private.json'),join(dir,'access-2027-01-01T130000.json'));
    const a=await readRotated(file,parseTraffic,{now});
    assert.equal(a.available,true);assert.equal(a.records.length,4);assert(!a.records.some(x=>x.at===now-2000));
    const b=await readRotated(file,parseTraffic,{now,maxRecords:1});
    assert.equal(b.partial,true);assert.equal(b.records.length,1);assert.equal(b.records[0].at,now-5000);
    const c=await readRotated(file,parseTraffic,{now,maxBytes:Buffer.byteLength(traffic(5000)+'\n{"part')+5});
    assert(c.partial);assert(c.records.every(x=>x.at>now-100000));
    assert.equal((await readRotated(join(dir,'absent.json'),parseTraffic,{now})).available,false);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('raw journal schema is marked unavailable instead of pretending zero traffic',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orange-monitor-raw-'));
  try{
    const file=join(dir,'access.json');
    await writeFile(file,traffic(1000,{request:{host:'vetbackend.space',remote_ip:'192.0.2.1',headers:{Authorization:['synthetic-secret']}}})+'\n');
    const result=await readRotated(file,parseTraffic,{now});
    assert.equal(result.available,false);assert.equal(result.partial,true);
    assert.deepEqual(result.records,[]);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('same-ms session transitions preserve physical write order across rotation',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orange-monitor-event-rotation-'));
  const d=1000,reg=event(d),del=event(d,{kind:'session_deleted',status:204});
  try{
    const current=join(dir,'events.jsonl');
    await writeFile(join(dir,'events.jsonl.2'),reg+'\n');
    await writeFile(join(dir,'events.jsonl.1'),reg+'\n');
    await writeFile(current,del+'\n');
    const read=await readRotated(current,parseEvent,{now});
    const make=events=>buildOverview({traffic:{records:[],available:false},events,host:{stats:{}},window:'1h',now});
    assert.equal(make(read).summary.activeClients,0);
    // A real subsequent new registration in the same millisecond wins.
    await writeFile(current,del+'\n'+reg+'\n');
    assert.equal(make(await readRotated(current,parseEvent,{now})).summary.activeClients,1);
    // Rotation order is explicit even if every rotated file has identical mtime.
    await writeFile(join(dir,'events.jsonl.2'),reg+'\n');
    await writeFile(join(dir,'events.jsonl.1'),del+'\n');
    await writeFile(current,'');
    assert.equal(make(await readRotated(current,parseEvent,{now})).summary.activeClients,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('Caddy 2.6.2 records retain status/IP/outbound; mixed ingress is unknown, not zero',()=>{
  const legacy=extra=>{const x=JSON.parse(traffic(1000,extra));delete x.bytes_read;return JSON.stringify(x);};
  assert.equal(parseTraffic(legacy({})).bytesIn,null);
  assert.equal(parseTraffic(traffic(1000,{bytes_read:'not-a-number'})),null);
  const old=legacy({status:403,size:20});
  const o=overview([old,traffic(2000)],[]);
  assert.equal(o.summary.requests,2);
  assert.equal(o.summary.denied,1);
  assert.equal(o.summary.bytesOut,110);
  assert.equal(o.summary.bytesIn,null);
  assert.equal(o.ips[0].bytesIn,null);
  assert.equal(o.hosts.find(h=>h.requests).bytesIn,null);
  assert(o.series.every(b=>b.bytesIn===null));
  assert(o.coverage.note.includes('bytes_read'));
  assert.equal(overview([traffic()],[]).summary.bytesIn,2);
});
