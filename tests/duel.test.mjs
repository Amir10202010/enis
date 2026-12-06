import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {seal} from '../worker/server.js';
import {createSchool} from './fixtures/school.mjs';

const secret='synthetic-duel-secret-'.repeat(3),origin='https://enis.example';
const coldServer=()=>import('../worker/server.js?duel='+Math.random());
// A minimal Cloudflare D1 stand-in backed by a real in-memory SQLite database.
function fakeD1(){
  const db=new DatabaseSync(':memory:');
  const statement=(sql,args=[])=>({bind:(...values)=>statement(sql,values),first:async()=>db.prepare(sql).get(...args)??null,all:async()=>({results:db.prepare(sql).all(...args)}),run:async()=>{const r=db.prepare(sql).run(...args);return{meta:{changes:Number(r.changes)}}},exec:()=>db.prepare(sql).run(...args)});
  return{prepare:sql=>statement(sql),batch:async list=>{for(const s of list)s.exec()}};
}
function jar(){const values=new Map();return{get header(){return[...values].map(([k,v])=>k+'='+v).join('; ')},set:(k,v)=>values.set(k,v),take(response){for(const c of response.headers.getSetCookie()){const [pair]=c.split(';'),i=pair.indexOf('=');if(/Max-Age=0/.test(c))values.delete(pair.slice(0,i));else values.set(pair.slice(0,i),pair.slice(i+1))}}}}
async function student(school,name){const cookies=jar();cookies.set('enis_session',await seal({id:crypto.randomUUID(),host:school.host,cookies:{student:name},expires:Date.now()+3600e3},secret));return cookies}
function caller(server,env){return async(cookies,path,body={})=>{const r=await server.handle(new Request(origin+'/api/'+path,{method:'POST',headers:{origin,'content-type':'application/json',cookie:cookies.header},body:JSON.stringify(body)}),env,'');cookies.take(r);return{status:r.status,json:await r.json()}}}

test('duel compares students and reveals a number only after the owner allows it',async t=>{
  const theirs=i=>i===0?91.7:33.3+i,school=createSchool({host:'https://sms.duel.nis.edu.kz',yearCount:1,subjectCount:4,delay:0,scores:(s,i)=>s==='a'?40+i*20:s==='b'?theirs(i):50});
  const original=globalThis.fetch;globalThis.fetch=school.fetch;t.after(()=>globalThis.fetch=original);
  const env={SESSION_SECRET:secret,DUELS:fakeD1()},call=caller(await coldServer(),env);
  const a=await student(school,'a'),b=await student(school,'b'),c=await student(school,'c');
  const created=await call(a,'duel/create',{year:'y0',period:'y0:2'});assert.equal(created.status,200);const id=created.json.id;
  assert.equal((await call(a,'duel/state',{id})).json.duel.status,'waiting');
  const invite=(await call(b,'duel/state',{id})).json.invite;assert.equal(invite.from,'ученик');assert.equal(invite.number,2);
  assert.equal((await call(b,'duel/join',{id,year:'y0',period:'y0:3'})).json.code,'DUEL_PERIOD');
  assert.equal((await call(b,'duel/join',{id,year:'y0',period:'y0:2'})).status,200);
  assert.equal((await call(c,'duel/join',{id,year:'y0',period:'y0:2'})).json.code,'DUEL_TAKEN');
  assert.equal((await call(c,'duel/state',{id})).status,403);
  const view=(await call(a,'duel/state',{id})).json.duel;
  assert.deepEqual(view.score,{me:3,rival:1,draw:0});
  assert(view.subjects.every(s=>s.theirs===null));
  for(let i=0;i<4;i++)assert(!JSON.stringify(view).includes(String(theirs(i))),'rival numbers stay hidden');
  await call(a,'duel/ask',{id,subject:'Предмет 1'});await call(a,'duel/ask',{id,subject:'Предмет 2'});
  const asked=(await call(b,'duel/state',{id})).json.duel;assert.deepEqual(asked.subjects.filter(s=>s.incoming).map(s=>s.name),['Предмет 1','Предмет 2']);
  await call(b,'duel/answer',{id,subject:'Предмет 1',allow:true});await call(b,'duel/answer',{id,subject:'Предмет 2',allow:false});
  const after=(await call(a,'duel/state',{id})).json.duel,by=name=>after.subjects.find(s=>s.name===name);
  assert.equal(by('Предмет 1').theirs,theirs(1));assert.equal(by('Предмет 2').theirs,null);assert.equal(by('Предмет 2').ask,'denied');assert.equal(by('Предмет 3').theirs,null);
  assert.equal((await call(b,'duel/answer',{id,subject:'Предмет 3',allow:true})).status,200);
  assert.equal((await call(a,'duel/state',{id})).json.duel.subjects.find(s=>s.name==='Предмет 3').theirs,null,'cannot approve a request nobody made');
  await call(b,'duel/close',{id});assert.equal((await call(a,'duel/state',{id})).status,404);
});

test('duels are unavailable without a database and polling does not reopen the diary',async t=>{
  const school=createSchool({host:'https://sms.duelpoll.nis.edu.kz',yearCount:1,subjectCount:3,delay:0,scores:()=>70});
  const original=globalThis.fetch;globalThis.fetch=school.fetch;t.after(()=>globalThis.fetch=original);
  const server=await coldServer(),a=await student(school,'a');
  assert.equal((await caller(server,{SESSION_SECRET:secret})(a,'duel/create',{})).json.code,'DUEL_OFF');
  const call=caller(server,{SESSION_SECRET:secret,DUELS:fakeD1()}),{json}=await call(a,'duel/create',{year:'y0',period:'y0:1'});
  const before=school.calls.length;for(let i=0;i<3;i++)assert.equal((await call(a,'duel/state',{id:json.id})).status,200);
  assert.equal(school.calls.length,before,'state polls use the remembered student key');
  const cold=caller(await coldServer(),{SESSION_SECRET:secret,DUELS:fakeD1()});
  assert.equal((await cold(a,'duel/state',{id:json.id})).status,404,'another database knows nothing');
  assert.equal(school.calls.length,before,'a cold instance recognises the student from the sealed cookie');
});

test('grade changes since the previous visit are reported once per change',async t=>{
  let score=70;const school=createSchool({host:'https://sms.seen.nis.edu.kz',yearCount:1,subjectCount:2,delay:0,scores:(s,i)=>i===0?score:60});
  const original=globalThis.fetch;globalThis.fetch=school.fetch;t.after(()=>globalThis.fetch=original);
  const a=await student(school,'a'),call=async()=>(await caller(await coldServer(),{SESSION_SECRET:secret})(a,'dashboard',{year:'y0',period:'y0:1',summary:true})).json;
  assert.deepEqual((await call()).improved,[]);
  score=88;const second=await call();assert.deepEqual(second.improved,[{id:'s0',from:70}]);
  assert.deepEqual((await call()).improved,[]);
  score=80;assert.deepEqual((await call()).improved,[],'a drop is not celebrated');
});
