import { cpus, totalmem, freemem, uptime } from 'node:os';
import { readFile, statfs } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec=promisify(execFile);
const H='clevervet-photo';
const nullStats=()=>({cpuPercent:null,ramUsedBytes:null,ramTotalBytes:null,diskFreeBytes:null,diskTotalBytes:null,tempC:null,uptimeSeconds:null,rxBytesPerSec:null,txBytesPerSec:null,services:[{name:'Caddy',status:'unknown'},{name:'Backend',status:'unknown'}]});
function cpuSample(){
  const samples=cpus();if(!samples.length)return null;
  let idle=0,total=0;
  for(const sample of samples){
    idle+=sample.times.idle;
    total+=Object.values(sample.times).reduce((a,b)=>a+b,0);
  }
  return {idle,total};
}
async function memory(){
  // On Linux MemAvailable is a better available-RAM measurement than MemFree.
  try{
    const mem=await readFile('/proc/meminfo','utf8');
    const total=Number(mem.match(/^MemTotal:\s+(\d+) kB/m)?.[1])*1024;
    const available=Number(mem.match(/^MemAvailable:\s+(\d+) kB/m)?.[1])*1024;
    if(total>0&&available>=0&&available<=total)return {ramUsedBytes:total-available,ramTotalBytes:total};
  }catch{}
  const n=totalmem(),f=freemem();
  return {ramUsedBytes:n>0?n-f:null,ramTotalBytes:n>0?n:null};
}
async function disk(){
  try{
    const s=await statfs('/',{bigint:true});
    const free=Number(s.bavail*s.bsize),total=Number(s.blocks*s.bsize);
    if(Number.isSafeInteger(free)&&Number.isSafeInteger(total))return {diskFreeBytes:free,diskTotalBytes:total};
  }catch{}
  return {diskFreeBytes:null,diskTotalBytes:null};
}
async function temp(){
  try{
    const x=Number((await readFile('/sys/class/thermal/thermal_zone0/temp','utf8')).trim())/1000;
    return Number.isFinite(x)&&x>=-20&&x<=130?Math.round(x*10)/10:null;
  }catch{return null;}
}
async function nic(iface){
  if(typeof iface!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/.test(iface)||iface==='lo')return null;
  try{
    const f='/sys/class/net/'+iface+'/statistics/';
    const [rx,tx]=await Promise.all(['rx_bytes','tx_bytes'].map(x=>readFile(f+x,'utf8')));
    return {rx:BigInt(rx.trim()),tx:BigInt(tx.trim())};
  }catch{return null;}
}
async function service(unit){
  try{
    const r=await exec('systemctl',['is-active',unit],{timeout:1000,maxBuffer:1024});
    const x=r.stdout.trim();
    return ['active','inactive','failed','activating','deactivating'].includes(x)?x:'unknown';
  }catch(err){
    const x=typeof err.stdout==='string'?err.stdout.trim():'';
    return ['inactive','failed','activating','deactivating'].includes(x)?x:'unknown';
  }
}
export class HostSampler {
  constructor({iface='',now=Date.now}={}){this.iface=iface;this.now=now;this.prev=null;this.last=null;this.inflight=null;}
  async get(){
    const at=this.now();
    if(this.last&&at-this.last.at<10000)return this.last.result;
    if(this.inflight)return this.inflight;
    this.inflight=this.collect(at).finally(()=>{this.inflight=null;});
    return this.inflight;
  }
  async collect(at){
    const stats=nullStats();
    const [mem,d,thermal,network,caddy,backend]=await Promise.all([memory(),disk(),temp(),nic(this.iface),service('caddy'), service(H)]);
    Object.assign(stats,mem,d,{tempC:thermal,uptimeSeconds:uptime(),services:[{name:'Caddy',status:caddy},{name:'Backend',status:backend}]});
    const cpu=cpuSample();let nicAvailable=false;
    if(this.prev&&at>this.prev.at&&at-this.prev.at<=5*60_000){
      if(cpu&&this.prev.cpu){
        const full=cpu.total-this.prev.cpu.total,idle=cpu.idle-this.prev.cpu.idle;
        if(full>0&&idle>=0&&idle<=full)stats.cpuPercent=Math.round((full-idle)/full*1000)/10;
      }
      if(network&&this.prev.network){
        const rx=network.rx-this.prev.network.rx,tx=network.tx-this.prev.network.tx,sec=(at-this.prev.at)/1000;
        if(rx>=0n&&tx>=0n&&sec>0){
          const r=Number(rx)/sec,t=Number(tx)/sec;
          if(Number.isFinite(r)&&Number.isFinite(t)){stats.rxBytesPerSec=Math.round(r);stats.txBytesPerSec=Math.round(t);nicAvailable=true;}
        }
      }
    }
    this.prev={at,cpu,network};
    const result={stats,nicAvailable};
    this.last={at,result};
    return result;
  }
}
