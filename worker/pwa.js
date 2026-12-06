// Installable app (PWA): manifest, a small service worker and the icons in assets/icons.
// The service worker caches only the page shell, fonts and icons. API responses (grades) are never cached.

export const MANIFEST=JSON.stringify({
  name:'enis — твой дневник',short_name:'enis',lang:'ru',start_url:'/',scope:'/',display:'standalone',
  background_color:'#10131b',theme_color:'#10131b',
  icons:[
    {src:'/icons/icon-192.png',sizes:'192x192',type:'image/png',purpose:'any'},
    {src:'/icons/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any'},
    {src:'/icons/icon-maskable-512.png',sizes:'512x512',type:'image/png',purpose:'maskable'}
  ]
});

export const SERVICE_WORKER=`const CACHE='enis-shell-v1',SHELL=['/','/icons/favicon-64.png','/manifest.webmanifest','/icons/icon-192.png'];
self.addEventListener('install',event=>{event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',event=>{
  const request=event.request,url=new URL(request.url);
  if(request.method!=='GET'||url.origin!==location.origin||url.pathname.startsWith('/api/'))return;
  if(request.mode==='navigate'){event.respondWith(fetch(request).then(response=>{if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put('/',copy))}return response}).catch(()=>caches.match('/')));return}
  if(/^\\/(assets|icons)\\/|^\\/favicon\\.svg$/.test(url.pathname))event.respondWith(caches.match(request).then(hit=>hit||fetch(request).then(response=>{if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put(request,copy))}return response})));
});`;

export const ICONS=[['/icons/favicon-32.png','favicon-32.png'],['/icons/favicon-64.png','favicon-64.png'],['/icons/icon-192.png','icon-192.png'],['/icons/icon-512.png','icon-512.png'],['/icons/icon-maskable-512.png','icon-maskable-512.png'],['/icons/apple-touch-icon.png','apple-touch-icon.png']];

export const HEAD='<link rel="icon" type="image/png" sizes="32x32" href="/icons/favicon-32.png"><link rel="icon" type="image/png" sizes="64x64" href="/icons/favicon-64.png"><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"><meta name="apple-mobile-web-app-title" content="enis">';

// Files the server serves next to the page. readIcon(name) returns the PNG as base64; entries with
// binary:true carry base64 that the entry point decodes. /favicon.svg wraps the 64 px PNG for old links.
export function pwaFiles(readIcon){
  return[
    {path:'/manifest.webmanifest',body:MANIFEST,type:'application/manifest+json',cache:'public, max-age=86400'},
    {path:'/sw.js',body:SERVICE_WORKER,type:'text/javascript; charset=utf-8',cache:'no-cache'},
    {path:'/favicon.svg',body:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><image width="64" height="64" href="data:image/png;base64,'+readIcon('favicon-64.png')+'"/></svg>',type:'image/svg+xml',cache:'public, max-age=86400'},
    ...ICONS.map(([path,name])=>({path,body:readIcon(name),binary:true,type:'image/png',cache:'public, max-age=604800'}))
  ];
}
