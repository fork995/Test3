// Deterministic JS lifecycle checks, not a substitute for real Safari.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, 'web/app.js'),'utf8');
function open(hash='', storage=new Map(), remote={spent:false,active:true}) {
  const elements={}, handlers={}, calls=[];
  const loc={hash}, history={replaceState(){loc.hash='';}};
  const document={visibilityState:'visible',addEventListener:(k,fn)=>handlers[k]=fn,querySelector(q){return elements[q]??={disabled:false,hidden:true,textContent:'',replaceChildren(...args){this.children=args;}};},createElement(){return {};}};
  const sessionStorage={getItem:k=>storage.get(k)||null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
  const fetch=async(path,args)=>{
    calls.push({path,args});let status=200,payload={};
    if(path==='/api/invitations/redeem'){
      if(!remote.spent) {remote.spent=true;status=201;payload={session:'local-only'};}else status=401;
    }else if(args.headers.Authorization!=='Bearer local-only'||!remote.active)status=401;
    else if(path==='/api/logout'){remote.active=false;}
    else payload={patients:[{name:'Учебный пациент 01',species:'кошка'}]};
    return {ok:status<300,status,json:async()=>payload};
  };
  vm.runInNewContext(source,{URLSearchParams,location:loc,history,document,sessionStorage,fetch,window:{addEventListener:(k,fn)=>handlers[k]=fn,setInterval:(fn)=>handlers.tick=fn}});
  return {elements,storage,remote,loc,calls,handlers};
}
test('open, exchange once on click, reload same tab, fresh tab has no proof, logout',async()=>{
  const shell=open('#invite=synthetic-code');await shell.handlers.pageshow();
  assert.equal(shell.calls.length,0);assert.equal(shell.loc.hash,'');
  await shell.elements['#enter'].onclick();assert.equal(shell.calls[0].args.method,'POST');
  assert.equal(shell.elements['#patients'].children[0].textContent,'Учебный пациент 01 · кошка');
  const reload=open('',shell.storage,shell.remote);await reload.handlers.pageshow();assert.equal(reload.elements['#leave'].hidden,false);
  const fresh=open('',new Map(),shell.remote);await fresh.handlers.pageshow();assert.equal(fresh.calls.length,0);
  await reload.elements['#leave'].onclick();assert.equal(shell.storage.size,0);assert.equal(shell.remote.active,false);
});
test('same document fragment navigation does not auto-consume invite',async()=>{
  const tab=open();await tab.handlers.pageshow();tab.loc.hash='#invite=synthetic-code';
  await tab.handlers.hashchange();assert.equal(tab.calls.length,0);assert.equal(tab.elements['#enter'].hidden,false);
  await tab.elements['#enter'].onclick();assert.equal(tab.calls[0].args.body,JSON.stringify({invite:'synthetic-code'}));
});
test('restore revalidates backend and removes revoked proof; pagehide clears displayed data',async()=>{
  const tab=open('#invite=synthetic-code');await tab.handlers.pageshow();await tab.elements['#enter'].onclick();
  tab.handlers.pagehide();assert.equal(tab.elements['#patients'].children.length,0);
  tab.remote.active=false;await tab.handlers.pageshow();assert.equal(tab.storage.size,0);assert.equal(tab.elements['#leave'].hidden,true);
});
test('visible timer clears revoked content without reload',async()=>{
  const tab=open('#invite=synthetic-code');await tab.handlers.pageshow();await tab.elements['#enter'].onclick();
  tab.remote.active=false;await tab.handlers.tick();assert.equal(tab.storage.size,0);
  assert.equal(tab.elements['#patients'].children.length,0);assert.equal(tab.elements['#leave'].hidden,true);
});
