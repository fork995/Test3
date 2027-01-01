import http from 'node:http';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium }=createRequire(import.meta.url)('playwright');
const base=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const artifacts=path.join(base,'test-artifacts');
await fs.mkdir(artifacts,{recursive:true});
let auth=false, demo=true, fail=false, missing=false, calls=0;
const now=Date.now();
function fixture(window='24h') {
  const hours={'1h':1,'24h':24,'7d':168}[window];
  return {generatedAt:Date.now(),window,from:now-hours*3600e3,to:now,demo,coverage:{traffic:!missing,events:!missing,nic:!missing,note:''},
    summary:{requests:1247,denied:18,errors:3,bytesIn:9672345,bytesOut:28345393,activeClients:2,activeAccounts:1,seenClients:3},
    series:Array.from({length:24},(_,i)=>({at:now-hours*3600e3+i*(hours*3600e3/23),requests:[12,18,16,20,19,15,22,27,41,38,51,63,38,26,46,87,72,48,31,38,31,27,14,24][i],denied:i%5,errors:i%8===0?2:0,bytesIn:62000+i*50000,bytesOut:300000+(24-i)*15000})),
    ips:[{ip:'192.0.2.42',requests:894,denied:2,errors:0,bytesIn:7454934,bytesOut:11244392,lastAt:now-17000},{ip:'198.51.100.8',requests:225,denied:4,errors:1,bytesIn:795450,bytesOut:8343934,lastAt:now-230000},{ip:'203.0.113.17',requests:84,denied:12,errors:2,bytesIn:334900,bytesOut:512993,lastAt:now-834000}],
    hosts:[{host:'app.vetbackend.space',requests:1021,denied:11,bytesIn:529524,bytesOut:21912204},{host:'vetbackend.space',requests:226,denied:7,bytesIn:9142821,bytesOut:6433189}],
    clients:[{id:'dev-2f8d427a',account:'user-a3b75b',lastAt:now-17000,createdAt:now-3600000,updatedAt:now-3600000,expiresAt:now+18*3600e3,active:true,ip:'192.0.2.42',legacy:false},{id:'dev-3ac215fc',account:'user-a3b75b',lastAt:now-230000,createdAt:now-2400000,updatedAt:now-2400000,expiresAt:now+20*3600e3,active:true,ip:'198.51.100.8',legacy:false},{id:'dev-848d99a0',account:'user-a3b75b',lastAt:now-26*3600e3,createdAt:now-48*3600e3,updatedAt:now-25*3600e3,expiresAt:now-3600e3,active:false,ip:'203.0.113.17',legacy:true}],
    denials:[{at:now-600000,source:'backend',ip:'203.0.113.17',route:'session',status:401,reason:'invalid_token'},{at:now-900000,source:'caddy',ip:'203.0.113.17',route:'unknown',status:404,reason:'not_found'},{at:now-1200000,source:'backend',ip:'198.51.100.8',route:'photo',status:502,reason:'s3_error'}],
    events:[{at:now-17000,kind:'photo_uploaded',route:'photo',status:200,reason:'ok',client:'dev-2f8d427a'},{at:now-230000,kind:'session_refreshed',route:'session',status:200,reason:'ok',client:'dev-3ac215fc'},{at:now-600000,kind:'auth_denied',route:'session',status:401,reason:'invalid_token',client:null},{at:now-900000,kind:'session_created',route:'session',status:200,reason:'ok',client:'dev-2f8d427a'},{at:now-1200000,kind:'photo_failed',route:'photo',status:502,reason:'<img src=x onerror=alert(1)>',client:'dev-3ac215fc'}],
    host:{cpuPercent:12,ramUsedBytes:1256839424,ramTotalBytes:3977234432,diskFreeBytes:23548394240,diskTotalBytes:32000000000,tempC:47.2,uptimeSeconds:3*86400+18*3600+1600,rxBytesPerSec:53671,txBytesPerSec:12742,services:[{name:'Caddy',status:'active'},{name:'clevervet-photo',status:'active'}]}
  };
}
const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://127.0.0.1');
  const json=(status,object)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(object));};
  if(u.pathname==='/api/me')return json(200,{authenticated:auth||demo,demo});
  if(u.pathname==='/api/overview'){
    calls++;
    if(!auth&&!demo)return json(401,{code:'UNAUTHORIZED'});
    if(fail)return json(503,{code:'UNAVAILABLE'});
    return json(200,fixture(u.searchParams.get('window')||'24h'));
  }
  if(u.pathname==='/api/login'){
    let reqBody='';for await(const chunk of req)reqBody+=chunk;
    const value=JSON.parse(reqBody);
    assert.deepEqual(Object.keys(value),['password']);
    if(value.password==='test-pass'){auth=true;return json(200,{ok:true});}
    return json(401,{code:'UNAUTHORIZED'});
  }
  if(u.pathname==='/api/logout'){auth=false;return json(200,{ok:true});}
  const files={'/':'index.html','/styles.css':'styles.css','/app.js':'app.js'};
  const filename=files[u.pathname];
  if(!filename){res.writeHead(404);res.end();return;}
  res.writeHead(200,{'Content-Type':filename.endsWith('.html')?'text/html; charset=utf-8':filename.endsWith('.css')?'text/css':'text/javascript','Content-Security-Policy':"default-src 'none';script-src 'self';style-src 'self';connect-src 'self';img-src 'self';base-uri 'none';form-action 'self';frame-ancestors 'none'"});
  res.end(await fs.readFile(path.join(base,filename)));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || '/usr/bin/chromium',headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
const errors=[];
try {
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  page.on('pageerror',err=>errors.push(err.message));
  page.on('console',message=>{if(message.type()==='error' && !message.text().includes('Failed to load resource'))errors.push(message.text());});
  await page.goto(url);await page.locator('#content .metric').first().waitFor();
  assert.equal(await page.locator('#demoBanner').isVisible(),true);
  assert.match(await page.locator('#content').innerText(),/1247|1\s247/);
  await page.screenshot({path:path.join(artifacts,'overview-desktop.png'),fullPage:true});
  for(const name of ['clients','traffic','denials','system','events']){
    await page.locator('[data-section="'+name+'"]').click();
    assert.equal(await page.locator('[data-section="'+name+'"]').getAttribute('aria-current'),'page');
    assert.equal(await page.locator('#content').isVisible(),true);
  }
  assert.equal(await page.locator('#content img').count(),0);
  assert.match(await page.locator('#content').innerText(),/<img src=x onerror=alert\(1\)>/);
  await page.locator('[data-section="traffic"]').click();
  await page.screenshot({path:path.join(artifacts,'traffic-desktop.png'),fullPage:true});
  await page.locator('#windowSelect').selectOption('1h');await page.locator('#content table').first().waitFor();
  assert.match(await page.locator('#content').innerText(),/последний час/i);
  let before=calls;
  await page.locator('#refresh').click();await page.locator('#refresh').waitFor({state:'visible'});
  await page.waitForFunction(()=>!document.getElementById('refresh').disabled);
  assert.equal(calls,before+1);
  fail=true;
  await page.locator('#refresh').click();await page.waitForFunction(()=>document.querySelector('#notice').textContent.includes('Обновление не удалось'));
  assert.equal(await page.locator('#content table').first().isVisible(),true);
  fail=false;missing=true;
  await page.locator('#refresh').click();await page.waitForFunction(()=>document.querySelector('#notice').textContent.includes('Нет подтверждённых данных HTTP'));
  assert.match(await page.locator('#content').innerText(),/Нет access-лога/);
  missing=false;
  await page.locator('#refresh').click();await page.waitForFunction(()=>!document.getElementById('refresh').disabled);
  await page.locator('[data-section="overview"]').click();
  for(const width of [768,390,320]){
    await page.setViewportSize({width,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1),true,'overflow at '+width);
    if(width===390)await page.screenshot({path:path.join(artifacts,'overview-mobile.png'),fullPage:true});
  }
  await page.locator('[data-section="clients"]').click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
  demo=false;auth=false;
  await page.reload();await page.locator('#password').waitFor();
  assert.equal(await page.locator('#code').count(),0);
  await page.locator('#password').fill('bad-pass');
  await page.locator('#loginSubmit').click();await page.locator('#loginError').waitFor();
  assert.equal(await page.locator('#password').inputValue(),'');
  await page.locator('#password').fill('test-pass');
  await page.locator('#loginSubmit').click();await page.locator('#content .metric').first().waitFor();
  assert.equal(await page.locator('#demoBanner').isVisible(),false);
  await page.locator('#mobileLogout').click();await page.locator('#password').waitFor();
  assert.equal(await page.locator('#dashboard').isVisible(),false);
  assert.deepEqual(errors,[]);
  console.log('PASS: desktop/mobile, 6 sections, period, refresh, failed/stale and missing coverage, XSS text handling, login/logout, no page/console errors');
} finally {await browser.close();await new Promise(r=>server.close(r));}
