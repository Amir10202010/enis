import test from 'node:test';
import assert from 'node:assert/strict';
import {handle,seal,unseal} from '../worker/server.js';
import {page} from '../worker/page.js';
import {enhancePage,enhanceLoading} from '../worker/loading.js';
import {createSchool} from './fixtures/school.mjs';
const secret='test-progressive-grades-secret-'.repeat(3),origin='https://enis.example';
const request=(session,body,path='/api/dashboard',history='')=>new Request(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',cookie:'enis_session='+session+(history?'; enis_years='+history:'')},body:JSON.stringify(body)});
async function session(host,student='a'){return seal({id:crypto.randomUUID(),host,cookies:{student},expires:Date.now()+600000},secret)}
function school(t,host,options={}){const value=createSchool({host:'https://sms.'+host+'.nis.edu.kz',...options}),original=globalThis.fetch;globalThis.fetch=value.fetch;t.after(()=>globalThis.fetch=original);return value}
async function preview(token,selection={}){const response=await handle(request(token,{year:'y0',period:'y0:1',summary:true,...selection}),{SESSION_SECRET:secret},'');assert.equal(response.status,200);return{response,data:await response.json()}}

test('summary skips all history, assessment rows and scales even without waitUntil',async t=>{
  const upstream=school(t,'preview',{yearCount:24,subjectCount:15}),token=await session(upstream.host);
  const {data}=await preview(token);
  assert.equal(data.subjects.length,15);assert.equal(data.subjects[0].score,45);assert.equal(data.subjects[0].detailsLoaded,false);assert.equal(data.yearsLoading,true);
  assert.equal(upstream.calls.filter(c=>c.path==='/Jce/Diary/GetResultByEvalution'||c.path==='/Jce/Diary/GetScaleItems').length,0);
  assert.equal(upstream.calls.filter(c=>c.path==='/Ref/GetPeriods').length,1);
  assert.equal(upstream.calls.filter(c=>c.path==='/JceDiary/GetParallels').length,1);
  assert.equal(upstream.calls.length,7);
});

test('lazy subject preserves rows, scales, formula and zero; cache stays per authenticated student',async t=>{
  const upstream=school(t,'lazysubject',{yearCount:1,subjectCount:2}),a=await session(upstream.host),b=await session(upstream.host,'b');
  const {data}=await preview(a),snapshot=data.subjects[0].detailsToken;
  const result=await handle(request(a,{token:snapshot},'/api/subject'),{SESSION_SECRET:secret},'');assert.equal(result.status,200);const {subject}=await result.json();
  assert.equal(subject.detailsLoaded,true);assert.equal(subject.calculatorSupported,true);assert.equal(subject.groups[0].rows[0].score,18);assert.equal(subject.scale.length,4);
  assert.equal(result.headers.get('set-cookie'),null);
  const before=upstream.calls.length,cached=await handle(request(a,{token:snapshot,foreground:true},'/api/subject'),{SESSION_SECRET:secret},'');assert.equal(cached.status,200);assert.equal(cached.headers.get('X-Enis-Cache'),'hit');assert.equal(upstream.calls.length,before);
  const forbidden=await handle(request(b,{token:snapshot},'/api/subject'),{SESSION_SECRET:secret},'');assert.equal(forbidden.status,410);assert.equal(upstream.calls.length,before);
  const snapshotAsSession=await handle(request(snapshot,{summary:true}),{SESSION_SECRET:secret},'');assert.equal(snapshotAsSession.status,401);
  const forged=await handle(request(a,{token:snapshot.slice(0,-8)+'tampered'},'/api/subject'),{SESSION_SECRET:secret},'');assert.equal(forged.status,410);
});

test('summary and full dashboard caches are distinct and force refresh bypasses cached rows',async t=>{
  const upstream=school(t,'previewcaches',{yearCount:1,subjectCount:1}),token=await session(upstream.host);
  const first=await preview(token),detail=first.data.subjects[0].detailsToken;
  await handle(request(token,{token:detail},'/api/subject'),{SESSION_SECRET:secret},'');
  const full=await handle(request(token,{year:'y0',period:'y0:1'}),{SESSION_SECRET:secret},'');assert.equal(full.status,200);assert.equal((await full.json()).subjects[0].groups.length,3);
  const second=await preview(token);assert.equal(second.data.subjects[0].detailsLoaded,false);
  const forced=await preview(token,{refresh:true}),before=upstream.calls.length;
  const updated=await handle(request(token,{token:forced.data.subjects[0].detailsToken},'/api/subject'),{SESSION_SECRET:secret},'');assert.equal(updated.status,200);assert.equal(updated.headers.get('X-Enis-Cache'),'miss');assert(upstream.calls.length>before);
});

test('a quarter switch takes priority over queued subject prefetches without mixing contexts',async t=>{
  const upstream=school(t,'previewpriority',{yearCount:1,subjectCount:5,delay:3}),token=await session(upstream.host),{data}=await preview(token);
  const requests=data.subjects.map(s=>handle(request(token,{token:s.detailsToken},'/api/subject'),{SESSION_SECRET:secret},''));
  const next=await preview(token,{period:'y0:2'});assert.equal(next.data.period,'y0:2');
  for(const response of await Promise.all(requests))assert.equal(response.status,200);
  const switched=upstream.calls.findIndex(c=>c.path==='/JceDiary/GetJceDiary'&&c.periodId==='y0:2'),lastDetail=upstream.calls.findLastIndex(c=>c.path==='/Jce/Diary/GetResultByEvalution');
  assert(switched<lastDetail);assert.equal(upstream.contextErrors,0);assert(upstream.peak<=6);
});

test('enrollment proof survives a later subject response and a cold Worker',async t=>{
  const upstream=school(t,'historyproof',{yearCount:3,subjectCount:1}),token=await session(upstream.host);
  const years=await handle(request(token,{background:true},'/api/years'),{SESSION_SECRET:secret},'');assert.equal(years.status,200);
  const history=/enis_years=([^;]+)/.exec(years.headers.get('set-cookie'))[1];assert.equal((await unseal(history,secret)).kind,'years');
  // A different configured secret provides a separate module instance/cache.
  const module=await import('../worker/server.js?cold-proof-test');
  const before=upstream.calls.length,result=await module.handle(request(token,{year:'y1',period:'y1:1',summary:true},'/api/dashboard',history),{SESSION_SECRET:secret},'');
  assert.equal(result.status,200);const data=await result.json();assert.equal(data.yearsLoading,false);assert.equal(data.years.length,3);
  assert.equal(upstream.calls.slice(before).filter(c=>c.path==='/JceDiary/GetParallels').length,1);
  const another=await session(upstream.host,'b'),bad=await module.handle(request(another,{year:'y0',period:'y0:1',summary:true},'/api/dashboard',history),{SESSION_SECRET:secret},'');assert.equal((await bad.json()).yearsLoading,true);
});

test('browser loading enhancement preserves HTML, CSS and every calculator function',()=>{
  const enhanced=enhanceLoading(page),script=enhanced.match(/<script>\n([\s\S]*?)<\/script>/)[1],original=page.match(/<script>\n([\s\S]*?)<\/script>/)[1];
  assert.equal(enhanced.slice(0,enhanced.indexOf('<script>')),page.slice(0,page.indexOf('<script>')));
  assert.equal(enhanced.slice(enhanced.lastIndexOf('</script>')),page.slice(page.lastIndexOf('</script>')));
  for(const name of ['projected','withSoch','thresholds','pointState','changePoint','gradeFor','renderCalc','renderDetails','orderedSubjects','renderSubjects'])assert.equal(script.split('\n').find(s=>s.startsWith('function '+name+'(')),original.split('\n').find(s=>s.startsWith('function '+name+'(')));
  assert(script.includes('summary:true'));assert(script.includes("api('subject'"));assert(script.includes('refresh:true'));new Function(script);
});

test('extras add Wrapped, duel and confetti without touching the diary markup',()=>{
  const plain=enhanceLoading(page),full=enhancePage(page),script=full.match(/<script>\n([\s\S]*?)<\/script>/)[1];
  for(const id of ['id="wrapped"','id="duel"','id="fx"'])assert(full.includes(id),id);
  assert(full.includes(plain.slice(plain.indexOf('<body'),plain.indexOf('<script>'))),'diary body kept');
  for(const name of ['openWrapped','openDuel','confetti','celebrate'])assert(script.includes('function '+name+'('),name);
  new Function(script);
});
