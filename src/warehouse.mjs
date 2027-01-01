import { randomUUID } from 'node:crypto';
import { HttpError, lane, plan } from './lanes.mjs';

const check = (condition, message, status = 409) => {
  if (!condition) throw new HttpError(status, message);
};
const code = prefix => prefix + randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
const normalized = value => String(value ?? '').trim().toUpperCase();
export const demoLines = [
  { sku: 'DEMO-TEE-BLU-M', ean: '8900000000017', bin: 'A-04', variant: 'Blue / M', quantity: 2, stock: 8, hsn: '6109', unitPaise: 50000 },
  { sku: 'DEMO-CASE-BLK', ean: '8900000000024', bin: 'B-02', variant: 'Black', quantity: 1, stock: 5, hsn: '3926', unitPaise: 30000 }
];

export function warehouse(db, addScan, pickupCode, quoteRoute) {
  async function next(tx, shipment) {
    const { rows: [last] } = await tx.query('SELECT COALESCE(MAX(sequence), -1)::int AS sequence FROM scans WHERE shipment_id=$1', [shipment.id]);
    return last.sequence + 1;
  }

  async function record(tx, shipment, status, now) {
    const location = ['DELIVERY_FAILED', 'RTO', 'RETURN_REQUESTED'].includes(status)
      ? shipment.details.to.district : shipment.details.from.district;
    await addScan(tx, shipment, await next(tx, shipment), status, location, now, now, 'warehouse');
  }

  async function update(tx, shipment) {
    await tx.query('UPDATE shipments SET awb=$1, status=$2, details=$3 WHERE id=$4',
      [shipment.awb, shipment.status, shipment.details, shipment.id]);
  }

  return {
    async operate(awb, action, payload, now = new Date()) {
      return db.transaction(async tx => {
        const { rows: [shipment] } = await tx.query('SELECT * FROM shipments WHERE awb=$1 FOR UPDATE', [awb]);
        check(shipment?.details.warehouse, 'Warehouse shipment not found.', 404);
        const d = shipment.details;
        const expect = (...statuses) => check(statuses.includes(shipment.status), 'Action is unavailable for this status.');
        let event;
        switch (action) {
          case 'accept': {
            expect('NEW');
            check(!shipment.marketly_order_reference, 'Confirm this shipment by pairing the packing phone in Marketly.');
            const cancelled = Array.isArray(payload.cancelSkus) ? payload.cancelSkus.map(normalized) : [];
            d.cancelledLines = d.lines.filter(line => cancelled.includes(line.sku));
            d.lines = d.lines.filter(line => !cancelled.includes(line.sku));
            check(d.lines.every(line => line.stock >= line.quantity), 'Cancel unavailable items before accepting.');
            if (!d.lines.length) {
              event = 'CANCELLED';
              break;
            }
            const parcel = Object.fromEntries(['weightGrams', 'lengthCm', 'widthCm', 'heightCm']
              .map(key => [key, payload[key] ?? d.parcel[key]]));
            if (!d.rate || Object.keys(parcel).some(key => parcel[key] !== d.parcel[key])) {
              const options = await quoteRoute({ ...parcel, originPin: d.from.pin, destinationPin: d.to.pin }, now.getTime(),
                { service: d.service, knownRoadKm: d.rate?.distanceSource === 'osrm' ? d.rate.distanceKm : undefined });
              const selected = options.rates.find(rate => rate.service === d.service);
              d.parcel = parcel;
              d.chargeableGrams = options.chargeableGrams;
              d.amountPaise = selected.amountPaise;
              d.promisedAt = selected.promiseAt;
              d.rate = selected;
            }
            d.lines = d.lines.map(line => ({ ...line, stock: line.stock - line.quantity, scanned: 0 }));
            if (!shipment.marketly_order_reference) shipment.awb = code('MKS');
            d.pickupCode = pickupCode(shipment.awb);
            event = 'CONFIRMED';
            break;
          }
          case 'pick':
            check(!d.managedByMarketly, 'Packing is managed in Marketly.');
            expect('CONFIRMED');
            event = 'PACKING';
            break;
          case 'sku': {
            check(!d.managedByMarketly, 'Packing scans are managed in Marketly.');
            expect('PACKING');
            const scan = normalized(payload.code);
            const line = d.lines.find(item => [item.sku, item.ean].includes(scan));
            check(line && line.scanned < line.quantity, 'Wrong variant or all units of this SKU already scanned.', 422);
            line.scanned++;
            break;
          }
          case 'pack': {
            check(!d.managedByMarketly, 'Generate this shipping label in Marketly.');
            expect('PACKING');
            check(d.lines.every(line => line.scanned === line.quantity), 'Scan every ordered unit before generating a label.');
            const { bag, seal } = { bag: normalized(payload.bag), seal: normalized(payload.seal) };
            check(/^[A-Z0-9-]{4,64}$/.test(bag) && /^[A-Z0-9-]{4,64}$/.test(seal) && bag !== seal,
              'Scan distinct bag and security seal IDs (4–64 characters).', 422);
            // Serialize the two unique tag reservations across concurrent packing requests.
            await tx.query('LOCK TABLE warehouse_tags IN SHARE ROW EXCLUSIVE MODE');
            const used = await tx.query('SELECT id FROM warehouse_tags WHERE id IN ($1,$2)', [bag, seal]);
            check(!used.rows.length, 'A bag or seal is already linked to a parcel.');
            await tx.query('INSERT INTO warehouse_tags VALUES ($1,$3),($2,$3)', [bag, seal, shipment.id]);
            d.bag = bag;
            d.seal = seal;
            event = 'READY_TO_SHIP';
            break;
          }
          case 'scan-out':
            expect('MANIFESTED');
            check(normalized(payload.code) === shipment.awb, 'Scan the AWB on this manifest.', 422);
            d.scanOutAt = now.toISOString();
            break;
          case 'failed': {
            expect('OUT_FOR_DELIVERY');
            const reason = String(payload.reason || '').trim().slice(0, 160);
            check(reason, 'Enter the failed delivery reason.', 422);
            d.failures ??= [];
            d.failures.push({ reason, time: now });
            if (d.failures.length >= 3) {
              d.returnAwb = code('MKR');
              event = 'RTO';
            } else event = 'DELIVERY_FAILED';
            break;
          }
          case 'return':
            expect('DELIVERED');
            d.returnAwb = code('MKR');
            event = 'RETURN_REQUESTED';
            break;
          case 'return-qc':
            expect('RETURN_AT_ORIGIN');
            check(normalized(payload.code) === d.returnAwb && normalized(payload.seal) === d.seal,
              'Return AWB and original seal must match.', 422);
            check(['pass', 'fail'].includes(payload.result), 'Choose pass or fail.', 422);
            d.returnQc = payload.result;
            if (payload.result === 'pass') for (const line of d.lines) line.stock += line.quantity;
            event = 'RETURNED';
            break;
          default:
            throw new HttpError(404, 'Unknown warehouse action.');
        }
        if (event) {
          shipment.status = event;
          await record(tx, shipment, event, now);
        }
        if (['RTO', 'RETURN_REQUESTED', 'DELIVERY_FAILED'].includes(event)) {
          const retry = event === 'DELIVERY_FAILED';
          const delay = d.mode === 'demo' ? 3500 : (retry ? 1 : 3) * 86400000;
          await addScan(tx, shipment, await next(tx, shipment), retry ? 'OUT_FOR_DELIVERY' : 'RETURN_AT_ORIGIN',
            retry ? d.to.district : d.from.district, new Date(now.getTime() + delay), null, 'worker');
        }
        await update(tx, shipment);
        return { awb: shipment.awb, status: shipment.status };
      });
    },

    async manifest(awbs, now = new Date(), marketly) {
      check(Array.isArray(awbs) && awbs.length > 0 && awbs.length <= 100 && new Set(awbs).size === awbs.length
        && awbs.every(awb => typeof awb === 'string' && /^MKS[A-F0-9]{12}$/.test(awb)), 'Choose up to 100 distinct parcel AWBs.', 422);
      return db.transaction(async tx => {
        const { rows } = await tx.query('SELECT * FROM shipments WHERE awb=ANY($1::text[]) ORDER BY awb FOR UPDATE', [awbs]);
        const first = rows[0]?.details;
        const id = marketly?.id ?? code('MKM');
        const belongs = row => marketly
          ? Boolean(row.marketly_order_reference) && row.details.sellerReference === marketly.sellerReference
          : !row.marketly_order_reference;
        check(rows.length === awbs.length && rows.every(row => belongs(row)
          && (row.details.manifestId === id || (row.status === 'READY_TO_SHIP' && !row.details.manifestId))
          && row.details.service === first.service && row.details.from.pin === first.from.pin
          && row.details.sellerReference === first.sellerReference), 'Use ready parcels from the same seller, pickup PIN, and service.');
        if (marketly) {
          await tx.query('INSERT INTO marketly_manifests (id, seller_reference, awbs) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
            [id, marketly.sellerReference, awbs]);
          const { rows: [header] } = await tx.query('SELECT seller_reference, awbs FROM marketly_manifests WHERE id=$1 FOR UPDATE', [id]);
          check(header.seller_reference === marketly.sellerReference && awbs.every(awb => header.awbs.includes(awb)),
            'This manifest ID already belongs to a different batch.');
        }
        for (const shipment of rows) {
          if (shipment.details.manifestId === id) continue;
          shipment.details.manifestId = id;
          shipment.status = 'MANIFESTED';
          await record(tx, shipment, 'MANIFESTED', now);
          await update(tx, shipment);
        }
        return { id, awbs };
      });
    },

    async getManifest(id) {
      const { rows } = await db.query("SELECT awb, status, details FROM shipments WHERE details->>'manifestId'=$1 ORDER BY awb", [id]);
      check(rows.length, 'Manifest not found.', 404);
      const active = rows.filter(row => row.status !== 'CANCELLED');
      return { id, awbs: active.map(row => row.awb),
        cancelledAwbs: rows.filter(row => row.status === 'CANCELLED').map(row => row.awb),
        pickupCode: active.length && active.every(row => row.status === 'MANIFESTED') ? pickupCode(id) : null };
    },

    async pickup(id, supplied, now = new Date()) {
      check(typeof supplied === 'string' && /^\d{4}$/.test(supplied), 'Enter the four-digit pickup OTP.', 422);
      const result = await db.transaction(async tx => {
        const { rows } = await tx.query("SELECT * FROM shipments WHERE details->>'manifestId'=$1 AND status <> 'CANCELLED' ORDER BY awb FOR UPDATE", [id]);
        check(rows.length && rows.every(row => row.status === 'MANIFESTED' && row.details.scanOutAt), 'Scan all parcels on this manifest before pickup.');
        const lock = rows[0].details.pickupLock;
        if (lock && new Date(lock) > now) return 429;
        if (supplied !== pickupCode(id)) {
          const attempts = lock ? 1 : (rows[0].details.pickupAttempts || 0) + 1;
          rows[0].details.pickupAttempts = attempts;
          rows[0].details.pickupLock = attempts >= 5 ? new Date(now.getTime() + 600000) : null;
          await update(tx, rows[0]);
          return attempts >= 5 ? 429 : 422;
        }
        for (const shipment of rows) {
          const d = shipment.details;
          const route = lane(d.from.pin, d.to.pin);
          const rate = d.rate || { promiseAt: d.promisedAt };
          const { timeline, eta } = plan({ ...route, pickupAt: now.getTime() }, rate, d.mode, now.getTime(), d.outcome);
          d.eta = eta;
          d.pickedUpAt = now;
          shipment.status = 'PICKED_UP';
          await record(tx, shipment, 'PICKED_UP', now);
          let sequence = await next(tx, shipment);
          for (const step of timeline.slice(1)) {
            await addScan(tx, shipment, sequence++, step.status, step.location, step.time, null, 'worker');
          }
          await update(tx, shipment);
        }
        return 200;
      });
      check(result === 200, result === 429 ? 'Pickup verification locked for ten minutes.' : 'Incorrect pickup OTP.', result);
      return { id, status: 'PICKED_UP' };
    },

    async scanLookup(code) {
      const { rows: [row] } = await db.query("SELECT awb FROM shipments WHERE details->>'returnAwb'=$1", [code]);
      check(row, 'Return AWB not found.', 404);
      return row.awb;
    }
  };
}
