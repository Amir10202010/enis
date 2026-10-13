import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {loadDashboard,preparePage,handle,seal} from '../worker/server.js';
import {page} from '../worker/page.js';
import {createSchool} from '../tests/fixtures/school.mjs';

// This compares identical synthetic data. It never contacts the real school.
const source=execFileSync('git',['show','bb61c1aca5293a5c7b5141c381628ec27ab7bda1:worker/server.js'],{cwd:import.meta.dirname,encoding:'utf8'});
const original=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
const selection={year:'y0',period:'y0:4'},before=createSchool({delay:10}),after=createSchool({delay:10}),tasks=[];
let start=performance.now();const previous=await original.loadDashboard(before.client(),selection);const previousMs=performance.now()-start;
start=performance.now();const improved=await loadDashboard(after.client(),selection,undefined,{deferHistory:check=>tasks.push(check())});const improvedMs=performance.now()-start,firstRequestCount=after.calls.length;
assert.deepEqual(improved.subjects.map(({detailsLoaded,...subject})=>subject),previous.subjects);await Promise.all(tasks);
const rendered=await preparePage(page);
const school=createSchool({host:'https://sms.benchmark.nis.edu.kz',yearCount:2,delay:10}),originalFetch=globalThis.fetch,secret='synthetic-benchmark-secret-'.repeat(3),origin='https://enis.example';
globalThis.fetch=school.fetch;
let warmMs,additionalRequests,summaryMs,summarySchoolRequests;
try{
  const token=await seal({id:crypto.randomUUID(),host:school.host,cookies:{student:'benchmark'},expires:Date.now()+60000},secret);
  const request=()=>new Request(origin+'/api/dashboard',{method:'POST',headers:{origin,'content-type':'application/json',cookie:'enis_session='+token},body:JSON.stringify({year:'y0',period:'y0:1'})});
  assert.equal((await handle(request(),{SESSION_SECRET:secret},'')).status,200);
  const count=school.calls.length;start=performance.now();
  const responses=await Promise.all(Array.from({length:100},()=>handle(request(),{SESSION_SECRET:secret},'')));
  warmMs=performance.now()-start;additionalRequests=school.calls.length-count;
  for(const response of responses)assert.equal(response.status,200);
  const freshSchool=createSchool({host:'https://sms.summarybenchmark.nis.edu.kz',yearCount:24,delay:10});globalThis.fetch=freshSchool.fetch;
  const freshToken=await seal({id:crypto.randomUUID(),host:freshSchool.host,cookies:{student:'benchmark'},expires:Date.now()+60000},secret);
  start=performance.now();const summary=await handle(new Request(origin+'/api/dashboard',{method:'POST',headers:{origin,'content-type':'application/json',cookie:'enis_session='+freshToken},body:JSON.stringify({...selection,summary:true})}),{SESSION_SECRET:secret},'');summaryMs=performance.now()-start;assert.equal(summary.status,200);assert.equal((await summary.json()).subjects.length,15);summarySchoolRequests=freshSchool.calls.length;
}finally{globalThis.fetch=originalFetch}
console.log(JSON.stringify({kind:'synthetic; not a real-school capacity measurement',school:{years:24,subjects:15,simulatedRequestDelayMs:10},firstDiary:{version9Ms:Math.round(previousMs),newOfficialScoresMs:Math.round(summaryMs),speedup:Number((previousMs/summaryMs).toFixed(2)),schoolRequestsVersion9:before.calls.length,schoolRequestsBeforeNewFirstResponse:summarySchoolRequests,legacyFullAfterMs:Math.round(improvedMs)},html:{beforeBytes:Buffer.byteLength(page),afterBytes:Buffer.byteLength(rendered.html),reductionPercent:Number((100*(1-Buffer.byteLength(rendered.html)/Buffer.byteLength(page))).toFixed(1))},warm100Requests:{totalMs:Math.round(warmMs),additionalSchoolRequests:additionalRequests}},null,2));
