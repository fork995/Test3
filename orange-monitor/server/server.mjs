import http from 'node:http';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionStore, LoginLimiter, sessionCookie, clearCookie, readCredential, verifyPassword } from './auth.mjs';
import { parseTraffic,parseEvent,readRotated,buildOverview,WINDOWS } from './metrics.mjs';
import { HostSampler } from './host.mjs';
import { demoData } from './demo.mjs';

const DEFAULT_UI=resolve(dirname(fileURLToPath(import.meta.url)),'../ui');
const ORIGIN='https://install.vetbackend.space';
const HOST='install.vetbackend.space';
const TYPES={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'};
const ASSET_RE=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}\.(css|js|svg|png|ico|woff2)$/;
const MAX_BODY=1024;
function headers(res,demo){
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
  if(!demo)res.setHeader('Strict-Transport-Security','max-age=31536000');
}
function json(res,status,body){
  const payload=JSON.stringify(body);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Content-Length':Buffer.byteLength(payload)});res.end(payload);
}
function reject(res,status){json(res,status,{error:status===401?'UNAUTHORIZED':status===429?'TRY_LATER':status===403?'FORBIDDEN':status===404?'NOT_FOUND':status>=500?'UNAVAILABLE':'BAD_REQUEST'});}
function hostAllowed(host,demo){
  if(typeof host!=='string')return false;
  return demo?/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host):host===HOST||host===HOST+':443';
}
function sameOrigin(req,demo){
  const site=req.headers['sec-fetch-site'];
  if(site!==undefined&&site!=='same-origin')return false;
  return req.headers.origin===(demo?'http://'+req.headers.host:ORIGIN);
}
async function bodyJSON(req){
  if(typeof req.headers['content-type']!=='string'||!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']))return {status:400};
  if(req.headers['content-encoding'])return {status:400};
  if(Number(req.headers['content-length'])>MAX_BODY)return {status:413};
  return new Promise(resolve=>{
    let size=0,chunks=[],settled=false;
    const finish=result=>{
      if(settled)return;
      settled=true;
      req.off('data',data);req.off('end',end);req.off('error',abort);req.off('aborted',abort);
      chunks=[];resolve(result);
    };
    const abort=()=>finish({status:400});
    const data=c=>{
      size+=c.length;
      if(size>MAX_BODY){finish({status:413});req.resume();return;}
      chunks.push(c);
    };
    const end=()=>{
      try{
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        finish(body&&typeof body==='object'&&!Array.isArray(body)?{body}:{status:400});
      }catch{finish({status:400});}
    };
    req.on('data',data);req.once('end',end);req.once('error',abort);req.once('aborted',abort);
  });
}
async function asset(res,filepath,head){
  let h;
  try{
    h=await open(filepath,constants.O_RDONLY|constants.O_NOFOLLOW);
    const st=await h.stat();if(!st.isFile()||st.size>2*1024*1024)return reject(res,404);
    const body=await h.readFile();
    res.writeHead(200,{'Content-Type':TYPES[extname(filepath)],'Content-Length':body.length});
    res.end(head?undefined:body);
  }catch{reject(res,404);}finally{await h?.close().catch(()=>{});}
}

class DataCache {
  constructor({caddyPath,eventPath,iface,now,demo}) {
    this.caddyPath=caddyPath;this.eventPath=eventPath;this.now=now;this.demo=demo;
    this.host=new HostSampler({iface,now});this.at=null;this.data=null;this.pending=null;
    this.derived=new Map();
  }
  async get(window){
    const t=this.now();
    if(!this.data||t-this.at>=30000){
      if(!this.pending){
        this.pending=this.refresh(t).finally(()=>{this.pending=null;});
      }
      await this.pending;
    }
    if(!this.derived.has(window))this.derived.set(window,buildOverview({...this.data,window,now:this.at,demo:this.demo}));
    return this.derived.get(window);
  }
  async refresh(t){
    if(this.demo)this.data=demoData(t);
    else {
      // Parse sequentially (one bounded stream buffer at a time); multiple requests share this work.
      const traffic=await readRotated(this.caddyPath,parseTraffic,{now:t});
      const events=await readRotated(this.eventPath,parseEvent,{now:t});
      this.data={traffic,events,host:await this.host.get()};
    }
    this.at=t;this.derived.clear();
  }
}
export function createAdminServer({demo=false,credential,uiDir=DEFAULT_UI,now=Date.now,
  caddyPath='/var/log/clevervet-monitor/caddy/access.json',eventPath='/var/log/clevervet-monitor/backend/events.jsonl',iface=''}={}){
  if(!demo&&(!credential||!Buffer.isBuffer(credential.hash)||credential.hash.length!==32||!Buffer.isBuffer(credential.salt)||credential.salt.length!==16))throw new Error('Production credential required');
  const sessions=new SessionStore({now}),limiter=new LoginLimiter({now}),cache=new DataCache({demo,caddyPath,eventPath,iface,now});
  const server=http.createServer({maxHeaderSize:8192,headersTimeout:10000,requestTimeout:10000,keepAliveTimeout:5000}, async(req,res)=>{
    headers(res,demo);
    try{
      if(!hostAllowed(req.headers.host,demo))return reject(res,403);
      if(!req.url||req.url.length>2048||!req.url.startsWith('/')||req.url.startsWith('//'))return reject(res,400);
      const url=new URL(req.url,demo?'http://'+req.headers.host:ORIGIN),path=url.pathname,method=req.method;
      // Cross-origin POST rejection before parsing the body. No CORS or preflight handling.
      if(method==='POST'&&!sameOrigin(req,demo))return reject(res,403);
      if(path==='/api/me'&&method==='GET'){
        return json(res,200,{authenticated:demo||sessions.authenticate(req.headers.cookie),demo});
      }
      if(path==='/api/login'&&method==='POST'){
        if(!limiter.begin()){
          res.setHeader('Retry-After',limiter.retryAfter());return reject(res,429);
        }
        try{
          const payload=await bodyJSON(req);
          if(payload.status)return reject(res,payload.status);
          if(Object.keys(payload.body).length!==1||typeof payload.body.password!=='string')return reject(res,400);
          if(!demo&&!await verifyPassword(payload.body.password,credential))return reject(res,401);
          if(!demo){sessions.remove(req.headers.cookie);res.setHeader('Set-Cookie',sessionCookie(sessions.issue()));}
          return json(res,200,{authenticated:true,demo});
        }finally{limiter.end();}
      }
      if(path==='/api/logout'&&method==='POST'){
        const payload=await bodyJSON(req);
        if(payload.status)return reject(res,payload.status);
        if(Object.keys(payload.body).length!==0)return reject(res,400);
        sessions.remove(req.headers.cookie);
        if(!demo)res.setHeader('Set-Cookie',clearCookie);
        return json(res,200,{authenticated:demo,demo});
      }
      if(path.startsWith('/api/')){
        if(!demo&&!sessions.authenticate(req.headers.cookie))return reject(res,401);
        if(path!=='/api/overview')return reject(res,404);
        if(method!=='GET')return reject(res,405);
        const keys=[...url.searchParams.keys()];
        const window=url.searchParams.get('window')||'24h';
        if(keys.some(k=>k!=='window')||keys.length>1||!Object.hasOwn(WINDOWS,window))return reject(res,400);
        return json(res,200,await cache.get(window));
      }
      if(!['GET','HEAD'].includes(method))return reject(res,405);
      const filename=path==='/'||path==='/index.html'?'index.html':path.slice(1);
      if(filename!=='index.html'&&!ASSET_RE.test(filename))return reject(res,404);
      return await asset(res,join(uiDir,filename),method==='HEAD');
    }catch{
      // Do not log request content, exceptions with paths, credentials or body.
      if(!res.headersSent&&!res.destroyed)reject(res,503);
      else if(!res.writableEnded)res.end();
    }
  });
  server.maxConnections=32;
  server.maxRequestsPerSocket=30;
  server.setTimeout(15000,socket=>socket.destroy());
  return server;
}
async function main(){
  const args=process.argv.slice(2);
  if(args.some(x=>x!=='--demo'))throw new Error('Unknown option');
  const demo=args.includes('--demo');
  if(!demo&&process.getuid?.()===0)throw new Error('Run using a dedicated unprivileged user, not root');
  const port=Number(process.env.ADMIN_PORT??8799);
  if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid ADMIN_PORT');
  const credential=demo?undefined:await readCredential(process.env.ADMIN_CREDENTIAL_FILE);
  const server=createAdminServer({demo,credential,caddyPath:process.env.ADMIN_CADDY_LOG,eventPath:process.env.ADMIN_EVENT_LOG,iface:process.env.ADMIN_NIC});
  server.on('error',()=>{console.error('Admin listen failed');process.exitCode=1;});
  server.listen(port,'127.0.0.1',()=>console.log(`Orange Monitor: ${demo?'synthetic demo':'production (authenticated)'} at 127.0.0.1:${port}`));
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{server.close();server.closeAllConnections();});
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(err=>{
  // Only controlled startup error messages; avoid leaking paths through filesystem exceptions.
  console.error(err.code?'Admin startup failed; check configuration and file permissions':err.message);
  process.exitCode=1;
});
