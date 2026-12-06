// Reproducible before/after benchmark on a synthetic school. It never contacts the real СУШ
// and uses no real credentials. Usage: npm run benchmark -- [git-ref] [school-latency-ms]
// The baseline defaults to the commit before the 2026-12 performance pass.
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {gzipSync,brotliCompressSync} from 'node:zlib';
import {createSchool} from '../tests/fixtures/school.mjs';

const root=resolve(import.meta.dirname,'..'),ref=process.argv[2]||'036a355',latency=Number(process.argv[3]||60);
const secret='synthetic-benchmark-secret-'.repeat(3),origin='https://enis.example';
const source=(rev,file)=>rev?execFileSync('git',['show',rev+':'+file],{cwd:root,encoding:'utf8'}):readFileSync(resolve(root,file),'utf8');
// A data: URL import is a fresh module instance: every scenario below starts with cold in-memory caches.
const fresh=code=>import('data:text/javascript;base64,'+Buffer.from(code+'\n//'+Math.random()).toString('base64'));
const pageOf=async rev=>{const page=(await fresh(source(rev,'worker/page.js'))).page;let loading=source(rev,'worker/loading.js');return(await fresh(loading)).enhancePage(page)};

function cookieJar(){const jar=new Map();return{header:()=>[...jar].map(([k,v])=>k+'='+v).join('; '),take(response){for(const c of response.headers.getSetCookie()){const [pair,...attrs]=c.split(';'),i=pair.indexOf('='),name=pair.slice(0,i),value=pair.slice(i+1);if(/max-age=0/i.test(attrs.join(';'))||!value)jar.delete(name);else jar.set(name,value)}}}}

async function scenario(rev){
  // sessionLock: СУШ serialises one student's concurrent requests (ASP.NET session lock, ~500 ms polling),
  // as measured on the real school in 2026-12.
  const school=createSchool({host:'https://sms.bench.nis.edu.kz',yearCount:24,enrolledYears:3,subjectCount:15,delay:latency,sessionLock:500});
  const original=globalThis.fetch;globalThis.fetch=school.fetch;
  try{
    const code=source(rev,'worker/server.js');
    const server=await fresh(code),jar=cookieJar();
    const token=await server.seal({id:'bench-session',host:school.host,cookies:{student:'bench'},expires:Date.now()+6*3600e3},secret);
    jar.take(new Response(null,{headers:{'set-cookie':'enis_session='+token}}));
    const call=async(srv,body,path='/api/dashboard')=>{const before=school.calls.length,start=performance.now();const r=await srv.handle(new Request(origin+path,{method:'POST',headers:{origin,'content-type':'application/json',cookie:jar.header()},body:JSON.stringify(body)}),{SESSION_SECRET:secret},'',{waitUntil(){}});jar.take(r);const json=await r.json();if(r.status!==200)throw new Error(path+' '+r.status+' '+json.message);return{ms:Math.round(performance.now()-start),school:school.calls.length-before,json}};
    const first=await call(server,{summary:true});
    // All subject details, loaded the way the browser does (2 in flight; the old client used 1).
    const tokens=first.json.subjects.filter(x=>x.detailsToken).map(x=>x.detailsToken),detailStart=performance.now(),detailBefore=school.calls.length;
    const inFlight=rev?1:2;await Promise.all(Array.from({length:inFlight},async()=>{while(tokens.length)await call(server,{token:tokens.shift()},'/api/subject')}));
    const details={ms:Math.round(performance.now()-detailStart),school:school.calls.length-detailBefore};
    const years=await call(server,{},'/api/years');
    const sw=await call(server,{year:first.json.year,period:first.json.periods.find(p=>p.id!==first.json.period).id,summary:true});
    // Returning later to a different (cold) server instance with the cookies the browser kept.
    const cold=await fresh(code);
    const returning=await call(cold,{summary:true});
    const coldSwitch=await call(cold,{year:first.json.year,period:first.json.periods.find(p=>p.id!==first.json.period&&p.id!==sw.json.period).id,summary:true});
    return{firstDiary:first,allSubjectDetails:details,yearHistory:years,quarterSwitchWarm:sw,returningColdInstance:returning,quarterSwitchColdInstance:coldSwitch};
  }finally{globalThis.fetch=original}
}

const row=r=>({ms:r.ms,schoolRequests:r.school});
const [before,after]=[await scenario(ref),await scenario(null)];
const htmlBytes=async rev=>{const server=await fresh(source(rev,'worker/server.js')),page=await pageOf(rev),{html}=await server.preparePage(page);return{raw:Buffer.byteLength(html),gzip:gzipSync(html,{level:9}).length,brotli:brotliCompressSync(html).length}};
const result={kind:'synthetic school, simulated '+latency+' ms per school request with a per-student session lock; not a real-СУШ capacity measurement',baseline:ref,scenarios:{}};
for(const key of Object.keys(before)){const b=row(before[key]),a=row(after[key]);result.scenarios[key]={before:b,after:a,speedup:Number((b.ms/Math.max(1,a.ms)).toFixed(2))}}
result.html={before:await htmlBytes(ref),after:await htmlBytes(null)};
console.log(JSON.stringify(result,null,2));
