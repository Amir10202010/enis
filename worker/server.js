const DEFAULT_HOST = 'https://sms.ast.nis.edu.kz';
const HOURS = 6 * 60 * 60;
const encoder = new TextEncoder(), decoder = new TextDecoder();
class AppError extends Error {
  constructor(message, status=502, code='UPSTREAM') {super(message);this.status=status;this.code=code;}
}
const num = value => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const name = value => typeof value === 'string' ? value : value?.['ru-ru'] || value?.['kk-kz'] || value?.['en-us'] || '';
const clean = value => String(value || '').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim().slice(0,240);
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
    const init={method,headers,redirect:'manual',signal:AbortSignal.timeout(18000)};
    if(method==='POST'){headers['Content-Type']='application/x-www-form-urlencoded';init.body=new URLSearchParams(params||{})}
    else for(const [k,v]of Object.entries(params||{}))url.searchParams.set(k,v);
    let response;
    if(this.transport.SUSH_RELAY_URL&&this.transport.SUSH_RELAY_TOKEN){
      const relay=new URL(this.transport.SUSH_RELAY_URL);
      if(relay.protocol!=='https:')throw new AppError('Некорректно настроен сервер подключения.',503,'CONFIG');
      const result=await fetch(relay,{method:'POST',headers:{'Authorization':'Bearer '+this.transport.SUSH_RELAY_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({url:url.href,method,headers,body:init.body?.toString()}),signal:AbortSignal.timeout(25000)});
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
    const response=await this.request(path,params);let result;
    try{result=await response.json()}catch{throw new AppError('СУШ не вернул данные дневника. Попробуйте войти снова.')}
    if(result.success===false){
      if(/captcha|TwoFactor|NeedChangePassword/i.test(JSON.stringify(result.data)))throw new AppError('СУШ требует капчу, код или смену пароля. Завершите проверку на сайте школы.',409,'VERIFICATION');
      throw new AppError(clean(result.message)||'СУШ отклонил запрос.',/сесси|авториза/i.test(result.message||'')?401:502);
    }
    return result.data;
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
async function mapLimit(items,limit,fn){const out=new Array(items.length);let index=0;await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(index<items.length){const i=index++;out[i]=await fn(items[i],i)}}));return out}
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
export async function studentYears(client,years){
  const enrolled=await mapLimit(years,4,async year=>{
    const periods=await client.json('/Ref/GetPeriods',{schoolYearId:year.id})||[];
    // Check every quarter so enrollment for only part of a year is retained.
    for(const period of periods)if(await studentContext(client,period.Id))return year;
    return null;
  });
  return enrolled.filter(Boolean);
}
export async function loadDashboard(client,selection={},knownYearIds){
  const allYears=(await client.json('/Ref/GetSchoolYears',{fullData:true})||[]).map(y=>({id:y.Id,name:name(y.Name).replace(/ учебный год$/,''),actual:!!y.Data?.IsActual}));
  const years=knownYearIds?allYears.filter(y=>knownYearIds.includes(y.id)):await studentYears(client,allYears);
  if(!years.length)throw new AppError('В СУШ пока нет учебных годов для этого ученика.',404,'NO_DATA');
  const year=selection.year?years.find(y=>y.id===selection.year):years.find(y=>y.actual)||years[0];
  if(!year)throw new AppError('Учебный год не найден.',400);
  const periods=(await client.json('/Ref/GetPeriods',{schoolYearId:year.id})||[]).map(p=>({id:p.Id,name:name(p.Name),number:+(/\d+/.exec(name(p.Name))?.[0]||0)})).sort((a,b)=>a.number-b.number);
  const month=+new Intl.DateTimeFormat('en',{timeZone:'Asia/Qyzylorda',month:'numeric'}).format(new Date());
  const quarter=month>=9&&month<=10?1:month>=11?2:month<=3?3:4;
  const period=selection.period?periods.find(p=>p.id===selection.period):periods.find(p=>p.number===(year.actual?quarter:4))||periods[0];
  if(!period)throw new AppError('Четверть не найдена.',400);
  const base={years,year:year.id,periods,period:period.id,updatedAt:new Date().toISOString(),subjects:[]};
  const context=await studentContext(client,period.id);
  if(!context)return{...base,empty:true};
  const {parallel,klass,student}=context;
  // IDs are resolved from the authenticated student's access, never from browser input.
  const entry=await client.json('/JceDiary/GetJceDiary',{periodId:period.id,parallelId:parallel.Id,klassId:klass.Id,studentId:student.Id});
  if(!entry?.Url)throw new AppError('СУШ не открыл дневник.');
  await(await client.request(entry.Url,undefined,'GET')).text();
  const raw=await client.json('/Jce/Diary/GetSubjects',{start:0,limit:100});
  const subjects=await mapLimit(raw||[],3,async(s,index)=>{
    const valid=s.JournalId&&!/^0{8}-/.test(s.JournalId);
    const groups=valid?await mapLimit(s.Evaluations||[],1,async e=>{
      const rows=await client.json('/Jce/Diary/GetResultByEvalution',{journalId:s.JournalId,evalId:e.Id,start:0,limit:100});
      return{kind:e.Type===3?'soch':e.Type===2?'sor':'other',name:e.ShortName||e.Name,weight:num(e.Percent)??0,formula:num(e.Formula)??-1,rows:(rows||[]).map((r,i)=>({key:e.Id+':'+r.Id,name:name(r.Name),label:(e.ShortName||e.Name)+' '+(i+1),score:num(r.Score)>=0?num(r.Score):null,max:num(r.MaxScore)>0?num(r.MaxScore):null,disabled:!!r.Disabled,comment:clean(r.Comment)}))};
    }):[];
    const rawScale=valid?await client.json('/Jce/Diary/GetScaleItems',{journalId:s.JournalId,start:0,limit:100}):[];
    const subject={id:s.Id||String(index),name:name(s.Name),score:num(s.Score),mark:num(s.Mark)>1?num(s.Mark):null,comment:clean(s.MarkComment),groups,scale:(rawScale||[]).map(r=>({start:num(r.Start),end:num(r.End),grade:num(r.Result)})).sort((a,b)=>a.start-b.start)};
    subject.hasData=groups.some(g=>g.rows.some(r=>r.score!==null&&!r.disabled));
    const local=calculate(subject);
    subject.calculatorSupported=groups.length>0&&groups.every(g=>g.formula===0)&&(local===null||subject.score===null||Math.abs(local-subject.score)<=0.06);
    return subject;
  });
  return{...base,student:name(student.Name),klass:name(klass.Name),school:name(klass.OrganizationName),city:schoolIdentity(name(klass.OrganizationName),client.host).city,subjects};
}
function b64(bytes){let s='';for(const b of bytes)s+=String.fromCharCode(b);return btoa(s).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'')}
function from64(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))}
async function key(secret){if(!secret||secret.length<32)throw new AppError('На сервере не настроен SESSION_SECRET.',503,'CONFIG');return crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',encoder.encode(secret)),{name:'AES-GCM'},false,['encrypt','decrypt'])}
export async function seal(session,secret){const iv=crypto.getRandomValues(new Uint8Array(12)),bytes=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode('enis-session-v1')},await key(secret),encoder.encode(JSON.stringify(session)));return b64(iv)+'.'+b64(new Uint8Array(bytes))}
export async function unseal(value,secret){try{const [iv,data]=value.split('.'),bytes=await crypto.subtle.decrypt({name:'AES-GCM',iv:from64(iv),additionalData:encoder.encode('enis-session-v1')},await key(secret),from64(data)),session=JSON.parse(decoder.decode(bytes));if(session.expires<Date.now())return null;schoolHost(session.host);return session}catch{return null}}
function cookie(value,request,maxAge=HOURS){return'enis_session='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+maxAge+(new URL(request.url).protocol==='https:'?'; Secure':'')}
function pendingCookie(value,request,maxAge=900){return cookie(value,request,maxAge).replace('enis_session=','enis_login=')}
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
const attempts=new Map();
export async function handle(request,env,page){
  const url=new URL(request.url);
  if(url.pathname==='/favicon.svg')return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="20" fill="#6152df"/><text x="16" y="47" font-family="Arial" font-weight="bold" font-size="50" fill="white">e</text></svg>',{headers:{...security,'Content-Type':'image/svg+xml'}});
  if(url.pathname==='/')return new Response(page,{headers:{...security,'Content-Type':'text/html; charset=utf-8'}});
  if(!url.pathname.startsWith('/api/'))return response({message:'Не найдено.'},404);
  try{
    if(request.method!=='POST')return response({message:'Метод не поддерживается.'},405);
    if(request.headers.get('origin')!==url.origin||!request.headers.get('content-type')?.startsWith('application/json'))return response({message:'Запрос отклонён.'},403);
    const text=await request.text();if(text.length>8192)return response({message:'Слишком большой запрос.'},413);
    let input;try{input=JSON.parse(text)}catch{return response({message:'Некорректный запрос.'},400)}
    if(!input||Array.isArray(input)||typeof input!=='object')return response({message:'Некорректный запрос.'},400);
    if(url.pathname==='/api/logout')return response({ok:true},200,{'Set-Cookie':cookie('',request,0)});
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
      const token=await seal({host:client.host,cookies:client.cookies,expires:Date.now()+HOURS*1000},env.SESSION_SECRET);
      return response({ok:true},200,{'Set-Cookie':cookie(token,request)});
    }
    const value=/(?:^|;\s*)enis_session=([^;]+)/.exec(request.headers.get('cookie')||'')?.[1];
    const session=value?await unseal(value,env.SESSION_SECRET):null;
    if(!session)throw new AppError('Войдите в дневник.',401,'SESSION');
    if(url.pathname==='/api/dashboard'){
      if((input.year&&typeof input.year!=='string')||(input.period&&typeof input.period!=='string'))throw new AppError('Некорректный период.',400);
      const cached=Array.isArray(session.yearIds)&&Date.now()-session.yearsCheckedAt<60*60*1000;
      const client=new SchoolClient(session.host,session.cookies,env),dashboard=await loadDashboard(client,{year:input.year,period:input.period},cached?session.yearIds:undefined);
      const token=await seal({...session,cookies:client.cookies,yearIds:dashboard.years.map(y=>y.id),yearsCheckedAt:cached?session.yearsCheckedAt:Date.now()},env.SESSION_SECRET);
      return response(dashboard,200,{'Set-Cookie':cookie(token,request,Math.max(0,Math.floor((session.expires-Date.now())/1000)))});
    }
    return response({message:'Не найдено.'},404);
  }catch(error){const safe=error instanceof AppError;return response({message:safe?error.message:'СУШ не отвечает. Попробуйте ещё раз.',code:safe?error.code:'NETWORK'},safe?error.status:502,safe&&error.status===401&&error.code==='SESSION'?{'Set-Cookie':cookie('',request,0)}:{})}
}
