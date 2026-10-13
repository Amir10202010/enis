import { handle } from './server.js';
import { page } from './page.js';
import { enhancePage } from './loading.js';
const deliveredPage=enhancePage(page);
export default { fetch(request, env = {}, context = {}) { return handle(request, env, deliveredPage, context); } };
