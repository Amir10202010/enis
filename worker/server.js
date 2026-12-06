const DEFAULT_HOST = 'https://sms.ast.nis.edu.kz';
const HOURS = 6 * 60 * 60;
const encoder = new TextEncoder(), decoder = new TextDecoder();
class AppError extends Error {
  constructor(message, status=502, code='UPSTREAM') {super(message);this.status=status;this.code=code;}
}
const num = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const name = value => typeof value === 'string' ? value : value?.['ru-ru'] || value?.['kk-kz'] || value?.['en-us'] || '';
const clean = value => String(value || '').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,240);
// All caches are bounded and optional: correctness never depends on a warm isolate.
function limiter(limit,maxQueued=1024){
  const active=new Set(),waiting=[];
  return async fn=>{
    const ticket={expires:Date.now()+45000};if(waiting.length>=maxQueued)throw new AppError('СУШ занят. Попробуйте через несколько секунд.',503,'BUSY');waiting.push(ticket);
    while(true){const now=Date.now();for(const slot of active)if(slot.expires<=now)active.delete(slot);for(let i=waiting.length-1;i>=0;i--)if(waiting[i].expires<=now)waiting.splice(i,1);if(ticket.expires<=now)throw new AppError('СУШ занят. Попробуйте ещё раз.',503,'BUSY');if(active.size<limit&&waiting[0]===ticket)break;await new Promise(resolve=>setTimeout(resolve,10))}
    waiting.shift();ticket.expires=Date.now()+35000;active.add(ticket);
    try{return await fn()}finally{active.delete(ticket)}
  };
}
class MemoryCache{
  constructor(maxEntries,maxBytes){this.entries=new Map();this.maxEntries=maxEntries;this.maxBytes=maxBytes;this.bytes=0;}
  get(key){const entry=this.entries.get(key);if(!entry)return;if(entry.expires<=Date.now()){this.delete(key);return}this.entries.delete(key);this.entries.set(key,entry);return entry.value;}
  delete(key){const entry=this.entries.get(key);if(entry)this.bytes-=entry.bytes;this.entries.delete(key);}
  set(key,value,ttl){const bytes=encoder.encode(JSON.stringify(value)).byteLength;this.delete(key);if(bytes>this.maxBytes)return;for(const[k,v]of this.entries)if(v.expires<=Date.now())this.delete(k);while(this.entries.size>=this.maxEntries||this.bytes+bytes>this.maxBytes)this.delete(this.entries.keys().next().value);this.entries.set(key,{value,bytes,expires:Date.now()+ttl});this.bytes+=bytes;}
}
const references=new MemoryCache(256,2*1024*1024),dashboards=new MemoryCache(128,8*1024*1024),yearHistory=new MemoryCache(128,1024*1024),subjectCache=new MemoryCache(512,8*1024*1024),diaryStates=new MemoryCache(128,1024*1024),contextStates=new MemoryCache(512,2*1024*1024);
const hostLimits=new Map(),studentLimits=new Map(),referenceRequests=new Map(),dashboardRequests=new Map(),sessionQueues=new Map(),yearRequests=new Map(),subjectRequests=new Map();
function sessionQueue(identity){
  if(sessionQueues.has(identity))return sessionQueues.get(identity);
  if(sessionQueues.size>=128)throw new AppError('Сервер занят. Попробуйте через несколько секунд.',503,'BUSY');
  let active=null;const waiting=[];
  const queue={get idle(){return!active&&waiting.length===0},promote(tag){for(const item of waiting)if(item.tag===tag)item.priority=0},async run(fn,priority=0,tag=''){
    const ticket={priority,tag,expires:Date.now()+45000};waiting.push(ticket);
    // Wait in this invocation's own I/O context; Workers cannot wake a foreign resolver safely.
    while(true){const now=Date.now();if(active?.expires<=now)active=null;for(let i=waiting.length-1;i>=0;i--)if(waiting[i].expires<=now)waiting.splice(i,1);waiting.sort((a,b)=>a.priority-b.priority);if(ticket.expires<=now)throw new AppError('СУШ занят. Попробуйте ещё раз.',503,'BUSY');if(!active&&waiting[0]===ticket)break;await new Promise(resolve=>setTimeout(resolve,10))}
    waiting.shift();ticket.expires=Date.now()+35000;active=ticket;
    try{return await fn()}finally{if(active===ticket)active=null}
  }};
  sessionQueues.set(identity,queue);return queue;
}
function schoolLimit(host){
  let run=hostLimits.get(host);
  if(!run){if(hostLimits.size>=32)throw new AppError('Сервер занят. Попробуйте позже.',503,'BUSY');hostLimits.set(host,run=limiter(18))}
  return run;
}
// СУШ (ASP.NET) locks session state per request: a second concurrent request from the same student
// waits for the lock in ~500 ms polling steps. Measured on the real school: parallel reads of one
// subject took 55 / 605 / 1059 ms, sequential reads ~60 ms each. So one student = one request at a time.
const SESSION_PARALLEL=1;
function studentLimit(identity){if(!studentLimits.has(identity)){if(studentLimits.size>=256)studentLimits.delete(studentLimits.keys().next().value);studentLimits.set(identity,limiter(SESSION_PARALLEL))}return studentLimits.get(identity)}
function dashboardClient(client,seed){
  const reads=new Map(),run=limiter(SESSION_PARALLEL);
  // Seeded values come from this student's own sealed cookie and never enter the shared school cache.
  for(const[key,value]of Object.entries(seed||{}))reads.set(key,Promise.resolve(structuredClone(value)));
  return{host:client.host,request:client.request.bind(client),json(path,params){
    const reusable=/^\/(?:Ref\/Get(?:SchoolYears|Periods)|JceDiary\/Get(?:Parallels|Klasses|Students))$/.test(path);
    const cacheKey=path+JSON.stringify(params||{});
    if(reusable&&reads.has(cacheKey))return reads.get(cacheKey);
    const pending=run(()=>client.json(path,params));
    if(reusable)reads.set(cacheKey,pending);
    return pending;
  }};
}
export function schoolHost(value) {
  let url;try{url=new URL(value||DEFAULT_HOST)}catch{throw new AppError('Укажите HTTPS адрес СУШ вашей школы.',400,'HOST')}
  if(url.protocol!=='https:'||!/^sms\.[a-z0-9-]+\.nis\.edu\.kz$/.test(url.hostname)||url.port||url.username||url.password)
    throw new AppError('Допустим только адрес sms.<школа>.nis.edu.kz',400,'HOST');
  return url.origin;
}
export class SchoolClient {
  constructor(host=DEFAULT_HOST,cookies={},transport={}) {this.host=schoolHost(host);this.cookies={...cookies};this.transport=transport;}
  async request(path,params,method='POST',redirects=0) {
    const url=new URL(path,this.host);
    if(url.origin!==this.host)throw new AppError('СУШ вернул другой адрес.');
    const headers={'User-Agent':'Mozilla/5.0','X-Requested-With':'XMLHttpRequest','Referer':this.host+'/root','Cookie':Object.entries(this.cookies).map(([k,v])=>k+'='+v).join('; ')};
    const init={method,headers,redirect:'manual',signal:AbortSignal.any([AbortSignal.timeout(18000),this.transport.requestSignal].filter(Boolean))};
    if(method==='POST'){headers['Content-Type']='application/x-www-form-urlencoded';init.body=new URLSearchParams(params||{})}
    else for(const [k,v]of Object.entries(params||{}))url.searchParams.set(k,v);
    let response;const started=performance.now();
    if(this.transport.SUSH_RELAY_URL&&this.transport.SUSH_RELAY_TOKEN){
      const relay=new URL(this.transport.SUSH_RELAY_URL);
      if(relay.protocol!=='https:')throw new AppError('Некорректно настроен сервер подключения.',503,'CONFIG');
      const result=await fetch(relay,{method:'POST',headers:{'Authorization':'Bearer '+this.transport.SUSH_RELAY_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({url:url.href,method,headers,body:init.body?.toString()}),signal:AbortSignal.any([AbortSignal.timeout(25000),this.transport.requestSignal].filter(Boolean))});
      if(!result.ok)throw new AppError('Сервер подключения к СУШ недоступен. Попробуйте позже.',503,'RELAY');
      const data=await result.json(),remoteHeaders=new Headers(data.headers);
      for(const c of data.cookies||[])remoteHeaders.append('set-cookie',c);
      response=new Response(data.body,{status:data.status,headers:remoteHeaders});
    }else response=await fetch(url,init);
    // Development diagnostics only (ENIS_TIMING): route and duration, never parameters, cookies or bodies.
    if(this.transport.ENIS_TIMING)console.log('[school]',url.pathname,Math.round(performance.now()-started)+'ms',response.status);
    const cookies=response.headers.getSetCookie?.()||(response.headers.get('set-cookie')||'').split(/,(?=\s*[^;,\s]+=)/);
    for(const item of cookies){const pair=item.split(';')[0].trim(),i=pair.indexOf('=');if(i>0)this.cookies[pair.slice(0,i)]=pair.slice(i+1)}
    if([301,302,303,307,308].includes(response.status)){
      const location=response.headers.get('location');
      if(!location||redirects>=4)throw new AppError('Не удалось открыть дневник.');
      if(/Account\/Login|Session.*End/i.test(location)&&!path.endsWith('/root'))throw new AppError('Сессия СУШ завершена. Войдите ещё раз.',401,'SESSION');
      return this.request(new URL(location,url).href,undefined,'GET',redirects+1);
    }
    if(!response.ok)throw new AppError('СУШ временно недоступен. Попробуйте ещё раз.');
    return response;
  }
  async json(path,params){
    // Only school-wide directories may be shared. Enrollment, grades and cookies never are.
    const reference=/^\/Ref\/Get(?:SchoolYears|Periods)$/.test(path),cacheKey=this.host+'|'+(this.transport.SUSH_RELAY_URL||'')+'|'+path+'|'+JSON.stringify(params||{});
    const cached=reference&&references.get(cacheKey);if(cached)return structuredClone(cached.data);
    const pending=reference&&referenceRequests.get(cacheKey);
    if(pending){try{const data=await pending;if(Array.isArray(data))return structuredClone(data)}catch{/* Recheck with this student's session when the shared request failed. */}}
    const run=this.transport.readLimit||((fn)=>fn());
    const task=run(()=>schoolLimit(this.host)(async()=>{
      const response=await this.request(path,params);let result;
      try{result=await response.json()}catch{throw new AppError('СУШ не вернул данные дневника. Попробуйте войти снова.')}
      if(result.success===false){
        if(/captcha|TwoFactor|NeedChangePassword/i.test(JSON.stringify(result.data)))throw new AppError('СУШ требует капчу, код или смену пароля. Завершите проверку на сайте школы.',409,'VERIFICATION');
        throw new AppError(clean(result.message)||'СУШ отклонил запрос.',/сесси|авториза/i.test(result.message||'')?401:502);
      }
      if(reference&&Array.isArray(result.data))references.set(cacheKey,{data:result.data},5*60*1000);
      return result.data;
    }));
    if(reference&&referenceRequests.size<256)referenceRequests.set(cacheKey,task);
    try{return await task}finally{if(referenceRequests.get(cacheKey)===task)referenceRequests.delete(cacheKey)}
  }
}
export function calculate(subject,changes={}){
  let total=0,has=false;
  for(const g of subject.groups){
    if(g.formula!==0)return null;
    const rows=g.rows.filter(r=>!r.disabled&&(changes[r.key]?.max??r.max)>0);
    const valid=rows.filter(r=>(changes[r.key]?.score??r.score)!==null||g.kind==='soch');
    if(!valid.length)continue;
    const max=r=>changes[r.key]?.max??r.max,score=r=>changes[r.key]?.score??r.score??0;
    total+=valid.reduce((a,r)=>a+score(r),0)/valid.reduce((a,r)=>a+max(r),0)*g.weight;
    has=has||valid.some(r=>(changes[r.key]?.score??r.score)!==null);
  }
  return has?Math.round(total*100)/100:null;
}
async function mapLimit(items,limit,fn){const out=new Array(items.length);let index=0,error;await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(index<items.length&&!error){const i=index++;try{out[i]=await fn(items[i],i)}catch(e){error=e}}}));if(error)throw error;return out}
async function settled(values){const results=await Promise.allSettled(values),failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;return results.map(r=>r.value)}
// СУШ answers "Период не найден." for a quarter that has no diary for this student (yet).
const missingPeriod=error=>error?.code==='UPSTREAM'&&error.status===502&&/^Период не найден/i.test(error.message||'');
async function studentContext(client,periodId){
  let parallels;
  try{parallels=await client.json('/JceDiary/GetParallels',{periodId})}
  catch(error){
    // СУШ returns this exact response when the student has no enrollment in a period.
    if(error.code==='UPSTREAM'&&error.status===502&&error.message==='Не удалось получить список параллелей')return null;
    if(missingPeriod(error))return null;
    throw error;
  }
  if(!parallels?.length)return null;
  if(parallels.length!==1)throw new AppError('Войдите с аккаунтом ученика.',409,'STUDENT_ACCOUNT');
  let klasses;const parallel=parallels[0];
  try{klasses=await client.json('/JceDiary/GetKlasses',{periodId,parallelId:parallel.Id})}catch(error){if(missingPeriod(error))return null;throw error}
  if(!klasses?.length)return null;
  if(klasses.length!==1)throw new AppError('Войдите с аккаунтом ученика.',409,'STUDENT_ACCOUNT');
  const klass=klasses[0];let students;
  try{students=await client.json('/JceDiary/GetStudents',{periodId,klassId:klass.Id})}
  catch(error){
    if(error.code==='UPSTREAM'&&error.status===502&&error.message==='Не удалось загрузить список учеников для данного класса')return null;
    if(missingPeriod(error))return null;
    throw error;
  }
  if(!students?.length)return null;
  if(students.length!==1)throw new AppError('Войдите с аккаунтом ученика.',409,'STUDENT_ACCOUNT');
  return{parallel,klass,student:students[0]};
}
// Enrollment IDs for a quarter do not change during a session. Cached entries are only ever
// produced by studentContext for this authenticated student and are re-verified on failure.
async function resolveContext(client,periodId,contexts){
  const known=contexts?.get(periodId);if(known)return{...known,cached:true};
  const context=await studentContext(client,periodId);if(context)contexts?.set(periodId,context);
  return context;
}
async function openDiary(client,periodId,contexts){
  for(let attempt=0;;attempt++){
    const context=await resolveContext(client,periodId,contexts);if(!context)return null;
    try{
      const entry=await client.json('/JceDiary/GetJceDiary',{periodId,parallelId:context.parallel.Id,klassId:context.klass.Id,studentId:context.student.Id});
      if(!entry?.Url)throw new AppError('СУШ не открыл дневник.');
      return{context,entry};
    }catch(error){
      if(missingPeriod(error))return null;
      // A remembered context that the school no longer accepts is resolved again, once.
      if(!context.cached||attempt||error.status===401||['VERIFICATION','BUSY'].includes(error.code))throw error;
      contexts.delete(periodId);
    }
  }
}
const startYear=year=>Number(/(?:^|\D)((?:19|20)\d\d)(?:\D|$)/.exec(year.name)?.[1])||null;
// NIS enrollment is continuous (grades 7–12). Once a student's history has started, this many
// consecutive older years without enrollment end the scan instead of probing the whole catalog.
const HISTORY_GAP=3;
export async function studentYears(client,years,limit=4,contexts){
  const ordered=years.every(startYear)?[...years].sort((a,b)=>startYear(b)-startYear(a)):null,queue=ordered||years,found=new Array(queue.length);
  let next=0,error;
  const finished=()=>{
    if(!ordered)return false;
    let seen=false,gap=0;
    for(let i=0;i<queue.length;i++){if(found[i]===undefined)return false;if(found[i]){seen=true;gap=0}else if(seen&&++gap>=HISTORY_GAP)return true}
    return false;
  };
  await Promise.all(Array.from({length:Math.min(limit,queue.length)},async()=>{
    while(next<queue.length&&!error&&!finished()){
      const i=next++,year=queue[i];
      try{
        const periods=await client.json('/Ref/GetPeriods',{schoolYearId:year.id})||[];
        let enrolled=false;
        // Check every quarter so enrollment for only part of a year is retained.
        for(const period of periods)if(await resolveContext(client,period.Id,contexts)){enrolled=true;break}
        found[i]=enrolled;
      }catch(e){error=e}
    }
  }));
  if(error)throw error;
  const enrolled=new Set(queue.filter((_,i)=>found[i]));
  return years.filter(year=>enrolled.has(year));
}
export async function loadDashboard(client,selection={},knownYearIds,options={}){
  client=dashboardClient(client,options.seed);const contexts=options.contexts||new Map();
  const allYears=(await client.json('/Ref/GetSchoolYears',{fullData:true})||[]).map(y=>({id:y.Id,name:name(y.Name).replace(/ учебный год$/,''),actual:!!y.Data?.IsActual}));
  const available=knownYearIds?allYears.filter(y=>knownYearIds.includes(y.id)):allYears;
  if(!available.length)throw new AppError('В СУШ пока нет учебных годов для этого ученика.',404,'NO_DATA');
  const year=selection.year?available.find(y=>y.id===selection.year):available.find(y=>y.actual)||available[0];
  if(!year)throw new AppError('Учебный год не найден.',400);
  // Load the chosen diary while history is verified, sharing duplicate reads.
  let history=knownYearIds?Promise.resolve(available):options.deferHistory||options.summary?null:studentYears(client,allYears,4,contexts);
  const checkHistory=()=>{if(!history)history=studentYears(client,allYears,4,contexts);history.catch(()=>{});return history};
  if(history)history.catch(()=>{});
  const finish=async dashboard=>{
    if(options.summary)return{...dashboard,years:knownYearIds?available:[year],yearsLoading:!knownYearIds};
    if(options.deferHistory&&!knownYearIds&&!dashboard.empty){
      // The selected context was verified independently before any grades were read.
      options.deferHistory(checkHistory);
      return{...dashboard,years:[year],yearsLoading:true};
    }
    const years=await checkHistory();
    if(!years.length)throw new AppError('В СУШ пока нет учебных годов для этого ученика.',404,'NO_DATA');
    if(!years.some(y=>y.id===year.id)){
      if(!selection.year)return loadDashboard(client,{year:(years.find(y=>y.actual)||years[0]).id},years.map(y=>y.id),{contexts});
      throw new AppError('Учебный год не найден.',400);
    }
    return{...dashboard,years};
  };
  try{
  const periods=(await client.json('/Ref/GetPeriods',{schoolYearId:year.id})||[]).map(p=>({id:p.Id,name:name(p.Name),number:+(/\d+/.exec(name(p.Name))?.[0]||0)})).sort((a,b)=>a.number-b.number);
  const month=+new Intl.DateTimeFormat('en',{timeZone:'Asia/Qyzylorda',month:'numeric'}).format(new Date());
  const quarter=month>=9&&month<=10?1:month>=11?2:month<=3?3:4;
  let period=selection.period?periods.find(p=>p.id===selection.period):periods.find(p=>p.number===(year.actual?quarter:4))||periods[0];
  if(!period)throw new AppError('Четверть не найдена.',400);
  let opened=await openDiary(client,period.id,contexts);
  // A quarter picked by date may not be open in СУШ yet: show the nearest one that is, earlier first.
  if(!opened&&!selection.period)for(const other of periods.filter(p=>p.id!==period.id).sort((a,b)=>Math.abs(a.number-period.number)-Math.abs(b.number-period.number)||a.number-b.number)){
    const found=await openDiary(client,other.id,contexts);if(found){period=other;opened=found;break}
  }
  const base={year:year.id,periods,period:period.id,subjects:[]};
  if(!opened){
    if(options.summary&&!knownYearIds){
      let enrolled=false;for(const other of periods)if(other.id!==period.id&&await resolveContext(client,other.id,contexts)){enrolled=true;break}
      if(!enrolled){if(selection.year)throw new AppError('Учебный год не найден.',400);const years=await checkHistory();if(!years.length)throw new AppError('В СУШ пока нет учебных годов для этого ученика.',404,'NO_DATA');return loadDashboard(client,{year:(years.find(y=>y.actual)||years[0]).id},years.map(y=>y.id),options)}
    }
    return finish({...base,updatedAt:new Date().toISOString(),empty:true});
  }
  // IDs are resolved from the authenticated student's access, never from browser input.
  const {context:{parallel,klass,student},entry}=opened;
  await(await client.request(entry.Url,undefined,'GET')).text();
  options.onDiaryOpened?.({year:year.id,period:period.id,cookies:client.cookies});
  const raw=await client.json('/Jce/Diary/GetSubjects',{start:0,limit:100});
  const profile={student:name(student.Name),klass:name(klass.Name),school:name(klass.OrganizationName),city:schoolIdentity(name(klass.OrganizationName),client.host).city};
  if(options.summary){
    const access={periodId:period.id,parallelId:parallel.Id,klassId:klass.Id,studentId:student.Id};
    const subjects=await Promise.all((raw||[]).map((s,index)=>options.summarySubject(s,index,{access,year:year.id,period:period.id})));
    return finish({...base,...profile,updatedAt:new Date().toISOString(),subjects,detailsPending:subjects.some(s=>!s.detailsLoaded)});
  }
  const subjects=await mapLimit(raw||[],6,(s,index)=>loadSubject(client,s,index));
  return finish({...base,...profile,updatedAt:new Date().toISOString(),subjects});
  }finally{if(history&&!options.deferHistory)await history.catch(()=>{})}
}
async function loadSubject(client,s,index=0){
    const valid=s.JournalId&&!/^0{8}-/.test(s.JournalId);
    const [groups,rawScale]=valid?await settled([mapLimit(s.Evaluations||[],3,async e=>{
      const rows=await client.json('/Jce/Diary/GetResultByEvalution',{journalId:s.JournalId,evalId:e.Id,start:0,limit:100});
      return{kind:e.Type===3?'soch':e.Type===2?'sor':'other',name:e.ShortName||e.Name,weight:num(e.Percent)??0,formula:num(e.Formula)??-1,rows:(rows||[]).map((r,i)=>({key:e.Id+':'+r.Id,name:name(r.Name),label:(e.ShortName||e.Name)+' '+(i+1),score:num(r.Score)>=0?num(r.Score):null,max:num(r.MaxScore)>0?num(r.MaxScore):null,disabled:!!r.Disabled,comment:clean(r.Comment)}))};
    }),client.json('/Jce/Diary/GetScaleItems',{journalId:s.JournalId,start:0,limit:100})]):[[],[]];
    const subject={id:s.Id||String(index),name:name(s.Name),score:num(s.Score),mark:num(s.Mark)>1?num(s.Mark):null,comment:clean(s.MarkComment),groups,scale:(rawScale||[]).map(r=>({start:num(r.Start),end:num(r.End),grade:num(r.Result)})).sort((a,b)=>a.start-b.start)};
    subject.hasData=groups.some(g=>g.rows.some(r=>r.score!==null&&!r.disabled));
    const local=calculate(subject);
    subject.calculatorSupported=groups.length>0&&groups.every(g=>g.formula===0)&&(local===null||subject.score===null||Math.abs(local-subject.score)<=0.06);
    return{...subject,detailsLoaded:true};
}
function b64(bytes){let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function from64(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))}
const sessionKeys=new Map();
async function key(secret){if(!secret||secret.length<32)throw new AppError('На сервере не настроен SESSION_SECRET.',503,'CONFIG');if(!sessionKeys.has(secret)){if(sessionKeys.size>=4)sessionKeys.delete(sessionKeys.keys().next().value);sessionKeys.set(secret,crypto.subtle.digest('SHA-256',encoder.encode(secret)).then(bytes=>crypto.subtle.importKey('raw',bytes,{name:'AES-GCM'},false,['encrypt','decrypt'])))}return sessionKeys.get(secret)}
export async function seal(session,secret){const iv=crypto.getRandomValues(new Uint8Array(12)),bytes=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode('enis-session-v1')},await key(secret),encoder.encode(JSON.stringify(session)));return b64(iv)+'.'+b64(new Uint8Array(bytes))}
export async function unseal(value,secret){try{const [iv,data]=value.split('.'),bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:from64(iv),additionalData:encoder.encode('enis-session-v1')},await key(secret),from64(data)),session=JSON.parse(decoder.decode(bytes));if(session.expires<Date.now())return null;schoolHost(session.host);return session}catch{return null}}
function cookie(value,request,maxAge=HOURS){return'enis_session='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+maxAge+(new URL(request.url).protocol==='https:'?'; Secure':'')}
function pendingCookie(value,request,maxAge=900){return cookie(value,request,maxAge).replace('enis_session=','enis_login=')}
function historyCookie(value,request,maxAge=3600){return cookie(value,request,maxAge).replace('enis_session=','enis_years=')}
function contextCookie(value,request,maxAge){return cookie(value,request,maxAge).replace('enis_session=','enis_ctx=')}
const readCookie=(request,cookieName)=>new RegExp('(?:^|;\\s*)'+cookieName+'=([^;]+)').exec(request.headers.get('cookie')||'')?.[1];
export function schoolIdentity(title,host){const cities=['Астана','Алматы','Шымкент','Караганда','Кызылорда','Кокшетау','Атырау','Уральск','Тараз','Семей','Павлодар','Актобе','Актау','Костанай','Петропавловск','Талдыкорган','Усть-Каменогорск','Туркестан'];const city=cities.find(c=>title.toLocaleLowerCase().includes(c.toLocaleLowerCase()))||'';return{host,name:clean(title.replace(/^Система управления школой\s*\(|\)$/g,'')),city}}
export async function startLogin(host,transport={}){
  const client=new SchoolClient(host,{},transport),html=await(await client.request('/root',undefined,'GET')).text();
  const full=/"FullName":"([^"]+)"/.exec(html)?.[1]||/\<title\>([^<]+)\<\/title\>/i.exec(html)?.[1]||'НИШ';
  let challenge=null;
  if(/var IpFromKazakhstan\s*=\s*'False'/i.test(html)){
    const result=await(await client.request('/root/Account/RefreshRestoreCaptcha',undefined,'GET')).json();
    const c=result.data;
    if(c?.captchaData)challenge={type:Number(c.captchaType),data:c.captchaData};
  }
  return{client,school:schoolIdentity(full,client.host),challenge};
}
export const CONTENT_SECURITY_POLICY="default-src 'self'; script-src 'self' 'unsafe-inline' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://www.google.com/recaptcha/; frame-src https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const security={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':CONTENT_SECURITY_POLICY};
const response=(data,status=200,extra={})=>new Response(JSON.stringify(data),{status,headers:{...security,'Content-Type':'application/json; charset=utf-8',...extra}});
async function fingerprint(value){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',typeof value==='string'?encoder.encode(value):value)),b=>b.toString(16).padStart(2,'0')).join('')}
let pageSource,pageTask;
export async function preparePage(page){
  if(pageSource===page&&pageTask)return pageTask;
  pageSource=page;
  pageTask=(async()=>{
    const assets=new Map(),replacements=new Map();
    const fonts=[...page.matchAll(/url\((['"]?)(data:font\/woff2;base64,([A-Za-z0-9+/=]+))\1\)/g)];
    await Promise.all(fonts.map(async match=>{
      const bytes=Uint8Array.from(atob(match[3]),c=>c.charCodeAt(0)),hash=await fingerprint(bytes),path='/assets/font-'+hash+'.woff2';
      assets.set(path,{bytes,etag:'"'+hash+'"'});replacements.set(match[0],'url('+path+')');
    }));
    let html=page.replace(/url\((['"]?)data:font\/woff2;base64,[A-Za-z0-9+/=]+\1\)/g,value=>replacements.get(value)||value);
    // Preload only the subsets every page needs (Cyrillic UI text and Latin digits), so they are
    // fetched in parallel with HTML parsing instead of after the first layout.
    const critical=[...html.matchAll(/@font-face\s*\{[^}]*?url\((\/assets\/font-[a-f0-9]+\.woff2)\)[^}]*?unicode-range:([^;}]+)/g)].filter(m=>/U\+0400-045F|U\+0000-00FF/.test(m[2])).map(m=>'<link rel="preload" href="'+m[1]+'" as="font" type="font/woff2" crossorigin>');
    if(critical.length)html=html.replace('<style>',critical.join('')+'<style>');
    return{html,assets,etag:'"'+await fingerprint(html)+'"'};
  })();
  return pageTask;
}
function staticResponse(request,body,type,etag,cacheControl){
  const headers={...security,'Content-Type':type,'Cache-Control':cacheControl,ETag:etag};
  if(!['GET','HEAD'].includes(request.method))return new Response(null,{status:405,headers:{...headers,Allow:'GET, HEAD'}});
  const tags=(request.headers.get('if-none-match')||'').split(',').map(tag=>tag.trim().replace(/^W\//,''));
  if(tags.includes(etag)||tags.includes('*'))return new Response(null,{status:304,headers});
  return new Response(request.method==='HEAD'?null:body,{headers});
}
async function sessionIdentity(session,env){return fingerprint(JSON.stringify([env.SESSION_SECRET,env.SUSH_RELAY_URL||'',env.SUSH_RELAY_TOKEN||'',session.host,session.id||Object.entries(session.cookies).sort(([a],[b])=>a.localeCompare(b))]))}
const selectionKey=(identity,selection)=>identity+'|'+JSON.stringify([selection.year||'',selection.period||'',!!selection.summary]);
async function summarySubject(raw,index,access,identity,session,env,refresh){
  const s={Id:raw.Id||String(index),Name:raw.Name,Score:raw.Score,Mark:raw.Mark,MarkComment:raw.MarkComment,JournalId:raw.JournalId,Evaluations:(raw.Evaluations||[]).map(e=>({Id:e.Id,Type:e.Type,ShortName:e.ShortName,Name:e.Name,Percent:e.Percent,Formula:e.Formula}))};
  const valid=s.JournalId&&!/^0{8}-/.test(s.JournalId),score=num(s.Score),mark=num(s.Mark)>1?num(s.Mark):null;
  const detailsToken=valid?await seal({kind:'subject',identity,host:session.host,...access,subject:s,refresh:!!refresh,expires:Math.min(session.expires,Date.now()+5*60*1000)},env.SESSION_SECRET):null;
  return{id:s.Id,name:name(s.Name),score,mark,comment:clean(s.MarkComment),groups:[],scale:[],hasData:score!==null&&(score>0||mark!==null),calculatorSupported:false,detailsLoaded:!valid,detailsToken};
}
async function subjectResult(session,input,env){
  const identity=await sessionIdentity(session,env),snapshot=typeof input.token==='string'?await unseal(input.token,env.SESSION_SECRET):null;
  if(!snapshot||snapshot.kind!=='subject'||snapshot.identity!==identity||snapshot.host!==session.host)throw new AppError('Обновите дневник, чтобы загрузить баллы.',410,'DETAILS_TOKEN');
  const cacheKey=identity+'|'+JSON.stringify([snapshot.year,snapshot.period,snapshot.subject]),pendingKey=cacheKey+(snapshot.refresh?'|refresh':'');
  const cached=!snapshot.refresh&&subjectCache.get(cacheKey);if(cached)return{subject:cached,cookies:session.cookies,cache:'hit'};
  const queue=sessionQueue(identity);
  if(subjectRequests.has(pendingKey)){if(input.foreground)queue.promote(pendingKey);return{...await subjectRequests.get(pendingKey),cache:'coalesced'}}
  if(subjectRequests.size>=256)throw new AppError('Сервер занят. Попробуйте через несколько секунд.',503,'BUSY');
  const task=queue.run(async()=>{
    const ready=!snapshot.refresh&&subjectCache.get(cacheKey);if(ready)return{subject:ready,cookies:session.cookies,cache:'hit'};
    const state=diaryStates.get(identity),client=new SchoolClient(session.host,state?.cookies||session.cookies,{...env,readLimit:studentLimit(identity),requestSignal:AbortSignal.timeout(18000)});
    if(state?.year!==snapshot.year||state?.period!==snapshot.period){
      const entry=await client.json('/JceDiary/GetJceDiary',snapshot.access);if(!entry?.Url)throw new AppError('СУШ не открыл дневник.');
      await(await client.request(entry.Url,undefined,'GET')).text();diaryStates.set(identity,{year:snapshot.year,period:snapshot.period,cookies:client.cookies},30000);
    }
    const subject=await loadSubject(dashboardClient(client),snapshot.subject);
    subjectCache.set(cacheKey,subject,60000);return{subject,cookies:client.cookies,cache:'miss'};
  },input.foreground?0:1,pendingKey);
  subjectRequests.set(pendingKey,task);
  try{return await task}finally{subjectRequests.delete(pendingKey);if(queue.idle&&sessionQueues.get(identity)===queue)sessionQueues.delete(identity)}
}
// Per-student enrollment IDs and reference lists, kept in memory and in a sealed HttpOnly cookie
// so a cold server instance can open the diary with 3 school requests instead of 8.
const CONTEXT_TTL=6*60*60*1000,CONTEXT_COOKIE_LIMIT=3600;
function packContext({parallel,klass,student}){return{p:parallel.Id,k:klass.Id,kn:klass.Name,o:klass.OrganizationName,s:student.Id,sn:student.Name}}
function unpackContext(c){return{parallel:{Id:c.p},klass:{Id:c.k,Name:c.kn,OrganizationName:c.o},student:{Id:c.s,Name:c.sn}}}
async function loadContextState(request,session,identity,env,refresh){
  if(refresh)return{contexts:{},refs:null,at:Date.now()};
  const memory=contextStates.get(identity);if(memory)return structuredClone(memory);
  const value=readCookie(request,'enis_ctx'),stored=value?await unseal(value,env.SESSION_SECRET):null;
  if(stored?.kind==='ctx'&&stored.identity===identity&&stored.host===session.host&&Date.now()-stored.at<CONTEXT_TTL)return{contexts:stored.contexts||{},refs:stored.refs||null,at:stored.at};
  return{contexts:{},refs:null,at:Date.now()};
}
function contextMap(state){const map=new Map(Object.entries(state.contexts).map(([id,c])=>[id,unpackContext(c)]));const set=map.set.bind(map);map.set=(id,c)=>{state.contexts[id]=packContext(c);state.changed=true;return set(id,c)};const remove=map.delete.bind(map);map.delete=id=>{delete state.contexts[id];state.changed=true;return remove(id)};return map}
function referenceSeed(state,knownYearIds){
  const refs=state.refs;if(!refs||!knownYearIds?.length||!knownYearIds.every(id=>refs.years.some(y=>y.Id===id)))return;
  const seed={['/Ref/GetSchoolYears'+JSON.stringify({fullData:true})]:refs.years};
  for(const[year,periods]of Object.entries(refs.periods))seed['/Ref/GetPeriods'+JSON.stringify({schoolYearId:year})]=periods;
  return seed;
}
function rememberReferences(state,years,year,periods){
  // Periods are school reference data; the year list is only stored once this student's history is verified.
  const next={years:years?years.map(y=>({Id:y.id,Name:y.name,Data:{IsActual:y.actual}})):state.refs?.years||[],periods:{...(state.refs?.periods||{})}};
  if(year&&periods)next.periods[year]=periods.map(p=>({Id:p.id,Name:p.name}));
  if(years)for(const id of Object.keys(next.periods))if(!next.years.some(y=>y.Id===id))delete next.periods[id];
  if(JSON.stringify(next)!==JSON.stringify(state.refs)){state.refs=next;state.changed=true}
}
async function saveContextState(state,identity,session,env,keep){
  if(!state.changed)return null;delete state.changed;
  const ttl=Math.min(CONTEXT_TTL-(Date.now()-state.at),session.expires-Date.now());if(ttl<=0)return null;
  contextStates.set(identity,state,Math.min(ttl,30*60*1000));
  const seal_=value=>seal({kind:'ctx',identity,host:session.host,...value,at:state.at,expires:Date.now()+ttl},env.SESSION_SECRET);
  let token=await seal_({contexts:state.contexts,refs:state.refs});
  if(token.length>CONTEXT_COOKIE_LIMIT&&keep){
    // Keep only the quarters of the year on screen when the full state would not fit a cookie.
    const contexts=Object.fromEntries(Object.entries(state.contexts).filter(([id])=>keep.periods.includes(id)));
    token=await seal_({contexts,refs:state.refs&&{years:state.refs.years,periods:{[keep.year]:state.refs.periods[keep.year]}}});
  }
  return token.length>CONTEXT_COOKIE_LIMIT?null:{token,maxAge:Math.floor(ttl/1000)};
}
function withHistory(result,identity){const proof=yearHistory.get(identity);return proof?{...result,yearIds:proof.years.map(y=>y.id),yearsCheckedAt:proof.checkedAt,dashboard:{...result.dashboard,years:proof.years,yearsLoading:false}}:result}
async function dashboardResult(session,input,env,context,request){
  const identity=await sessionIdentity(session,env),cacheKey=selectionKey(identity,input),pendingKey=cacheKey+(input.refresh?'|refresh':'');
  const cached=!input.refresh&&dashboards.get(cacheKey);
  // A cache hit must not replace a newer browser cookie with older school cookies.
  if(cached)return{result:withHistory({...cached,cookies:session.cookies},identity),cache:'hit'};
  if(dashboardRequests.has(pendingKey))return{...await dashboardRequests.get(pendingKey),cache:'coalesced'};
  if(dashboardRequests.size>=128)throw new AppError('Сервер занят. Попробуйте через несколько секунд.',503,'BUSY');
  const queue=sessionQueue(identity);
  // СУШ keeps the selected diary in its session. Different quarters must not overlap.
  const task=queue.run(async()=>{
    const ready=!input.refresh&&dashboards.get(cacheKey);
    if(ready)return{result:withHistory({...ready,cookies:session.cookies},identity),cache:'hit'};
    const proof=yearHistory.get(identity),verified=Array.isArray(session.yearIds)&&session.yearsCheckedAt>0&&Date.now()-session.yearsCheckedAt<60*60*1000;
    const client=new SchoolClient(session.host,session.cookies,{...env,readLimit:studentLimit(identity),requestSignal:AbortSignal.timeout(30000)});
    const knownYearIds=proof?proof.years.map(y=>y.id):verified?session.yearIds:undefined,state=await loadContextState(request,session,identity,env,input.refresh);
    const options={summary:!!input.summary,contexts:contextMap(state),seed:referenceSeed(state,knownYearIds),onDiaryOpened:state=>diaryStates.set(identity,state,30000),summarySubject:(raw,index,access)=>summarySubject(raw,index,access,identity,session,env,input.refresh)};
    if(!input.summary&&context?.waitUntil&&!proof&&!verified){
      options.deferHistory=check=>{
        const task=check().then(years=>{if(yearRequests.get(identity)===task)yearHistory.set(identity,{years,checkedAt:Date.now()},Math.min(60*60*1000,session.expires-Date.now()));if(state.changed)return saveContextState(state,identity,session,env)}).catch(()=>{});
        yearRequests.set(identity,task);context.waitUntil(task.finally(()=>{if(yearRequests.get(identity)===task)yearRequests.delete(identity)}));
      };
      // Reuse background verification across subsequent quarter requests.
      if(yearRequests.has(identity))options.deferHistory=()=>{};
    }
    const dashboard=await loadDashboard(client,{year:input.year,period:input.period},knownYearIds,options);
    rememberReferences(state,dashboard.yearsLoading?null:dashboard.years,dashboard.year,dashboard.periods);
    const saved=await saveContextState(state,identity,session,env,{year:dashboard.year,periods:dashboard.periods.map(p=>p.id)});
    const result={dashboard,cookies:client.cookies,yearIds:dashboard.years.map(y=>y.id),yearsCheckedAt:dashboard.yearsLoading?0:proof?.checkedAt||(verified?session.yearsCheckedAt:Date.now())};
    const ttl=Math.min(15000,session.expires-Date.now());
    if(ttl>0){dashboards.set(cacheKey,result,ttl);dashboards.set(selectionKey(identity,{year:dashboard.year,period:dashboard.period,summary:input.summary}),result,ttl)}
    return{result,cache:'miss',saved};
  });
  dashboardRequests.set(pendingKey,task);
  try{return await task}finally{dashboardRequests.delete(pendingKey);if(queue.idle&&sessionQueues.get(identity)===queue)sessionQueues.delete(identity)}
}
async function forgetDashboard(session,env){const identity=await sessionIdentity(session,env),prefix=identity+'|';for(const cache of[dashboards,subjectCache])for(const key of cache.entries.keys())if(key.startsWith(prefix))cache.delete(key);yearHistory.delete(identity);yearRequests.delete(identity);studentLimits.delete(identity);diaryStates.delete(identity);contextStates.delete(identity)}
// ---- Student-stable features: grade reactions and duels -------------------------------------
// A login session id changes every sign-in; these features need the same key for the same student.
async function studentKey(session,dashboard,env){return fingerprint(JSON.stringify([env.SESSION_SECRET,'student',session.host,dashboard.student||'',dashboard.klass||'']))}
const shortId=value=>{let h=2166136261;for(const c of String(value)){h^=c.codePointAt(0);h=Math.imul(h,16777619)}return(h>>>0).toString(36)};
function seenCookie(value,request,maxAge=90*24*3600){return cookie(value,request,maxAge).replace('enis_session=','enis_seen=')}
// Compares this quarter with the student's previous visit. Only an encrypted HttpOnly cookie keeps
// the previous percentages; nothing is stored on the server or readable by page scripts.
export async function gradeChanges(request,session,dashboard,env){
  const key=await studentKey(session,dashboard,env),raw=readCookie(request,'enis_seen'),stored=raw?await unseal(raw,env.SESSION_SECRET):null;
  const state=stored?.kind==='seen'&&stored.key===key&&stored.periods&&typeof stored.periods==='object'?stored:{kind:'seen',key,periods:{}};
  const now={};for(const s of dashboard.subjects)if(s.hasData&&Number.isFinite(s.score))now[shortId(s.id)]=Math.round(s.score*100);
  const before=state.periods[dashboard.period],improved=[];
  if(before)for(const s of dashboard.subjects){const id=shortId(s.id);if(!(id in now))continue;const old=before[id];if(old===undefined||now[id]>old)improved.push({id:s.id,from:old===undefined?null:old/100})}
  const periods={};for(const p of dashboard.periods)if(state.periods[p.id])periods[p.id]=state.periods[p.id];periods[dashboard.period]=now;
  return{improved,token:await seal({kind:'seen',key,periods,expires:Date.now()+90*24*3600e3},env.SESSION_SECRET)};
}

const students=new MemoryCache(2000,512*1024);
async function knownStudent(session,env,request){const identity=await sessionIdentity(session,env),cached=students.get(identity);if(cached)return cached;const raw=readCookie(request,'enis_who'),stored=raw?await unseal(raw,env.SESSION_SECRET):null;if(stored?.kind!=='who'||stored.identity!==identity)return null;students.set(identity,stored.key,Math.max(1,session.expires-Date.now()));return stored.key}
async function rememberStudent(session,env,key){students.set(await sessionIdentity(session,env),key,Math.max(1,session.expires-Date.now()))}
export async function studentCookie(session,env,request){const identity=await sessionIdentity(session,env),key=students.get(identity);if(!key)return null;return cookie(await seal({kind:'who',identity,key,expires:session.expires},env.SESSION_SECRET),request,Math.max(0,Math.floor((session.expires-Date.now())/1000))).replace('enis_session=','enis_who=')}
// Subjects of two students rarely have identical names ("Математика 10" vs "Математика 7",
// "Ағылшын тілі" vs "Английский язык"). Names are canonicalised, then paired one-to-one by
// trigram similarity; subjects without a convincing pair are left out of the duel.
const SUBJECT_ALIASES=[[/ағылшын|english|англ/,'английский язык'],[/қазақ тіл|казах.*язык|kazakh/,'казахский язык'],[/қазақ әдебиет|казах.*литер/,'казахская литература'],[/орыс тіл|русск.*язык|russian/,'русский язык'],[/орыс әдебиет|русск.*литер/,'русская литература'],[/алгебр/,'алгебра'],[/геометр/,'геометрия'],[/математ|math/,'математика'],[/физик|physics/,'физика'],[/хими|chemistry/,'химия'],[/биолог|biology/,'биология'],[/географ|geography/,'география'],[/информат|икт|computer|ict|программ/,'информатика'],[/истори.*казах|қазақстан тарих|history of kazakhstan/,'история казахстана'],[/всемирн.*истор|дүниежүзі тарих|world history/,'всемирная история'],[/физическ.*культ|физкульт|дене шынықтыру|physical/,'физическая культура'],[/глобальн|global/,'глобальные перспективы'],[/граждан|право|құқық/,'основы права'],[/экономик|economics/,'экономика'],[/самопозн|өзін-өзі тану/,'самопознание'],[/музык|music/,'музыка'],[/художеств|изобраз|art\b|сурет/,'искусство']];
export function canonicalSubject(value){
  let text=String(value).toLocaleLowerCase('ru-RU').replace(/ё/g,'е').replace(/\([^)]*\)/g,' ');
  for(const[pattern,name]of SUBJECT_ALIASES)if(pattern.test(text))return name;
  return text.replace(/\b(?:[0-9]+|[ivx]+)\b|[0-9]+/g,' ').replace(/класс\w*|кл\.|уровен\w*|углубл\w*|базов\w*|стандарт\w*|профильн\w*|grade|level|сынып/g,' ').replace(/[^a-zа-яәғқңөұүһі]+/g,' ').trim().replace(/\s+/g,' ');
}
function trigrams(text){const padded='  '+text+' ',set=new Set();for(let i=0;i<padded.length-2;i++)set.add(padded.slice(i,i+3));return set}
function similarity(a,b){if(a===b)return 1;if(!a||!b)return 0;const x=trigrams(a),y=trigrams(b);let common=0;for(const t of x)if(y.has(t))common++;return 2*common/(x.size+y.size)}
export function pairSubjects(left,right){
  const candidates=[];left.forEach((a,i)=>{const ca=canonicalSubject(a.n);right.forEach((b,j)=>{const score=similarity(ca,canonicalSubject(b.n));if(score>=.6)candidates.push({i,j,score})})});
  candidates.sort((x,y)=>y.score-x.score);const usedL=new Set(),usedR=new Set(),pairs=[];
  for(const c of candidates){if(usedL.has(c.i)||usedR.has(c.j))continue;usedL.add(c.i);usedR.add(c.j);pairs.push({key:left[c.i].k,a:left[c.i],b:right[c.j]})}
  return pairs.sort((x,y)=>left.indexOf(x.a)-left.indexOf(y.a));
}
const DUEL_TTL=24*3600e3,DUEL_SCHEMA=['CREATE TABLE IF NOT EXISTS duels (id TEXT PRIMARY KEY, a_key TEXT NOT NULL, a_name TEXT NOT NULL, a_subjects TEXT NOT NULL, b_key TEXT, b_name TEXT, b_subjects TEXT, year_name TEXT NOT NULL, period_number INTEGER NOT NULL, period_label TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)','CREATE TABLE IF NOT EXISTS duel_asks (duel_id TEXT NOT NULL, side TEXT NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (duel_id, side, subject))','CREATE INDEX IF NOT EXISTS duels_expiry ON duels (expires_at)'];
const duelSchemas=new WeakMap();
function duelDb(env){
  const db=env.DUELS;if(!db?.prepare)throw new AppError('Дуэли пока недоступны.',503,'DUEL_OFF');
  if(!duelSchemas.has(db))duelSchemas.set(db,db.batch(DUEL_SCHEMA.map(sql=>db.prepare(sql))).catch(e=>{duelSchemas.delete(db);throw e}));
  return duelSchemas.get(db).then(()=>db);
}
const subjectKey=value=>String(value).toLocaleLowerCase('ru-RU').replace(/ё/g,'е').replace(/[^a-zа-я0-9әғқңөұүһі]+/g,'');
const firstName=full=>{const parts=String(full||'').trim().split(/\s+/);return(parts[1]||parts[0]||'Ученик').slice(0,40)};
function duelSubjects(dashboard){const seen=new Set();return dashboard.subjects.filter(s=>s.hasData&&Number.isFinite(s.score)).map(s=>({k:subjectKey(s.name),n:s.name.slice(0,80),v:Math.round(s.score*100)/100})).filter(s=>s.k&&!seen.has(s.k)&&seen.add(s.k)).slice(0,40)}
function duelPeriod(dashboard){const period=dashboard.periods.find(p=>p.id===dashboard.period),year=dashboard.years.find(y=>y.id===dashboard.year);return{number:Number(period?.number)||0,label:period?.number?period.number+' четверть':period?.name||'Четверть',year:year?.name||''}}
function duelView(row,side,asks){
  const other=side==='a'?'b':'a',pairs=row.b_subjects?pairSubjects(JSON.parse(row.a_subjects),JSON.parse(row.b_subjects)):[];
  const asked=new Map(asks.filter(a=>a.side===side).map(a=>[a.subject,a.status])),incoming=new Set(asks.filter(a=>a.side===other&&a.status==='pending').map(a=>a.subject));
  const subjects=[];let me=0,rival=0,draw=0;
  for(const p of pairs){const mine=p[side],theirs=p[other],diff=mine.v-theirs.v,result=Math.abs(diff)<.5?'draw':diff>0?'win':'lose';if(result==='win')me++;else if(result==='lose')rival++;else draw++;const status=asked.get(p.key)||null;subjects.push({key:p.key,name:mine.n,rivalName:theirs.n===mine.n?undefined:theirs.n,result,mine:mine.v,theirs:status==='allowed'?theirs.v:null,ask:status,incoming:incoming.has(p.key)})}
  return{id:row.id,side,status:row.b_key?'active':'waiting',me:side==='a'?row.a_name:row.b_name,rival:side==='a'?row.b_name:row.a_name,period:row.period_label,year:row.year_name,score:{me,rival,draw},subjects,expiresAt:row.expires_at};
}
// ---- Live duel updates -------------------------------------------------------------------------
// Each duel has a Durable Object "room" holding the participants' WebSockets. A change (join, ask,
// answer, close) pushes one short word to the other side, which then fetches /api/duel/state as
// before; no grades ever travel over the socket. Sockets hibernate while quiet, so an idle open duel
// costs nothing. Without the DUEL_ROOMS binding the client keeps polling.
const DUEL_ID=/^[A-Za-z0-9_-]{16,32}$/;
function duelRoom(env,id){return env.DUEL_ROOMS.get(env.DUEL_ROOMS.idFromName(id))}
function duelPing(env,context,id,from,word='changed'){
  if(!env.DUEL_ROOMS?.idFromName)return;
  const task=duelRoom(env,id).fetch('https://room/notify?word='+word+(from?'&skip='+from:''),{method:'POST'}).catch(()=>{});
  try{context?.waitUntil?.(task)}catch{}
}
async function duelLive(request,url,env){
  if(!env.DUEL_ROOMS?.idFromName)return response({message:'Живые дуэли недоступны.',code:'LIVE_OFF'},404);
  if(request.method!=='GET'||request.headers.get('upgrade')?.toLowerCase()!=='websocket')return response({message:'Нужен WebSocket.'},426);
  if(request.headers.get('origin')!==url.origin)return response({message:'Запрос отклонён.'},403);
  const value=readCookie(request,'enis_session'),session=value?await unseal(value,env.SESSION_SECRET):null;
  if(!session||session.kind||!session.cookies||typeof session.cookies!=='object')return response({message:'Войдите в дневник.',code:'SESSION'},401);
  const id=url.searchParams.get('id')||'';if(!DUEL_ID.test(id))return response({message:'Дуэль не найдена.'},404);
  const key=await knownStudent(session,env,request);if(!key)return response({message:'Сначала открой дуэль.',code:'DUEL_UNKNOWN'},409);
  const db=await duelDb(env),row=await db.prepare('SELECT a_key, b_key FROM duels WHERE id = ? AND expires_at >= ?').bind(id,Date.now()).first();
  const side=row?.a_key===key?'a':row?.b_key===key?'b':null;
  if(!side)return response({message:'Это чужая дуэль.',code:'DUEL_FORBIDDEN'},403);
  return duelRoom(env,id).fetch(new Request('https://room/connect?side='+side,request));
}
export class DuelRoom{
  constructor(ctx){this.ctx=ctx;try{ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping','pong'))}catch{}}
  async fetch(request){
    const url=new URL(request.url);
    if(url.pathname==='/connect'){
      const side=url.searchParams.get('side');if(side!=='a'&&side!=='b')return new Response('bad side',{status:400});
      // A participant may have a few tabs; drop the oldest beyond four per side.
      const mine=this.ctx.getWebSockets(side);for(const old of mine.slice(0,Math.max(0,mine.length-3)))try{old.close(1000,'replaced')}catch{}
      const [client,server]=Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server,[side]);
      return new Response(null,{status:101,webSocket:client});
    }
    if(url.pathname==='/notify'&&request.method==='POST'){
      const word=url.searchParams.get('word')==='closed'?'closed':'changed',skip=url.searchParams.get('skip');
      const targets=skip==='a'?this.ctx.getWebSockets('b'):skip==='b'?this.ctx.getWebSockets('a'):this.ctx.getWebSockets();
      for(const ws of targets){try{ws.send(word);if(word==='closed')ws.close(1000,'closed')}catch{}}
      return new Response(null,{status:204});
    }
    return new Response('not found',{status:404});
  }
  webSocketMessage(){}
  webSocketClose(ws,code){try{ws.close(code===1005||code===1006?1000:code,'bye')}catch{}}
  webSocketError(ws){try{ws.close(1011,'error')}catch{}}
}
async function duelRoute(path,input,session,env,context,request){
  const db=await duelDb(env),now=Date.now(),id=typeof input.id==='string'&&/^[A-Za-z0-9_-]{16,32}$/.test(input.id)?input.id:null;
  const own=async(selection)=>{const {result}=await dashboardResult(session,{year:selection.year,period:selection.period,summary:true},env,context,request);return result.dashboard};
  const selection=()=>{if((input.year&&typeof input.year!=='string')||(input.period&&typeof input.period!=='string'))throw new AppError('Некорректный период.',400);return{year:input.year,period:input.period}};
  if(path==='create'){
    const dashboard=await own(selection()),key=await studentKey(session,dashboard,env);await rememberStudent(session,env,key);const subjects=duelSubjects(dashboard),period=duelPeriod(dashboard);
    if(subjects.length<2)throw new AppError('В этой четверти пока мало оценок для дуэли.',409,'DUEL_EMPTY');
    await db.prepare('DELETE FROM duel_asks WHERE duel_id IN (SELECT id FROM duels WHERE expires_at < ?)').bind(now).run();await db.prepare('DELETE FROM duels WHERE expires_at < ?').bind(now).run();
    const open=await db.prepare('SELECT COUNT(*) AS n FROM duels WHERE a_key = ? AND expires_at >= ?').bind(key,now).first();
    if(open?.n>=5)throw new AppError('У тебя уже 5 открытых дуэлей. Закрой одну из них.',429,'DUEL_LIMIT');
    const newId=b64(crypto.getRandomValues(new Uint8Array(15)));
    await db.prepare('INSERT INTO duels (id, a_key, a_name, a_subjects, year_name, period_number, period_label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(newId,key,firstName(dashboard.student),JSON.stringify(subjects),period.year,period.number,period.label,now,now+DUEL_TTL).run();
    return{id:newId};
  }
  if(!id)throw new AppError('Дуэль не найдена.',404,'DUEL_GONE');
  const row=await db.prepare('SELECT * FROM duels WHERE id = ? AND expires_at >= ?').bind(id,now).first();
  if(!row)throw new AppError('Дуэль закончилась или её закрыли.',404,'DUEL_GONE');
  // Participants are recognised by their diary, so the link alone never reveals anything. The
  // student key is remembered per login so that polling never reopens the school diary.
  let dashboard=path==='join'?await own(selection()):null,key=dashboard?await studentKey(session,dashboard,env):await knownStudent(session,env,request);
  if(!key){dashboard=await own({});key=await studentKey(session,dashboard,env)}
  await rememberStudent(session,env,key);
  const side=row.a_key===key?'a':row.b_key===key?'b':null;
  if(path==='join'){
    if(side)return{ok:true};
    if(row.b_key)throw new AppError('В этой дуэли уже есть соперник.',409,'DUEL_TAKEN');
    const period=duelPeriod(dashboard);
    if(period.number!==row.period_number||period.year!==row.year_name)throw new AppError('Открой '+row.period_label+(row.year_name?' '+row.year_name:'')+', чтобы принять дуэль.',409,'DUEL_PERIOD');
    const subjects=duelSubjects(dashboard);if(subjects.length<2)throw new AppError('В этой четверти пока мало оценок для дуэли.',409,'DUEL_EMPTY');
    const joined=await db.prepare('UPDATE duels SET b_key = ?, b_name = ?, b_subjects = ? WHERE id = ? AND b_key IS NULL').bind(key,firstName(dashboard.student),JSON.stringify(subjects),id).run();
    if(!joined.meta?.changes)throw new AppError('В этой дуэли уже есть соперник.',409,'DUEL_TAKEN');
    duelPing(env,context,id,'b');
    return{ok:true};
  }
  if(!side){
    if(path==='state'&&!row.b_key)return{invite:{from:row.a_name,period:row.period_label,year:row.year_name,number:row.period_number}};
    throw new AppError('Это чужая дуэль.',403,'DUEL_FORBIDDEN');
  }
  const subject=typeof input.subject==='string'?subjectKey(input.subject):'';
  if(path==='ask'){
    if(!row.b_key)throw new AppError('Соперник ещё не принял дуэль.',409,'DUEL_WAITING');
    if(!subject||!pairSubjects(JSON.parse(row.a_subjects),JSON.parse(row.b_subjects)).some(p=>p.key===subject))throw new AppError('Такого предмета нет у обоих.',400);
    await db.prepare("INSERT INTO duel_asks (duel_id, side, subject, status, at) VALUES (?, ?, ?, 'pending', ?) ON CONFLICT (duel_id, side, subject) DO NOTHING").bind(id,side,subject,now).run();duelPing(env,context,id,side);
  }else if(path==='answer'){
    if(typeof input.allow!=='boolean'||!subject)throw new AppError('Некорректный ответ.',400);
    await db.prepare("UPDATE duel_asks SET status = ?, at = ? WHERE duel_id = ? AND side = ? AND subject = ? AND status = 'pending'").bind(input.allow?'allowed':'denied',now,id,side==='a'?'b':'a',subject).run();duelPing(env,context,id,side);
  }else if(path==='close'){
    await db.batch([db.prepare('DELETE FROM duel_asks WHERE duel_id = ?').bind(id),db.prepare('DELETE FROM duels WHERE id = ?').bind(id)]);
    duelPing(env,context,id,null,'closed');
    return{closed:true};
  }else if(path!=='state')throw new AppError('Не найдено.',404);
  const asks=(await db.prepare('SELECT side, subject, status FROM duel_asks WHERE duel_id = ?').bind(id).all()).results||[];
  return{duel:duelView(row,side,asks)};
}
// Extra static files (PWA manifest, service worker, icons) registered by the entry point.
const staticFiles=new Map();
export function addStaticFile(path,body,type,cacheControl){staticFiles.set(path,{body,type,cacheControl,etag:null})}
const attempts=new Map();
export function handle(request,env,page,context={}){
  const task=handleRequest(request,env,page,context);
  // A browser disconnect must not abandon the school's session lock mid-request.
  // Keep the bounded read and its cleanup alive even when the tab changes quarters.
  if(context.waitUntil&&/^\/api\/(?:dashboard|subject|years)$/.test(new URL(request.url).pathname))context.waitUntil(task.then(()=>{},()=>{}));
  return task;
}
async function handleRequest(request,env,page,context){
  const url=new URL(request.url),started=performance.now();
  if(staticFiles.has(url.pathname)){const file=staticFiles.get(url.pathname);file.etag??='"'+(await fingerprint(file.body)).slice(0,32)+'"';return staticResponse(request,file.body,file.type,file.etag,file.cacheControl)}
  if(url.pathname==='/'||url.pathname.startsWith('/assets/font-')){
    const rendered=await preparePage(page);
    // Revalidate the small HTML on every visit (304 when unchanged) so a deploy reaches students at once;
    // fonts are content-addressed and cached forever.
    if(url.pathname==='/')return staticResponse(request,rendered.html,'text/html; charset=utf-8',rendered.etag,'public, no-cache');
    const font=rendered.assets.get(url.pathname);
    return font?staticResponse(request,font.bytes,'font/woff2',font.etag,'public, max-age=31536000, immutable'):response({message:'Не найдено.'},404);
  }
  if(!url.pathname.startsWith('/api/'))return response({message:'Не найдено.'},404);
  try{
    if(url.pathname==='/api/duel/live')return await duelLive(request,url,env);
    if(request.method!=='POST')return response({message:'Метод не поддерживается.'},405);
    if(request.headers.get('origin')!==url.origin||!request.headers.get('content-type')?.startsWith('application/json'))return response({message:'Запрос отклонён.'},403);
    const text=await request.text();if(text.length>8192)return response({message:'Слишком большой запрос.'},413);
    let input;try{input=JSON.parse(text)}catch{return response({message:'Некорректный запрос.'},400)}
    if(!input||Array.isArray(input)||typeof input!=='object')return response({message:'Некорректный запрос.'},400);
    if(url.pathname==='/api/logout'){
      const value=/(?:^|;\s*)enis_session=([^;]+)/.exec(request.headers.get('cookie')||'')?.[1],session=value?await unseal(value,env.SESSION_SECRET):null;
      if(session&&!session.kind&&session.cookies)await forgetDashboard(session,env);
      const result=response({ok:true},200,{'Set-Cookie':cookie('',request,0)});result.headers.append('Set-Cookie',historyCookie('',request,0));result.headers.append('Set-Cookie',contextCookie('',request,0));result.headers.append('Set-Cookie',seenCookie('',request,0));result.headers.append('Set-Cookie',cookie('',request,0).replace('enis_session=','enis_who='));return result;
    }
    if(url.pathname==='/api/login/start'){
      await key(env.SESSION_SECRET);
      const info=await startLogin(input.school,env);
      const token=await seal({host:info.client.host,cookies:info.client.cookies,expires:Date.now()+900000},env.SESSION_SECRET);
      return response({school:info.school,challenge:info.challenge},200,{'Set-Cookie':pendingCookie(token,request)});
    }
    if(url.pathname==='/api/login'){
      await key(env.SESSION_SECRET);
      const ip=request.headers.get('cf-connecting-ip')||request.headers.get('x-forwarded-for')?.split(',')[0]||'local';
      const now=Date.now(),bucket=attempts.get(ip);
      if(bucket&&now-bucket.start<60000&&bucket.count>=8)throw new AppError('Слишком много попыток. Подождите минуту.',429,'RATE_LIMIT');
      attempts.set(ip,bucket&&now-bucket.start<60000?{...bucket,count:bucket.count+1}:{start:now,count:1});
      if(attempts.size>1000)for(const[k,v]of attempts)if(now-v.start>60000)attempts.delete(k);
      if(!/^\d{12}$/.test(input.iin||'')||typeof input.password!=='string'||!input.password||input.password.length>256)throw new AppError('Введите ИИН из 12 цифр и пароль.',400,'VALIDATION');
      const pending=/(?:^|;\s*)enis_login=([^;]+)/.exec(request.headers.get('cookie')||'')?.[1];
      const state=pending?await unseal(pending,env.SESSION_SECRET):null;
      const client=new SchoolClient(input.school,state?.host===schoolHost(input.school)?state.cookies:{},env);
      if(!state||state.host!==client.host)await(await client.request('/root',undefined,'GET')).text();
      const parameters={login:input.iin,password:input.password};
      for(const field of ['captchaInput','twoFactorAuthCode','application2FACode'])if(typeof input[field]==='string'&&input[field].length<=4096)parameters[field]=input[field];
      let result;try{result=await(await client.request('/root/Account/LogOn',parameters)).json()}catch(e){if(e instanceof AppError)throw e;throw new AppError('Не удалось войти в СУШ.')}
      input.password='';input.iin='';
      if(!result.success){
        const d=result.data,message=clean(result.message)||'Проверьте ИИН и пароль.';
        let challenge=null;
        if(d?.captchaData)challenge={type:Number(d.captchaType),data:d.captchaData};
        else if(d==='TwoFactorAuth')challenge={type:'sms'};
        else if(d?.needApplication2FA)challenge={type:'authenticator'};
        if(challenge){const token=await seal({host:client.host,cookies:client.cookies,expires:Date.now()+900000},env.SESSION_SECRET);return response({message,code:'CHALLENGE',challenge,school:client.host},409,{'Set-Cookie':pendingCookie(token,request)})}
        if(d==='NeedChangePassword')throw new AppError('СУШ требует сменить пароль. Сделайте это на сайте школы.',409,'VERIFICATION');
        throw new AppError(message,401,'LOGIN');
      }
      const token=await seal({id:crypto.randomUUID(),host:client.host,cookies:client.cookies,expires:Date.now()+HOURS*1000},env.SESSION_SECRET);
      return response({ok:true},200,{'Set-Cookie':cookie(token,request)});
    }
    const value=/(?:^|;\s*)enis_session=([^;]+)/.exec(request.headers.get('cookie')||'')?.[1];
    const session=value?await unseal(value,env.SESSION_SECRET):null;
    if(!session||session.kind||!session.cookies||typeof session.cookies!=='object'||Array.isArray(session.cookies))throw new AppError('Войдите в дневник.',401,'SESSION');
    const historyValue=/(?:^|;\s*)enis_years=([^;]+)/.exec(request.headers.get('cookie')||'')?.[1],storedHistory=historyValue?await unseal(historyValue,env.SESSION_SECRET):null;
    if(storedHistory?.kind==='years'&&storedHistory.identity===await sessionIdentity(session,env)&&Array.isArray(storedHistory.yearIds)){session.yearIds=storedHistory.yearIds;session.yearsCheckedAt=storedHistory.checkedAt}
    if(url.pathname==='/api/subject'){
      if(typeof input.token!=='string'||input.token.length>7500||(input.foreground!==undefined&&typeof input.foreground!=='boolean'))throw new AppError('Некорректный запрос баллов.',400);
      const {subject,cookies,cache}=await subjectResult(session,input,env);
      const extra={'X-Enis-Cache':cache,'Server-Timing':'app;dur='+(performance.now()-started).toFixed(1)};
      if(JSON.stringify(cookies)!==JSON.stringify(session.cookies))extra['Set-Cookie']=cookie(await seal({...session,cookies},env.SESSION_SECRET),request,Math.max(0,Math.floor((session.expires-Date.now())/1000)));
      return response({subject},200,extra);
    }
    if(url.pathname==='/api/years'){
      const identity=await sessionIdentity(session,env);
      if(yearRequests.has(identity))await yearRequests.get(identity);
      let proof=yearHistory.get(identity),cookies=session.cookies,savedContext=null;
      if(!proof){
        const client=new SchoolClient(session.host,session.cookies,{...env,readLimit:studentLimit(identity),requestSignal:AbortSignal.timeout(30000)}),reader=dashboardClient(client);
        const allYears=(await reader.json('/Ref/GetSchoolYears',{fullData:true})||[]).map(y=>({id:y.Id,name:name(y.Name).replace(/ учебный год$/,''),actual:!!y.Data?.IsActual}));
        const verified=Array.isArray(session.yearIds)&&session.yearsCheckedAt>0&&Date.now()-session.yearsCheckedAt<3600000;
        const state=await loadContextState(request,session,identity,env);
        proof={years:verified?allYears.filter(y=>session.yearIds.includes(y.id)):await studentYears(reader,allYears,input.background?2:4,contextMap(state)),checkedAt:verified?session.yearsCheckedAt:Date.now()};cookies=client.cookies;
        rememberReferences(state,proof.years);savedContext=await saveContextState(state,identity,session,env);
        yearHistory.set(identity,proof,Math.min(60*60*1000,session.expires-Date.now()));
      }
      const token=await seal({...session,cookies,yearIds:proof.years.map(y=>y.id),yearsCheckedAt:proof.checkedAt},env.SESSION_SECRET);
      const result=response({years:proof.years},200,{'Set-Cookie':cookie(token,request,Math.max(0,Math.floor((session.expires-Date.now())/1000)))});
      const proofToken=await seal({kind:'years',identity,host:session.host,yearIds:proof.years.map(y=>y.id),checkedAt:proof.checkedAt,expires:Math.min(session.expires,proof.checkedAt+3600000)},env.SESSION_SECRET);
      result.headers.append('Set-Cookie',historyCookie(proofToken,request));if(savedContext)result.headers.append('Set-Cookie',contextCookie(savedContext.token,request,savedContext.maxAge));return result;
    }
    if(url.pathname==='/api/dashboard'){
      if((input.year&&typeof input.year!=='string')||(input.period&&typeof input.period!=='string')||(input.refresh!==undefined&&typeof input.refresh!=='boolean')||(input.summary!==undefined&&typeof input.summary!=='boolean'))throw new AppError('Некорректный период.',400);
      const {result,cache,saved}=await dashboardResult(session,input,env,context,request);
      const token=await seal({...session,cookies:result.cookies,yearIds:result.yearIds,yearsCheckedAt:result.yearsCheckedAt},env.SESSION_SECRET);
      let changes=null;try{changes=await gradeChanges(request,session,result.dashboard,env)}catch{}
      const reply=response(changes?{...result.dashboard,improved:changes.improved}:result.dashboard,200,{'Set-Cookie':cookie(token,request,Math.max(0,Math.floor((session.expires-Date.now())/1000))),'X-Enis-Cache':cache,'Server-Timing':'app;dur='+(performance.now()-started).toFixed(1)});
      if(saved)reply.headers.append('Set-Cookie',contextCookie(saved.token,request,saved.maxAge));
      if(changes)reply.headers.append('Set-Cookie',seenCookie(changes.token,request));
      return reply;
    }
    if(url.pathname.startsWith('/api/duel/')){
      const body=await duelRoute(url.pathname.slice(10),input,session,env,context,request),reply=response(body),who=await studentCookie(session,env,request);
      if(who)reply.headers.append('Set-Cookie',who);
      return reply;
    }
    return response({message:'Не найдено.'},404);
  }catch(error){const safe=error instanceof AppError;if(!safe)console.error('enis unexpected',url.pathname,error?.name,String(error?.message||'').slice(0,200),String(error?.stack||'').split('\n').slice(1,4).join(' | '));return response({message:safe?error.message:'СУШ не отвечает. Попробуйте ещё раз.',code:safe?error.code:'NETWORK'},safe?error.status:502,safe&&error.status===401&&error.code==='SESSION'?{'Set-Cookie':cookie('',request,0)}:{})}
}
