import worker from '../worker/index.js';
export default async function handler(req,res){
  const proto=req.headers['x-forwarded-proto']||'https',host=req.headers['x-forwarded-host']||req.headers.host;
  const headers=new Headers();
  for(const[name,value]of Object.entries(req.headers))if(value)headers.set(name,Array.isArray(value)?value.join(','):value);
  let body;
  if(!['GET','HEAD'].includes(req.method)){
    if(req.body!==undefined)body=typeof req.body==='string'||Buffer.isBuffer(req.body)?req.body:JSON.stringify(req.body);
    else{const chunks=[];for await(const chunk of req)chunks.push(chunk);body=Buffer.concat(chunks)}
  }
  const url=new URL(req.url,proto+'://'+host),route=url.searchParams.get('route');
  if(route){url.pathname='/api/'+route;url.searchParams.delete('route')}
  const response=await worker.fetch(new Request(url,{method:req.method,headers,body}),{SESSION_SECRET:process.env.SESSION_SECRET,SUSH_RELAY_URL:process.env.SUSH_RELAY_URL,SUSH_RELAY_TOKEN:process.env.SUSH_RELAY_TOKEN});
  res.statusCode=response.status;
  response.headers.forEach((value,name)=>res.setHeader(name,value));
  const cookies=response.headers.getSetCookie();if(cookies.length)res.setHeader('set-cookie',cookies);
  res.end(Buffer.from(await response.arrayBuffer()));
}
