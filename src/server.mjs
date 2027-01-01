import { openDatabase } from './db.mjs';
import { createShipping, sign } from './shipments.mjs';
import { makeApp } from './app.mjs';
import { deliverWebhook } from './webhooks.mjs';

const env = process.env;
const port = Number(env.PORT || 4100);
const publicUrl = new URL(env.PUBLIC_BASE_URL || env.RENDER_EXTERNAL_URL || 'http://localhost:' + port);
const production = env.NODE_ENV === 'production';
if (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password
    || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
  throw new Error('PUBLIC_BASE_URL must be an HTTP(S) origin without a path.');
}
if (env.APP_SECRET?.length < 32 || !env.APP_SECRET || env.OPERATOR_PASSWORD?.length < 12 || !env.OPERATOR_PASSWORD) {
  throw new Error('Set APP_SECRET (at least 32 characters) and OPERATOR_PASSWORD (at least 12 characters).');
}
if (production && (!env.DATABASE_URL || publicUrl.protocol !== 'https:')) {
  throw new Error('Production requires DATABASE_URL and an HTTPS PUBLIC_BASE_URL or RENDER_EXTERNAL_URL.');
}
if (Boolean(env.WEBHOOK_URL) !== Boolean(env.WEBHOOK_SECRET)) {
  throw new Error('Set both WEBHOOK_URL and WEBHOOK_SECRET or leave both empty.');
}
if (env.WEBHOOK_URL) {
  const url = new URL(env.WEBHOOK_URL);
  if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)
      || env.WEBHOOK_SECRET.length < 32 || (production && url.protocol !== 'https:')) {
    throw new Error('Set a valid webhook URL and a secret of at least 32 characters. Production requires HTTPS.');
  }
}

const db = await openDatabase({ url: env.DATABASE_URL, directory: env.DATA_DIR || '.data/postgres' });
const demoHookSecret = !env.WEBHOOK_URL && env.DEMO_WEBHOOK_RECEIVER !== 'false'
  ? sign(env.APP_SECRET, 'local-demo-webhook') : undefined;
const hookUrl = env.WEBHOOK_URL || (demoHookSecret && 'http://127.0.0.1:' + port + '/hooks/demo-shipping');
const hookSecret = env.WEBHOOK_SECRET || demoHookSecret;
const shipping = createShipping(db, { secret: env.APP_SECRET, webhookEnabled: Boolean(hookUrl), marketlyWebhookOnly: Boolean(env.WEBHOOK_URL) && env.MARKETLY_WEBHOOK_ONLY !== 'false' });
const app = makeApp({ db, shipping, secret: env.APP_SECRET, password: env.OPERATOR_PASSWORD, baseUrl: publicUrl.origin, demoHookSecret });
const server = app.listen(port, '0.0.0.0', () => console.log('Courier simulator listening on port ' + port));

let pending = null;
async function work() {
  await shipping.runDue();
  if (hookUrl) {
    for (let i = 0; i < 10 && !stopping; i++) {
      if (!await deliverWebhook(db, hookUrl, hookSecret)) break;
    }
  }
}
let stopping = false;
function tick() {
  if (!pending && !stopping) {
    pending = work().catch(error => console.error('Simulator worker:', error.message)).finally(() => { pending = null; });
  }
}
const timer = env.RUN_BACKGROUND_WORKER !== 'false' ? setInterval(tick, 1000) : null;
if (timer) tick();

async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await Promise.all([pending, new Promise(resolve => server.close(resolve))]);
  await db.close();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
