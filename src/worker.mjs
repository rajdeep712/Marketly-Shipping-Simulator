import { openDatabase } from './db.mjs';
import { createShipping } from './shipments.mjs';
import { deliverWebhook } from './webhooks.mjs';

const { DATABASE_URL, APP_SECRET, WEBHOOK_URL, WEBHOOK_SECRET } = process.env;
if (!DATABASE_URL || !APP_SECRET || APP_SECRET.length < 32) {
  throw new Error('The worker needs the web service DATABASE_URL and APP_SECRET.');
}
if (Boolean(WEBHOOK_URL) !== Boolean(WEBHOOK_SECRET)) throw new Error('Set both WEBHOOK_URL and WEBHOOK_SECRET.');
if (WEBHOOK_URL) {
  const url = new URL(WEBHOOK_URL);
  if (WEBHOOK_SECRET.length < 32 || url.username || url.password ||
      !['http:', 'https:'].includes(url.protocol) ||
      (process.env.NODE_ENV === 'production' && url.protocol !== 'https:')) {
    throw new Error('Configure a valid webhook URL and a secret of at least 32 characters.');
  }
}

const db = await openDatabase({ url: DATABASE_URL });
const shipping = createShipping(db, {
  secret: APP_SECRET, webhookEnabled: Boolean(WEBHOOK_URL),
  marketlyWebhookOnly: Boolean(WEBHOOK_URL) && process.env.MARKETLY_WEBHOOK_ONLY !== 'false',
});
let active;
let stopping = false;
async function tick() {
  await shipping.runDue();
  for (let attempt = 0; WEBHOOK_URL && !stopping && attempt < 10; attempt++) {
    if (!await deliverWebhook(db, WEBHOOK_URL, WEBHOOK_SECRET)) break;
  }
}
function wake() {
  if (!stopping && !active) {
    active = tick().catch(error => console.error('Simulator worker:', error.message)).finally(() => { active = null; });
  }
}
const timer = setInterval(wake, 1000);
wake();
console.log('Shipping checkpoint worker running.');
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  await active;
  await db.close();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
