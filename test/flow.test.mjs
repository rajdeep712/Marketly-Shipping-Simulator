import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { parse, resolve } from 'node:path';
import { openDatabase } from '../src/db.mjs';
import { directorySize, pincode, quote, plan } from '../src/lanes.mjs';
import { createShipping, sign } from '../src/shipments.mjs';
import { makeApp } from '../src/app.mjs';
import { deliverWebhook } from '../src/webhooks.mjs';

const request = {
  originPin: '560001', destinationPin: '110001',
  weightGrams: 500, lengthCm: 20, widthCm: 15, heightCm: 10,
  service: 'standard', mode: 'demo', orderReference: 'ORD-TEST'
};
const secret = 'test secret used only in the isolated test database';
const password = 'test operator password';

async function listen(app) {
  const server = createServer(app);
  await new Promise((done, fail) => server.listen(0, '127.0.0.1', done).once('error', fail));
  return { url: 'http://127.0.0.1:' + server.address().port, stop: () => new Promise(done => server.close(done)) };
}

const quoteRoute = (input, now, options = {}) => quote(input, now, {
  ...options, roadDistance: async () => ({ km: 2029.0212 })
});

test('quotes valid routes and schedules real-time delivery around the promised date', async () => {
  assert.ok(directorySize > 19000);
  assert.match(pincode('560001').district, /Bengaluru|Bangalore/);
  assert.throws(() => pincode('000000'), { status: 422 });
  const now = Date.parse('2026-12-28T09:00:00+05:30');
  const route = await quoteRoute(request, now);
  assert.equal(route.chargeableGrams, 1000);
  assert.ok(route.rates[1].amountPaise > route.rates[0].amountPaise);
  const onTime = plan(route, route.rates[0], 'real-time', now, 'on-time');
  const early = plan(route, route.rates[0], 'real-time', now, 'early');
  const late = plan(route, route.rates[0], 'real-time', now, 'late');
  assert.equal(onTime.eta.toISOString(), route.rates[0].promiseAt);
  assert.ok(early.eta < onTime.eta && late.eta > onTime.eta);
  assert.ok(onTime.timeline.some(scan => scan.status === 'LINEHAUL'));
});

test('reopens persisted shipments and verifies scanner, labels, PIN lockout and signed webhook', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'marketly-shipping-test-'));
  const databasePath = join(directory, 'pgdata');
  let db;
  let web;
  let receiver;
  try {
    const options = { secret, webhookEnabled: true, quoteRoute };
    const now = new Date();
    db = await openDatabase({ directory: databasePath });
    const awb = await createShipping(db, options).book(request, now.getTime());
    await db.close();
    db = await openDatabase({ directory: databasePath });
    const shipping = createShipping(db, options);
    const shipment = await shipping.get(awb);
    assert.equal(shipment.status, 'BOOKED');
    assert.equal((await shipping.recipient(shipment.recipient_token)).pin, null);
    assert.equal(await shipping.runDue(new Date(now.getTime() + 30000)), 1);
    assert.equal(await shipping.runDue(new Date(now.getTime() + 60000)), 0);
    assert.equal((await shipping.get(awb)).status, 'OUT_FOR_DELIVERY');
    const { pin } = await shipping.recipient(shipment.recipient_token);
    assert.match(pin, /^\d{6}$/);

    const quoteApiToken = 'isolated-integration-secret-32-characters';
    const app = makeApp({ shipping, db, quoteRoute, quoteApiToken, secret, password, baseUrl: 'https://shipping.example.test' });
    web = await listen(app);
    const requestQuote = (token, path = '/api/quotes') => fetch(web.url + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(request)
    });
    assert.equal((await requestQuote('incorrect')).status, 401);
    assert.equal((await requestQuote(quoteApiToken)).status, 200);
    assert.equal((await requestQuote(quoteApiToken, '/api/shipments')).status, 401);
    const post = (url, data, cookie) => fetch(web.url + url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(data)
    });
    assert.equal((await post('/api/shipments/' + awb + '/deliver', { pin })).status, 401);
    const login = await post('/api/login', { password });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal(login.status, 200);

    for (const url of ['/scan', '/label/' + awb, '/recipient/' + shipment.recipient_token, '/vendor/zxing.js']) {
      assert.equal((await fetch(web.url + url)).status, 200, url);
    }
    for (const format of ['qr', 'barcode']) {
      const image = await fetch(web.url + '/api/shipments/' + awb + '/' + format, { headers: { Cookie: cookie } });
      assert.equal(image.headers.get('content-type'), 'image/png');
      assert.equal(Buffer.from(await image.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
    }
    const otherPin = pin === '000000' ? '111111' : '000000';
    const deliveryUrl = '/api/shipments/' + awb + '/deliver';
    for (let attempt = 1; attempt <= 5; attempt++) {
      assert.equal((await post(deliveryUrl, { pin: otherPin }, cookie)).status, attempt === 5 ? 429 : 422);
    }
    assert.equal((await post(deliveryUrl, { pin }, cookie)).status, 429);
    await db.query("UPDATE shipments SET pin_locked_until=NOW() - INTERVAL '1 second' WHERE awb=$1", [awb]);
    const deliveries = await Promise.all([post(deliveryUrl, { pin }, cookie), post(deliveryUrl, { pin }, cookie)]);
    assert.deepEqual(deliveries.map(r => r.status).sort(), [200, 409]);
    assert.equal((await shipping.recipient(shipment.recipient_token)).pin, null);
    assert.equal((await shipping.get(awb)).scans.filter(scan => scan.status === 'DELIVERED').length, 1);

    const received = [];
    receiver = await listen(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      received.push({ payload, signature: req.headers['x-shipping-signature'],
        expected: sign(secret, req.headers['x-shipping-timestamp'] + '.' + raw) });
      res.writeHead(204).end();
    });
    while (await deliverWebhook(db, receiver.url, secret)) { /* drain queued events */ }
    assert.deepEqual(received.map(event => event.payload.sequence), [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.ok(received.every(event => event.signature === event.expected));
    assert.equal(received.at(-1).payload.status, 'DELIVERED');
  } finally {
    await web?.stop();
    await receiver?.stop();
    await db?.close();
    // Only remove the exact temporary directory created by this test.
    const target = resolve(directory);
    assert.equal(parse(target).dir.toLowerCase(), resolve(tmpdir()).toLowerCase());
    assert.match(parse(target).base, /^marketly-shipping-test-[a-z0-9]+$/i);
    await rm(target, { recursive: true, force: true });
  }
});
