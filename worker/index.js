import { handle, addStaticFile } from './server.js';
import { page } from './page.js';
import { enhancePage } from './loading.js';
import { pwaFiles } from './pwa.js';
import { readFileSync } from 'node:fs';
const deliveredPage=enhancePage(page);
for(const file of pwaFiles(name=>readFileSync(new URL('../assets/icons/'+name,import.meta.url)).toString('base64')))addStaticFile(file.path,file.binary?Buffer.from(file.body,'base64'):file.body,file.type,file.cache);
export default { fetch(request, env = {}, context = {}) { return handle(request, env, deliveredPage, context); } };
