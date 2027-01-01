import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const dir = new URL('../',import.meta.url);
const html = await readFile(new URL('index.html',dir),'utf8');
const css = await readFile(new URL('styles.css',dir),'utf8');
const js = await readFile(new URL('app.js',dir),'utf8');
const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(x=>x[1]);
assert.equal(new Set(ids).size,ids.length);
for(const match of js.matchAll(/\$\('([^']+)'\)/g))assert(ids.includes(match[1]),'missing id '+match[1]);
assert(!/\bstyle=|<style|on(click|error|load)=/i.test(html));
assert(!/\b(innerHTML|outerHTML|insertAdjacentHTML|eval|document\.write)\b/.test(js));
assert(!/https?:\/\//i.test(html));
assert(!/TOTP|одноразовый код|аутентификатор/i.test(html));
assert(html.includes('maxlength="256"'));
assert(css.includes('prefers-reduced-motion'));
class FakeNode {
  constructor(tag='div'){this.tag=tag;this.attrs={};this.children=[];this.handlers={};this.className='';this.hidden=false;this.disabled=false;this.dataset={};this.value='';this._text='';}
  set textContent(value){this._text=String(value);this.children=[];}
  get textContent(){return this._text+this.children.map(n=>n instanceof FakeNode?n.textContent:String(n)).join(' ');}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this._text='';this.children=[];this.append(...children);}
  setAttribute(name,value){this.attrs[name]=String(value);}
  getAttribute(name){return this.attrs[name]??null;}
  removeAttribute(name){delete this.attrs[name];}
  addEventListener(name,fn){this.handlers[name]=fn;}
  querySelector(sel){if(sel==='.status-dot')return this._dot??=(new FakeNode('span'));return null;}
  querySelectorAll(sel){if(sel==='button[data-section]')return buttons;return [];}
  focus(){}
  reset(){nodes.password.value='';}
  closest(){return this;}
}
const nodes=Object.fromEntries(ids.map(id=>[id,new FakeNode()]));
const buttons=['overview','clients','traffic','denials','system','events'].map(name=>{const el=new FakeNode('button');el.dataset.section=name;return el;});
let now=Date.now();
let sample={
  generatedAt:now,window:'24h',from:now-864e5,to:now,demo:true,coverage:{traffic:true,events:true,nic:true,note:''},
  summary:{requests:3,denied:1,errors:1,bytesIn:1024,bytesOut:2048,activeClients:1,activeAccounts:1,seenClients:2},
  series:[{at:now-3600000,requests:3,denied:1,errors:1,bytesIn:1024,bytesOut:2048}],
  ips:[{ip:'192.0.2.1',requests:3,denied:1,errors:1,bytesIn:1024,bytesOut:2048,lastAt:now}],
  hosts:[{host:'app.vetbackend.space',requests:3,bytesIn:1024,bytesOut:2048,denied:1}],
  clients:[{id:'dev-demo',account:'account-demo',lastAt:now,createdAt:now,updatedAt:now,expiresAt:now+3600000,active:true,ip:'192.0.2.1',legacy:false}],
  denials:[{at:now,source:'backend',ip:'192.0.2.1',route:'session',status:401,reason:'invalid_token'}],
  events:[{at:now,kind:'photo_failed',route:'photo',status:502,reason:'<img src=x onerror=alert(1)>',client:'dev-demo'}],
  host:{cpuPercent:12,ramUsedBytes:1024,ramTotalBytes:2048,diskFreeBytes:2000,diskTotalBytes:4000,tempC:47,uptimeSeconds:90061,rxBytesPerSec:1024,txBytesPerSec:2048,services:[{name:'Caddy',status:'active'}]}
};
let authenticated=true,demo=true,fail=false,posts=[];
const document={
  hidden:false,
  createElement: tag=>new FakeNode(tag),
  createElementNS:(_,tag)=>new FakeNode(tag),
  getElementById: id=>nodes[id],
  addEventListener(){}
};
const respond=(obj,code=200)=>({status:code,ok:code>=200&&code<300,json:async()=>structuredClone(obj)});
const fetch=async(p,opts={})=>{
  if(p==='/api/me')return respond({authenticated,demo});
  if(p.startsWith('/api/overview')){
    if(fail)return respond({},503);
    return respond({...sample,window:new URL(p,'http://mock').searchParams.get('window')||'24h'});
  }
  if(p==='/api/logout'){posts.push(JSON.parse(opts.body));authenticated=false;return respond({});}
  if(p==='/api/login'){posts.push(JSON.parse(opts.body));authenticated=true;return respond({});}
  return respond({},404);
};
const pendingTimers=new Map();let timerId=0;
const ctx=vm.createContext({document,fetch,AbortController,Node:FakeNode,console,setTimeout:(fn,delay)=>{pendingTimers.set(++timerId,{fn,delay});return timerId;},clearTimeout:id=>pendingTimers.delete(id)});
vm.runInContext(js,ctx);
await new Promise(r=>setImmediate(r));
assert.equal(nodes.dashboard.hidden,false);
assert.equal(nodes.demoBanner.hidden,false);
assert.match(nodes.content.textContent,/HTTP-запросы/);
assert.match(nodes.content.textContent,/192\.0\.2\.1/);
for(const button of buttons){
  nodes.navigation.handlers.click({target:button});
  assert.equal(button.getAttribute('aria-current'),'page');
  assert(nodes.content.textContent.length>100,'empty section '+button.dataset.section);
}
assert(nodes.content.textContent.includes('<img src=x onerror=alert(1)>'));
assert.equal([...pendingTimers.values()].filter(x=>x.delay===30000).length,1);
fail=true;
await vm.runInContext('loadOverview()',ctx);
assert(nodes.content.textContent.includes('photo')||nodes.content.textContent.includes('Фото')||nodes.content.textContent.includes('фото'));
assert(nodes.notice.textContent.includes('Обновление не удалось'));
fail=false;
sample.coverage={traffic:false,events:false,nic:false,note:''};
await vm.runInContext('loadOverview()',ctx);
assert(nodes.notice.textContent.includes('Нет подтверждённых данных HTTP'));
nodes.navigation.handlers.click({target:buttons[0]});
assert(nodes.content.textContent.includes('Нет access-лога'));
sample.coverage={traffic:true,events:true,nic:true,note:''};
demo=false;
vm.runInContext('demo=false',ctx);
await vm.runInContext('logout()',ctx);
assert.deepEqual(posts.at(-1),{});
assert.equal(nodes.auth.hidden,false);
nodes.password.value='synthetic-password';
await nodes.loginForm.handlers.submit({preventDefault(){}});
assert.deepEqual(posts.at(-1),{password:'synthetic-password'});
assert.equal(nodes.password.value,'');
assert.equal(nodes.dashboard.hidden,false);
console.log('PASS: static markup and script checks, synthetic DOM renders 6 sections, coverage, stale response, password-only login/logout, timer and text-only rendering');
