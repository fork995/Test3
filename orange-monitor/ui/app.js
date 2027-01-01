'use strict';

const $ = id => document.getElementById(id);
const sections = {
  overview: ['Обзор', 'Состояние собственной инфраструктуры'],
  clients: ['Клиенты', 'Устройства и сессии по обращению к нашему API'],
  traffic: ['Трафик', 'Объём и частота запросов к нашим доменам'],
  denials: ['Отказы', 'Причины отказов и ошибок наших служб'],
  system: ['Orange Pi', 'Ресурсы сервера и состояние служб'],
  events: ['События', 'Последние операции с сессиями и фотографиями']
};
const windows = { '1h': 'последний час', '24h': 'последние сутки', '7d': 'последние 7 дней' };
const fmtNumber = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 });
const fmtTime = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
const fmtStamp = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit' });
const fmtDay = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day:'2-digit', month:'2-digit' });
let activeSection = 'overview', selectedWindow = '24h', currentData = null;
let pollTimer = null, pending = null, generation = 0, authenticated = false;
let demo = false, previousSuccess = null, lastAttempt = 0;

function isNumber(x) { return typeof x === 'number' && Number.isFinite(x) && x >= 0; }
function numeric(x) { return isNumber(x) ? fmtNumber.format(x) : '—'; }
function bytes(x) {
  if (!isNumber(x)) return '—';
  let i = 0;
  const labels = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  while (x >= 1024 && i < labels.length - 1) { x /= 1024; i += 1; }
  return fmtNumber.format(x) + ' ' + labels[i];
}
function speed(x) { return isNumber(x) ? bytes(x) + '/с' : '—'; }
function percent(x) { return isNumber(x) ? numeric(x) + '%' : '—'; }
function temp(x) { return isNumber(x) ? numeric(x) + ' °C' : '—'; }
function time(x, formatter = fmtStamp) {
  if (!isNumber(x) || !x) return '—';
  try { return formatter.format(new Date(x)); } catch (_) { return '—'; }
}
function uptime(x) {
  if (!isNumber(x)) return '—';
  const d = Math.floor(x / 86400), h = Math.floor((x % 86400)/3600), m = Math.floor((x % 3600)/60);
  return [d ? d+' д' : '', h ? h+' ч' : '', m+' мин'].filter(Boolean).join(' ');
}
function text(x, max=200) { return typeof x === 'string' && x.length ? x.slice(0,max) : '—'; }
function list(x, max=2000) { return Array.isArray(x) ? x.slice(0,max).filter(v=>v && typeof v === 'object') : []; }
function safeObject(x) { return x && typeof x === 'object' && !Array.isArray(x) ? x : {}; }
function node(tag, className='', value) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (value !== undefined) e.textContent = String(value);
  return e;
}
function append(parent, ...items) { parent.append(...items.filter(Boolean)); return parent; }
function empty(title, detail) {
  return append(node('div','empty'),node('strong','',title),node('span','',detail));
}
function note(value) { return node('p','note-box',value); }
function panel(title, desc='', right='') {
  const box=node('section','panel'), hd=node('div','panel-heading'), lhs=node('div');
  lhs.append(node('h2','',title));
  if (desc) lhs.append(node('p','panel-desc',desc));
  append(hd,lhs,right ? node('span','panel-note',right) : null);
  box.append(hd); return box;
}
function metric(label,value,sub='',tone='',ratio=null) {
  const box=node('article','metric'+(tone ? ' '+tone : ''));
  append(box,node('div','metric-label',label),node('div','metric-value',value),node('div','metric-sub',sub));
  if(isNumber(ratio)) {
    const p=node('progress','progress-gauge'); p.max=100; p.value=Math.min(ratio,100); p.setAttribute('aria-label',label+' '+percent(ratio)); box.append(p);
  }
  return box;
}
function kpis(...cards) { return append(node('div','kpis'),...cards); }
function pill(label,tone='') { return append(node('span','pill'+(tone?' '+tone:'')),node('span','status-dot '+(tone || 'neutral')),node('span','',label)); }
function statusPill(value) {
  const x = text(value).toLowerCase();
  if (['active','running','ok','healthy','up','доступен','работает'].includes(x)) return pill('Работает','ok');
  if (['inactive','dead','failed','error','down','не работает'].includes(x)) return pill(x === 'failed' || x==='error' ? 'Ошибка' : 'Не работает','bad');
  if (['activating','deactivating','reloading'].includes(x)) return pill('Переходное состояние','warn');
  return pill(x === '—' || x==='unknown' || x==='unavailable' ? 'Нет данных' : text(value));
}
function renderTable(columns, rows, blank) {
  if(!rows.length) return empty(blank[0],blank[1]);
  const wrap=node('div','table-wrap'), tbl=node('table'), thead=node('thead'), tr=node('tr');
  wrap.tabIndex=0;
  wrap.setAttribute('aria-label','Таблица; при необходимости прокрутите по горизонтали');
  columns.forEach(col=>{
    const th=node('th',col.className==='numeric'?'numeric':'',col.heading); th.scope='col'; tr.append(th);
  });
  thead.append(tr); tbl.append(thead);
  const tbody=node('tbody');
  rows.forEach(row=>{
    const item=node('tr');
    columns.forEach(col=>{
      const td=node('td',col.className || '');
      const value=col.get(row);
      if (value instanceof Node) td.append(value); else td.textContent=String(value ?? '—');
      item.append(td);
    });
    tbody.append(item);
  });
  append(tbl,tbody); wrap.append(tbl); return wrap;
}
function svg(tag, attrs={}) {
  const e=document.createElementNS('http://www.w3.org/2000/svg',tag);
  Object.entries(attrs).forEach(([key,value])=>e.setAttribute(key,String(value)));
  return e;
}
function chart(points, traces, formatter, label, from, to) {
  points=points.filter(p=>isNumber(p.at)).sort((a,b)=>a.at-b.at).slice(0,2000);
  if(!points.length || !points.some(p=>traces.some(t=>isNumber(p[t.key])))) return empty('График пока пуст','Данные появятся после регистрации событий в выбранный период.');
  // Retain every point for short windows. The server returns bounded time buckets.
  const values=points.flatMap(p=>traces.map(t=>p[t.key]).filter(isNumber));
  const max=Math.max(1,...values), upper=Math.ceil(max*1.1)||1;
  const left=64,right=20,top=14,bottom=32,w=690,h=215,iw=w-left-right,ih=h-top-bottom;
  const start=isNumber(from) ? from : points[0].at, finish=isNumber(to) && to>start ? to : points[points.length-1].at;
  const duration=Math.max(1,finish-start);
  const x=p=>left+Math.max(0,Math.min(1,(p.at-start)/duration))*iw;
  const y=v=>top+ih-Math.max(0,Math.min(1,v/upper))*ih;
  const maxLabel=formatter(max);
  const graph=svg('svg',{viewBox:'0 0 '+w+' '+h,role:'img','aria-label':label+'. Максимум: '+maxLabel});
  const ttl=svg('title'); ttl.textContent=label; graph.append(ttl);
  for(let i=0;i<5;i++){
    const yy=top+i*ih/4, value=upper*(1-i/4);
    graph.append(svg('line',{class:'chart-grid',x1:left,y1:yy,x2:w-right,y2:yy}));
    const tx=svg('text',{class:'chart-label',x:left-8,y:yy+4,'text-anchor':'end'}); tx.textContent=formatter(value); graph.append(tx);
  }
  const clock=selectedWindow==='7d' ? fmtDay : fmtTime;
  for(let i=0;i<5;i++){
    const xx=left+i*iw/4;
    const tx=svg('text',{class:'chart-label',x:xx,y:h-7,'text-anchor':i===0?'start':i===4?'end':'middle'});
    tx.textContent=time(start+i*duration/4,clock); graph.append(tx);
  }
  traces.forEach((trace,index)=>{
    const groups=[]; let group=[];
    points.forEach(p=>{
      if(!isNumber(p[trace.key])) {if(group.length)groups.push(group); group=[];return;}
      group.push([x(p),y(p[trace.key])]);
    });
    if(group.length) groups.push(group);
    groups.forEach(g=>{
      const d=g.map(([px,py],i)=>(i?'L':'M')+px.toFixed(2)+' '+py.toFixed(2)).join(' ');
      if(index===0 && g.length>1){
        graph.append(svg('path',{class:'chart-area',d:d+' L'+g[g.length-1][0].toFixed(2)+' '+(top+ih)+' L'+g[0][0].toFixed(2)+' '+(top+ih)+' Z'}));
      }
      const cls='chart-line '+(index===1?'chart-secondary':index===2?'chart-tertiary':'');
      if(g.length===1){const circle=svg('circle',{class:cls,cx:g[0][0],cy:g[0][1],r:3});graph.append(circle);}
      else graph.append(svg('path',{class:cls,d}));
    });
  });
  const outer=node('div','chart-wrap'), legend=node('div','legend');
  traces.forEach((t,i)=>append(legend,append(node('span','legend-label'),node('span','legend-line '+(i===1?'second':i===2?'third':'')),node('span','',t.label))));
  return append(node('div'),append(outer,graph),legend);
}
function serviceRows(h) {
  const result=node('div','health-list');
  const services=list(h.services,30);
  if(!services.length) return empty('Состояние служб неизвестно','Показатели ещё не получены.');
  services.forEach(s=>append(result,append(node('div','health-row'),node('span','health-name',text(s.name)),statusPill(s.status))));
  return result;
}
function healthSummary(h, coverage) {
  const result=node('div','health-list');
  const add=(name,value)=>append(result,append(node('div','health-row'),node('span','health-name',name),node('span','health-value',value)));
  add('Процессор',percent(h.cpuPercent));
  add('Температура',temp(h.tempC));
  add('ОЗУ',isNumber(h.ramUsedBytes) && isNumber(h.ramTotalBytes) ? bytes(h.ramUsedBytes)+' / '+bytes(h.ramTotalBytes) : '—');
  add('Свободное место',bytes(h.diskFreeBytes));
  add('Сеть · приём / отдача',coverage.nic ? speed(h.rxBytesPerSec)+' / '+speed(h.txBytesPerSec) : '—');
  add('Время работы',uptime(h.uptimeSeconds));
  return result;
}
function trafficRows(ips) {
  const ordered=[...ips].sort((a,b)=>(Number(b.requests)||0)-(Number(a.requests)||0));
  return ordered;
}
function topIPs(ips, available) {
  if(!available) return empty('Нет данных журнала','Access-лог наших доменов пока не доступен.');
  if(!ips.length) return empty('Нет обращений','За выбранный период запросы не зарегистрированы.');
  const result=node('div','data-list');
  trafficRows(ips).slice(0,5).forEach(ip=>{
    const lhs=append(node('div'),node('div','item-title mono-label',text(ip.ip)),node('div','item-meta','Вход '+bytes(ip.bytesIn)+' · Выход '+bytes(ip.bytesOut)));
    append(result,append(node('div','item'),lhs,append(node('div'),node('div','item-stat',numeric(ip.requests)),node('div','item-meta','запросов'))));
  });
  return result;
}
function eventKind(value) {
  const kinds={session_registered:'Сессия зарегистрирована',session_checked:'Сессия проверена',session_created:'Сессия создана',session_refreshed:'Сессия обновлена',session_restored:'Сессия восстановлена',session_revoked:'Сессия завершена',session_expired:'Сессия истекла',session_deleted:'Сессия удалена',session_missing:'Не найдена сессия',photo_uploaded:'Фото загружено',photo_failed:'Ошибка загрузки фото',photo_upload:'Загрузка фото',photo_upload_error:'Ошибка загрузки фото',photo_created:'Фото сохранено',photo:'Фото',auth_denied:'Отказ',service_started:'Служба запущена',service_stopped:'Служба остановлена',service_restarted:'Служба перезапущена',backend_started:'Бэкенд запущен',error:'Ошибка',request_error:'Ошибка запроса',request_denied:'Запрос отклонён',frontend_deployed:'Приложение обновлено',session:'Сессия',login:'Вход',logout:'Выход'};
  return kinds[value] || text(value);
}
function routeName(value) {
  const names={health:'Проверка доступности',session:'Сессия',auth_session:'Сессия',photo:'Фото',assets:'Статические файлы',asset:'Статический файл',app:'Приложение',install:'Установщик',admin:'Админка',other:'Другой путь',unknown:'Неизвестный путь'};
  return names[value] || text(value);
}
function reasonName(value) {
  const names={invalid_token:'Недействительный токен',missing_token:'Нет токена',expired_token:'Истёк токен',forbidden:'Нет допуска',unauthorized:'Не авторизован',not_found:'Путь не найден',rate_limited:'Лимит запросов',invalid_request:'Некорректный запрос',invalid_session:'Недействительная сессия',session_not_found:'Сессия не найдена',session_expired:'Сессия истекла',photo_too_large:'Недопустимый размер фото',bad_origin:'Недопустимый источник',origin_not_allowed:'Недопустимый источник',upstream_error:'Ошибка внешнего сервиса',s3_error:'Ошибка хранилища фото',internal_error:'Внутренняя ошибка',method_not_allowed:'Недопустимый метод',body_too_large:'Недопустимый размер',ok:'Успешно'};
  const key=typeof value==='string'?value.toLowerCase():'';
  const extra={session_required:'Требуется сессия',origin_denied:'Недопустимый источник',upstream_error:'Ошибка внешнего сервиса',auth_invalid:'Ошибка авторизации',auth_required:'Требуется авторизация',request_invalid:'Некорректный запрос',storage_error:'Ошибка хранилища',body_limit:'Лимит размера',internal:'Внутренняя ошибка'};
  return names[key] || extra[key] || text(value);
}
function httpPill(status) {
  if (!isNumber(status)) return pill('Нет кода');
  return pill(String(status),status>=500?'bad':status>=400?'warn':status>=200&&status<300?'ok':'');
}
function recentEvents(events,available,limit=5) {
  if(!available) return empty('Журнал событий недоступен','События нашего API пока не поступают.');
  if(!events.length) return empty('Событий нет','В выбранный период события не зарегистрированы.');
  const result=node('div','data-list');
  [...events].sort((a,b)=>(b.at||0)-(a.at||0)).slice(0,limit).forEach(e=>{
    const lhs=append(node('div'),node('div','item-title',eventKind(e.kind)),node('div','item-meta',time(e.at)+' · '+routeName(e.route)+(e.client?' · '+text(e.client,36):'')));
    append(result,append(node('div','item'),lhs,httpPill(e.status)));
  });
  return result;
}
function clientsTable(rows,available) {
  if(!available) return empty('Нет данных о клиентах','Журнал нашего API пока недоступен.');
  const data=[...rows].sort((a,b)=>(Number(b.active===true)-Number(a.active===true)) || ((b.lastAt||0)-(a.lastAt||0)));
  return renderTable([
    {heading:'Устройство / профиль',get:a=>text(a.id),className:'mono primary-cell'},
    {heading:'Пользователь',get:a=>text(a.account),className:'mono'},
    {heading:'Сессия',get:a=>pill(a.active===true?'Действует':a.active===false?'Не действует':'Неизвестно',a.active===true?'ok':'')},
    {heading:'Последнее обращение',get:a=>time(a.lastAt)},
    {heading:'Создана',get:a=>time(a.createdAt)},
    {heading:'Обновлена',get:a=>time(a.updatedAt)},
    {heading:'Истекает / до',get:a=>time(a.expiresAt)},
    {heading:'IP',get:a=>text(a.ip),className:'mono'},
    {heading:'Режим',get:a=>a.legacy===true?'Legacy':a.legacy===false?'Обычный':'—'}
  ],data,['Клиентов пока нет','Устройства появляются после обращения к нашему API.']);
}
function renderOverview(d) {
  const c=safeObject(d.coverage), s=safeObject(d.summary), h=safeObject(d.host), total=isNumber(s.bytesIn)&&isNumber(s.bytesOut)?s.bytesIn+s.bytesOut:null;
  const result=node('div','section-layout');
  append(result,kpis(
    metric('HTTP-запросы',c.traffic?numeric(s.requests):'—','Только наши домены','accent'),
    metric('Действующие сессии',c.events?numeric(s.activeClients):'—',c.events?numeric(s.activeAccounts)+' польз. с сессиями':'Нет журнала API'),
    metric('Отказы (4xx)',c.traffic?numeric(s.denied):'—',c.traffic?'Ошибок 5xx: '+numeric(s.errors):'Нет access-лога','alert'),
    metric('Объём HTTP',c.traffic?bytes(total):'—',c.traffic?'↓ '+bytes(s.bytesIn)+'  ·  ↑ '+bytes(s.bytesOut):'Нет access-лога')
  ));
  const traffic=panel('Динамика запросов','Обращения к нашим доменам',windows[d.window]||windows[selectedWindow]);
  traffic.append(c.traffic?chart(list(d.series),[{key:'requests',label:'Всего'},{key:'denied',label:'Отказы 4xx'},{key:'errors',label:'Ошибки 5xx'}],numeric,'HTTP-запросы',d.from,d.to):empty('Нет access-лога','Журнал Caddy не подключён или ещё не содержит данных.'));
  const health=panel('Orange Pi','Текущая нагрузка');
  health.append(healthSummary(h,c),node('hr','panel-rule'),serviceRows(h));
  append(result,append(node('div','split'),traffic,health));
  const addresses=panel('Активность по IP','В порядке количества запросов');
  addresses.append(topIPs(list(d.ips),c.traffic));
  const events=panel('Последние события','В нашем API');
  events.append(recentEvents(list(d.events),c.events));
  append(result,append(node('div','split even-split'),addresses,events));
  append(result,note('Действующая сессия не означает постоянно открытое приложение. IP может быть общим у нескольких клиентов. Прямые обращения к оригинальному CleverVet здесь не учитываются.'));
  return result;
}
function renderClients(d) {
  const c=safeObject(d.coverage),s=safeObject(d.summary), rows=list(d.clients);
  const result=node('div','section-layout');
  append(result,kpis(
    metric('Действующие сессии',c.events?numeric(s.activeClients):'—','На момент сбора статистики','accent'),
    metric('Пользователи с сессиями',c.events?numeric(s.activeAccounts):'—','Обезличенные идентификаторы'),
    metric('Известные устройства',c.events?numeric(s.seenClients):'—','В пределах наблюдения'),
    metric('Истекшие профили',c.events?numeric(rows.filter(a=>a.active===false).length):'—','Из отображаемого списка')
  ));
  const box=panel('Клиенты и профили','Обращения к серверу, сессии и сроки','Всего в списке: '+(c.events?numeric(rows.length):'—'));
  box.append(clientsTable(rows,c.events));
  append(result,box,note('Список строится по событиям нашего API. Устройство, ранее зарегистрированное до начала сбора журналов, появится при следующем успешном обращении. Идентификаторы обезличены, токены не отображаются.'));
  return result;
}
function renderTraffic(d) {
  const c=safeObject(d.coverage),s=safeObject(d.summary),result=node('div','section-layout');
  append(result,kpis(
    metric('HTTP-запросы',c.traffic?numeric(s.requests):'—','Все запросы к нашим доменам','accent'),
    metric('Входящий HTTP',c.traffic?bytes(s.bytesIn):'—','Объём прочитанных данных'),
    metric('Исходящий HTTP',c.traffic?bytes(s.bytesOut):'—','Объём ответов'),
    metric('Отказы (4xx)',c.traffic?numeric(s.denied):'—',c.traffic?'Ошибок 5xx: '+numeric(s.errors):'Нет access-лога','alert')
  ));
  const data=panel('Объём HTTP-трафика','Входящий и исходящий по интервалам',windows[d.window]||windows[selectedWindow]);
  data.append(c.traffic?chart(list(d.series),[{key:'bytesIn',label:'Входящий'},{key:'bytesOut',label:'Исходящий'}],bytes,'Объём HTTP по интервалам',d.from,d.to):empty('Нет access-лога','Сбор трафика пока не доступен.'));
  append(result,data);
  const ips=trafficRows(list(d.ips)), addr=panel('По IP-адресам','Источники запросов','В списке: '+(c.traffic?numeric(ips.length):'—'));
  addr.append(c.traffic?renderTable([
    {heading:'IP-адрес',get:x=>text(x.ip),className:'mono primary-cell'},
    {heading:'Запросы',get:x=>numeric(x.requests),className:'numeric'},
    {heading:'4xx',get:x=>numeric(x.denied),className:'numeric'},
    {heading:'5xx',get:x=>numeric(x.errors),className:'numeric'},
    {heading:'Вход',get:x=>bytes(x.bytesIn),className:'numeric'},
    {heading:'Выход',get:x=>bytes(x.bytesOut),className:'numeric'},
    {heading:'Последнее',get:x=>time(x.lastAt)}
  ],ips,['Нет запросов','В выбранном периоде обращений не было.']):empty('Нет данных журнала','Клиентские адреса появятся после подключения access-лога.'));
  const hosts=panel('По доменам','Суммарные обращения');
  hosts.append(c.traffic?renderTable([
    {heading:'Домен',get:x=>text(x.host),className:'mono primary-cell'},
    {heading:'Запросы',get:x=>numeric(x.requests),className:'numeric'},
    {heading:'Вход',get:x=>bytes(x.bytesIn),className:'numeric'},
    {heading:'Выход',get:x=>bytes(x.bytesOut),className:'numeric'},
    {heading:'4xx',get:x=>numeric(x.denied),className:'numeric'}
  ],list(d.hosts),['Нет запросов','В выбранном периоде обращений не было.']):empty('Нет данных журнала','Наблюдение по доменам пока недоступно.'));
  append(result,addr,hosts,note('HTTP-трафик рассчитан по журналу Caddy. Это не весь сетевой трафик Orange Pi. Общая скорость сетевого интерфейса доступна в разделе Orange Pi.'));
  return result;
}
function renderDenials(d) {
  const c=safeObject(d.coverage),s=safeObject(d.summary), result=node('div','section-layout'), rows=list(d.denials).sort((a,b)=>(b.at||0)-(a.at||0));
  append(result,kpis(metric('Отказы HTTP 4xx',c.traffic?numeric(s.denied):'—','Источник: Caddy','alert'),
    metric('Ошибки HTTP 5xx',c.traffic?numeric(s.errors):'—','Источник: Caddy','alert'),
    metric('События 4xx API',c.events?numeric(rows.filter(r=>r.source==='backend'&&r.status>=400&&r.status<500).length):'—','Отображаемые события'),
    metric('События 5xx API',c.events?numeric(rows.filter(r=>r.source==='backend'&&r.status>=500).length):'—','Отображаемые события')));
  const box=panel('Журнал отказов и ошибок','События из разных источников','Записей в выборке: '+numeric(rows.length));
  box.append(c.traffic||c.events?renderTable([
    {heading:'Время',get:x=>time(x.at)},
    {heading:'HTTP',get:x=>httpPill(x.status)},
    {heading:'Источник',get:x=>x.source==='backend'?'Бэкенд':x.source==='caddy'?'Caddy':text(x.source)},
    {heading:'IP',get:x=>text(x.ip),className:'mono'},
    {heading:'Маршрут',get:x=>routeName(x.route),className:'wrap'},
    {heading:'Причина',get:x=>reasonName(x.reason),className:'wrap'}
  ],rows,['Нет отказов','В доступных журналах за период не найдено отказов или ошибок.']):empty('Журналы недоступны','Пока нет данных, чтобы определить наличие отказов.'));
  append(result,box,note('Один и тот же HTTP-отказ может присутствовать в журнале Caddy и среди событий бэкенда. Это разные уровни диагностики, а не обязательно два независимых отказа.'));
  return result;
}
function renderSystem(d) {
  const c=safeObject(d.coverage), h=safeObject(d.host), result=node('div','section-layout');
  const ratio=(used,total)=>isNumber(used)&&isNumber(total)&&total>0&&used<=total?used/total*100:null;
  const ram=ratio(h.ramUsedBytes,h.ramTotalBytes), disk=isNumber(h.diskFreeBytes)&&isNumber(h.diskTotalBytes)&&h.diskFreeBytes<=h.diskTotalBytes?ratio(h.diskTotalBytes-h.diskFreeBytes,h.diskTotalBytes):null;
  append(result,append(node('div','detail-metrics'),
    metric('Процессор',percent(h.cpuPercent),'Текущая загрузка','accent',h.cpuPercent),
    metric('ОЗУ',percent(ram),isNumber(h.ramUsedBytes)&&isNumber(h.ramTotalBytes)?bytes(h.ramUsedBytes)+' / '+bytes(h.ramTotalBytes):'Нет данных','',ram),
    metric('Диск',percent(disk),isNumber(h.diskFreeBytes)?'Свободно '+bytes(h.diskFreeBytes):'Нет данных','',disk),
    metric('Температура',temp(h.tempC),'Датчик Orange Pi'),
    metric('Время работы',uptime(h.uptimeSeconds),'С последней загрузки'),
    metric('Сеть · ↓ / ↑',c.nic? speed(h.rxBytesPerSec)+' / '+speed(h.txBytesPerSec):'—',c.nic?'Интерфейс сервера':'Нет данных интерфейса')));
  const services=panel('Службы','Состояние в момент сбора данных');
  services.append(serviceRows(h));
  const snapshot=panel('Сводка системы','Значения не привязаны к выбранному периоду');
  snapshot.append(healthSummary(h,c));
  append(result,append(node('div','split even-split'),services,snapshot),note('Общая сеть Orange Pi включает не только наше приложение. Здесь отображается наблюдение за ресурсами, а не управление сервером.'));
  return result;
}
function renderEvents(d) {
  const c=safeObject(d.coverage), result=node('div','section-layout'), rows=list(d.events).sort((a,b)=>(b.at||0)-(a.at||0));
  const box=panel('События backend','Наше API, без данных пациентов','Записей в выборке: '+(c.events?numeric(rows.length):'—'));
  box.append(c.events?renderTable([
    {heading:'Время',get:x=>time(x.at)},
    {heading:'Событие',get:x=>eventKind(x.kind),className:'wrap primary-cell'},
    {heading:'HTTP',get:x=>httpPill(x.status)},
    {heading:'Маршрут',get:x=>routeName(x.route),className:'wrap'},
    {heading:'Клиент',get:x=>text(x.client),className:'mono'},
    {heading:'Причина',get:x=>reasonName(x.reason),className:'wrap'}
  ],rows,['Событий нет','В доступном журнале за выбранный период нет событий.']):empty('Журнал событий недоступен','На этом экране пока нет подтверждённых данных.'));
  append(result,box,note('В журнале используются обезличенные идентификаторы и технические причины событий. Bearer, ID-токены, ID пациентов и содержимое запросов не отображаются.'));
  return result;
}
const renderers={overview:renderOverview,clients:renderClients,traffic:renderTraffic,denials:renderDenials,system:renderSystem,events:renderEvents};
function render() {
  $('pageTitle').textContent=sections[activeSection][0];
  $('pageSubtitle').textContent=sections[activeSection][1];
  if(!currentData) return;
  $('content').replaceChildren(renderers[activeSection](currentData));
  $('content').hidden=false;
  $('loader').hidden=true;
  $('fatal').hidden=true;
}
function status(label,tone='neutral') {
  $('refreshLabel').textContent=label;
  $('refreshState').querySelector('.status-dot').className='status-dot '+tone;
}
function setNotice(messages) {
  const alert=$('notice');
  alert.hidden=!messages.length;
  alert.textContent=messages.join(' · ');
}
function coverageNotice(d) {
  const c=safeObject(d.coverage), parts=[];
  if(!c.traffic) parts.push('Нет подтверждённых данных HTTP-журнала');
  if(!c.events) parts.push('Нет подтверждённых данных журнала API');
  if(!c.nic) parts.push('Сеть системы: нет измерения');
  if(c.trafficPartial===true || c.traffic===true && /журнал caddy прочитан частично/i.test(c.note||'')) parts.push('Журнал Caddy прочитан частично');
  if(c.eventsPartial===true || c.events===true && /журнал backend прочитан частично/i.test(c.note||'')) parts.push('Журнал API прочитан частично');
  if(c.groupsPartial===true || /часть групп не показана/i.test(c.note||'')) parts.push('Часть групп не показана');
  return parts;
}
function stopPolling() { if (pollTimer!==null) { clearTimeout(pollTimer); pollTimer=null; } }
function schedule(delay=30000) {
  stopPolling();
  if(authenticated && !document.hidden) pollTimer=setTimeout(()=>{pollTimer=null; void loadOverview();},delay);
}
function cancelActive() {
  generation+=1;
  if(pending){pending.abort();pending=null;}
  $('refresh').disabled=false;
}
function showAuth(message='') {
  authenticated=false; demo=false; previousSuccess=null; currentData=null; lastAttempt=0;
  stopPolling(); cancelActive(); $('content').replaceChildren(); $('content').hidden=true;
  $('notice').hidden=true; $('notice').textContent=''; $('demoBanner').hidden=true; $('coverageDetails').hidden=true; $('coverageText').textContent='';
  $('startup').hidden=true; $('dashboard').hidden=true; $('auth').hidden=false;
  $('loginForm').reset(); $('loginError').hidden=!message; $('loginError').textContent=message;
  $('password').focus();
}
function showDashboard() {
  authenticated=true; $('auth').hidden=true; $('startup').hidden=true; $('dashboard').hidden=false;
  $('demoBanner').hidden=!demo;
  $('logout').hidden=demo; $('mobileLogout').hidden=demo;
  if(!currentData){$('loader').hidden=false; $('fatal').hidden=true; $('content').hidden=true;}
  status(demo?'Учебные данные':'Загрузка данных');
  void loadOverview();
}
async function request(path, opts={}) {
  const res=await fetch(path,{credentials:'same-origin',cache:'no-store',...opts,headers:{'Accept':'application/json',...(opts.headers||{})}});
  if(res.status===401) {
    const err=new Error('Требуется вход');err.unauthorized=true;throw err;
  }
  if(!res.ok){
    const err=new Error('Сервер ответил '+res.status);err.status=res.status;throw err;
  }
  if(res.status===204) return {};
  return res.json();
}
function post(path,data) { return request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}); }
async function loadOverview() {
  if(!authenticated || document.hidden) {schedule();return;}
  if(pending) return; // Prevent duplicate fetches from timer/manual refresh.
  stopPolling();
  const gen=generation, controller=new AbortController();pending=controller;lastAttempt=Date.now();
  $('refresh').disabled=true;
  status('Обновляем…');
  if(!currentData){$('loader').hidden=false;$('fatal').hidden=true;}
  const timeout=setTimeout(()=>controller.abort(),15000);
  try{
    const received = await request('/api/overview?window='+selectedWindow,{signal:controller.signal});
    if(gen!==generation)return;
    const d=safeObject(received);
    if (!isNumber(d.generatedAt)||!d.summary||!d.coverage || (d.window!==selectedWindow && d.window!==undefined)) throw new Error('Некорректный ответ API');
    currentData=d; demo=Boolean(d.demo||demo);
    previousSuccess=d.generatedAt;
    $('demoBanner').hidden=!demo;
    $('logout').hidden=demo; $('mobileLogout').hidden=demo;
    const coverage=safeObject(d.coverage);
    const description=typeof coverage.note==='string'?coverage.note.trim().slice(0,2000):'';
    $('coverageText').textContent=description;
    $('coverageDetails').hidden=!description;
    const notices=coverageNotice(d);
    const stale=Date.now()-previousSuccess>120000;
    if(stale && !demo) notices.unshift('Данные отстают более чем на 2 минуты');
    status((stale && !demo?'Данные от ':'Обновлено ')+time(previousSuccess,fmtTime),stale&&!demo?'warn':'ok');
    setNotice(notices);
    render();
  } catch(e) {
    if(gen!==generation)return;
    if(e.unauthorized){showAuth('Сессия завершена. Войдите снова.');return;}
    status('Не удалось обновить','warn');
    $('loader').hidden=true;
    if(currentData){
      setNotice(['Обновление не удалось. Показаны последние полученные данные от '+time(previousSuccess),...coverageNotice(currentData)]);
      render();
    }else{
      $('fatal').hidden=false;
      $('fatalMessage').textContent='Проверьте доступность нашего сервера и повторите запрос.';
      $('content').hidden=true;
    }
  } finally{
    clearTimeout(timeout);
    if(gen===generation){
      pending=null;
      $('refresh').disabled=false;
      schedule();
    }
  }
}
function changeWindow(value) {
  if(!Object.hasOwn(windows,value)||value===selectedWindow)return;
  selectedWindow=value; cancelActive(); stopPolling();
  // Never label data for the previous window with the newly selected interval.
  currentData=null; previousSuccess=null; $('notice').hidden=true;$('coverageDetails').hidden=true;$('content').hidden=true;
  $('loader').hidden=false;
  void loadOverview();
}
$('navigation').addEventListener('click',e=>{
  const btn=e.target.closest('button[data-section]');
  if(!btn||!Object.hasOwn(sections,btn.dataset.section))return;
  activeSection=btn.dataset.section;
  for(const item of $('navigation').querySelectorAll('button[data-section]')){
    if(item===btn)item.setAttribute('aria-current','page');else item.removeAttribute('aria-current');
  }
  render();
  $('pageTitle').focus({preventScroll:true});
});
$('windowSelect').addEventListener('change',e=>changeWindow(e.target.value));
$('refresh').addEventListener('click',()=>void loadOverview());
$('retry').addEventListener('click',()=>void loadOverview());
document.addEventListener('visibilitychange',()=>{
  if(document.hidden){stopPolling();cancelActive();}
  else if(authenticated){const wait=30000-(Date.now()-lastAttempt);if(wait>0)schedule(wait);else void loadOverview();}
});
$('loginForm').addEventListener('submit',async e=>{
  e.preventDefault(); const password=$('password').value;
  $('loginSubmit').disabled=true;$('loginError').hidden=true;$('password').value='';
  try{
    await post('/api/login',{password});
    const me=await request('/api/me');
    if(!me.authenticated)throw new Error('Требуется вход');
    demo=Boolean(me.demo);showDashboard();
  }catch(err){
    $('loginError').textContent=err.status===429?'Слишком много попыток. Попробуйте позже.':'Не удалось войти. Проверьте пароль и повторите.';
    $('loginError').hidden=false;$('password').focus();
  }finally{$('loginSubmit').disabled=false;}
});
async function logout(){
  if(!authenticated||demo)return;
  stopPolling();cancelActive();
  try{await post('/api/logout',{});showAuth();}
  catch(err){
    if(err.unauthorized){showAuth();return;}
    status('Выход не подтверждён','warn');
    setNotice(['Выход не подтверждён. Повторите попытку.',...(currentData?coverageNotice(currentData):[])]);
    schedule();
  }
}
$('logout').addEventListener('click',()=>void logout());$('mobileLogout').addEventListener('click',()=>void logout());

(async function initialize(){
  try{
    const me=await request('/api/me');
    demo=Boolean(me.demo);
    if(me.authenticated||me.demo){showDashboard();}
    else showAuth();
  }catch(err){showAuth(err.unauthorized?'':'Не удалось проверить доступ. Попробуйте войти снова.');}
})();
