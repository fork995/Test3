'use strict';
// This standalone page never receives a clinic credential.
const slot = 'stand.tab.session.v1';
let invite = null;
function readFragment() {
  if (!location.hash) return;
  invite = new URLSearchParams(location.hash.slice(1)).get('invite');
  history.replaceState(null, '', '/');
}
readFragment();
const enter = document.querySelector('#enter'), leave = document.querySelector('#leave');
const note = document.querySelector('#note'), list = document.querySelector('#patients');
function info(s) { note.textContent=s; }
function clean() { list.replaceChildren(); leave.hidden=true; }
function supported() {
  try { const k=slot+'.probe'; sessionStorage.setItem(k,'1'); sessionStorage.removeItem(k); return true; }
  catch { return false; }
}
async function request(path, method, session, body) {
  const headers={};
  if(session) headers.Authorization='Bearer '+session;
  if(method==='POST') headers['Content-Type']='application/json';
  const r=await fetch(path,{method,headers,credentials:'same-origin',mode:'same-origin',cache:'no-store',
                           referrerPolicy:method==='POST'?'same-origin':'no-referrer',
                           body:method==='POST'?JSON.stringify(body):undefined});
  if(!r.ok) throw Object.assign(new Error('HTTP '+r.status),{status:r.status});
  return r.json();
}
async function show() {
  clean();
  if(!supported()) { info('Для входа нужен доступ к хранилищу текущей вкладки.'); return; }
  if(invite) { enter.hidden=false; info('Нажми «Начать работу», чтобы использовать одноразовое приглашение.'); return; }
  const session=sessionStorage.getItem(slot);
  if(!session) { info('Для входа открой новое приглашение.'); return; }
  try {
    const {patients}=await request('/api/demo/patients','GET',session);
    if(session!==sessionStorage.getItem(slot)) return;
    leave.hidden=false;
    list.replaceChildren(...patients.map(p => {const li=document.createElement('li');li.textContent=p.name+' · '+p.species;return li;}));
    info('Сессия активна. Показаны учебные пациенты.');
  } catch(e) {
    if(e.status===401 && session===sessionStorage.getItem(slot)) {sessionStorage.removeItem(slot);info('Сессия недействительна. Нужно новое приглашение.');}
    else info('Не удалось связаться со стендом. Обнови страницу, чтобы повторить.');
  }
}
enter.onclick=async()=>{
  if(enter.disabled||!invite)return;
  enter.disabled=true;
  try {
    const result=await request('/api/invitations/redeem','POST',null,{invite});
    invite=null; enter.hidden=true;
    sessionStorage.setItem(slot,result.session);
    await show();
  } catch(e) {
    if(e.status===401) {invite=null;enter.hidden=true;info('Приглашение уже использовано, отозвано или истекло.');}
    else info('Вход не подтверждён. Попробуй снова; если ссылка уже использована, потребуется новая.');
  } finally {enter.disabled=false;}
};
leave.onclick=async()=>{
  const session=sessionStorage.getItem(slot);
  leave.disabled=true;
  try {
    await request('/api/logout','POST',session,{});
    sessionStorage.removeItem(slot); await show();
  } catch(e) {
    if(e.status===401) {sessionStorage.removeItem(slot);await show();}
    else info('Сервер не подтвердил выход. Повтори при наличии связи.');
  } finally {leave.disabled=false;}
};
window.addEventListener('pagehide', clean);
window.addEventListener('pageshow', show);
window.addEventListener('hashchange', () => {readFragment();show();});
// Liveness checks do not extend the session or impose any idle timeout.
// Background timers may be suspended on iOS; recheck on return.
let checkPending=false;
async function recheck() {
  if(checkPending||invite||document.visibilityState==='hidden'||!supported()) return;
  const session=sessionStorage.getItem(slot);
  if(!session) return;
  checkPending=true;
  try {
    await request('/api/session','GET',session);
    if(session===sessionStorage.getItem(slot) && leave.hidden) await show();
  } catch(e) {
    if(session!==sessionStorage.getItem(slot)) return;
    clean();
    if(e.status===401) {
      sessionStorage.removeItem(slot);info('Сессия истекла или была отозвана. Нужно новое приглашение.');
    } else info('Связь со стендом потеряна. Повторим проверку, когда соединение восстановится.');
  } finally {checkPending=false;}
}
window.addEventListener('focus',recheck);
document.addEventListener('visibilitychange',recheck);
window.setInterval(recheck,30000);
