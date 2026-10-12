import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {schoolHost} from '../worker/server.js';

const allowed=/^\/(?:root(?:\/Account\/(?:Login|LogOn|RefreshRestoreCaptcha))?|Ref\/(?:GetSchoolYears|GetPeriods)|JceDiary\/(?:GetParallels|GetKlasses|GetStudents|GetJceDiary)|Jce\/Diary\/(?:Index|GetSubjects|GetResultByEvalution|GetScaleItems))\/?$/i;
export function allowedTarget(value,method){try{const u=new URL(value);return schoolHost(u.origin)===u.origin&&allowed.test(u.pathname)&&['GET','POST'].includes(method)&&u.href.length<=20000}catch{return false}}
export function createRelay(token){
  if(!token||token.length<32)throw new Error('SUSH_RELAY_TOKEN must contain at least 32 characters.');
  let inflight=0;
  const key=Buffer.from('Bearer '+token);
  return createServer(async(req,res)=>{
    const supplied=Buffer.from(req.headers.authorization||'');
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
    if(req.url!=='/relay'||req.method!=='POST'||supplied.length!==key.length||!timingSafeEqual(supplied,key)){res.writeHead(403);res.end();return}
    if(inflight>=12){res.writeHead(429);res.end();return}
    inflight++;
    try{
      let raw='';for await(const chunk of req){raw+=chunk;if(raw.length>32768)throw new Error('Too large')}
      const input=JSON.parse(raw);
      if(!allowedTarget(input.url,input.method)||typeof input.headers!=='object')throw new Error('Invalid destination');
      const headers={};for(const field of ['User-Agent','X-Requested-With','Referer','Cookie','Content-Type'])if(typeof input.headers[field]==='string')headers[field]=input.headers[field];
      const response=await fetch(input.url,{method:input.method,headers,body:input.method==='POST'?String(input.body||''):undefined,redirect:'manual',signal:AbortSignal.timeout(18000)});
      const body=await response.text();if(body.length>2000000)throw new Error('Too large');
      const filtered={};for(const field of ['content-type','location'])if(response.headers.has(field))filtered[field]=response.headers.get(field);
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({status:response.status,body,headers:filtered,cookies:response.headers.getSetCookie()}));
    }catch{res.writeHead(502);res.end('{"message":"Upstream unavailable"}')}finally{inflight--}
  });
}
if(import.meta.url===new URL(process.argv[1], 'file:').href||process.argv[1]?.replace(/\\/g,'/').endsWith('/scripts/relay.mjs')){
  let token=process.env.SUSH_RELAY_TOKEN;
  if(process.argv.includes('--stdin')){
    console.log('Ready for relay secret on stdin (input is hidden).');
    if(process.stdin.isTTY)process.stdin.setRawMode(true);
    token=await new Promise((resolve,reject)=>{let value='';const read=chunk=>{value+=chunk;if(value.includes('\n')||value.includes('\r')){process.stdin.off('data',read);if(process.stdin.isTTY)process.stdin.setRawMode(false);process.stdin.pause();resolve(value.trim())}if(value.length>1024)reject(new Error('Invalid secret'))};process.stdin.on('data',read);process.stdin.resume()});
  }
  const server=createRelay(token),port=Number(process.env.RELAY_PORT||3001);
  server.listen(port,'127.0.0.1',()=>console.log('Protected relay listening on 127.0.0.1:'+port));
}
