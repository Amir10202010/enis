import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {schoolIdentity,startLogin,handle} from '../worker/server.js';
import {allowedTarget,createRelay} from '../scripts/relay.mjs';
const secret='test-secret-for-login-flow'.repeat(3);
test('city comes from the actual school title, including different campuses',()=>{assert.equal(schoolIdentity('Система управления школой (НИШ Астана-Нура)','').city,'Астана');assert.equal(schoolIdentity('СУШ НИШ Шымкент-Каратау','').city,'Шымкент');assert.equal(schoolIdentity('НИШ Кызылорда','').city,'Кызылорда');assert.equal(schoolIdentity('Unknown school','').city,'')});
test('preflight preserves required Google challenge returned as success false and uses GET',async()=>{
  const original=globalThis.fetch,calls=[];globalThis.fetch=async(url,init)=>{calls.push({url:String(url),method:init.method});return new Response(String(url).includes('RefreshRestoreCaptcha')?JSON.stringify({success:false,message:'Введите капчу',data:{captchaType:2,captchaData:'public-site-key'}}):'var IpFromKazakhstan = \'False\' == \'True\'; "FullName":"Система управления школой (НИШ Астана-Нура)"')};
  try{const info=await startLogin('https://sms.ast.nis.edu.kz');assert.equal(info.challenge.type,2);assert.equal(info.school.city,'Астана');assert.equal(calls[1].method,'GET')}finally{globalThis.fetch=original}
});
test('login failure keeps the specific school message and exposes challenge rather than masking it',async()=>{
  const original=globalThis.fetch;globalThis.fetch=async(url)=>new Response(String(url).includes('LogOn')?JSON.stringify({success:false,message:'Неверный пароль',data:{captchaType:1,captchaData:'dGVzdA=='}}):'login');
  try{const req=new Request('https://enis.test/api/login',{method:'POST',headers:{origin:'https://enis.test','content-type':'application/json'},body:JSON.stringify({iin:'000000000000',password:'test-only',school:'https://sms.ast.nis.edu.kz'})});const r=await handle(req,{SESSION_SECRET:secret},'');const body=await r.json();assert.equal(r.status,409);assert.equal(body.message,'Неверный пароль');assert.equal(body.code,'CHALLENGE');assert.equal(body.challenge.type,1);assert.match(r.headers.get('set-cookie'),/enis_login=.*HttpOnly/)}finally{globalThis.fetch=original}
});
test('relay accepts only exact school API routes and rejects arbitrary URLs',()=>{assert(allowedTarget('https://sms.ast.nis.edu.kz/Jce/Diary/GetSubjects','POST'));for(const path of ['https://example.com/root','http://sms.ast.nis.edu.kz/root','https://sms.ast.nis.edu.kz/root/Account/ChangePassword','https://sms.ast.nis.edu.kz/anything'])assert(!allowedTarget(path,'POST'));assert(!allowedTarget('https://sms.ast.nis.edu.kz/root','DELETE'))});
test('relay rejects requests without its secret before any upstream request',async()=>{const server=createRelay(secret);server.listen(0,'127.0.0.1');await once(server,'listening');try{const response=await fetch('http://127.0.0.1:'+server.address().port+'/relay',{method:'POST',body:'{}'});assert.equal(response.status,403)}finally{await new Promise(resolve=>server.close(resolve))}});
