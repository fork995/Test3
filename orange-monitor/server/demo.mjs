import { parseTraffic,parseEvent } from './metrics.mjs';
export function demoData(now=Date.now()){
  const H=3600000,DAY=24*H;
  const ips=['192.0.2.41','192.0.2.92','198.51.100.27','203.0.113.18','203.0.113.77'];
  const clients=['8a7b5d911e69024f8a7b5d911e69024f','34c81a684fe872e134c81a684fe872e1','530186b06113907d530186b06113907d'];
  const accounts=['60606060606060606060606060606060','61616161616161616161616161616161'];
  const caddy=[],events=[];
  for(let i=0;i<7*24*4;i++){
    const at=now-i*15*60000-1000;
    const n=(i%21<5?22:5)+(i%6);
    for(let j=0;j<n;j++){
      const status=(i+j)%37===0?403:(i+j)%59===0?502:(i+j)%19===0?404:200;
      const x={ts:(at-j*4000)/1000,request:{host:j%3===0?'vetbackend.space':'app.vetbackend.space',method:j%3===0?'POST':'GET',remote_ip:ips[(j+i)%ips.length]},
        status,size:status===200?(j%3===0?496:12600+(i*j%410)*31):90,bytes_read:j%11===0&&j%3===0?180000:0,
        route:j%3===0?'session':'assets'};
      caddy.push(parseTraffic(JSON.stringify(x)));
    }
  }
  const base=(i,at,kind,status,reason=null)=>({v:1,at,kind,route:kind==='photo_uploaded'?'photo':'session',status,reason,
    client:clients[i],account:accounts[i===2?1:0],ip:ips[i],legacy:false,createdAt:at-6*H,updatedAt:at,expiresAt:at+6*H});
  for(let i=0;i<3;i++){
    const at=now-(i+1)*60000;
    events.push(parseEvent(JSON.stringify(base(i,at-2*H,'session_registered',200))));
    events.push(parseEvent(JSON.stringify(base(i,at,'session_checked',200))));
  }
  for(const [delta,kind,status,reason] of [[5,'photo_uploaded',200,null],[12,'request_denied',401,'SESSION_REQUIRED'],[34,'request_denied',403,'ORIGIN_DENIED'],[65,'request_error',502,'UPSTREAM_ERROR']]){
    const x=base(1,now-delta*60000,kind,status,reason);
    if(kind.startsWith('request_')){x.client=null;x.account=null;x.expiresAt=null;}
    events.push(parseEvent(JSON.stringify(x)));
  }
  events.push(parseEvent(JSON.stringify(base(2,now-30000,'session_deleted',204))));
  return {traffic:{records:caddy.filter(Boolean),available:true,partial:false},events:{records:events.filter(Boolean).reverse().sort((a,b)=>b.at-a.at),available:true,partial:false},
    host:{nicAvailable:true,stats:{cpuPercent:12.4,ramUsedBytes:1420*1024**2,ramTotalBytes:4*1024**3,diskFreeBytes:37*1024**3,diskTotalBytes:64*1024**3,tempC:47.2,uptimeSeconds:3*DAY/1000+5*H/1000,rxBytesPerSec:4128,txBytesPerSec:23890,services:[{name:'Caddy',status:'active'},{name:'Backend',status:'active'}]}}};
}
