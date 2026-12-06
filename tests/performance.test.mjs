import test from 'node:test';
import assert from 'node:assert/strict';
import {handle,loadDashboard,preparePage,seal,unseal} from '../worker/server.js';
import {page} from '../worker/page.js';
import {createSchool} from './fixtures/school.mjs';

const secret='synthetic-performance-secret-'.repeat(3);
const origin='https://enis.example';
const request=(token,body={},path='/api/dashboard')=>new Request(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',cookie:'enis_session='+token},body:JSON.stringify(body)});
async function token(host,student='a',extra={}){return seal({id:crypto.randomUUID(),host,cookies:{student},expires:Date.now()+60000,...extra},secret)}
function useSchool(t,options){const school=createSchool(options),original=globalThis.fetch;globalThis.fetch=school.fetch;t.after(()=>globalThis.fetch=original);return school}

test('first load overlaps history with grades, reuses reads and limits school concurrency',async()=>{
  const school=createSchool();
  const dashboard=await loadDashboard(school.client(),{year:'y0',period:'y0:4'});
  assert.equal(dashboard.subjects.length,15);
  assert.equal(dashboard.subjects.every(s=>s.calculatorSupported),true);
  assert.equal(school.peak,1,'one student never has two requests inside the school session lock');
  const selectedCalls=school.calls.filter(c=>c.periodId==='y0:4');
  for(const path of ['GetParallels','GetKlasses','GetStudents'])assert.equal(selectedCalls.filter(c=>c.path.endsWith(path)).length,1);
  assert.equal(school.calls.filter(c=>c.path==='/Ref/GetPeriods'&&c.schoolYearId==='y0').length,1);
  assert(school.calls.findIndex(c=>c.path==='/Jce/Diary/GetSubjects')<school.calls.findLastIndex(c=>c.path==='/JceDiary/GetParallels'));
  assert.equal(school.active,0);
});

test('100 simultaneous loads of one session share one diary fetch; warm requests reuse it',async t=>{
  const school=useSchool(t,{host:'https://sms.coalescing.nis.edu.kz',yearCount:2});
  const session=await token(school.host),selection={year:'y0',period:'y0:1'};
  const responses=await Promise.all(Array.from({length:100},()=>handle(request(session,selection),{SESSION_SECRET:secret},'')));
  for(const response of responses){assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');assert.equal((await response.json()).student,'Синтетический ученик a')}
  assert.equal(school.calls.filter(c=>c.path==='/Jce/Diary/GetSubjects').length,1);
  assert(responses.some(r=>r.headers.get('X-Enis-Cache')==='coalesced'));
  const before=school.calls.length;
  const warm=await handle(request(session,selection),{SESSION_SECRET:secret},'');
  assert.equal(warm.headers.get('X-Enis-Cache'),'hit');assert.equal(school.calls.length,before);
  const refreshed=await handle(request(session,{...selection,refresh:true}),{SESSION_SECRET:secret},'');
  assert.equal(refreshed.status,200);assert.equal(refreshed.headers.get('X-Enis-Cache'),'miss');assert(school.calls.length>before);
});

test('Worker responds with the selected diary before history and later supplies verified years',async t=>{
  const school=useSchool(t,{host:'https://sms.background.nis.edu.kz',yearCount:24,subjectCount:4}),tasks=[];
  const context={waitUntil(task){tasks.push(task)}},session=await token(school.host),selection={year:'y0',period:'y0:1'};
  const first=await handle(request(session,selection),{SESSION_SECRET:secret},'',context);
  assert.equal(first.status,200);const data=await first.json();
  assert.equal(data.subjects.length,4);assert.equal(data.yearsLoading,true);assert.deepEqual(data.years.map(y=>y.id),['y0']);assert.equal(tasks.length,2,'request lifecycle plus one history verification');
  // The response did not wait for history: its background task is still pending.
  let historyDone=false;tasks[1].then(()=>{historyDone=true});await new Promise(resolve=>setImmediate(resolve));assert.equal(historyDone,false);
  const saved=/enis_session=([^;]+)/.exec(first.headers.get('set-cookie'))[1];assert.equal((await unseal(saved,secret)).yearsCheckedAt,0);
  const next=await handle(request(saved,{year:'y0',period:'y0:2'}),{SESSION_SECRET:secret},'',context);assert.equal(next.status,200);assert.equal(tasks.length,3,'a later quarter adds only its own lifecycle task, not a second history check');
  await Promise.all(tasks);assert.equal(school.active,0);assert.equal(school.peaks.get('a'),1);
  const history=await handle(request(saved,{},'/api/years'),{SESSION_SECRET:secret},'');assert.equal(history.status,200);assert.deepEqual((await history.json()).years.map(y=>y.id),['y0','y1','y2']);
  const warm=await handle(request(saved,selection),{SESSION_SECRET:secret},'',context);assert.equal(warm.headers.get('X-Enis-Cache'),'hit');const updated=await warm.json();assert.equal(updated.yearsLoading,false);assert.equal(updated.years.length,3);
});

test('100 different students remain isolated with bounded aggregate school concurrency',async t=>{
  const school=useSchool(t,{host:'https://sms.manyusers.nis.edu.kz',yearCount:2,subjectCount:4});
  const students=Array.from({length:100},(_,i)=>'student'+i),tokens=await Promise.all(students.map(s=>token(school.host,s)));
  const responses=await Promise.all(tokens.map(session=>handle(request(session,{year:'y0',period:'y0:1'}),{SESSION_SECRET:secret},'')));
  for(let i=0;i<responses.length;i++){assert.equal(responses[i].status,200);const data=await responses[i].json();assert.equal(data.student,'Синтетический ученик '+students[i]);assert(data.subjects.every(s=>s.groups.every(g=>g.rows.length===1)))}
  assert(school.peak<=18);assert(Array.from(school.peaks.values()).every(p=>p===1));
  assert.equal(school.calls.filter(c=>c.path==='/Ref/GetSchoolYears').length,1);
  assert.equal(school.contextErrors,0);
});

test('simultaneous requests for different quarters preserve school session context',async t=>{
  const school=useSchool(t,{host:'https://sms.quarters.nis.edu.kz',yearCount:1,subjectCount:4});
  const session=await token(school.host,'quarter-user',{yearIds:['y0'],yearsCheckedAt:Date.now()});
  const responses=await Promise.all([1,2,3,4].map(n=>handle(request(session,{year:'y0',period:'y0:'+n}),{SESSION_SECRET:secret},'')));
  for(let i=0;i<responses.length;i++){assert.equal(responses[i].status,200);assert.equal((await responses[i].json()).period,'y0:'+(i+1))}
  assert.equal(school.contextErrors,0);
});

test('cached grades expire and a failed read cannot poison subsequent requests',async t=>{
  const school=useSchool(t,{host:'https://sms.cacheexpiry.nis.edu.kz',yearCount:1,subjectCount:1,delay:0});
  const session=await token(school.host),selection={year:'y0',period:'y0:1'};
  const first=await handle(request(session,selection),{SESSION_SECRET:secret},'');assert.equal(first.status,200);
  const saved=/enis_session=([^;]+)/.exec(first.headers.get('set-cookie'))[1],state=await unseal(saved,secret),before=school.calls.length;
  assert.deepEqual(state.yearIds,['y0']);
  const now=Date.now;Date.now=()=>now()+16000;t.after(()=>Date.now=now);
  const expired=await handle(request(saved,selection),{SESSION_SECRET:secret},'');assert.equal(expired.status,200);assert.equal(expired.headers.get('X-Enis-Cache'),'miss');assert(school.calls.length>before);
  const real=globalThis.fetch;globalThis.fetch=async()=>{throw new Error('Synthetic network failure')};
  const failed=await handle(request(saved,{...selection,refresh:true}),{SESSION_SECRET:secret},'');assert.equal(failed.status,502);
  globalThis.fetch=real;
  const retried=await handle(request(saved,{...selection,refresh:true}),{SESSION_SECRET:secret},'');assert.equal(retried.status,200);
});

test('logout clears this session cache without clearing another student',async t=>{
  const school=useSchool(t,{host:'https://sms.logoutcache.nis.edu.kz',yearCount:1,subjectCount:1});
  const a=await token(school.host,'a'),b=await token(school.host,'b'),selection={year:'y0',period:'y0:1'};
  await handle(request(a,selection),{SESSION_SECRET:secret},'');await handle(request(b,selection),{SESSION_SECRET:secret},'');
  await handle(request(a,{},'/api/logout'),{SESSION_SECRET:secret},'');
  const other=await handle(request(b,selection),{SESSION_SECRET:secret},'');assert.equal(other.headers.get('X-Enis-Cache'),'hit');
  const own=await handle(request(a,selection),{SESSION_SECRET:secret},'');assert.equal(own.headers.get('X-Enis-Cache'),'miss');
});

test('fonts leave HTML intact apart from URLs, use immutable caching and support 304',async()=>{
  const rendered=await preparePage(page);
  assert.equal(rendered.assets.size,4);
  assert(Buffer.byteLength(rendered.html)<Buffer.byteLength(page)*.35);
  assert.equal((rendered.html.match(/rel="preload"/g)||[]).length,2);
  let reconstructed=rendered.html.replace(/<link rel="preload"[^>]*>/g,'');
  for(const[path,font]of rendered.assets){reconstructed=reconstructed.replaceAll('url('+path+')','url(data:font/woff2;base64,'+Buffer.from(font.bytes).toString('base64')+')');const response=await handle(new Request(origin+path),{},page);assert.equal(response.headers.get('content-type'),'font/woff2');assert.match(response.headers.get('cache-control'),/immutable/);assert.deepEqual(Buffer.from(await response.arrayBuffer()),Buffer.from(font.bytes));const notModified=await handle(new Request(origin+path,{headers:{'if-none-match':font.etag}}),{},page);assert.equal(notModified.status,304);assert.equal(await notModified.text(),'')}
  assert.equal(reconstructed,page);
  const html=await handle(new Request(origin),{},page);assert.equal(await html.text(),rendered.html);assert.equal(html.headers.get('etag'),rendered.etag);
  const notModified=await handle(new Request(origin,{headers:{'if-none-match':'W/'+rendered.etag}}),{},page);assert.equal(notModified.status,304);
  const missing=await handle(new Request(origin+'/assets/font-unknown.woff2'),{},page);assert.equal(missing.status,404);
});
