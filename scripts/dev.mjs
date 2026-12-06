import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// Local development only: keep one random secret across restarts so a dev sign-in survives code reloads.
function devSecret(){const file=join(tmpdir(),'enis-dev-session-secret');try{const value=readFileSync(file,'utf8').trim();if(value.length>=32)return value}catch{}const value=randomBytes(32).toString('hex');writeFileSync(file,value,{mode:0o600});return value}
const env={SESSION_SECRET:process.env.SESSION_SECRET||devSecret(),ENIS_TIMING:process.env.ENIS_TIMING||'1'};
const server=createServer(async(req,res)=>{
  try{
    const {default:worker}=await import('../worker/index.js');
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=Buffer.concat(chunks);
    const response=await worker.fetch(new Request('http://'+req.headers.host+req.url,{method:req.method,headers:req.headers,...(body.length?{body}:{})}),env);
    const responseHeaders=Object.fromEntries(response.headers),cookies=response.headers.getSetCookie();if(cookies.length)responseHeaders['set-cookie']=cookies;
    res.writeHead(response.status,responseHeaders);res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500);res.end('Server error')}
});
const port=Number(process.env.PORT||3000);server.listen(port,'127.0.0.1',()=>console.log('Local: http://127.0.0.1:'+port));
