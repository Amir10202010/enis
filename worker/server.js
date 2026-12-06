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
const references=new MemoryCache(256,2*1024*1024),dashboards=new MemoryCache(128,8*1024*1024),yearHistory=new MemoryCache(128,1024*1024),subjectCache=new MemoryCache(512,8*1024*1024),diaryStates=new MemoryCache(128,1024*1024);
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
function studentLimit(identity){if(!studentLimits.has(identity)){if(studentLimits.size>=256)studentLimits.delete(studentLimits.keys().next().value);studentLimits.set(identity,limiter(6))}return studentLimits.get(identity)}
function dashboardClient(client){
  const reads=new Map(),run=limiter(6);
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
    let response;
    if(this.transport.SUSH_RELAY_URL&&this.transport.SUSH_RELAY_TOKEN){
      const relay=new URL(this.transport.SUSH_RELAY_URL);
      if(relay.protocol!=='https:')throw new AppError('Некорректно настроен сервер подключения.',503,'CONFIG');
      const result=await fetch(relay,{method:'POST',headers:{'Authorization':'Bearer '+this.transport.SUSH_RELAY_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({url:url.href,method,headers,body:init.body?.toString()}),signal:AbortSignal.any([AbortSignal.timeout(25000),this.transport.requestSignal].filter(Boolean))});
      if(!result.ok)throw new AppError('Сервер подключения к СУШ недоступен. Попробуйте позже.',503,'RELAY');
      const data=await result.json(),remoteHeaders=new Headers(data.headers);
      for(const c of data.cookies||[])remoteHeaders.append('set-cookie',c);
      response=new Response(data.body,{status:data.status,headers:remoteHeaders});
    }else response=await fetch(url,init);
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
async function studentContext(client,periodId){
  let parallels;
  try{parallels=await client.json('/JceDiary/GetParallels',{periodId})}
  catch(error){
    // СУШ returns this exact response when the student has no enrollment in a period.
    if(error.code==='UPSTREAM'&&error.status===502&&error.message==='Не удалось получить список параллелей')return null;
    throw error;
  }
  if(!parallels?.length)return null;
  if(parallels.length!==1)throw new AppError('Войдите с аккаунтом ученика.',409,'STUDENT_ACCOUNT');
  const parallel=parallels[0],klasses=await client.json('/JceDiary/GetKlasses',{periodId,parallelId:parallel.Id});
  if(!klasses?.length)return null;
  if(klasses.length!==1)throw new AppError('Войдите с аккаунтом ученика.',409,'STUDENT_ACCOUNT');
  const klass=klasses[0];let students;
  try{students=await client.json('/JceDiary/GetStudents',{periodId,klassId:klass.Id})}
  catch(error){
    if(error.code==='UPSTREAM'&&error.status===502&&error.message==='Не удалось загрузить список учеников для данного класса')return null;
    throw error;
  }
  if(!students?.length)return null;
  if(students.length!==1)throw new AppError('Войдите с аккаунтом ученика.',409,'STUDENT_ACCOUNT');
  return{parallel,klass,student:students[0]};
}
export async function studentYears(client,years,limit=4){
  const enrolled=await mapLimit(years,limit,async year=>{
    const periods=await client.json('/Ref/GetPeriods',{schoolYearId:year.id})||[];
    // Check every quarter so enrollment for only part of a year is retained.
    for(const period of periods)if(await studentContext(client,period.Id))return year;
    return null;
  });
  return enrolled.filter(Boolean);
}
export async function loadDashboard(client,selection={},knownYearIds,options={}){
  client=dashboardClient(client);
  const allYears=(await client.json('/Ref/GetSchoolYears',{fullData:true})||[]).map(y=>({id:y.Id,name:name(y.Name).replace(/ учебный год$/,''),actual:!!y.Data?.IsActual}));
  const available=knownYearIds?allYears.filter(y=>knownYearIds.includes(y.id)):allYears;
  if(!available.length)throw new AppError('В СУШ пока нет учебных годов для этого ученика.',404,'NO_DATA');
  const year=selection.year?available.find(y=>y.id===selection.year):available.find(y=>y.actual)||available[0];
  if(!year)throw new AppError('Учебный год не найден.',400);
  // Load the chosen diary while history is verified, sharing duplicate reads.
  let history=knownYearIds?Promise.resolve(available):options.deferHistory||options.summary?null:studentYears(client,allYears);
  const checkHistory=()=>{if(!history)history=studentYears(client,allYears);history.catch(()=>{});return history};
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
      if(!selection.year)return loadDashboard(client,{year:(years.find(y=>y.actual)||years[0]).id},years.map(y=>y.id));
      throw new AppError('Учебный год не найден.',400);
    }
    return{...dashboard,years};
  };
  try{
  const periods=(await client.json('/Ref/GetPeriods',{schoolYearId:year.id})||[]).map(p=>({id:p.Id,name:name(p.Name),number:+(/\d+/.exec(name(p.Name))?.[0]||0)})).sort((a,b)=>a.number-b.number);
  const month=+new Intl.DateTimeFormat('en',{timeZone:'Asia/Qyzylorda',month:'numeric'}).format(new Date());
  const quarter=month>=9&&month<=10?1:month>=11?2:month<=3?3:4;
  const period=selection.period?periods.find(p=>p.id===selection.period):periods.find(p=>p.number===(year.actual?quarter:4))||periods[0];
  if(!period)throw new AppError('Четверть не найдена.',400);
  const base={year:year.id,periods,period:period.id,subjects:[]};
  const context=await studentContext(client,period.id);
  if(!context){
    if(options.summary&&!knownYearIds){
      let enrolled=false;for(const other of periods)if(other.id!==period.id&&await studentContext(client,other.id)){enrolled=true;break}
      if(!enrolled){if(selection.year)throw new AppError('Учебный год не найден.',400);const years=await checkHistory();if(!years.length)throw new AppError('В СУШ пока нет учебных годов для этого ученика.',404,'NO_DATA');return loadDashboard(client,{year:(years.find(y=>y.actual)||years[0]).id},years.map(y=>y.id),options)}
    }
    return finish({...base,updatedAt:new Date().toISOString(),empty:true});
  }
  const {parallel,klass,student}=context;
  // IDs are resolved from the authenticated student's access, never from browser input.
  const entry=await client.json('/JceDiary/GetJceDiary',{periodId:period.id,parallelId:parallel.Id,klassId:klass.Id,studentId:student.Id});
  if(!entry?.Url)throw new AppError('СУШ не открыл дневник.');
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
    const html=page.replace(/url\((['"]?)data:font\/woff2;base64,[A-Za-z0-9+/=]+\1\)/g,value=>replacements.get(value)||value);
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
function withHistory(result,identity){const proof=yearHistory.get(identity);return proof?{...result,yearIds:proof.years.map(y=>y.id),yearsCheckedAt:proof.checkedAt,dashboard:{...result.dashboard,years:proof.years,yearsLoading:false}}:result}
async function dashboardResult(session,input,env,context){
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
    const options={summary:!!input.summary,onDiaryOpened:state=>diaryStates.set(identity,state,30000),summarySubject:(raw,index,access)=>summarySubject(raw,index,access,identity,session,env,input.refresh)};
    if(!input.summary&&context?.waitUntil&&!proof&&!verified){
      options.deferHistory=check=>{
        const task=check().then(years=>{if(yearRequests.get(identity)===task)yearHistory.set(identity,{years,checkedAt:Date.now()},Math.min(60*60*1000,session.expires-Date.now()))}).catch(()=>{});
        yearRequests.set(identity,task);context.waitUntil(task.finally(()=>{if(yearRequests.get(identity)===task)yearRequests.delete(identity)}));
      };
      // Reuse background verification across subsequent quarter requests.
      if(yearRequests.has(identity))options.deferHistory=()=>{};
    }
    const dashboard=await loadDashboard(client,{year:input.year,period:input.period},proof?proof.years.map(y=>y.id):verified?session.yearIds:undefined,options);
    const result={dashboard,cookies:client.cookies,yearIds:dashboard.years.map(y=>y.id),yearsCheckedAt:dashboard.yearsLoading?0:proof?.checkedAt||(verified?session.yearsCheckedAt:Date.now())};
    const ttl=Math.min(15000,session.expires-Date.now());
    if(ttl>0){dashboards.set(cacheKey,result,ttl);dashboards.set(selectionKey(identity,{year:dashboard.year,period:dashboard.period,summary:input.summary}),result,ttl)}
    return{result,cache:'miss'};
  });
  dashboardRequests.set(pendingKey,task);
  try{return await task}finally{dashboardRequests.delete(pendingKey);if(queue.idle&&sessionQueues.get(identity)===queue)sessionQueues.delete(identity)}
}
async function forgetDashboard(session,env){const identity=await sessionIdentity(session,env),prefix=identity+'|';for(const cache of[dashboards,subjectCache])for(const key of cache.entries.keys())if(key.startsWith(prefix))cache.delete(key);yearHistory.delete(identity);yearRequests.delete(identity);studentLimits.delete(identity);diaryStates.delete(identity)}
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
  if(url.pathname==='/favicon.svg'){
    const icon='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="20" fill="#abb2f3"/><text x="16" y="47" font-family="Arial" font-weight="bold" font-size="50" fill="#14192d">e</text></svg>';
    return staticResponse(request,icon,'image/svg+xml','"'+await fingerprint(icon)+'"','public, max-age=86400');
  }
  if(url.pathname==='/'||url.pathname.startsWith('/assets/font-')){
    const rendered=await preparePage(page);
    if(url.pathname==='/')return staticResponse(request,rendered.html,'text/html; charset=utf-8',rendered.etag,'public, max-age=60, s-maxage=300, stale-while-revalidate=60');
    const font=rendered.assets.get(url.pathname);
    return font?staticResponse(request,font.bytes,'font/woff2',font.etag,'public, max-age=31536000, immutable'):response({message:'Не найдено.'},404);
  }
  if(!url.pathname.startsWith('/api/'))return response({message:'Не найдено.'},404);
  try{
    if(request.method!=='POST')return response({message:'Метод не поддерживается.'},405);
    if(request.headers.get('origin')!==url.origin||!request.headers.get('content-type')?.startsWith('application/json'))return response({message:'Запрос отклонён.'},403);
    const text=await request.text();if(text.length>8192)return response({message:'Слишком большой запрос.'},413);
    let input;try{input=JSON.parse(text)}catch{return response({message:'Некорректный запрос.'},400)}
    if(!input||Array.isArray(input)||typeof input!=='object')return response({message:'Некорректный запрос.'},400);
    if(url.pathname==='/api/logout'){
      const value=/(?:^|;\s*)enis_session=([^;]+)/.exec(request.headers.get('cookie')||'')?.[1],session=value?await unseal(value,env.SESSION_SECRET):null;
      if(session&&!session.kind&&session.cookies)await forgetDashboard(session,env);
      const result=response({ok:true},200,{'Set-Cookie':cookie('',request,0)});result.headers.append('Set-Cookie',historyCookie('',request,0));return result;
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
      let proof=yearHistory.get(identity),cookies=session.cookies;
      if(!proof){
        const client=new SchoolClient(session.host,session.cookies,{...env,readLimit:studentLimit(identity),requestSignal:AbortSignal.timeout(30000)}),reader=dashboardClient(client);
        const allYears=(await reader.json('/Ref/GetSchoolYears',{fullData:true})||[]).map(y=>({id:y.Id,name:name(y.Name).replace(/ учебный год$/,''),actual:!!y.Data?.IsActual}));
        const verified=Array.isArray(session.yearIds)&&session.yearsCheckedAt>0&&Date.now()-session.yearsCheckedAt<3600000;
        proof={years:verified?allYears.filter(y=>session.yearIds.includes(y.id)):await studentYears(reader,allYears,input.background?1:4),checkedAt:verified?session.yearsCheckedAt:Date.now()};cookies=client.cookies;
        yearHistory.set(identity,proof,Math.min(60*60*1000,session.expires-Date.now()));
      }
      const token=await seal({...session,cookies,yearIds:proof.years.map(y=>y.id),yearsCheckedAt:proof.checkedAt},env.SESSION_SECRET);
      const result=response({years:proof.years},200,{'Set-Cookie':cookie(token,request,Math.max(0,Math.floor((session.expires-Date.now())/1000)))});
      const proofToken=await seal({kind:'years',identity,host:session.host,yearIds:proof.years.map(y=>y.id),checkedAt:proof.checkedAt,expires:Math.min(session.expires,proof.checkedAt+3600000)},env.SESSION_SECRET);
      result.headers.append('Set-Cookie',historyCookie(proofToken,request));return result;
    }
    if(url.pathname==='/api/dashboard'){
      if((input.year&&typeof input.year!=='string')||(input.period&&typeof input.period!=='string')||(input.refresh!==undefined&&typeof input.refresh!=='boolean')||(input.summary!==undefined&&typeof input.summary!=='boolean'))throw new AppError('Некорректный период.',400);
      const {result,cache}=await dashboardResult(session,input,env,context);
      const token=await seal({...session,cookies:result.cookies,yearIds:result.yearIds,yearsCheckedAt:result.yearsCheckedAt},env.SESSION_SECRET);
      return response(result.dashboard,200,{'Set-Cookie':cookie(token,request,Math.max(0,Math.floor((session.expires-Date.now())/1000))),'X-Enis-Cache':cache,'Server-Timing':'app;dur='+(performance.now()-started).toFixed(1)});
    }
    return response({message:'Не найдено.'},404);
  }catch(error){const safe=error instanceof AppError;return response({message:safe?error.message:'СУШ не отвечает. Попробуйте ещё раз.',code:safe?error.code:'NETWORK'},safe?error.status:502,safe&&error.status===401&&error.code==='SESSION'?{'Set-Cookie':cookie('',request,0)}:{})}
}
