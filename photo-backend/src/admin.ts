import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { readFileSync, lstatSync, appendFileSync, chmodSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { pathToFileURL } from "node:url";
import { AdminOidcSession } from "./oidcSession.js";
import { AdminPhotoUpload, UploadError, patientIdFromUrl, type Level, type UploadPorts } from "./adminPhoto.js";

const derive = promisify(scrypt);
export interface BrowserControl {
  start(): boolean;
  stop(): Promise<void>;
  running(): boolean;
  password(): string | undefined;
  status(): Promise<{ phase: "stopped" | "stopping" | "starting" | "ready" | "failed"; reason?: string }>;
}
function browserEvent(event: string, details: Record<string, string | number | null> = {}) {
  const path = process.env.ADMIN_BROWSER_EVENT_LOG;
  if (!path) return;
  try {
    appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), event, ...details }) + "\n",
      { mode: 0o600, flag: "a" });
    if (process.platform !== "win32") chmodSync(path, 0o600);
  } catch { /* diagnostics must not crash the admin server */ }
}
async function portReady(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (ready: boolean) => { socket.destroy(); resolve(ready); };
    socket.setTimeout(500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}
export async function hashAdminPassword(password: string) {
  if (password.length < 16) throw Error("Admin password must be at least 16 characters");
  const salt = randomBytes(24);
  const hash = await derive(password, salt, 64) as Buffer;
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}
async function matches(password: string, record: string) {
  const [salt, expected] = record.trim().split(":");
  if (!/^[a-f0-9]{48}$/i.test(salt ?? "") || !/^[a-f0-9]{128}$/i.test(expected ?? "")) throw Error("Invalid admin hash file");
  const actual = await derive(password, Buffer.from(salt, "hex"), 64) as Buffer;
  return timingSafeEqual(actual, Buffer.from(expected, "hex"));
}
export function browserDurationMs(value?: string): number {
  const minutes = value === undefined ? 20 : Number(value);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) throw Error("ADMIN_BROWSER_MINUTES must be 5..120");
  return minutes * 60_000;
}
function readVncPassword(path?: string): string | undefined {
  if (!path) return undefined;
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size < 8 || info.size > 64 ||
      (process.platform !== "win32" && (info.mode & 0o077))) return undefined;
    const password = readFileSync(path, "utf8").trim();
    return /^[a-f0-9]{8}$/i.test(password) ? password : undefined;
  } catch { return undefined; }
}
export function createBrowserControl(script?: string, durationMs = browserDurationMs(),
  passwordFile?: string): BrowserControl {
  let child: ChildProcess | undefined;
  let timer: NodeJS.Timeout | undefined;
  let phase: "stopped" | "stopping" | "starting" | "ready" | "failed" = "stopped";
  let reason: string | undefined;
  let stopRequested = false;
  let startedAt = 0;
  let stopPromise: Promise<void> | undefined;
  const control: BrowserControl = {
    start() {
      if (!script) return false;
      if (stopRequested && child) return false;
      if (child && child.exitCode === null && child.signalCode === null) return true;
      if (timer) clearTimeout(timer);
      phase = "starting";
      startedAt = Date.now();
      reason = undefined;
      stopRequested = false;
      browserEvent("start_requested");
      try { child = spawn(script, [], { detached: true, stdio: "ignore", shell: false }); }
      catch { phase = "failed"; reason = "SPAWN_FAILED"; browserEvent("spawn_failed"); return false; }
      const launched = child;
      browserEvent("spawned", { pid: launched.pid ?? null });
      const finished = (code: number | null, signal: NodeJS.Signals | null) => {
        if (child !== launched) return;
        child = undefined;
        if (timer) clearTimeout(timer);
        timer = undefined;
        phase = stopRequested ? "stopped" : "failed";
        reason = stopRequested ? undefined : `PROCESS_EXIT_${code ?? signal ?? "UNKNOWN"}`;
        browserEvent("exited", { code, signal: signal ?? null, expected: stopRequested ? 1 : 0 });
      };
      child.once("error", (error: NodeJS.ErrnoException) => {
        if (child !== launched) return;
        phase = "failed";
        reason = `SPAWN_${error.code ?? "ERROR"}`;
        browserEvent("spawn_error", { code: error.code ?? "ERROR" });
        child = undefined;
        if (timer) clearTimeout(timer);
      });
      child.once("exit", finished);
      timer = setTimeout(() => { void control.stop(); }, durationMs);
      timer.unref();
      return true;
    },
    async stop() {
      if (stopPromise) return stopPromise;
      stopRequested = true;
      browserEvent("stop_requested", { pid: child?.pid ?? null });
      if (timer) clearTimeout(timer);
      timer = undefined;
      const launched = child;
      if (!launched || launched.exitCode !== null || launched.signalCode !== null) {
        child = undefined; phase = "stopped"; reason = undefined; return;
      }
      phase = "stopping";
      stopPromise = new Promise<void>(resolve => {
        launched.once("exit", () => resolve());
        launched.once("error", () => resolve());
        const timeout = setTimeout(resolve, 5000);
        timeout.unref();
        if (launched.pid) { try { process.kill(-launched.pid, "SIGTERM"); }
          catch { try { launched.kill("SIGTERM"); } catch { resolve(); } } }
        else resolve();
      }).then(() => {
        if (child === launched) { phase = "failed"; reason = "STOP_TIMEOUT"; }
        else { phase = "stopped"; reason = undefined; }
        stopPromise = undefined;
      });
      return stopPromise;
    },
    running() { return !stopRequested && !!child && child.exitCode === null && child.signalCode === null; },
    password() { return this.running() ? readVncPassword(passwordFile) : undefined; },
    async status() {
      if (phase === "failed") return { phase, reason };
      if (phase === "stopping") return { phase };
      if (!this.running()) return { phase: "stopped" };
      const [vnc, web] = await Promise.all([portReady(5900), portReady(6080)]);
      let browserSocket = false;
      try { const info = lstatSync("/dev/shm/clevervet-browser-control.sock"); browserSocket = info.isSocket(); }
      catch { /* not ready */ }
      const ready = vnc && web && browserSocket && !!this.password();
      if (ready && phase !== "ready") { phase = "ready"; browserEvent("ready", { pid: child?.pid ?? null }); }
      if (!ready && Date.now() - startedAt > 20_000) {
        browserEvent("readiness_timeout", { vnc: vnc ? 1 : 0, websockify: web ? 1 : 0,
          browserSocket: browserSocket ? 1 : 0, password: this.password() ? 1 : 0 });
        await this.stop();
        phase = "failed";
        reason = "READINESS_TIMEOUT";
        return { phase, reason };
      }
      return { phase: ready ? "ready" : "starting" };
    },
  };
  return control;
}
async function readJson(request: IncomingMessage) {
  let data = "";
  request.setEncoding("utf8");
  for await (const chunk of request) {
    data += chunk.toString();
    if (data.length > 65536) throw Error("Request too large");
  }
  return JSON.parse(data) as Record<string, unknown>;
}
async function readPhoto(request: IncomingMessage) {
  const max = 8 * 1024 * 1024;
  if (request.headers["content-type"] !== "image/jpeg") throw new UploadError("JPEG_REQUIRED", 415);
  const length = Number(request.headers["content-length"] ?? 0);
  if (!Number.isFinite(length) || length > max) throw new UploadError("JPEG_TOO_LARGE", 413);
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > max) throw new UploadError("JPEG_TOO_LARGE", 413);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
async function insertBrowserText(text: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection("/dev/shm/clevervet-browser-control.sock");
    let raw = "";
    socket.setTimeout(7000, () => socket.destroy(Error("TIMEOUT")));
    socket.on("connect", () => socket.write("insert " + JSON.stringify({ text }) + "\n"));
    socket.on("data", chunk => { raw += chunk.toString("utf8"); if (raw.length > 1024) socket.destroy(); });
    socket.on("error", reject);
    socket.on("end", () => { try { resolve(JSON.parse(raw).ok === true); } catch { reject(Error("BAD_RESPONSE")); } });
  });
}
async function browserTokens(): Promise<{ accessToken: string; idToken: string }> {
  return new Promise((resolve, reject) => {
    const socket = createConnection("/dev/shm/clevervet-browser-control.sock");
    let raw = "";
    socket.setTimeout(7000, () => socket.destroy(Error("BROWSER_TIMEOUT")));
    socket.on("connect", () => socket.write("snapshot\n"));
    socket.on("data", chunk => {
      raw += chunk.toString("utf8");
      if (raw.length > 32000) socket.destroy(Error("BROWSER_RESPONSE_TOO_LARGE"));
    });
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        const result: unknown = JSON.parse(raw);
        if (!result || typeof result !== "object") throw Error("BROWSER_UNAVAILABLE");
        const value = result as Record<string, unknown>;
        if (value.ok !== true || typeof value.accessToken !== "string" || typeof value.idToken !== "string")
          throw Error(typeof value.error === "string" ? value.error : "BROWSER_UNAVAILABLE");
        resolve({ accessToken: value.accessToken, idToken: value.idToken });
      } catch (error) { reject(error); }
    });
  });
}
function send(response: ServerResponse, status: number, value: Record<string, unknown>) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(value));
}
function html(response: ServerResponse, panel: boolean, csrf = "") {
  const nonce = randomBytes(18).toString("base64url");
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'` });
  response.end(`<!doctype html><html lang="ru"><meta charset="utf-8"><title>CleverVet admin</title>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>body{font:16px system-ui;max-width:70rem;margin:2rem auto;padding:1rem;color:#16342b;background:#f6faf8}button,input{font:inherit;padding:.7rem;margin:.3rem}button{cursor:pointer}button:disabled{opacity:.5;cursor:default}.actions{display:flex;flex-wrap:wrap;gap:.35rem}label{display:block}#message{min-height:2rem}#viewer,.photo-upload{margin-top:1rem;padding:1rem;background:#fff;border:1px solid #b8cec5;border-radius:.7rem}#screen{width:100%;aspect-ratio:4/3;background:#17201d;overflow:hidden;touch-action:none}#screen canvas{width:100%!important;height:100%!important;object-fit:contain}#vncPassword{display:inline-block;padding:.45rem;font:1rem ui-monospace,monospace;background:#edf4f1}.photo-upload .photo-buttons{display:flex;gap:.4rem;flex-wrap:wrap}.photo-upload input[type=url]{box-sizing:border-box;width:100%;margin:.3rem 0}.photo-upload img{display:block;max-width:120px;max-height:120px;object-fit:contain}.photo-log{height:14rem;overflow:auto;background:#111b18;color:#d9f4e3;padding:.7rem;border-radius:.4rem;font:12px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}.photo-log [data-level=ERROR]{color:#ffaaaa}.photo-log [data-level=WARN]{color:#ffe49d}.photo-log [data-level=SUCCESS]{color:#9ef5b9}@media(max-width:600px){body{margin:.25rem auto;padding:.65rem}.actions button{flex:1 1 11rem}#viewer,.photo-upload{padding:.5rem}.photo-upload .photo-buttons button{flex:1 1 9rem}}</style>
<h1>CleverVet · Orange Pi</h1>${panel ? `<p id="status">Проверка состояния…</p><div class="actions"><button id="start">Открыть Chromium</button>
<button id="connect">Подключить текущую сессию</button><button id="check">Проверить API</button><button id="stop">Закрыть Chromium</button>
<button id="showPassword">Показать / скопировать пароль VNC</button><button id="end">Завершить серверную сессию</button><button id="logout">Выйти из админки</button></div>
<label>Ключ существующего JPEG для проверки HEAD <input id="s3Key" autocomplete="off" spellcheck="false" placeholder="UUID.jpg"></label><button id="headObject">Проверить S3 HEAD</button>
<section class="photo-upload"><h2>Загрузка фотографии</h2><div class="photo-buttons"><button id="choosePhoto" type="button">Выбрать фото</button><button id="uploadPhoto" type="button" disabled>Загрузить фото</button></div><input id="photoFile" type="file" accept="image/jpeg,image/png,image/heic,image/heif,.jpg,.jpeg,.png,.heic,.heif" hidden><div id="photoInfo"></div><img id="photoPreview" alt="Миниатюра выбранной фотографии" hidden><label>Ссылка на карточку пациента CleverVet<input id="patientUrl" type="url" inputmode="url" autocomplete="off" placeholder="https://app.clevervet.tech/patients/…/treatment-board"></label><h3>Журнал загрузки · DEBUG</h3><div id="photoLog" class="photo-log" role="log" aria-live="polite"></div><button id="copyPhotoLog" type="button">Копировать лог</button><button id="clearPhotoLog" type="button">Очистить</button></section>
<section id="viewer" hidden><p id="vncStatus">Подключение к Chromium…</p><button id="reconnect" hidden>Повторить подключение noVNC</button><ol id="vncStages" aria-label="Этапы подключения noVNC"></ol><button id="textOpen" type="button">Вставить текст</button><div id="textPanel" hidden><label>Текст для передачи<textarea id="pasteText" rows="4" autocomplete="off"></textarea></label><button id="textSend" type="button">Передать в Chromium</button><button id="textPaste" type="button">Вставить в выбранное поле</button></div><div id="screen" aria-label="Удалённый экран Chromium"></div><p><output id="vncPassword" hidden></output></p></section>` :
`<form id="login"><label>Пароль администратора <input id="password" type="password" autocomplete="current-password" required></label><button>Войти</button></form>`}
<p id="message" role="status"></p><script nonce="${nonce}">
const msg=document.getElementById('message');const csrf=${JSON.stringify(csrf)};
async function post(path,data={}){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(data)});if(!r.headers.get('Content-Type')?.includes('application/json'))return {status:r.status,error:'HTTP_'+r.status+'_NON_JSON'};return {status:r.status,...await r.json()}}
${panel ? `let rfb=null;let connecting=false;let connectFailed=false;let connected=false;let socketOpen=false;let vncGeneration=0;let connectTimer;let frameTimer;
const viewer=document.getElementById('viewer');const screen=document.getElementById('screen');const vncStatus=document.getElementById('vncStatus');const reconnect=document.getElementById('reconnect');const vncStages=document.getElementById('vncStages');
const stageNames=['credentials','module_import','rfb_constructor','websocket','rfb_handshake','connected'];
const stageLabels={credentials:'Пароль VNC',module_import:'Модуль noVNC',rfb_constructor:'Создание RFB',websocket:'WebSocket',rfb_handshake:'RFB handshake',connected:'Изображение Chromium'};
function safeError(error,secret=''){const name=String(error?.name||'Error').replace(/[^A-Za-z]/g,'').slice(0,30);
let message=String(error?.message||'Неизвестная ошибка').slice(0,200);if(secret)message=message.split(secret).join('[redacted]');
message=message.replace(/(?:https?|wss?):\\/\\/[^\\s)]+/g,'[url]').replace(/(?:token|cookie|password)\\s*[:=]\\s*[^\\s,;]+/gi,'[redacted]');
const frames=String(error?.stack||'').split('\\n').flatMap(line=>[...line.matchAll(/\\/admin(?:\\/vnc\\/[A-Za-z0-9_./-]+)?:\\d+(?::\\d+)?/g)].map(match=>match[0])).slice(0,2);
return name+': '+message+(frames.length?' · '+frames.join(' ← '):'')}
function stage(name,state,detail=''){const item=vncStages.querySelector('[data-stage="'+name+'"]');if(!item)return;item.textContent=stageLabels[name]+': '+({pending:'ожидание',running:'выполняется',ok:'готово',failed:'ошибка'}[state]||state)+(detail?' — '+detail:'');item.dataset.state=state;
if(state==='failed'){clearTimeout(connectTimer);clearTimeout(frameTimer);vncStatus.textContent='noVNC: ошибка на этапе '+stageLabels[name];reconnect.hidden=false;connectFailed=true}}
function resetStages(){vncStages.replaceChildren();for(const name of stageNames){const item=document.createElement('li');item.dataset.stage=name;vncStages.appendChild(item);stage(name,'pending')}}
function failVnc(name,error,secret=''){stage(name,'failed',safeError(error,secret));connecting=false}
function disconnectVnc(){vncGeneration++;clearTimeout(connectTimer);clearTimeout(frameTimer);const current=rfb;rfb=null;connecting=false;connected=false;socketOpen=false;connectFailed=false;if(current)current.disconnect();screen.replaceChildren();viewer.hidden=true;reconnect.hidden=true;resetStages()}
function awaitFrame(client,deadline){if(rfb!==client||connectFailed)return;try{const canvas=screen.querySelector('canvas');const pixels=canvas?.getContext('2d')?.getImageData(0,0,1,1).data;
if(pixels?.[3]){stage('connected','ok');vncStatus.textContent='Chromium подключён';msg.textContent='';reconnect.hidden=true;return}
if(Date.now()>=deadline){stage('connected','failed','Кадр VNC не получен за 10 с');return}
frameTimer=setTimeout(()=>awaitFrame(client,deadline),200)}catch(error){failVnc('connected',error)}}
async function connectVnc(){if(rfb||connecting||connectFailed)return;const generation=++vncGeneration;connecting=true;viewer.hidden=false;reconnect.hidden=true;vncStatus.textContent='Подключение к Chromium…';resetStages();let currentStage='credentials';let password='';let socket;
try{stage('credentials','running');const credentials=await post('/admin/vnc/password');if(generation!==vncGeneration)return;
if(credentials.status!==200)throw Error(credentials.error||'VNC_NOT_READY');password=credentials.password;stage('credentials','ok');
currentStage='module_import';stage('module_import','running');const {default:RFB}=await import('/admin/vnc/core/rfb.js');if(generation!==vncGeneration)return;stage('module_import','ok');
currentStage='rfb_constructor';stage('rfb_constructor','running');const url=new URL('/admin/vnc/websockify',location.href);url.protocol=location.protocol==='https:'?'wss:':'ws:';
if(!window.WebSocket)throw Error('WebSocket не поддерживается');currentStage='websocket';socket=new WebSocket(url.href);currentStage='rfb_constructor';
const client=new RFB(screen,socket,{credentials:{password}});client.scaleViewport=true;client.resizeSession=true;rfb=client;stage('rfb_constructor','ok');stage('websocket','running');
connectTimer=setTimeout(()=>{if(rfb===client&&!connected)stage(socketOpen?'rfb_handshake':'websocket','failed','Превышено время ожидания 15 с')},15000);
socket.addEventListener('open',()=>{if(rfb!==client)return;socketOpen=true;stage('websocket','ok');stage('rfb_handshake','running')});
socket.addEventListener('error',()=>{if(rfb!==client||connected)return;stage('websocket','failed','Сокет отклонён; проверьте TLS и HTTPS-прокси')});
client.addEventListener('connect',()=>{if(rfb!==client)return;clearTimeout(connectTimer);connected=true;stage('rfb_handshake','ok');stage('connected','running');vncStatus.textContent='Ожидание изображения Chromium…';awaitFrame(client,Date.now()+10000)});
client.addEventListener('credentialsrequired',async()=>{if(rfb!==client)return;stage('rfb_handshake','running','Запрос пароля VNC');try{const latest=await post('/admin/vnc/password');if(rfb!==client)return;if(latest.status!==200)throw Error(latest.error||'VNC_NOT_READY');client.sendCredentials({password:latest.password})}catch(error){failVnc('rfb_handshake',error)}});
client.addEventListener('securityfailure',event=>{if(rfb!==client)return;failVnc('rfb_handshake',Error(event.detail?.reason||'VNC-аутентификация отклонена'))});
client.addEventListener('disconnect',event=>{if(rfb!==client)return;rfb=null;connecting=false;if(connectFailed)return;
const stageName=connected?'connected':socketOpen?'rfb_handshake':'websocket';stage(stageName,'failed',event.detail?.clean?'Соединение закрыто':'Соединение прервано')});
}catch(error){if(socket)socket.close();if(generation===vncGeneration)failVnc(currentStage,error,password)}finally{if(generation===vncGeneration)connecting=false}}
let photoBytes=null;let photoBusy=false;let sessionActive=false;let previewUrl='';let lastLogSeq=0;
const photoFile=document.getElementById('photoFile');const photoUrl=document.getElementById('patientUrl');const uploadPhoto=document.getElementById('uploadPhoto');const photoLog=document.getElementById('photoLog');
function photoId(value){try{const u=new URL(value);const m=new RegExp('^/patients/([0-9a-f-]{36})(?:/treatment-board)?/?$','i').exec(u.pathname);return u.protocol==='https:'&&['app.clevervet.tech','www.app.clevervet.tech'].includes(u.hostname)&&!u.port&&!u.search&&!u.hash&&!u.username&&!u.password&&m?m[1]:null}catch{return null}}
function photoReady(){uploadPhoto.disabled=!photoBytes||!photoId(photoUrl.value)||!sessionActive||photoBusy}
function uploadError(code){const reasons={CLEVERVET_SESSION_UNAVAILABLE:'Подключите текущую сессию Chromium',JWT_VERIFICATION_FAILED:'JWT недействителен или истёк',S3_CREDENTIALS_UNAVAILABLE:'В сессии нет полномочий S3',PATIENT_URL_INVALID:'Некорректная ссылка пациента',PATIENT_DENIED:'Пациент не разрешён серверной конфигурацией',PATIENT_NOT_ACCESSIBLE:'Карточка недоступна текущему пользователю',JPEG_REQUIRED:'Нужен JPEG',JPEG_INVALID:'JPEG повреждён или слишком велик',JPEG_TOO_LARGE:'Файл больше 8 МБ',PATIENT_CHANGED:'Карточка изменилась во время загрузки; PUT отменён',S3_PUT_RESULT_UNCERTAIN:'Результат S3 неизвестен; запись не повторялась',S3_HEAD_MISMATCH:'Загруженный объект не подтвердился',PATIENT_PUT_UNCONFIRMED:'Обновление карточки не подтверждено',UPLOAD_IN_PROGRESS:'Загрузка уже выполняется'};return code+' · '+(reasons[code]||'Проверьте этап и HTTP-статус в журнале')}
function clientLog(level,message){const at=new Date().toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,fractionalSecondDigits:3}).replace(',','.');const row=document.createElement('div');row.dataset.level=level;row.textContent='['+at+'] ['+level+'] '+message;photoLog.appendChild(row);while(photoLog.childNodes.length>300)photoLog.firstChild.remove();photoLog.scrollTop=photoLog.scrollHeight}
async function pollPhotoLog(){try{const r=await post('/admin/photo/events');if(r.status!==200)return;for(const event of r.events){if(event.seq<=lastLogSeq)continue;const row=document.createElement('div');row.dataset.level=event.level;row.textContent='['+new Date(event.at).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false,fractionalSecondDigits:3}).replace(',','.')+'] ['+event.level+'] '+event.message;photoLog.appendChild(row);lastLogSeq=event.seq}while(photoLog.childNodes.length>300)photoLog.firstChild.remove();photoLog.scrollTop=photoLog.scrollHeight}catch{}}
function decodeImage(file){return new Promise((resolve,reject)=>{const src=URL.createObjectURL(file);const img=new Image();img.onload=()=>{URL.revokeObjectURL(src);resolve(img)};img.onerror=()=>{URL.revokeObjectURL(src);reject(Error('IMAGE_DECODE_FAILED'))};img.src=src})}
function jpegBlob(canvas,quality){return new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',quality))}
document.getElementById('choosePhoto').onclick=()=>photoFile.click();photoUrl.oninput=photoReady;
photoFile.onchange=async()=>{photoBytes=null;photoReady();if(previewUrl)URL.revokeObjectURL(previewUrl);const file=photoFile.files?.[0];if(!file)return;
try{const name=file.name.toLowerCase();if(!(['.jpg','.jpeg','.png','.heic','.heif'].some(ext=>name.endsWith(ext))||['image/jpeg','image/png','image/heic','image/heif'].includes(file.type)))throw Error('IMAGE_FORMAT_UNSUPPORTED');const image=await decodeImage(file);if(!image.naturalWidth||!image.naturalHeight)throw Error('IMAGE_DECODE_FAILED');let blob=file;
if(!(name.endsWith('.jpg')||name.endsWith('.jpeg')||file.type==='image/jpeg')){const scale=Math.min(1,4000/Math.max(image.naturalWidth,image.naturalHeight));const canvas=document.createElement('canvas');canvas.width=Math.round(image.naturalWidth*scale);canvas.height=Math.round(image.naturalHeight*scale);canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);for(const q of [.9,.82,.72,.62]){blob=await jpegBlob(canvas,q);if(blob&&blob.size<=8*1024*1024)break}if(!blob)throw Error('JPEG_CONVERSION_FAILED')}
if(blob.size>8*1024*1024)throw Error('JPEG_TOO_LARGE');const bytes=new Uint8Array(await blob.arrayBuffer());if(bytes[0]!==255||bytes[1]!==216||bytes.at(-2)!==255||bytes.at(-1)!==217)throw Error('JPEG_INVALID');photoBytes=bytes;previewUrl=URL.createObjectURL(blob);const preview=document.getElementById('photoPreview');preview.src=previewUrl;preview.hidden=false;document.getElementById('photoInfo').textContent=file.name+' · '+blob.size+' байт · '+image.naturalWidth+'×'+image.naturalHeight;clientLog('INFO','JPEG подготовлен, '+blob.size+' bytes');photoReady()}catch(error){document.getElementById('photoInfo').textContent='Не удалось подготовить фотографию';clientLog('ERROR',String(error.message).replace(/[^A-Z_]/g,'').slice(0,40)||'IMAGE_ERROR')}};
uploadPhoto.onclick=async()=>{const id=photoId(photoUrl.value);if(!id||!photoBytes||photoBusy||!sessionActive)return;
if(!confirm('Сервер CleverVet может не поддерживать условное обновление. Даже повторная проверка перед PUT не исключает параллельное изменение карточки. Подтвердить одну реальную запись для разрешённого тестового пациента?'))return;
photoBusy=true;photoReady();clientLog('INFO','Начата загрузка фотографии');const poll=setInterval(()=>void pollPhotoLog(),300);
try{const r=await fetch('/admin/photo/upload',{method:'POST',headers:{'Content-Type':'image/jpeg','X-CSRF-Token':csrf,'X-Patient-Id':id,'X-Patient-Url':photoUrl.value,'X-Confirm-Conflict-Risk':'yes'},body:photoBytes});const value=await r.json();await pollPhotoLog();if(r.status!==200)clientLog('ERROR',uploadError(value.error||'UPLOAD_FAILED'));else clientLog('SUCCESS','Контрольный GET подтвердил сохранение')}catch{clientLog('ERROR','NETWORK_RESULT_UNCERTAIN · Проверьте карточку перед повтором')}finally{clearInterval(poll);photoBusy=false;photoReady()}};
document.getElementById('copyPhotoLog').onclick=async()=>{try{await navigator.clipboard.writeText(photoLog.innerText)}catch{clientLog('WARN','Не удалось скопировать журнал')}};
document.getElementById('clearPhotoLog').onclick=async()=>{await post('/admin/photo/clear');photoLog.replaceChildren()};
async function refresh(){const r=await fetch('/admin/status');if(r.status===401){location.reload();return}const s=await r.json();sessionActive=s.authorization==='active'&&s.s3Credentials===true;photoReady();const phase=s.browserState.phase;document.getElementById('status').textContent='CleverVet: '+s.authorization+' · Учётная запись: '+(s.subject||'—')+' · API: '+s.api+' · Chromium: '+({ready:'готов',starting:'запускается',stopping:'останавливается',stopped:'остановлен',failed:'ошибка'}[phase]||phase);if(phase==='ready'){void connectVnc()}else{if(!viewer.hidden)disconnectVnc();if(phase==='failed')msg.textContent='Ошибка запуска Chromium: '+s.browserState.reason}}
reconnect.onclick=()=>{clearTimeout(connectTimer);clearTimeout(frameTimer);const current=rfb;rfb=null;if(current)current.disconnect();screen.replaceChildren();connectFailed=false;connected=false;socketOpen=false;reconnect.hidden=true;void connectVnc()};
const textPanel=document.getElementById('textPanel');const pasteText=document.getElementById('pasteText');
document.getElementById('textOpen').onclick=()=>{textPanel.hidden=!textPanel.hidden;if(!textPanel.hidden)pasteText.focus()};
document.getElementById('textSend').onclick=async()=>{if(!rfb||!connected){msg.textContent='Chromium не подключён';return}const text=pasteText.value;pasteText.value='';try{const result=await post('/admin/browser/insert-text',{text});msg.textContent=result.status===200?'Текст вставлен в активное поле':'Выберите поле в Chromium и повторите передачу.'}catch{msg.textContent='Не удалось передать текст в Chromium'}};
document.getElementById('textPaste').onclick=()=>{if(!rfb||!connected){msg.textContent='Chromium не подключён';return}rfb.clipboardPasteFrom(pasteText.value);pasteText.value='';rfb.sendKey(0xffe3,'ControlLeft',true);rfb.sendKey(0x76,'KeyV');rfb.sendKey(0xffe3,'ControlLeft',false);msg.textContent='Команда вставки отправлена';};
for(const [id,path] of [['start','/admin/browser/start'],['connect','/admin/browser/attach'],['check','/admin/check'],['stop','/admin/browser/stop'],['end','/admin/session/end'],['logout','/admin/logout']])document.getElementById(id).onclick=async()=>{const r=await post(path);msg.textContent=r.error||r.statusText||(r.requests?JSON.stringify(r.requests):'');if(id==='logout')location.reload();else void refresh()};
document.getElementById('showPassword').onclick=async()=>{const result=await post('/admin/vnc/password');if(result.status!==200){msg.textContent=result.error||'Пароль VNC пока недоступен';return}const output=document.getElementById('vncPassword');output.textContent=result.password;output.hidden=false;let copied=false;try{await navigator.clipboard.writeText(result.password);copied=true}catch{}msg.textContent=copied?'Пароль VNC показан и скопирован.':'Пароль VNC показан; автоматическое копирование недоступно.';setTimeout(()=>{output.textContent='';output.hidden=true},30000)};
document.getElementById('headObject').onclick=async()=>{const input=document.getElementById('s3Key');const key=input.value.trim();input.value='';const result=await post('/admin/s3/head',{key});msg.textContent=result.error||JSON.stringify(result.result)};
void refresh();setInterval(()=>void refresh(),5000);` :
`document.getElementById('login').onsubmit=async e=>{e.preventDefault();const input=document.getElementById('password');const r=await post('/admin/login',{password:input.value});input.value='';if(r.status===200)location.reload();else msg.textContent='Неверный пароль или временная блокировка.'}`}
</script></html>`);
}
export function createAdminServer(passwordRecord: string, browser: BrowserControl, oidc = new AdminOidcSession(),
  photoOptions: { allowedIds?: ReadonlySet<string>; ports?: UploadPorts } = {}) {
  const sessions = new Map<string, { csrf: string; expires: number; events: Array<{ seq: number; at: string; level: Level; message: string }>; nextEvent: number }>();
  const attempts = new Map<string, { count: number; since: number }>();
  const completedTestUploads = new Map<string, { at: number; result: { confirmed: boolean; photo: string } }>();
  let uploadBusy = false;
  return createServer(async (request, response) => {
    const host = request.headers.host;
    if (!host || !/^((127\.0\.0\.1)|(localhost)):\d+$/.test(host)) return send(response, 403, { error: "LOCAL_ONLY" });
    const incomingOrigin = request.headers.origin;
    const testRoute = request.url === "/api/test/health" || request.url === "/api/test/photo";
    const testOrigin = "https://fork995.github.io";
    if (testRoute) {
      const started = performance.now();
      const testSend = (status: number, body: Record<string, unknown>, stage: string) => {
        if (request.url === "/api/test/photo") {
          const code = typeof body.error === "string" && /^[A-Z0-9_]+$/.test(body.error) ? body.error : "OK";
          console.info(`[test-photo] stage=${stage} status=${status} ms=${Math.round(performance.now() - started)} code=${code}`);
        }
        return send(response, status, body);
      };
      if (incomingOrigin && incomingOrigin !== testOrigin) return testSend(403, { error: "ORIGIN_DENIED" }, "origin");
      if (incomingOrigin === testOrigin) {
        response.setHeader("Access-Control-Allow-Origin", testOrigin);
        response.setHeader("Vary", "Origin");
      }
      if (request.method === "OPTIONS") {
        const headers = (request.headers["access-control-request-headers"] ?? "").toString().toLowerCase().split(",").map(value => value.trim()).filter(Boolean);
        if (request.url !== "/api/test/photo" || request.headers["access-control-request-method"] !== "POST" ||
          headers.some(value => !["authorization", "content-type", "x-patient-id", "x-request-id", "x-confirm-conflict-risk"].includes(value)))
          return testSend(403, { error: "PREFLIGHT_DENIED" }, "preflight");
        response.setHeader("Access-Control-Allow-Methods", "POST");
        response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Patient-Id, X-Request-ID, X-Confirm-Conflict-Risk");
        response.setHeader("Access-Control-Max-Age", "600");
        return testSend(204, {}, "preflight");
      }
      if (request.method === "GET" && request.url === "/api/test/health")
        return testSend(200, { status: "available" }, "health");
      if (request.method !== "POST" || request.url !== "/api/test/photo") return testSend(405, { error: "METHOD_DENIED" }, "method");
      if (incomingOrigin !== testOrigin) return testSend(403, { error: "ORIGIN_REQUIRED" }, "origin");
      const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(request.headers.authorization ?? "");
      if (!match) return testSend(401, { error: "CALLER_JWT_REQUIRED" }, "jwt");
      let subject: string;
      try { subject = await oidc.authorizePhotoCaller(match[1]); }
      catch (error) { const code = error instanceof Error ? error.message : "";
        return testSend(code === "CALLER_SUBJECT_DENIED" ? 403 : 401,
          { error: ["CLEVERVET_SESSION_UNAVAILABLE", "CALLER_JWT_INVALID", "CALLER_SUBJECT_DENIED"].includes(code) ? code : "CALLER_JWT_INVALID" }, "jwt"); }
      const id = request.headers["x-patient-id"];
      if (typeof id !== "string" || !photoOptions.allowedIds?.has(id)) return testSend(403, { error: "PATIENT_DENIED" }, "patient");
      const requestId = request.headers["x-request-id"];
      if (typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))
        return testSend(400, { error: "REQUEST_ID_INVALID" }, "request");
      if (request.headers["x-confirm-conflict-risk"] !== "yes") return testSend(400, { error: "CONFLICT_RISK_NOT_CONFIRMED" }, "risk");
      for (const [key, value] of completedTestUploads) if (Date.now() - value.at > 600_000) completedTestUploads.delete(key);
      const operation = `${subject}:${id}:${requestId}`;
      const previous = completedTestUploads.get(operation);
      if (previous) return testSend(200, previous.result, "already_confirmed");
      if (uploadBusy) return testSend(409, { error: "UPLOAD_IN_PROGRESS" }, "busy");
      uploadBusy = true;
      try {
        const jpeg = await readPhoto(request);
        const upload = new AdminPhotoUpload(oidc, photoOptions.allowedIds, (level, message) => {
          for (const adminSession of sessions.values()) {
            if (adminSession.expires <= Date.now()) continue;
            adminSession.events.push({ seq: ++adminSession.nextEvent, at: new Date().toISOString(), level, message: `Test3: ${message}` });
            if (adminSession.events.length > 300) adminSession.events.shift();
          }
        }, photoOptions.ports);
        const result = await upload.upload(id, jpeg, true);
        completedTestUploads.set(operation, { at: Date.now(), result });
        return testSend(200, result, "confirmed");
      } catch (error) {
        const code = error instanceof UploadError ? error.code : "UPLOAD_FAILED";
        return testSend(error instanceof UploadError ? error.status : 502, { error: code }, "upload");
      } finally { uploadBusy = false; }
    }
    if (incomingOrigin && incomingOrigin !== `http://${host}`) return send(response, 403, { error: "ORIGIN_DENIED" });
    const cookie = /(?:^|;\s*)cv_admin=([A-Za-z0-9_-]+)/.exec(request.headers.cookie ?? "")?.[1];
    const session = cookie ? sessions.get(cookie) : undefined;
    const valid = !!session && session.expires > Date.now();
    if (request.method === "GET" && request.url === "/admin") return html(response, valid, session?.csrf);
    if (request.method === "POST" && request.url === "/admin/login") {
      const ip = request.socket.remoteAddress ?? "local";
      const state = attempts.get(ip) ?? { count: 0, since: Date.now() };
      if (Date.now() - state.since > 60_000) { state.count = 0; state.since = Date.now(); }
      if (state.count >= 5) return send(response, 429, { error: "RATE_LIMIT" });
      let password = "";
      try { const data = await readJson(request); password = typeof data.password === "string" ? data.password : ""; }
      catch { return send(response, 400, { error: "BAD_REQUEST" }); }
      if (!await matches(password, passwordRecord)) { state.count++; attempts.set(ip, state); return send(response, 401, { error: "AUTH_INVALID" }); }
      attempts.delete(ip);
      const id = randomBytes(32).toString("base64url");
      sessions.set(id, { csrf: randomBytes(24).toString("base64url"), expires: Date.now() + 60 * 60_000, events: [], nextEvent: 0 });
      response.setHeader("Set-Cookie", `cv_admin=${id}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=3600`);
      return send(response, 200, { statusText: "Вход выполнен" });
    }
    if (!valid) return send(response, 401, { error: "AUTH_REQUIRED" });
    if (request.method === "GET" && request.url === "/admin/status") return send(response, 200,
      { ...oidc.status(), browser: browser.running(), browserState: await browser.status() });
    if (request.method !== "POST" || request.headers["x-csrf-token"] !== session.csrf)
      return send(response, 403, { error: "CSRF_DENIED" });
    if (uploadBusy && ["/admin/browser/stop", "/admin/session/end", "/admin/logout"].includes(request.url ?? ""))
      return send(response, 409, { error: "UPLOAD_IN_PROGRESS" });
    if (request.url === "/admin/photo/events") return send(response, 200, { events: session.events });
    if (request.url === "/admin/photo/clear") { session.events.length = 0; return send(response, 200, { statusText: "OK" }); }
    if (request.url === "/admin/photo/upload") {
      if (uploadBusy) return send(response, 409, { error: "UPLOAD_IN_PROGRESS" });
      const url = request.headers["x-patient-url"];
      const id = typeof url === "string" ? patientIdFromUrl(url) : undefined;
      if (!id || id !== request.headers["x-patient-id"]) return send(response, 400, { error: "PATIENT_URL_INVALID" });
      if (!photoOptions.allowedIds?.has(id)) return send(response, 403, { error: "PATIENT_DENIED" });
      if (request.headers["x-confirm-conflict-risk"] !== "yes") return send(response, 400, { error: "CONFLICT_RISK_NOT_CONFIRMED" });
      uploadBusy = true;
      try {
        const jpeg = await readPhoto(request);
        const upload = new AdminPhotoUpload(oidc, photoOptions.allowedIds, (level, message) => {
          session.events.push({ seq: ++session.nextEvent, at: new Date().toISOString(), level, message });
          if (session.events.length > 300) session.events.shift();
        }, photoOptions.ports);
        return send(response, 200, await upload.upload(id, jpeg, true));
      } catch (error) {
        const code = error instanceof UploadError ? error.code : "UPLOAD_FAILED";
        return send(response, error instanceof UploadError ? error.status : 502, { error: code });
      } finally { uploadBusy = false; }
    }
    if (request.url === "/admin/vnc/password") {
      if (!browser.running()) return send(response, 409, { error: "BROWSER_NOT_RUNNING" });
      const password = browser.password();
      return password ? send(response, 200, { password }) : send(response, 503, { error: "VNC_NOT_READY" });
    }
    if (request.url === "/admin/browser/insert-text") {
      if (!browser.running()) return send(response, 409, { error: "BROWSER_NOT_RUNNING" });
      try {
        const input = await readJson(request);
        if (typeof input.text !== "string" || !input.text || Buffer.byteLength(input.text) > 16000)
          return send(response, 400, { error: "INVALID_TEXT" });
        return await insertBrowserText(input.text) ? send(response, 200, { statusText: "OK" }) :
          send(response, 409, { error: "ACTIVE_FIELD_REQUIRED" });
      } catch { return send(response, 503, { error: "INSERT_UNAVAILABLE" }); }
    }
    if (request.url === "/admin/browser/start") {
      const started = browser.start();
      const state = await browser.status();
      return send(response, started ? 202 : 503,
        started ? { statusText: "Chromium запускается", browserState: state } : { error: state.phase === "stopping" ? "BROWSER_STOPPING" : state.reason ?? "SPAWN_FAILED" });
    }
    if (request.url === "/admin/browser/stop") { oidc.clear(); await browser.stop(); return send(response, 200, { statusText: "Браузер остановлен" }); }
    if (request.url === "/admin/browser/attach") {
      if (!browser.running()) return send(response, 409, { error: "BROWSER_NOT_RUNNING" });
      let tokens: Awaited<ReturnType<typeof browserTokens>>;
      try { tokens = await browserTokens(); }
      catch (error) {
        oidc.clear();
        const allowed = ["NO_SESSION", "STORAGE_UNAVAILABLE", "TOKEN_FORMAT_UNEXPECTED", "AMBIGUOUS_SESSION", "EVALUATE_FAILED"];
        const code = error instanceof Error && allowed.includes(error.message) ? error.message : "BROWSER_SESSION_UNAVAILABLE";
        return send(response, 503, { error: code });
      }
      try { await oidc.attachBrowserTokens(tokens.accessToken, tokens.idToken); }
      catch { oidc.clear(); return send(response, 401, { error: "JWT_VERIFICATION_FAILED" }); }
      return send(response, 200, { statusText: "Текущая сессия подключена" });
    }
    if (request.url === "/admin/check") {
      try { return send(response, 200, { requests: await oidc.compareApiOrigins() }); }
      catch { return send(response, 401, { error: "CLEVERVET_SESSION_UNAVAILABLE" }); }
    }
    if (request.url === "/admin/s3/head") {
      try { const input = await readJson(request); const key = input.key;
        if (typeof key !== "string") return send(response, 400, { error: "INVALID_OBJECT_KEY" });
        return send(response, 200, { result: await oidc.headPhotoObject(key) }); }
      catch { return send(response, 400, { error: "S3_HEAD_UNAVAILABLE" }); }
    }
    if (request.url === "/admin/session/end") { oidc.clear(); await browser.stop(); return send(response, 200, { statusText: "Серверная сессия завершена" }); }
    if (request.url === "/admin/logout") { sessions.delete(cookie!); oidc.clear(); await browser.stop(); response.setHeader("Set-Cookie", "cv_admin=; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=0"); return send(response, 200, { statusText: "Выход" }); }
    return send(response, 404, { error: "NOT_FOUND" });
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const hashFile = process.env.ADMIN_PASSWORD_HASH_FILE;
  if (!hashFile) throw Error("ADMIN_PASSWORD_HASH_FILE required");
  const info = lstatSync(hashFile);
  if (info.isSymbolicLink() || (process.platform !== "win32" && (info.mode & 0o077))) throw Error("Admin hash file must be a private regular file");
  const record = readFileSync(hashFile, "utf8");
  const browser = createBrowserControl(process.env.BROWSER_LAUNCH_SCRIPT,
    browserDurationMs(process.env.ADMIN_BROWSER_MINUTES), process.env.VNC_PASSWORD_FILE);
  const oidc = new AdminOidcSession();
  const allowedIds = new Set((process.env.ADMIN_PHOTO_ALLOWED_PATIENT_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean));
  const server = createAdminServer(record, browser, oidc, { allowedIds });
  server.listen(8788, "127.0.0.1");
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { oidc.clear(); void browser.stop().then(() => server.close()); });
}
