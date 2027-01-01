import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError, lane, plan, quote } from './lanes.mjs';
import { demoLines, warehouse } from './warehouse.mjs';

function identifier(bytes = 16) {
  return randomBytes(bytes).toString('hex');
}

const equal = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const clean = (value, max = 120) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export const sign = (secret, message) => createHmac('sha256', secret).update(message).digest('hex');

export function createShipping(db, { secret, webhookEnabled = false, marketlyWebhookOnly = false, quoteRoute = quote }) {
  function pin(id) {
    const digits = BigInt('0x' + sign(secret, 'delivery-pin:' + id));
    return String(digits % 1000000n).padStart(6, '0');
  }

  async function emit(tx, shipment, scan) {
    if (!webhookEnabled) return;
    if (shipment.marketly_order_reference) {
      if (scan.status !== 'OUT_FOR_DELIVERY' && !(scan.status === 'ORIGIN_HUB' && scan.activity !== 'DISPATCHED')) return;
    } else if (marketlyWebhookOnly) return;
    const event = {
      eventId: scan.id,
      eventType: 'shipment.' + scan.status.toLowerCase(),
      sequence: scan.sequence,
      shipmentId: shipment.id,
      awb: shipment.awb?.startsWith('NEW') ? null : shipment.awb,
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

  async function addScan(tx, shipment, sequence, status, location, dueAt, occurredAt, source, activity = null) {
    const { rows: [scan] } = await tx.query(`
      INSERT INTO scans (id, shipment_id, sequence, status, location, due_at, occurred_at, source, activity)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *
    `, [identifier(), shipment.id, sequence, status, location, dueAt, occurredAt, source, activity]);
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

  async function syncMarketlyShipment({ orderReference, sellerReference, status, booking, bagSerial }, now = new Date()) {
    if (typeof orderReference !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(orderReference)
        || typeof sellerReference !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(sellerReference)
        || !['NEW', 'CONFIRMED', 'PACKING', 'READY_TO_SHIP', 'CANCELLED'].includes(status)) {
      throw new HttpError(422, 'Enter a valid Marketly order, store and shipment status.');
    }

    const result = shipment => {
      if (shipment.details.sellerReference !== sellerReference) throw new HttpError(409, 'Shipment belongs to a different store.');
      return { awb: shipment.awb, status: shipment.status };
    };

    if (['CONFIRMED', 'PACKING', 'READY_TO_SHIP'].includes(status)) {
      if (status !== 'CONFIRMED' && (typeof bagSerial !== 'string' || !/^BAG-[A-F0-9]{16}$/.test(bagSerial))) {
        throw new HttpError(422, 'Enter the Marketly bag serial.');
      }
      return db.transaction(async tx => {
        const { rows: [shipment] } = await tx.query(
          'SELECT * FROM shipments WHERE marketly_order_reference=$1 FOR UPDATE', [orderReference]);
        if (!shipment?.awb) {
          if (shipment?.status === 'CANCELLED') return result(shipment);
          throw new HttpError(409, 'The shipment must have an AWB before packing.');
        }
        const current = result(shipment);
        const stages = ['NEW', 'CONFIRMED', 'PACKING', 'READY_TO_SHIP'];
        const from = stages.indexOf(current.status);
        const to = stages.indexOf(status);
        if (from < 0 || from >= to) return current;

        const details = shipment.details;
        if (from === 0) {
          details.pickupCode = String(BigInt('0x' + sign(secret, 'pickup:' + shipment.awb)) % 10000n).padStart(4, '0');
          details.lines = details.lines.map(line => ({ ...line, stock: line.stock - line.quantity, scanned: 0 }));
        }
        if (bagSerial) details.bag = bagSerial;
        if (status === 'READY_TO_SHIP') {
          details.lines = details.lines.map(line => ({ ...line, scanned: line.quantity }));
        }
        const { rows: [sequence] } = await tx.query(
          'SELECT COALESCE(MAX(sequence), -1)::int + 1 AS next FROM scans WHERE shipment_id=$1', [shipment.id]);
        if (status === 'READY_TO_SHIP' && from < stages.indexOf('PACKING')) {
          await addScan(tx, shipment, sequence.next++, 'PACKING', details.from.district, now, now, 'marketly');
        }
        await tx.query('UPDATE shipments SET status=$1, details=$2 WHERE id=$3', [status, details, shipment.id]);
        await addScan(tx, shipment, sequence.next, status, details.from.district, now, now, 'marketly');
        return { awb: shipment.awb, status };
      });
    }

    const references = { orderReference, sellerReference };
    let details = references;
    if (status === 'NEW') {
      const { rows: [existing] } = await db.query('SELECT * FROM shipments WHERE marketly_order_reference=$1', [orderReference]);
      if (existing) return result(existing);
      if (!booking || !Number.isInteger(booking.weightGrams) || booking.weightGrams <= 0 || booking.weightGrams > 30000
          || !Array.isArray(booking.lines) || !booking.lines.length
          || !booking.lines.every(line => clean(line?.sku) && Number.isSafeInteger(line.quantity) && line.quantity > 0)) {
        throw new HttpError(422, 'Enter a valid parcel weight and order items.');
      }
      const saved = booking.quote;
      if (saved && (!['standard', 'express'].includes(saved.service) || !Number.isFinite(Date.parse(saved.promiseAt))
          || !Number.isSafeInteger(saved.amountPaise) || saved.amountPaise < 0
          || !Number.isSafeInteger(saved.chargeableGrams) || saved.chargeableGrams < booking.weightGrams || saved.chargeableGrams > 30000
          || saved.originPin !== booking.originPin || saved.destinationPin !== booking.destinationPin
          || saved.weightGrams !== booking.weightGrams)) {
        throw new HttpError(422, 'Enter a valid saved shipping quote.');
      }
      const route = saved ? lane(booking.originPin, booking.destinationPin)
        : await quoteRoute(booking, now.getTime(), { service: 'standard' });
      const rate = saved ?? route.rates.find(option => option.service === 'standard');
      if (!rate) throw new HttpError(422, 'This parcel has no available rate.');
      details = {
        ...references, managedByMarketly: true,
        from: { pin: route.from.pin, district: route.from.district, state: route.from.state },
        to: { pin: route.to.pin, district: route.to.district, state: route.to.state },
        recipientName: clean(booking.recipientName),
        maskedPhone: /^\d{10}$/.test(booking.recipientPhone) ? '******' + booking.recipientPhone.slice(-4) : null,
        destinationAddress: clean(booking.destinationAddress, 220),
        originAddress: clean(booking.originAddress, 220),
        service: rate.service, mode: 'real-time', outcome: 'typical', warehouse: true, payment: 'PREPAID',
        parcel: { weightGrams: booking.weightGrams },
        amountPaise: rate.amountPaise, chargeableGrams: saved?.chargeableGrams ?? route.chargeableGrams,
        promisedAt: rate.promiseAt, rate, eta: null, routingCode: route.to.region[0] + '/' + route.to.pin.slice(0, 3),
        lines: booking.lines.map(line => ({
          sku: clean(line.sku), ean: clean(line.ean), variant: clean(line.variant), quantity: line.quantity,
          stock: line.quantity, scanned: 0, unitPaise: Number.isSafeInteger(line.unitPaise) ? line.unitPaise : 0
        }))
      };
    }

    return db.transaction(async tx => {
      const { rows: [inserted] } = await tx.query(`
        INSERT INTO shipments (id, status, details, created_at, marketly_order_reference)
        VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (marketly_order_reference) DO NOTHING RETURNING *
      `, [identifier().toUpperCase(), status, details, now, orderReference]);
      if (inserted) {
        if (status === 'CANCELLED') return result(inserted);
        const { rows: [booked] } = await tx.query(
          'UPDATE shipments SET awb=$1, recipient_token=$2 WHERE id=$3 RETURNING *',
          ['MKS' + identifier(6).toUpperCase(), identifier(24), inserted.id]);
        await addScan(tx, booked, 0, 'NEW', details.from.district, now, now, 'marketly');
        return result(booked);
      }
      const { rows: [existing] } = await tx.query(
        'SELECT * FROM shipments WHERE marketly_order_reference=$1 FOR UPDATE', [orderReference]);
      const current = result(existing);
      if (status !== 'CANCELLED' || current.status === 'CANCELLED') return current;

      await tx.query('DELETE FROM scans WHERE shipment_id=$1 AND occurred_at IS NULL', [existing.id]);
      const { rows: [sequence] } = await tx.query(
        'SELECT COALESCE(MAX(sequence), -1)::int + 1 AS next FROM scans WHERE shipment_id=$1', [existing.id]);
      await tx.query("UPDATE shipments SET status='CANCELLED' WHERE id=$1", [existing.id]);
      await addScan(tx, existing, sequence.next, 'CANCELLED', existing.details.from?.district ?? '', now, now, 'marketly');
      return { awb: existing.awb, status: 'CANCELLED' };
    });
  }

  return {
    ...ops, book, syncMarketlyShipment,
    async marketlyPackingLabel(orderReference, sellerReference) {
      const { rows: [shipment] } = await db.query(
        "SELECT awb, status, details FROM shipments WHERE marketly_order_reference=$1 AND details->>'sellerReference'=$2",
        [orderReference, sellerReference]);
      if (!shipment?.awb || ['NEW', 'CANCELLED'].includes(shipment.status)) throw new HttpError(409, 'Shipping label is unavailable.');
      const { routingCode, service, payment, recipientName, maskedPhone, destinationAddress, originAddress, from, to } = shipment.details;
      return { awb: shipment.awb, sellerReference, routingCode, service, payment, recipientName, maskedPhone, destinationAddress, originAddress, from, to };
    },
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
        SELECT awb, COALESCE(awb, id) AS reference, status, details, created_at FROM shipments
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
        SELECT id, awb, status, details, created_at, recipient_token FROM shipments WHERE awb = $1 OR (awb IS NULL AND id = $1)
      `, [awb.toUpperCase()]);
      const shipment = found.rows[0];
      if (!shipment) throw new HttpError(404, 'Shipment not found.');
      const { rows: scans } = await db.query(`
        SELECT s.status, s.location, s.sequence, s.due_at, s.occurred_at, s.source, s.activity,
          w.attempts AS webhook_attempts, w.sent_at AS webhook_sent_at, w.last_error AS webhook_error
        FROM scans s LEFT JOIN webhook_outbox w ON w.event_id = s.id
        WHERE s.shipment_id = $1 ORDER BY s.sequence
      `, [shipment.id]);
      const { id, ...view } = shipment;
      return { ...view, scans };
    },

    async marketlyTracking(awb, sellerReference) {
      const { rows: [shipment] } = await db.query(
        "SELECT id, awb, status FROM shipments WHERE awb=$1 AND marketly_order_reference IS NOT NULL AND details->>'sellerReference'=$2",
        [awb, sellerReference]);
      if (!shipment) throw new HttpError(404, 'Shipment not found.');
      const { rows } = await db.query(
        `SELECT sequence, status, location, activity, occurred_at AS "occurredAt" FROM scans WHERE shipment_id=$1 AND occurred_at IS NOT NULL AND status=ANY($2::text[]) ORDER BY sequence DESC`,
        [shipment.id, ['PICKED_UP','ORIGIN_HUB','IN_TRANSIT','LINEHAUL','MOTHER_HUB','DESTINATION_HUB','OUT_FOR_DELIVERY']]);
      return { awb: shipment.awb, status: shipment.status, events: rows };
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
          SELECT sh.* FROM shipments sh WHERE sh.status NOT IN ('DELIVERED', 'OUT_FOR_DELIVERY', 'CANCELLED')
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
