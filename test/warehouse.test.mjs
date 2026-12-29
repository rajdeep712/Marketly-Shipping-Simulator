import { quote } from '../src/lanes.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDatabase } from '../src/db.mjs';
import { createShipping } from '../src/shipments.mjs';
import { makeApp } from '../src/app.mjs';
import { deliverWebhook } from '../src/webhooks.mjs';

const quoteRoute = (input, now, options = {}) => quote(input, now, {
  ...options, roadDistance: async () => ({ km: 2029.0212 })
});

test('accelerated seller split, packing, handover, hub scans, delivery, RTO and webhook receipts', async () => {
  const db = await openDatabase();
  const secret = 'isolated deterministic testing credentials';
  const shipping = createShipping(db, { secret, webhookEnabled: true, quoteRoute });
  const password = 'isolated-demo-password';
  const app = makeApp({ shipping, db, quoteRoute, password, secret, baseUrl: 'http://localhost', demoHookSecret: secret });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  let cookie;
  const dump = (step, value) => console.log(JSON.stringify({step, result: value}));
  async function request(path, input, status = 200) {
    const response = await fetch(url + path, { headers: { cookie: cookie || '',
      ...(input ? { 'content-type': 'application/json' } : {}) }, ...(input ? { method: 'POST', body: JSON.stringify(input) } : {}) });
    assert.equal(response.status, status, path);
    if (path === '/api/login') cookie = response.headers.get('set-cookie').split(';')[0];
    if (response.headers.get('content-type')?.includes('image/png')) {
      assert.equal(Buffer.from(await response.arrayBuffer()).subarray(1, 4).toString(), 'PNG');
      return;
    }
    return response.json();
  }

  try {
    await request('/api/login', { password });
    const data = { orderReference: 'DEMO-CART', originPin: '560001', destinationPin: '110001', weightGrams: 501, service: 'standard', mode: 'demo' };
    const rate = await request('/api/quotes', data);
    assert.equal(rate.chargeableGrams, 1000);
    await request('/api/quotes', { ...data, weightGrams: undefined }, 422);
    await request('/api/quotes', { ...data, lengthCm: 10 }, 422);
    dump('weight-only quote', rate);
    const split = await request('/api/demo-cart', data, 201);
    const extra = await request('/api/shipments', { ...data, orderReference: 'EXTRA', sellerReference: 'DEMO-SELLER-1', warehouse: true }, 201);
    const path = awb => '/api/shipments/' + awb;
    const action = (awb, name, input = {}, status = 200) => request(path(awb) + '/warehouse/' + name, input, status);
    const get = awb => request(path(awb));
    const first = await get(split.awbs[0]);
    const second = await get(split.awbs[1]);
    assert.notEqual(first.details.sellerReference, second.details.sellerReference);
    assert.ok(split.awbs.every(awb => awb.startsWith('NEW')));
    const awbs = [];
    for (const [index, ref] of [...split.awbs, extra.awb].entries()) {
      const accepted = await action(ref, 'accept', index === 1 ? { cancelSkus: ['DEMO-TEE-BLU-M'] } : {});
      assert.equal(accepted.status, 'CONFIRMED');
      const { awb } = accepted;
      awbs.push(awb);
      await action(awb, 'pick');
      await action(awb, 'sku', { code: 'WRONG-VARIANT' }, 422);
      await action(awb, 'pack', { bag: 'BAG-' + index, seal: 'SEAL-' + index }, 409);
      for (const line of (await get(awb)).details.lines) {
        for (let unit = 0; unit < line.quantity; unit++) await action(awb, 'sku', { code: line.ean });
      }
      if (index > 0) await action(awb, 'pack', { bag: 'BAG-0', seal: 'ANOTHER-SEAL' }, 409);
      assert.equal((await action(awb, 'pack', { bag: 'BAG-' + index, seal: 'SEAL-' + index })).status, 'READY_TO_SHIP');
      await request(path(awb) + '/barcode');
      await request(path(awb) + '/barcode?order=1');
      await request(path(awb) + '/qr');
      dump('seller accept / QC / label', { awb, seller: (await get(awb)).details.sellerReference, bag: 'BAG-' + index });
    }
    await request('/api/manifests', { awbs: awbs.slice(0, 2) }, 409);
    const batch = await request('/api/manifests', { awbs: [awbs[0], awbs[2]] }, 201);
    const solo = await request('/api/manifests', { awbs: [awbs[1]] }, 201);
    for (const manifest of [batch, solo]) {
      const { pickupCode } = await request('/api/manifests/' + manifest.id);
      const pickup = pin => request('/api/manifests/' + manifest.id + '/pickup', { pin });
      await request('/api/manifests/' + manifest.id + '/barcode');
      await request('/api/manifests/' + manifest.id + '/pickup', { pin: pickupCode }, 409);
      for (const awb of manifest.awbs) await action(awb, 'scan-out', { code: awb });
      await request('/api/manifests/' + manifest.id + '/pickup', { pin: pickupCode === '0000' ? '1111' : '0000' }, 422);
      assert.equal((await pickup(pickupCode)).status, 'PICKED_UP');
      dump('manifest handed over', manifest);
    }
    const tick = () => shipping.runDue(new Date(Date.now() + 30000));
    await tick();
    for (const awb of awbs) {
      const shipment = await get(awb);
      assert.equal(shipment.status, 'OUT_FOR_DELIVERY');
      assert.ok(shipment.scans.some(scan => scan.status === 'MOTHER_HUB'));
      dump('automated hub timeline', { awb, scans: shipment.scans.map(({ status, location }) => ({ status, location })) });
    }
    for (let i = 1; i <= 3; i++) {
      const result = await action(awbs[1], 'failed', { reason: 'Recipient unavailable' });
      assert.equal(result.status, i < 3 ? 'DELIVERY_FAILED' : 'RTO');
      await tick();
    }
    for (const awb of [awbs[0], awbs[2]]) {
      const { recipient_token: token } = await get(awb);
      const { pin } = await request('/api/recipient/' + token);
      const wrong = pin === '000000' ? '111111' : '000000';
      await request(path(awb) + '/deliver', { pin: wrong }, 422);
      assert.equal((await request(path(awb) + '/deliver', { pin })).status, 'DELIVERED');
      dump('delivery PIN accepted', { awb, status: 'DELIVERED' });
    }
    await action(awbs[2], 'return');
    await tick();
    for (const [awb, result] of [[awbs[1], 'pass'], [awbs[2], 'fail']]) {
      const before = await get(awb);
      const { returnAwb, seal } = before.details;
      await request(path(awb) + '/qr?return=1');
      await request(path(awb) + '/barcode?return=1');
      assert.equal((await request('/api/returns/' + returnAwb)).awb, awb);
      await action(awb, 'return-qc', { code: returnAwb, seal: 'WRONG-SEAL', result }, 422);
      await action(awb, 'return-qc', { code: returnAwb, seal, result });
      const after = await get(awb);
      assert.equal(after.status, 'RETURNED');
      assert.equal(after.details.lines[0].stock - before.details.lines[0].stock, result === 'pass' ? before.details.lines[0].quantity : 0);
      await action(awb, 'return-qc', { code: returnAwb, seal, result }, 409);
      dump('return checked', { awb, returnAwb, result, status: after.status });
    }
    const invalid = await fetch(url + '/hooks/demo-shipping', { method: 'POST',
      headers: {'content-type':'application/json'}, body: '{}' });
    assert.equal(invalid.status, 401);
    while (await deliverWebhook(db, url + '/hooks/demo-shipping', secret)) { /* drain */ }
    const logs = await request('/api/webhook-log');
    const expected = await db.query('SELECT count(*)::int AS count FROM webhook_outbox WHERE sent_at IS NOT NULL');
    assert.equal(logs.length, expected.rows[0].count);
    assert.ok(logs.some(event => event.body.status === 'DELIVERED'));
    assert.ok(logs.some(event => event.body.status === 'RTO'));
    const order = await db.query(`SELECT received_at, body FROM webhook_inbox ORDER BY received_at`);
    const grouped = Map.groupBy(order.rows, row => row.body.shipmentId);
    for (const rows of grouped.values()) assert.deepEqual(rows.map(row => row.body.sequence), rows.map((_, index) => index));
    dump('signed webhook result', { received: logs.length, unsignedResponse: invalid.status, ordered: true });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
