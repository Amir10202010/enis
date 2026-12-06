import test from 'node:test';
import assert from 'node:assert/strict';
import {studentYears,seal,unseal} from '../worker/server.js';
import {createSchool} from './fixtures/school.mjs';

const secret='synthetic-context-secret-'.repeat(3),origin='https://enis.example';
// A fresh module import is a cold server instance with empty memory caches.
const coldServer=()=>import('../worker/server.js?cold='+Math.random());
function jar(){const values=new Map();return{get header(){return[...values].map(([k,v])=>k+'='+v).join('; ')},set(name,value){values.set(name,value)},get:name=>values.get(name),take(response){for(const c of response.headers.getSetCookie()){const [pair]=c.split(';'),i=pair.indexOf('=');if(/Max-Age=0/.test(c))values.delete(pair.slice(0,i));else values.set(pair.slice(0,i),pair.slice(i+1))}}}}
function useSchool(t,options){const school=createSchool(options),original=globalThis.fetch;globalThis.fetch=school.fetch;t.after(()=>globalThis.fetch=original);return school}
async function call(server,cookies,body,path='/api/dashboard'){const r=await server.handle(new Request(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',cookie:cookies.header},body:JSON.stringify(body)}),{SESSION_SECRET:secret},'');cookies.take(r);return{status:r.status,json:await r.json()}}

test('history scan stops after consecutive older years without enrollment',async()=>{
  const school=createSchool({yearCount:24,enrolledYears:3,delay:0}),client=school.client();
  const catalog=school.catalog.map(y=>({id:y.Id,name:y.Name.replace(/ учебный год$/,''),actual:y.Data.IsActual}));
  assert.deepEqual((await studentYears(client,catalog)).map(y=>y.id),['y0','y1','y2']);
  const checked=new Set(school.calls.filter(c=>c.path==='/Ref/GetPeriods').map(c=>c.schoolYearId));
  assert(checked.size<=3+3+3,'checked '+checked.size+' of 24 catalog years');
  assert(!checked.has('y23'));
});

test('history keeps full scan when catalog years cannot be ordered',async()=>{
  const school=createSchool({yearCount:6,enrolledYears:1,delay:0});
  const catalog=school.catalog.map((y,i)=>({id:y.Id,name:'Год '+i,actual:i===0}));
  assert.deepEqual((await studentYears(school.client(),catalog)).map(y=>y.id),['y0']);
  assert.equal(new Set(school.calls.filter(c=>c.path==='/Ref/GetPeriods').map(c=>c.schoolYearId)).size,6);
});

test('a cold instance reuses the sealed context cookie and returns identical grades',async t=>{
  const school=useSchool(t,{host:'https://sms.context.nis.edu.kz',yearCount:4,subjectCount:3,delay:0}),cookies=jar();
  cookies.set('enis_session',await seal({id:crypto.randomUUID(),host:school.host,cookies:{student:'ctx'},expires:Date.now()+3600e3},secret));
  const first=await call(await coldServer(),cookies,{year:'y0',period:'y0:2',summary:true});
  assert.equal(first.status,200);
  assert.equal((await call(await coldServer(),cookies,{},'/api/years')).status,200);
  const stored=await unseal(cookies.get('enis_ctx'),secret);
  assert.equal(stored.kind,'ctx');assert(stored.contexts['y0:2']);assert.equal(JSON.stringify(stored).includes('password'),false);
  const before=school.calls.length,again=await call(await coldServer(),cookies,{year:'y0',period:'y0:2',summary:true});
  const used=school.calls.slice(before).map(c=>c.path);
  assert.deepEqual(used,['/JceDiary/GetJceDiary','/Jce/Diary/GetSubjects']);
  const strip=d=>({...d,updatedAt:0,subjects:d.subjects.map(({detailsToken,...s})=>s)});
  assert.deepEqual(strip(again.json),strip({...first.json,years:again.json.years,yearsLoading:false}));
});

test('context cookie from another session or a forced refresh is not trusted',async t=>{
  const school=useSchool(t,{host:'https://sms.contextiso.nis.edu.kz',yearCount:2,subjectCount:1,delay:0}),a=jar(),b=jar();
  a.set('enis_session',await seal({id:'session-a',host:school.host,cookies:{student:'a'},expires:Date.now()+3600e3},secret));
  b.set('enis_session',await seal({id:'session-b',host:school.host,cookies:{student:'b'},expires:Date.now()+3600e3},secret));
  await call(await coldServer(),a,{year:'y0',period:'y0:1',summary:true});
  b.set('enis_ctx',a.get('enis_ctx'));
  const before=school.calls.length,other=await call(await coldServer(),b,{year:'y0',period:'y0:1',summary:true});
  assert.equal(other.json.student,'Синтетический ученик b');
  assert(school.calls.slice(before).some(c=>c.path==='/JceDiary/GetStudents'&&c.student==='b'));
  const refreshStart=school.calls.length;await call(await coldServer(),a,{year:'y0',period:'y0:1',summary:true,refresh:true});
  assert(school.calls.slice(refreshStart).some(c=>c.path==='/JceDiary/GetParallels'),'refresh re-verifies enrollment');
});

test('a remembered context the school rejects is resolved again once',async t=>{
  const school=useSchool(t,{host:'https://sms.contextstale.nis.edu.kz',yearCount:1,subjectCount:2,delay:0}),cookies=jar();
  cookies.set('enis_session',await seal({id:'stale',host:school.host,cookies:{student:'s'},expires:Date.now()+3600e3},secret));
  await call(await coldServer(),cookies,{year:'y0',period:'y0:1',summary:true});
  const state=await unseal(cookies.get('enis_ctx'),secret);state.contexts['y0:1'].k='moved-klass';
  cookies.set('enis_ctx',await seal(state,secret));
  const original=globalThis.fetch;globalThis.fetch=async(url,init)=>{if(new URL(url).pathname==='/JceDiary/GetJceDiary'&&new URLSearchParams(init.body).get('klassId')==='moved-klass')return Response.json({success:false,message:'Нет доступа'});return original(url,init)};
  const result=await call(await coldServer(),cookies,{year:'y0',period:'y0:1',summary:true});
  globalThis.fetch=original;
  assert.equal(result.status,200);assert.equal(result.json.subjects.length,2);
  assert.equal((await unseal(cookies.get('enis_ctx'),secret)).contexts['y0:1'].k,'klass');
});

test('logout removes the context cookie',async t=>{
  const school=useSchool(t,{host:'https://sms.contextlogout.nis.edu.kz',yearCount:1,subjectCount:1,delay:0}),cookies=jar();
  cookies.set('enis_session',await seal({id:'logout',host:school.host,cookies:{student:'l'},expires:Date.now()+3600e3},secret));
  const server=await coldServer();await call(server,cookies,{year:'y0',period:'y0:1',summary:true});assert(cookies.get('enis_ctx'));
  await call(server,cookies,{},'/api/logout');assert.equal(cookies.get('enis_ctx'),undefined);
});
