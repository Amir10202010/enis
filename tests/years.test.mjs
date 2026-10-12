import test from 'node:test';
import assert from 'node:assert/strict';
import {studentYears,loadDashboard,handle,seal,unseal} from '../worker/server.js';

const catalog=[
  {Id:'current',Name:'2026-2027 учебный год',Data:{IsActual:true}},
  {Id:'older',Name:'2025-2026 учебный год',Data:{IsActual:false}},
  {Id:'unrelated',Name:'2004-2005 учебный год',Data:{IsActual:false}}
];
const normalized=catalog.map(y=>({id:y.Id,name:y.Name.replace(/ учебный год$/,''),actual:y.Data.IsActual}));
const missing=()=>Object.assign(new Error('Не удалось получить список параллелей'),{status:502,code:'UPSTREAM'});

function school(enrolled,options={}){
  const calls=[],access=new Set(enrolled),client={
    host:'https://sms.ast.nis.edu.kz',calls,
    async json(path,params={}){
      calls.push({path,...params});
      if(path==='/Ref/GetSchoolYears')return catalog;
      if(path==='/Ref/GetPeriods')return [4,3,2,1].map(n=>({Id:params.schoolYearId+':'+n,Name:n+'-я четверть'}));
      if(path==='/JceDiary/GetParallels'){
        if(options.error)throw options.error;
        if(!access.has(params.periodId))throw missing();
        return[{Id:'parallel'}];
      }
      if(path==='/JceDiary/GetKlasses')return[{Id:'klass',Name:'11H',OrganizationName:'НИШ Астана-Нура'}];
      if(path==='/JceDiary/GetStudents'){
        if(options.studentError)throw options.studentError;
        return options.noStudent?[]:[{Id:'student',Name:'Тестовый ученик'}];
      }
      if(path==='/JceDiary/GetJceDiary')return{Url:'/Jce/Diary/Index'};
      if(path==='/Jce/Diary/GetSubjects')return[];
      throw new Error('Unexpected request '+path);
    },
    async request(){return new Response('<html></html>')}
  };
  return client;
}

test('years follow enrollment rather than the school catalog or existing scores',async()=>{
  const client=school(['current:1','older:4']);
  const dashboard=await loadDashboard(client,{year:'current',period:'current:1'});
  assert.deepEqual(dashboard.years.map(y=>y.id),['current','older']);
  assert.equal(dashboard.student,'Тестовый ученик');
  assert.deepEqual(dashboard.subjects,[]);
});

test('a year with enrollment in only one quarter is retained',async()=>{
  const client=school(['older:1']);
  assert.deepEqual((await studentYears(client,normalized)).map(y=>y.id),['older']);
  const olderChecks=client.calls.filter(c=>c.path==='/JceDiary/GetParallels'&&c.periodId.startsWith('older:'));
  assert.deepEqual(olderChecks.map(c=>c.periodId),['older:4','older:3','older:2','older:1']);
});

test('a parallel without an accessible student is not treated as enrollment',async()=>{
  assert.deepEqual(await studentYears(school(['current:1'],{noStudent:true}),normalized),[]);
});

test('the school response for an unassigned future quarter is handled as no enrollment',async()=>{
  const error=Object.assign(new Error('Не удалось загрузить список учеников для данного класса'),{status:502,code:'UPSTREAM'});
  assert.deepEqual(await studentYears(school(['current:4'],{studentError:error}),normalized),[]);
});

test('transport and authentication failures are not hidden as absent school years',async()=>{
  for(const error of [
    Object.assign(new Error('СУШ временно недоступен'),{status:502,code:'UPSTREAM'}),
    Object.assign(new Error('Сессия завершена'),{status:401,code:'SESSION'})
  ])await assert.rejects(studentYears(school([],{error}),normalized),e=>e===error);
});

test('a requested year outside the verified history is rejected',async()=>{
  const client=school(['current:1']);
  await assert.rejects(loadDashboard(client,{year:'unrelated'},['current']),e=>e.status===400);
  assert.equal(client.calls.some(c=>c.path==='/JceDiary/GetJceDiary'),false);
});

test('verified year cache stays in the authenticated session and is reused per student',async t=>{
  const secret='test-year-session-secret-'.repeat(3),originalFetch=globalThis.fetch;
  const a=school(['current:1','older:4']),b=school(['older:1']),clients={a,b};
  globalThis.fetch=async(url,init)=>{
    const client=clients[/student=(a|b)/.exec(init.headers.Cookie)?.[1]];
    assert(client);
    const path=new URL(url).pathname;
    if(path==='/Jce/Diary/Index')return new Response('<html></html>');
    try{
      const data=await client.json(path,Object.fromEntries(new URLSearchParams(init.body)));
      return Response.json({success:true,data});
    }catch(e){return Response.json({success:false,message:e.message})}
  };
  t.after(()=>globalThis.fetch=originalFetch);
  const session=student=>({host:'https://sms.ast.nis.edu.kz',cookies:{student},expires:Date.now()+60000});
  const request=(token,body)=>new Request('https://enis.example/api/dashboard',{method:'POST',headers:{origin:'https://enis.example','content-type':'application/json',cookie:'enis_session='+token},body:JSON.stringify(body)});
  const first=await handle(request(await seal(session('a'),secret),{year:'current',period:'current:1'}),{SESSION_SECRET:secret},'');
  assert.equal(first.status,200);
  assert.deepEqual((await first.json()).years.map(y=>y.id),['current','older']);
  const token=/enis_session=([^;]+)/.exec(first.headers.get('set-cookie'))[1],cached=await unseal(token,secret);
  assert.deepEqual(cached.yearIds,['current','older']);
  const before=a.calls.filter(c=>c.path==='/Ref/GetPeriods').length;
  const second=await handle(request(token,{year:'older',period:'older:4',yearIds:['unrelated']}),{SESSION_SECRET:secret},'');
  assert.equal(second.status,200);
  assert.equal(a.calls.filter(c=>c.path==='/Ref/GetPeriods').length-before,1);
  const other=await handle(request(await seal(session('b'),secret),{year:'older',period:'older:1'}),{SESSION_SECRET:secret},'');
  assert.equal(other.status,200);
  assert.deepEqual((await other.json()).years.map(y=>y.id),['older']);
});
