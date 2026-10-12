import { handle } from './server.js';
import { page } from './page.js';
export default { fetch(request, env = {}) { return handle(request, env, page); } };
