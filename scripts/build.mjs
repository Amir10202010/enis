import { mkdir,copyFile,writeFile,readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { page } from '../worker/page.js';
import { preparePage } from '../worker/server.js';
import { enhancePage } from '../worker/loading.js';
import { pwaFiles } from '../worker/pwa.js';
const deliveredPage=enhancePage(page);
const root=resolve(import.meta.dirname,'..');
// PWA files are embedded in the Worker bundle; icons travel as base64.
const pwaBundle='for(const f of '+JSON.stringify(pwaFiles(name=>readFileSync(resolve(root,'assets/icons',name)).toString('base64')))+')addStaticFile(f.path,f.binary?from64(f.body):f.body,f.type,f.cache);';
await mkdir(resolve(root,'dist/server'),{recursive:true});await mkdir(resolve(root,'dist/.openai'),{recursive:true});await mkdir(resolve(root,'public'),{recursive:true});
const server=await readFile(resolve(root,'worker/server.js'),'utf8');
// Only default is a Worker entrypoint; test helpers/constants are source-module exports.
const bundle=server.replace(/^export /gm,'')+'\nconst page='+JSON.stringify(deliveredPage)+';\n'+pwaBundle+'\nexport default { fetch(request,env={},context={}) { return handle(request,env,page,context); } };\n';
// The standalone Worker also hosts the DuelRoom Durable Object; Pages binds to it by script name.
await writeFile(resolve(root,'dist/server/index.js'),bundle+'export { DuelRoom };\n');
// Cloudflare Pages (enis.pages.dev) runs the same Worker as an advanced-mode _worker.js.
await mkdir(resolve(root,'dist/pages'),{recursive:true});await writeFile(resolve(root,'dist/pages/_worker.js'),bundle);
await copyFile(resolve(root,'.openai/hosting.json'),resolve(root,'dist/.openai/hosting.json'));
const rendered=await preparePage(deliveredPage);
await writeFile(resolve(root,'public/index.html'),rendered.html);
await mkdir(resolve(root,'public/assets'),{recursive:true});
for(const[path,font]of rendered.assets)await writeFile(resolve(root,'public'+path),font.bytes);
const worker=await import('../worker/index.js');
await writeFile(resolve(root,'public/favicon.svg'),await(await worker.default.fetch(new Request('http://localhost/favicon.svg'))).text());
const script=page.match(/<script>\n([\s\S]*?)<\/script>/)?.[1];if(!script)throw new Error('Client script missing');new Function(script);
console.log('Built standalone Worker and Vercel assets. Client syntax valid.');
