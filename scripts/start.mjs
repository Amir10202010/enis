import {createServer} from 'node:http';
import worker from '../worker/index.js';
const env={SESSION_SECRET:process.env.SESSION_SECRET,SUSH_RELAY_URL:process.env.SUSH_RELAY_URL,SUSH_RELAY_TOKEN:process.env.SUSH_RELAY_TOKEN};
if(!env.SESSION_SECRET||env.SESSION_SECRET.length<32)throw new Error('Set SESSION_SECRET to a random value of at least 32 characters.');
const server=createServer(async(req,res)=>{
  try{
    if(req.url==='/healthz'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end('{"ok":true}');return}
    let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>8192){res.writeHead(413);res.end('Request too large');return}chunks.push(chunk)}
    const body=Buffer.concat(chunks),proto=String(req.headers['x-forwarded-proto']||'http').split(',')[0].trim();
    const request=new Request(proto+'://'+req.headers.host+req.url,{method:req.method,headers:req.headers,...(body.length?{body}:{})});
    const response=await worker.fetch(request,env);
    const responseHeaders=Object.fromEntries(response.headers),cookies=response.headers.getSetCookie();if(cookies.length)responseHeaders['set-cookie']=cookies;
    res.writeHead(response.status,responseHeaders);res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500,{'Cache-Control':'no-store'});res.end('Server error')}
});
server.requestTimeout=60000;server.headersTimeout=15000;server.keepAliveTimeout=5000;
server.listen(Number(process.env.PORT||3000),'0.0.0.0',()=>console.log('enis server ready'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),25000).unref()});
