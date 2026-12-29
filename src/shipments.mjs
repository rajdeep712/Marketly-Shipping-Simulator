import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError, plan, quote } from './lanes.mjs';
import { demoLines, warehouse } from './warehouse.mjs';

function identifier(bytes = 16) {
  return randomBytes(bytes).toString('hex');
}

const equal = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const clean = (value, max = 120) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export const sign = (secret, message) => createHmac('sha256', secret).update(message).digest('hex');

export function createShipping(db, { secret, webhookEnabled = false, quoteRoute = quote }) {
  function pin(id) {
    const digits = BigInt('0x' + sign(secret, 'delivery-pin:' + id));
    return String(digits % 1000000n).padStart(6, '0');
  }

  async function emit(tx, shipment, scan) {
    if (!webhookEnabled) return;
    const event = {
      eventId: scan.id,
      eventType: 'shipment.' + scan.status.toLowerCase(),
      sequence: scan.sequence,
      shipmentId: shipment.id,
      awb: shipment.awb.startsWith('NEW') ? null : shipment.awb,
      orderReference: shipment.details.orderReference,
      sellerReference: shipment.details.sellerReference,
      status: scan.status,
      location: scan.location,
      occurredAt: new Date(scan.occurred_at).toISOString(),
      promisedAt: shipment.details.promisedAt,
      eta: shipment.details.eta,
      simulated: true
    };
    await tx.query('INSERT INTO webhook_outbox (event_id, body) VALUES ($1, $2)', [scan.id, JSON.stringify(event)]);
  }

  async function addScan(tx, shipment, sequence, status, location, dueAt, occurredAt, source) {
    const { rows: [scan] } = await tx.query(`
      INSERT INTO scans (id, shipment_id, sequence, status, location, due_at, occurred_at, source)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *
    `, [identifier(), shipment.id, sequence, status, location, dueAt, occurredAt, source]);
    if (occurredAt) await emit(tx, shipment, scan);
  }

  const ops = warehouse(db, addScan, id => String(BigInt('0x' + sign(secret, 'pickup:' + id)) % 10000n).padStart(4, '0'), quoteRoute);

  async function book(input, now = Date.now(), transaction, pricedRoute) {
      const { mode } = input;
      const outcome = input.outcome ?? 'typical';
      if (!['standard', 'express'].includes(input.service) || !['demo', 'real-time'].includes(mode)
          || !['typical', 'early', 'on-time', 'late'].includes(outcome)) {
        throw new HttpError(422, 'Choose a valid service, clock, and delivery scenario.');
      }
      const orderReference = clean(input.orderReference);
      if (!orderReference) throw new HttpError(422, 'Enter an order reference.');
      const route = pricedRoute || await quoteRoute(input, now, { service: input.service });
      const rate = route.rates.find(option => option.service === input.service);
      const { timeline, eta } = plan(route, rate, mode, now, outcome);
      const bookedAt = new Date(now);
      const initial = input.warehouse ? 'NEW' : 'BOOKED';
      const details = {
        orderReference, sellerReference: clean(input.sellerReference),
        recipientName: clean(input.recipientName) || 'Demo recipient',
        maskedPhone: typeof input.recipientPhone === 'string' && /^\d{10}$/.test(input.recipientPhone) ? '******' + input.recipientPhone.slice(-4) : null,
        destinationAddress: clean(input.destinationAddress, 220),
        originAddress: clean(input.originAddress, 220),
        from: { pin: route.from.pin, district: route.from.district, state: route.from.state },
        to: { pin: route.to.pin, district: route.to.district, state: route.to.state },
        service: rate.service, mode, amountPaise: rate.amountPaise, chargeableGrams: route.chargeableGrams,
        warehouse: Boolean(input.warehouse), outcome, payment: input.payment === 'COD' ? 'COD' : 'PREPAID',
        cartReference: clean(input.cartReference),
        parcel: { weightGrams: input.weightGrams, lengthCm: input.lengthCm, widthCm: input.widthCm, heightCm: input.heightCm },
        lines: input.warehouse ? demoLines.map((line, index) => ({ ...line, stock: input.stockShortage && !index ? 0 : line.stock, scanned: 0 })) : [],
        promisedAt: rate.promiseAt, rate, eta: input.warehouse ? null : eta, routingCode: route.to.region[0] + '/' + route.to.pin.slice(0, 3)
      };
      const create = async tx => {
        const { rows: [shipment] } = await tx.query(`
          INSERT INTO shipments (id, awb, recipient_token, status, details, created_at)
          VALUES ($1,$2,$3,$4,$5,$6) RETURNING *
        `, [identifier(), (input.warehouse ? 'NEW' : 'MKS') + identifier(6).toUpperCase(), identifier(24), initial, details, bookedAt]);
        await addScan(tx, shipment, 0, initial, details.from.district, bookedAt, bookedAt, 'operator');
        for (const [index, step] of (input.warehouse ? [] : timeline).entries()) {
          await addScan(tx, shipment, index + 1, step.status, step.location, step.time, null, 'worker');
        }
        return shipment.awb;
      };
      return transaction ? create(transaction) : db.transaction(create);
  }

  return {
    ...ops, book,
    async demoCart(input) {
      const cartReference = clean(input.orderReference);
      if (!cartReference) throw new HttpError(422, 'Enter a cart reference.');
      if (!['standard', 'express'].includes(input.service)) throw new HttpError(422, 'Choose a valid service.');
      const orders = ['560001', '400001'].map((originPin, index) => ({
        ...input, originPin, orderReference: cartReference + '-' + (index + 1),
        sellerReference: 'DEMO-SELLER-' + (index + 1), cartReference, warehouse: true
      }));
      const now = Date.now();
      const quotes = await Promise.all(orders.map(order => quoteRoute(order, now, { service: order.service })));
      return db.transaction(async tx => {
        const awbs = [];
        for (const [index, order] of orders.entries()) awbs.push(await book(order, now, tx, quotes[index]));
        return { cartReference, awbs };
      });
    },

    async list(search = '', status = '') {
      const { rows } = await db.query(`
        SELECT awb, status, details, created_at FROM shipments
        WHERE ($1 = '' OR strpos(lower(awb), lower($1)) > 0
          OR strpos(lower(details->>'orderReference'), lower($1)) > 0)
          AND ($2 = '' OR status = $2)
        ORDER BY created_at DESC LIMIT 100
      `, [clean(search), clean(status)]);
      const { rows: totals } = await db.query('SELECT status, COUNT(*)::int AS count FROM shipments GROUP BY status');
      return { rows, totals };
    },

    async get(awb) {
      const found = await db.query(`
        SELECT id, awb, status, details, created_at, recipient_token FROM shipments WHERE awb = $1
      `, [awb.toUpperCase()]);
      const shipment = found.rows[0];
      if (!shipment) throw new HttpError(404, 'Shipment not found.');
      const { rows: scans } = await db.query(`
        SELECT s.status, s.location, s.sequence, s.due_at, s.occurred_at, s.source,
          w.attempts AS webhook_attempts, w.sent_at AS webhook_sent_at, w.last_error AS webhook_error
        FROM scans s LEFT JOIN webhook_outbox w ON w.event_id = s.id
        WHERE s.shipment_id = $1 ORDER BY s.sequence
      `, [shipment.id]);
      const { id, ...view } = shipment;
      return { ...view, scans };
    },

    async recipient(token) {
      const { rows: [shipment] } = await db.query(
        'SELECT id, awb, status, details FROM shipments WHERE recipient_token = $1', [token]);
      if (!shipment) throw new HttpError(404, 'Recipient link not found.');
      return { awb: shipment.awb, status: shipment.status, eta: shipment.details.eta,
        pin: shipment.status === 'OUT_FOR_DELIVERY' ? pin(shipment.id) : null };
    },

    async deliver(awb, suppliedPin, now = new Date()) {
      if (typeof suppliedPin !== 'string' || !/^\d{6}$/.test(suppliedPin)) {
        throw new HttpError(422, 'Enter the recipient’s six-digit Delivery PIN.');
      }
      const verdict = await db.transaction(async tx => {
        const { rows: [shipment] } = await tx.query(
          'SELECT * FROM shipments WHERE awb = $1 FOR UPDATE', [awb.toUpperCase()]);
        if (!shipment) return [404, 'Shipment not found.'];
        if (shipment.status !== 'OUT_FOR_DELIVERY') return [409, 'Shipment must be out for delivery.'];
        if (shipment.pin_locked_until && new Date(shipment.pin_locked_until) > now) {
          return [429, 'Too many attempts. Try again in 10 minutes.'];
        }
        if (!equal(pin(shipment.id), suppliedPin)) {
          const failures = shipment.pin_locked_until ? 1 : shipment.pin_failures + 1;
          await tx.query('UPDATE shipments SET pin_failures=$1, pin_locked_until=$2 WHERE id=$3',
            [failures, failures >= 5 ? new Date(now.getTime() + 600000) : null, shipment.id]);
          return [failures >= 5 ? 429 : 422, failures >= 5
            ? 'Too many attempts. Try again in 10 minutes.' : 'Incorrect Delivery PIN.'];
        }
        const { rows: [last] } = await tx.query(
          'SELECT sequence FROM scans WHERE shipment_id=$1 ORDER BY sequence DESC LIMIT 1', [shipment.id]);
        await tx.query("UPDATE shipments SET status='DELIVERED', pin_failures=0, pin_locked_until=NULL WHERE id=$1",
          [shipment.id]);
        await addScan(tx, shipment, last.sequence + 1, 'DELIVERED',
          shipment.details.to.district + ', ' + shipment.details.to.state, now, now, 'courier_pin');
        return null;
      });
      if (verdict) throw new HttpError(...verdict);
    },

    async runDue(now = new Date()) {
      return db.transaction(async tx => {
        const { rows: shipments } = await tx.query(`
          SELECT sh.* FROM shipments sh WHERE sh.status NOT IN ('DELIVERED', 'OUT_FOR_DELIVERY')
          AND EXISTS (SELECT 1 FROM scans s WHERE s.shipment_id = sh.id AND s.occurred_at IS NULL AND s.due_at <= $1)
          ORDER BY sh.created_at LIMIT 50 FOR UPDATE OF sh SKIP LOCKED
        `, [now]);
        for (const shipment of shipments) {
          const { rows: due } = await tx.query(`
            UPDATE scans SET occurred_at = due_at
            WHERE shipment_id=$1 AND occurred_at IS NULL AND due_at <= $2 RETURNING *
          `, [shipment.id, now]);
          due.sort((a, b) => a.sequence - b.sequence);
          for (const scan of due) await emit(tx, shipment, scan);
          await tx.query('UPDATE shipments SET status=$1 WHERE id=$2', [due.at(-1).status, shipment.id]);
        }
        return shipments.length;
      });
    }
  };
}
