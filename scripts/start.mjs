import {createServer} from 'node:http';
import {brotliCompressSync,gzipSync,constants} from 'node:zlib';
import worker from '../worker/index.js';
const env={SESSION_SECRET:process.env.SESSION_SECRET,SUSH_RELAY_URL:process.env.SUSH_RELAY_URL,SUSH_RELAY_TOKEN:process.env.SUSH_RELAY_TOKEN};
if(!env.SESSION_SECRET||env.SESSION_SECRET.length<32)throw new Error('Set SESSION_SECRET to a random value of at least 32 characters.');
// Managed edges (Vercel, Workers) compress for us; a plain Node/Docker/Render server must do it itself.
// The HTML is ~84 KB raw and ~19 KB with brotli. Compressed static bodies are memoised by ETag.
const compressible=/^(?:text\/|application\/json|image\/svg\+xml)/,memo=new Map();
function encode(req,response,body){
  const type=response.headers.get('content-type')||'',accepted=String(req.headers['accept-encoding']||'');
  if(body.length<1024||!compressible.test(type)||response.headers.has('content-encoding'))return null;
  const method=/\bbr\b/.test(accepted)?'br':/\bgzip\b/.test(accepted)?'gzip':null;if(!method)return null;
  const etag=response.headers.get('etag'),key=etag&&method+etag;if(key&&memo.has(key))return{method,body:memo.get(key)};
  // Static bodies get maximum compression once; per-student JSON uses a fast level.
  const out=method==='br'?brotliCompressSync(body,{params:{[constants.BROTLI_PARAM_QUALITY]:etag?11:4,[constants.BROTLI_PARAM_SIZE_HINT]:body.length}}):gzipSync(body,{level:etag?9:5});
  if(key){if(memo.size>32)memo.clear();memo.set(key,out)}
  return{method,body:out};
}
const server=createServer(async(req,res)=>{
  try{
    if(req.url==='/healthz'&&req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end('{"ok":true}');return}
    let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>8192){res.writeHead(413);res.end('Request too large');return}chunks.push(chunk)}
    const body=Buffer.concat(chunks),proto=String(req.headers['x-forwarded-proto']||'http').split(',')[0].trim();
    const request=new Request(proto+'://'+req.headers.host+req.url,{method:req.method,headers:req.headers,...(body.length?{body}:{})});
    const response=await worker.fetch(request,env);
    const responseHeaders=Object.fromEntries(response.headers),cookies=response.headers.getSetCookie();if(cookies.length)responseHeaders['set-cookie']=cookies;
    const raw=Buffer.from(await response.arrayBuffer()),encoded=req.method==='HEAD'?null:encode(req,response,raw);
    if(compressible.test(response.headers.get('content-type')||''))responseHeaders.vary='Accept-Encoding';
    if(encoded){responseHeaders['content-encoding']=encoded.method;responseHeaders['content-length']=encoded.body.length}
    res.writeHead(response.status,responseHeaders);res.end(encoded?encoded.body:raw);
  }catch{res.writeHead(500,{'Cache-Control':'no-store'});res.end('Server error')}
});
server.requestTimeout=60000;server.headersTimeout=15000;server.keepAliveTimeout=5000;
server.listen(Number(process.env.PORT||3000),'0.0.0.0',()=>console.log('enis server ready'));
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{server.close(()=>process.exit(0));setTimeout(()=>process.exit(0),25000).unref()});
