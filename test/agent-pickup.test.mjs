import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { openDatabase } from '../src/db.mjs';
import { makeApp } from '../src/app.mjs';
import { createShipping } from '../src/shipments.mjs';
import { hashAgentPassword } from '../src/pickup-agents.mjs';

test('only a pickup agent can claim a Marketly handover, with one durable receipt', async () => {
  const db = await openDatabase();
  const secret = 'isolated agent pickup test secret';
  const token = 'isolated marketly API token for agent test';
  const shipping = createShipping(db, { secret, webhookEnabled: true, marketlyWebhookOnly: true });
  const app = makeApp({ shipping, db, secret, baseUrl: 'http://localhost', password: 'operator-for-test', quoteApiToken: token });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const sellerReference = 'test-seller';
  const id = 'MKM123456ABCDEF';
  async function call(path, status, { cookie, body, service, method } = {}) {
    const response = await fetch(origin + path, { method: method ?? (body ? 'POST' : 'GET'), headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { cookie } : {}),
      ...(service ? { Authorization: 'Bearer ' + token } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(response.status, status, path);
    return { data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  try {
    const hash = await hashAgentPassword('strong-test-password');
    await db.query('INSERT INTO pickup_agents (id,username,display_name,password_hash) VALUES ($1,$2,$3,$4),($5,$6,$7,$4)',
      ['AGT-ONE', 'first.agent', 'First Agent', hash, 'AGT-TWO', 'second.agent', 'Second Agent']);
    const booking = { originPin: '560001', destinationPin: '560002', weightGrams: 500, lines: [{ sku: 'TEST', quantity: 1 }],
      quote: { originPin: '560001', destinationPin: '560002', weightGrams: 500, chargeableGrams: 500,
        amountPaise: 4000, promiseAt: new Date(Date.now() + 86400000).toISOString(), service: 'standard' }
    };
    const draft = { orderReference: 'pickup-test-order', sellerReference };
    const { awb } = await shipping.syncMarketlyShipment({ ...draft, status: 'NEW', booking });
    await shipping.syncMarketlyShipment({ ...draft, status: 'READY_TO_SHIP', bagSerial: 'BAG-1234567890ABCDEF' });
    await call('/api/marketly/manifests', 200, { service: true, method: 'PUT', body: { manifestId: id, sellerReference, awbs: [awb] } });
    const statusPath = '/api/marketly/manifests/' + id + '/pickup?sellerReference=' + sellerReference;
    await call(statusPath, 401);
    await call(statusPath.replace(sellerReference, 'unrelated'), 404, { service: true });
    const qrPath = '/api/marketly/manifests/' + id + '/pickup-qr';
    const issue = () => call(qrPath, 200, { service: true, body: { sellerReference } });
    const { data: expired } = await issue();
    assert.ok(Date.parse(expired.expiresAt) > Date.now() + 175000);
    await db.query("UPDATE marketly_manifests SET pickup_qr_expires_at=NOW() - INTERVAL '1 second' WHERE id=$1", [id]);
    const { data: fresh } = await issue();
    const { data: { code: pickupCode } } = await issue();
    await call('/api/agent/pickup', 401, { body: { code: pickupCode } });
    const { cookie: operator } = await call('/api/login', 200, { body: { password: 'operator-for-test' } });
    await call('/api/agent/pickup', 401, { cookie: operator, body: { code: pickupCode } });
    const { cookie } = await call('/api/agent/login', 200, { body: { username: 'first.agent', password: 'strong-test-password' } });
    await call('/api/shipments', 401, { cookie });
    await call('/api/agent/pickup-preview', 410, { cookie, body: { code: expired.code } });
    await call('/api/agent/pickup-preview', 410, { cookie, body: { code: fresh.code } });
    await call('/api/agent/pickup', 410, { cookie, body: { code: id + '.' + '0'.repeat(64), bagCount: 1 } });
    const { data: preview } = await call('/api/agent/pickup-preview', 200, { cookie, body: { code: pickupCode } });
    assert.deepEqual(preview, { id, bagCount: 1, receipt: null });
    assert.equal((await shipping.get(awb)).status, 'MANIFESTED');
    await db.query("UPDATE marketly_manifests SET pickup_qr_expires_at=NOW() - INTERVAL '1 second' WHERE id=$1", [id]);
    await call('/api/agent/pickup', 410, { cookie, body: { code: pickupCode, bagCount: 1 } });
    assert.equal((await shipping.get(awb)).status, 'MANIFESTED');
    const { data: { code: confirmedCode } } = await issue();
    await call('/api/agent/pickup', 422, { cookie, body: { code: confirmedCode } });
    await call('/api/agent/pickup', 409, { cookie, body: { code: confirmedCode, bagCount: 2 } });
    const confirmed = { code: confirmedCode, bagCount: 1 };
    const { data: receipt } = await call('/api/agent/pickup', 200, { cookie, body: confirmed });
    assert.equal(receipt.agentId, 'AGT-ONE');
    assert.deepEqual(receipt.awbs, [awb]);
    assert.ok(Number.isFinite(Date.parse(receipt.pickedUpAt)));
    assert.deepEqual((await call('/api/agent/pickup', 200, { cookie, body: confirmed })).data, receipt);
    const { cookie: other } = await call('/api/agent/login', 200, { body: { username: 'second.agent', password: 'strong-test-password' } });
    await call('/api/agent/pickup', 409, { cookie: other, body: confirmed });
    assert.deepEqual((await call(statusPath, 200, { service: true })).data, { receipt });
    const parcel = await shipping.get(awb);
    assert.equal(parcel.status, 'PICKED_UP');
    assert.equal(parcel.scans.filter(scan => scan.status === 'PICKED_UP').length, 1);
    const timelinePath = '/api/marketly/shipments/' + awb + '/tracking?sellerReference=' + sellerReference;
    const upcoming = parcel.scans.find(scan => scan.status === 'ORIGIN_HUB');
    const initial = (await call(timelinePath, 200, { service: true })).data;
    assert.deepEqual(initial.events.map(event => event.status), ['PICKED_UP']);
    await call(timelinePath.replace(sellerReference, 'unrelated'), 404, { service: true });
    await shipping.runDue(new Date(upcoming.due_at));
    assert.equal((await call(timelinePath, 200, { service: true })).data.events[0].status, 'ORIGIN_HUB');
    const outForDelivery = parcel.scans.find(scan => scan.status === 'OUT_FOR_DELIVERY');
    await shipping.runDue(new Date(outForDelivery.due_at));
    const tracked = (await call(timelinePath, 200, { service: true })).data;
    assert.deepEqual(tracked.events.map(({ status, activity }) => [status, activity]), [
      ['OUT_FOR_DELIVERY', null], ['DESTINATION_HUB', 'DISPATCHED'], ['DESTINATION_HUB', 'ARRIVED'],
      ['MOTHER_HUB', 'DISPATCHED'], ['MOTHER_HUB', 'ARRIVED'], ['IN_TRANSIT', 'EN_ROUTE'],
      ['ORIGIN_HUB', 'DISPATCHED'], ['ORIGIN_HUB', 'ARRIVED'], ['PICKED_UP', null],
    ]);
    const { rows: hooks } = await db.query('SELECT s.status, s.activity FROM webhook_outbox w JOIN scans s ON s.id=w.event_id ORDER BY s.sequence');
    assert.deepEqual(hooks, [{ status: 'ORIGIN_HUB', activity: 'ARRIVED' }, { status: 'OUT_FOR_DELIVERY', activity: null }]);

    await call('/api/agent/logout', 200, { cookie, body: {} });
    await call('/api/agent/pickup', 401, { cookie, body: { code: pickupCode } });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await db.close();
  }
});
