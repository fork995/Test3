// Run after applying telemetry patch and building photo-backend; all fixtures synthetic.
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import {parseEvent,parseTraffic,readRotated,buildOverview} from './server/metrics.mjs';
const source=process.argv[2];
if(!source)throw new Error('Pass the built photo-backend/dist/photoMonitor.js path');
const {PhotoMonitor}=await import(pathToFileURL(resolve(source)).href);
const dir=await mkdtemp(join(tmpdir(),'clevervet-monitor-integration-'));
let monitor;
try {
 const eventPath=join(dir,'events.jsonl'), trafficPath=join(dir,'access.json'), now=Date.now();
 const subject='synthetic-user-marker', A='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', B='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 const session={createdAt:now-6000,updatedAt:now-3000,usableUntil:now+3600000};
 monitor=new PhotoMonitor(eventPath,randomBytes(32));
 for(const clientId of [A,B])monitor.record({kind:'session_registered',route:'session',status:200,ip:'192.0.2.10',verified:{subject,clientId,session}});
 monitor.record({kind:'session_deleted',route:'session',status:204,ip:'192.0.2.10',verified:{subject,clientId:B,session}});
 monitor.record({kind:'request_denied',route:'photo',status:403,reason:'PATIENT_DENIED',ip:'192.0.2.10'});
 monitor.record({kind:'request_denied',route:'other',status:404,reason:'FAKE-SECRET-DO-NOT-LOG',ip:'198.51.100.2'});
 await monitor.close();monitor=null;
 const raw=await readFile(eventPath,'utf8');
 for(const marker of [subject,A,B,'FAKE-SECRET-DO-NOT-LOG'])assert(!raw.includes(marker),'Raw marker in telemetry');
 const rows=[200,204,403,404,502].map((status,i)=>({ts:(now-1000+i)/1000,request:{host:i===0?'app.vetbackend.space':'vetbackend.space',method:'GET',remote_ip:'192.0.2.10'},status,size:100,bytes_read:20,route:i===2?'photo':'session'}));
 await writeFile(trafficPath,rows.map(r=>JSON.stringify(r)).join('\n')+'\n',{mode:0o640});
 const opts={now:Date.now()+1000};
 const traffic=await readRotated(trafficPath,parseTraffic,opts),events=await readRotated(eventPath,parseEvent,opts);
 const overview=buildOverview({traffic,events,host:{stats:{services:[]},nicAvailable:false},window:'24h',now:opts.now});
 assert.equal(overview.summary.requests,5);assert.equal(overview.summary.denied,2);assert.equal(overview.summary.errors,1);assert.equal(overview.summary.bytesOut,500);
 assert.equal(overview.summary.seenClients,2);assert.equal(overview.summary.activeClients,1);assert.equal(overview.summary.activeAccounts,1);
 assert.equal(overview.clients.length,2);assert.notEqual(overview.clients[0].id,overview.clients[1].id);assert.equal(overview.clients[0].account,overview.clients[1].account);
 assert(overview.denials.some(r=>r.reason==='PATIENT_DENIED'));assert(overview.denials.some(r=>r.reason==='OTHER_DENIAL'));
 for(const marker of [subject,A,B,'FAKE-SECRET-DO-NOT-LOG'])assert(!JSON.stringify(overview).includes(marker));
 console.log('Actual compiled telemetry writer -> journal reader -> admin statistics: PASS; two isolated devices, delete one, Caddy counts only, redaction verified.');
} finally {await monitor?.close();await rm(dir,{recursive:true,force:true});}
