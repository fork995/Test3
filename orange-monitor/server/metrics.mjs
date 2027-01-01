import { constants } from 'node:fs';
import { open, opendir, lstat } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isIP } from 'node:net';

const H=3600_000, DAY=24*H;
export const WINDOWS=Object.freeze({'1h':H,'24h':DAY,'7d':7*DAY});
export const HOSTS=Object.freeze(['app.vetbackend.space','vetbackend.space']);
const ROUTES=new Set(['session','photo','health','static','assets','other','unknown']);
const KINDS=new Set(['session_registered','session_checked','session_deleted','photo_uploaded','request_denied','request_error']);
const REASONS=new Set([
'AUTH_INVALID','AUTH_REQUIRED','AUTH_EXPIRING','SESSION_REQUIRED','SESSION_REAUTH_REQUIRED','SESSION_STALE','SESSION_STORAGE_UNAVAILABLE','SESSION_LIMIT','RATE_LIMIT','NOT_FOUND','ORIGIN_DENIED','PREFLIGHT_DENIED','METHOD_DENIED','BODY_NOT_ALLOWED','PATIENT_DENIED','PATIENT_CARD_NOT_ACTIVE','PATIENT_CHANGED','JPEG_INVALID','JPEG_REQUIRED','TOO_LARGE','REQUEST_ID_REQUIRED','REQUEST_ID_CONFLICT','UPLOAD_IN_PROGRESS','CONFLICT_RISK_NOT_CONFIRMED','UPLOAD_FAILED','S3_CREDENTIALS_EXPIRED','S3_CREDENTIALS_UNAVAILABLE','S3_SIGNATURE_INVALID','S3_HEAD_MISMATCH','S3_PUT_RESULT_UNCERTAIN','PATIENT_PUT_UNCONFIRMED','UPSTREAM_ERROR','REQUEST_FAILED','OTHER_DENIAL'
]);
const PID_RE=/^[a-f0-9]{32}$/;
const MAX_LINE=32*1024;
const MAX_BYTES=32*1024*1024;
const MAX_RECORDS=50000;
const MIN_AT=Date.UTC(2020,0,1);
const validTime=n=>Number.isSafeInteger(n)&&n>=MIN_AT&&n<=Date.UTC(2100,0,1);
const asTime=n=>validTime(n)?n:null;
const statusCode=n=>Number.isInteger(n)&&n>=100&&n<=599;
const safeSize=n=>Number.isSafeInteger(n)&&n>=0&&n<=1024**4?n:null;
const routeOf=value=>typeof value==='string'&&ROUTES.has(value)?value:'unknown';
const safeId=value=>typeof value==='string'&&PID_RE.test(value)?value:null;
const safeIP=value=>typeof value==='string'&&value.length<=45&&/^[0-9a-fA-F:.]+$/.test(value)&&isIP(value)>0?value.toLowerCase():null;
const deny=status=>status>=400&&status<500;
const error=status=>status>=500;
const success=status=>status>=200&&status<300;
export function parseTraffic(line){
  let x;try{x=JSON.parse(line);}catch{return null;}
  if(!x||!x.request||typeof x.ts!=='number'||!statusCode(x.status))return null;
  // Fail closed on a raw access-log schema. Caddy must discard sensitive fields before disk.
  if(Object.hasOwn(x.request,'uri')||Object.hasOwn(x.request,'headers')||Object.hasOwn(x,'resp_headers'))return null;
  const at=Math.floor(x.ts*1000), host=typeof x.request.host==='string'?x.request.host.toLowerCase().replace(/:443$/,''):null;
  if(!validTime(at)||!HOSTS.includes(host))return null;
  const ip=safeIP(x.request.remote_ip),bytesIn=safeSize(x.bytes_read),bytesOut=safeSize(x.size);
  // Caddy 2.6.2 omits bytes_read. Keep the request, but never invent inbound bytes.
  if(!ip||bytesOut===null||(Object.hasOwn(x,'bytes_read')&&bytesIn===null))return null;
  return {at,host,ip,route:routeOf(x.route),status:x.status,bytesIn,bytesOut};
}
export function parseEvent(line){
  let x;try{x=JSON.parse(line);}catch{return null;}
  if(!x||x.v!==1||!validTime(x.at)||!KINDS.has(x.kind)||!statusCode(x.status))return null;
  const account=safeId(x.account),client=safeId(x.client);
  const reason=typeof x.reason==='string'&&REASONS.has(x.reason)?x.reason:null;
  const route=routeOf(x.route),isSession=x.kind.startsWith('session_');
  const createdAt=asTime(x.createdAt),updatedAt=asTime(x.updatedAt),expiresAt=asTime(x.expiresAt);
  if(isSession&&(!account||!client||!success(x.status)))return null;
  if(x.kind==='photo_uploaded'&&!success(x.status))return null;
  if(x.kind==='request_denied'&&!deny(x.status))return null;
  if(x.kind==='request_error'&&!error(x.status))return null;
  // Never send unsanitized fields: this whitelist is also the only data persisted in memory.
  return {at:x.at,kind:x.kind,route,status:x.status,
    reason:reason??(x.kind==='request_denied'?'OTHER_DENIAL':x.kind==='request_error'?'REQUEST_FAILED':null),
    client:account&&client?client:null,account:account&&client?account:null,ip:safeIP(x.ip),
    legacy:x.legacy===true,createdAt:createdAt!==null&&createdAt<=x.at?createdAt:null,
    updatedAt:updatedAt!==null&&updatedAt<=x.at?updatedAt:null,expiresAt:expiresAt!==null&&expiresAt<=x.at+DAY?expiresAt:null};
}

/* Reads active file plus bounded *uncompressed* rotated siblings. Rotation name constraints prevent
 * reading attacker-selected arbitrary paths. Dedicated service-controlled directories required.
 * Files can rotate mid-read: duplicates avoided by inode; missing/truncated data explicitly flagged.
 */
function isRotation(name,base){
  const ext=extname(base),stem=basename(base,ext);
  if(name===base)return true;
  const suffix=name.startsWith(base+'.')?name.slice(base.length+1):null;
  if(suffix&&/^[1-9][0-9]?$/.test(suffix))return true;
  if(name.startsWith(stem+'-')&&name.endsWith(ext)){
    const middle=name.slice(stem.length+1,name.length-ext.length);
    return /^[0-9][0-9TtZz+_.:-]{4,49}(?:-(?:size|time))?$/.test(middle);
  }
  return false;
}
export async function readRotated(path,parser,{now=Date.now(),maxBytes=MAX_BYTES,maxFiles=20,maxRecords=MAX_RECORDS}={}){
  if(!path)return {records:[],available:false,partial:false};
  const source=resolve(path),base=basename(source),dir=dirname(source);
  const candidates=[];let partial=false,scanned=0,available=false,validRows=0,invalidRows=0;
  try {
    const folder=await opendir(dir);
    for await(const entry of folder){
      if(++scanned>1024){partial=true;break;}
      if(!entry.isFile()||!isRotation(entry.name,base))continue;
      try{
        const full=join(dir,entry.name),st=await lstat(full);
        if(!st.isFile()||st.mtimeMs<now-14*DAY)continue;
        candidates.push({full,mtime:st.mtimeMs,active:entry.name===base});
      }catch{partial=true;}
    }
  } catch {return {records:[],available:false,partial:true};}
  candidates.sort((a,b)=>{
    if(a.active!==b.active)return Number(b.active)-Number(a.active);
    const an=basename(a.full),bn=basename(b.full);
    // Backend renames the newest segment to .1. Rapid size rotations may
    // share identical mtime, so use the writer's rotation order first.
    const ar=an.startsWith(base+'.')?Number(an.slice(base.length+1)):NaN;
    const br=bn.startsWith(base+'.')?Number(bn.slice(base.length+1)):NaN;
    if(Number.isInteger(ar)&&Number.isInteger(br))return ar-br;
    if(an!==base&&bn!==base&&!Number.isInteger(ar)&&!Number.isInteger(br)){
      // Caddy's timestamped names sort chronologically, including equal mtime.
      return bn.localeCompare(an);
    }
    return b.mtime-a.mtime;
  });
  if(candidates.length>maxFiles)partial=true;
  const records=[],inodes=new Set();
  let budget=maxBytes;
  for(const candidate of candidates.slice(0,maxFiles)){
    if(budget<=0||records.length>=maxRecords){partial=true;break;}
    let file;
    try{
      file=await open(candidate.full,constants.O_RDONLY|constants.O_NOFOLLOW);
      const st=await file.stat();
      if(!st.isFile()){partial=true;continue;}
      const key=`${st.dev}:${st.ino}`;if(inodes.has(key))continue;inodes.add(key);
      const length=Math.min(budget,st.size),offset=st.size-length;
      if(offset>0)partial=true;
      const buffer=Buffer.alloc(length);let bytes=0;
      while(bytes<length){const r=await file.read(buffer,bytes,length-bytes,offset+bytes);if(!r.bytesRead)break;bytes+=r.bytesRead;}
      budget-=length;
      if(bytes!==length)partial=true;
      available=true;
      const slice=buffer.subarray(0,bytes);
      let begin=0;if(offset>0){const nl=slice.indexOf(10);if(nl<0)continue;begin=nl+1;}
      // Ignore a writer's partial last line. No whole-file string/array split on untrusted data.
      let end=slice.length;
      const last=slice.lastIndexOf(10);
      if(last<begin){if(slice.length>0&&offset===0)partial=true;continue;}
      end=last+1;
      // Keep newest complete records first, especially when an abuse burst exceeds record cap.
      for(let newline=end-1;newline>=begin;){
        if(records.length>=maxRecords){partial=true;break;}
        const prior=newline>begin?slice.lastIndexOf(10,newline-1):-1;
        const pos=Math.max(begin,prior+1),size=newline-pos;
        if(size>0&&size<=MAX_LINE){
          const record=parser(slice.subarray(pos,newline).toString('utf8'));
          if(record){validRows++;if(record.at>=now-14*DAY&&record.at<=now)records.push(record);}
          else {invalidRows++;partial=true;}
        }else if(size>MAX_LINE){partial=true;}
        if(prior<begin)break;
        newline=prior;
      }
    }catch{partial=true;}finally{await file?.close().catch(()=>{});}
  }
  // Opening a foreign/raw file is not proof that we have measurable traffic.
  return {records,available:available&&!(invalidRows>0&&validRows===0),partial};
}

const emptyCounts=()=>({requests:0,denied:0,errors:0,bytesIn:0,bytesOut:0});
function addCounts(out,r){out.requests++;if(deny(r.status))out.denied++;if(error(r.status))out.errors++;out.bytesIn=out.bytesIn===null||r.bytesIn===null?null:out.bytesIn+r.bytesIn;out.bytesOut+=r.bytesOut;}
function boundedEntries(map,key,seed,max=5000){
  if(map.has(key))return map.get(key);
  if(map.size>=max)return null;
  map.set(key,seed);return seed;
}
const reduceReason=status=> status===401?'HTTP_401':status===403?'HTTP_403':status===404?'HTTP_404':status===413?'HTTP_413':status===429?'HTTP_429':error(status)?'HTTP_5XX':'HTTP_4XX';
export function buildOverview({traffic,events,host,window='24h',now=Date.now(),demo=false}){
  const span=WINDOWS[window];if(!span)throw new Error('Unsupported window');
  const from=now-span;
  const step=window==='1h'?5*60_000:window==='24h'?H:6*H;
  const series=Array.from({length:Math.ceil(span/step)},(_,i)=>({at:from+i*step,...emptyCounts()}));
  const summary={...emptyCounts(),activeClients:0,activeAccounts:0,seenClients:0};
  const ips=new Map(),hosts=new Map(HOSTS.map(host=>[host,{host,...emptyCounts()}]));
  const caddyRefusals=[];
  const selectedTraffic=traffic.records.filter(r=>r.at>=from&&r.at<=now);
  let groupTruncated=false;
  for(const r of selectedTraffic){
    addCounts(summary,r); addCounts(series[Math.min(series.length-1,Math.floor((r.at-from)/step))],r);
    const ip=boundedEntries(ips,r.ip,{ip:r.ip,lastAt:r.at,...emptyCounts()});
    if(ip){addCounts(ip,r);ip.lastAt=Math.max(ip.lastAt,r.at);}
    else groupTruncated=true;
    addCounts(hosts.get(r.host),r);
    if(deny(r.status)||error(r.status))caddyRefusals.push({source:'caddy',at:r.at,ip:r.ip,route:r.route,status:r.status,reason:reduceReason(r.status)});
  }

  // Session inventory is the last verified observation over all retained events, not direct presence
  // nor a count of physical devices. No failed/anonymous event can create/refresh a client.
  const clients=new Map();let clientTruncated=false;
  // readRotated returns newest-first; reverse before stable time sort to preserve
  // write order when two events have the same millisecond (e.g. register/logout).
  const sortedEvents=events.records.toReversed().filter(e=>e.at<=now&&e.at>=now-14*DAY).sort((a,b)=>a.at-b.at);
  for(const e of sortedEvents){
    if(!e.client||!e.account||!success(e.status))continue;
    if(!['session_registered','session_checked','session_deleted','photo_uploaded'].includes(e.kind))continue;
    const client=boundedEntries(clients,e.client,{id:e.client,account:e.account,lastAt:e.at,createdAt:null,updatedAt:null,expiresAt:null,active:false,ip:null,legacy:e.legacy,deleted:false});
    if(!client){clientTruncated=true;continue;}
    if(client.account!==e.account)continue;
    client.lastAt=e.at;
    client.ip=e.ip??client.ip;
    client.legacy=e.legacy;
    if(e.kind==='session_deleted'){client.deleted=true;continue;}
    if(e.kind==='session_registered'||e.kind==='session_checked'){
      client.deleted=false;
      client.createdAt=e.createdAt??client.createdAt;
      client.updatedAt=e.updatedAt??client.updatedAt;
      client.expiresAt=e.expiresAt??client.expiresAt;
    }else if(e.kind==='photo_uploaded'&&!client.deleted&&e.expiresAt!==null){
      client.createdAt=e.createdAt??client.createdAt;
      client.updatedAt=e.updatedAt??client.updatedAt;
      client.expiresAt=e.expiresAt;
    }
  }
  const activeAccounts=new Set();
  for(const c of clients.values()){
    c.active=!c.deleted&&c.expiresAt!==null&&c.expiresAt>now;
    if(c.active){summary.activeClients++;activeAccounts.add(c.account);}
  }
  summary.activeAccounts=activeAccounts.size;summary.seenClients=clients.size;
  const selectedEvents=sortedEvents.filter(e=>e.at>=from);
  const backendRefusals=selectedEvents.filter(e=>e.kind==='request_denied'||e.kind==='request_error')
    .map(e=>({at:e.at,source:'backend',ip:e.ip,route:e.route,status:e.status,reason:e.reason}));
  const denials=[...caddyRefusals,...backendRefusals].sort((a,b)=>b.at-a.at).slice(0,200);
  const inboundUnknown=selectedTraffic.some(r=>r.bytesIn===null);
  if(inboundUnknown)for(const bucket of series)if(!bucket.requests)bucket.bytesIn=null;
  const note=[
    'Трафик: только запросы Caddy к нашим двум доменам. Размеры HTTP-тел, не сетевые пакеты.',
    inboundUnknown?'Входящий HTTP: часть записей Caddy не содержит bytes_read. Неизвестный объём обозначен прочерком, а не нулём.':null,
    'Клиенты: подтверждённые обращения за доступный период (до 14 дней); активна сессия, не обязательно устройство онлайн.',
    'Отказы backend — детализация; счётчики HTTP взяты только из Caddy, дубли не суммируются.',
    !traffic.available?'Журнал Caddy недоступен.':traffic.partial?'Журнал Caddy прочитан частично (лимит или ротация).':null,
    !events.available?'Журнал backend недоступен.':events.partial?'Журнал backend прочитан частично (лимит или ротация).':null,
    groupTruncated||clientTruncated?'Часть групп не показана (лимит памяти).':null,
    !host?.nicAvailable?'Скорость сети ещё не измерена или интерфейс не задан.':null,
    demo?'Учебные, не реальные данные.':null
  ].filter(Boolean).join(' ');
  return {generatedAt:now,window,from,to:now,demo,coverage:{traffic:traffic.available,events:events.available,nic:Boolean(host?.nicAvailable),note},
    summary,series,ips:[...ips.values()].sort((a,b)=>b.requests-a.requests||b.bytesOut-a.bytesOut).slice(0,200),
    hosts:[...hosts.values()].map(({errors,...h})=>h),
    clients:[...clients.values()].sort((a,b)=>Number(b.active)-Number(a.active)||b.lastAt-a.lastAt).slice(0,200).map(({deleted,...c})=>c),
    denials,events:selectedEvents.slice(-200).reverse().map(({at,kind,route,status,reason,client})=>({at,kind,route,status,reason,client})),
    host:host?.stats??{}};
}
