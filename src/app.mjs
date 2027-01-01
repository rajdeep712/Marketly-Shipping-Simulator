import express from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import bwipjs from 'bwip-js';
import { HttpError, directorySize, pincode, quote } from './lanes.mjs';
import { sign } from './shipments.mjs';
import { installPickupAgents } from './pickup-agents.mjs';

const assets = fileURLToPath(new URL('../public/', import.meta.url));
const scanner = fileURLToPath(new URL('../node_modules/@zxing/browser/umd/zxing-browser.min.js', import.meta.url));
const sessionAge = 12 * 3600;
const digest = value => createHash('sha256').update(value).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));

export function makeApp({ shipping, db, password, secret, baseUrl, demoHookSecret, quoteRoute = quote, quoteApiToken = process.env.SHIPPING_SIMULATOR_API_TOKEN }) {
  const app = express();
  const loginWindows = new Map();
  const secure = baseUrl.startsWith('https:');
  const cookie = { httpOnly: true, sameSite: 'strict', secure, path: '/' };
  const cookieName = secure ? '__Host-marketly-courier' : 'marketly-courier';
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(self), microphone=()',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    });
    next();
  });
  app.post('/hooks/demo-shipping', express.raw({ type: 'application/json', limit: '12kb' }), async (req, res) => {
    if (!demoHookSecret) throw new HttpError(404, 'Demo webhook receiver disabled.');
    const timestamp = req.get('x-shipping-timestamp') || '';
    const signature = req.get('x-shipping-signature') || '';
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300
        || !equal(signature, sign(demoHookSecret, timestamp + '.' + body))) {
      throw new HttpError(401, 'Invalid webhook signature or timestamp.');
    }
    let event;
    try { event = JSON.parse(body); } catch { throw new HttpError(400, 'Invalid webhook payload.'); }
    if (!event || typeof event.eventId !== 'string' || event.eventId !== req.get('x-shipping-event-id')) {
      throw new HttpError(400, 'Missing or invalid event ID.');
    }
    const result = await db.query('INSERT INTO webhook_inbox (id, body) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id', [event.eventId, event]);
    console.log(JSON.stringify({ webhook: result.rows.length ? 'received' : 'duplicate', eventId: event.eventId,
      awb: event.awb, status: event.status, sequence: event.sequence }));
    res.sendStatus(204);
  });
  app.get('/api/webhook-log', auth, async (req, res) => {
    const { rows } = await db.query("SELECT id, body, received_at FROM webhook_inbox ORDER BY received_at DESC LIMIT 200");
    res.json(rows);
  });
  const marketlyAuth = (req, _res, next) => {
    const candidate = req.get('authorization');
    if (!quoteApiToken || quoteApiToken.length < 32 || !candidate || !equal(candidate, 'Bearer ' + quoteApiToken)) {
      throw new HttpError(401, 'Shipping API authentication required.');
    }
    next();
  };
  app.get('/api/marketly/shipments/:awb/tracking', marketlyAuth, async (req, res) => {
    const { sellerReference } = req.query;
    if (typeof sellerReference !== 'string' || !/^MKS[A-F0-9]{12}$/.test(req.params.awb)) throw new HttpError(422, 'Enter a valid shipment and seller.');
    res.set('Cache-Control', 'no-store').json(await shipping.marketlyTracking(req.params.awb, sellerReference));
  });
  app.get('/api/marketly/packing-label', marketlyAuth, async (req, res) => {
    const { orderReference, sellerReference } = req.query;
    if (typeof orderReference !== 'string' || typeof sellerReference !== 'string') throw new HttpError(422, 'Order and seller are required.');
    res.set('Cache-Control', 'no-store').json(await shipping.marketlyPackingLabel(orderReference, sellerReference));
  });
  app.get('/api/marketly/manifests/:id/pickup', marketlyAuth, async (req, res) => {
    const { sellerReference } = req.query;
    if (typeof sellerReference !== 'string') throw new HttpError(422, 'Seller reference is required.');
    const receipt = await shipping.marketlyPickupStatus(req.params.id, sellerReference);
    res.set('Cache-Control', 'no-store').json({ receipt });
  });
  app.post('/api/marketly/manifests/:id/pickup-qr', marketlyAuth, express.json({ limit: '2kb' }), async (req, res) => {
    const { sellerReference } = req.body ?? {};
    if (typeof sellerReference !== 'string') throw new HttpError(422, 'Seller reference is required.');
    res.set('Cache-Control', 'no-store').json(await shipping.issueAgentPickupQr(req.params.id, sellerReference));
  });
  app.put('/api/marketly/manifests', marketlyAuth, express.json({ limit: '16kb' }), async (req, res) => {
    const { manifestId, sellerReference, awbs } = req.body ?? {};
    if (typeof manifestId !== 'string' || !/^MKM[A-F0-9]{12}$/.test(manifestId)
        || typeof sellerReference !== 'string' || !/^[A-Za-z0-9_-]{1,120}$/.test(sellerReference)) {
      throw new HttpError(422, 'Enter a valid Marketly manifest and seller reference.');
    }
    res.set('Cache-Control', 'no-store').json(await shipping.manifest(awbs, new Date(), { id: manifestId, sellerReference }));
  });
  app.put('/api/marketly/shipments', marketlyAuth, express.json({ limit: '128kb' }), async (req, res) => {
    if (!req.is('application/json')) throw new HttpError(415, 'Send an application/json request.');
    res.set('Cache-Control', 'no-store').json(await shipping.syncMarketlyShipment(req.body ?? {}));
  });
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST' && !req.is('application/json')) {
      return next(new HttpError(415, 'Send an application/json request.'));
    }
    next();
  }, express.json({ limit: '12kb' }));

  function authenticated(req) {
    const session = (req.get('cookie') || '').split(/;\s*/).find(item => item.startsWith(cookieName + '='));
    if (!session) return false;
    const [expires, nonce, signature, extra] = session.slice(cookieName.length + 1).split('.');
    const now = Math.floor(Date.now() / 1000);
    return !extra && /^[0-9]{1,12}$/.test(expires) && Number(expires) > now
      && /^[a-f0-9]{32}$/.test(nonce || '') && /^[a-f0-9]{64}$/.test(signature || '')
      && equal(signature, sign(secret, 'operator:' + expires + '.' + nonce));
  }

  function auth(req, res, next) {
    if (!authenticated(req)) return next(new HttpError(401, 'Sign in as a courier operator.'));
    next();
  }

  app.get('/healthz', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Simulator-Rate-Version', 'distance-v3');
    res.set('X-Simulator-Quote-Auth', 'service-token');
    await db.query('SELECT 1');
    res.json({ ok: true });
  });
  app.get('/api/session', (req, res) => res.json({ authenticated: authenticated(req), directorySize, warehouseDemo: true }));
  app.post('/api/login', (req, res) => {
    const now = Date.now();
    for (const [address, window] of loginWindows) {
      if (window.expires <= now) loginWindows.delete(address);
    }
    const key = req.ip;
    const window = loginWindows.get(key) || { count: 0, expires: now + 300000 };
    if (window.count >= 10) throw new HttpError(429, 'Too many sign-in attempts. Try again in five minutes.');
    const supplied = req.body?.password;
    if (typeof supplied !== 'string' || !equal(supplied, password)) {
      window.count++;
      loginWindows.set(key, window);
      throw new HttpError(401, 'Incorrect operator password.');
    }
    const token = (Math.floor(now / 1000) + sessionAge) + '.' + randomBytes(16).toString('hex');
    res.cookie(cookieName, token + '.' + sign(secret, 'operator:' + token), {
      ...cookie, maxAge: sessionAge * 1000
    }).json({ ok: true });
  });
  app.post('/api/logout', (req, res) => res.clearCookie(cookieName, cookie).json({ ok: true }));
  app.get('/api/recipient/:token', async (req, res) => {
    res.json(await shipping.recipient(req.params.token));
  });
  app.get('/api/pincodes/:pin', auth, (req, res) => {
    const { region, ...address } = pincode(req.params.pin);
    res.json(address);
  });
  const quoteAuth = (req, res, next) => {
    const candidate = req.get('authorization');
    if (quoteApiToken && quoteApiToken.length >= 32 && candidate && equal(candidate, 'Bearer ' + quoteApiToken)) return next();
    return auth(req, res, next);
  };
  app.post('/api/quotes', quoteAuth, async (req, res) => {
    const { from, to, chargeableGrams, rates, unavailableServices } = await quoteRoute(req.body ?? {});
    res.json({ from: { district: from.district, state: from.state }, to: { district: to.district, state: to.state },
      chargeableGrams, rates, unavailableServices,
      distanceAttribution: { standard: 'OSRM / © OpenStreetMap contributors', express: 'Haversine / India Post and GeoNames postal coordinates' } });
  });
  app.get('/api/shipments', auth, async (req, res) => {
    res.json(await shipping.list(req.query.search, req.query.status));
  });
  app.post('/api/shipments', auth, async (req, res) => {
    res.status(201).json({ awb: await shipping.book(req.body ?? {}) });
  });
  app.post('/api/demo-cart', auth, async (req, res) => res.status(201).json(await shipping.demoCart(req.body ?? {})));
  app.post('/api/shipments/:awb/warehouse/:action', auth, async (req, res) => {
    res.json(await shipping.operate(req.params.awb, req.params.action, req.body ?? {}));
  });
  app.post('/api/manifests', auth, async (req, res) => res.status(201).json(await shipping.manifest(req.body?.awbs)));
  app.get('/api/manifests/:id', auth, async (req, res) => res.json(await shipping.getManifest(req.params.id)));
  app.get('/api/manifests/:id/barcode', auth, async (req, res) => {
    const { id } = await shipping.getManifest(req.params.id);
    res.type('png').send(await bwipjs.toBuffer({ bcid: 'code128', text: id, scale: 3, height: 14, paddingwidth: 10 }));
  });
  app.post('/api/manifests/:id/pickup', auth, async (req, res) => res.json(await shipping.pickup(req.params.id, req.body?.pin)));
  app.get('/api/returns/:code', auth, async (req, res) => res.json({ awb: await shipping.scanLookup(req.params.code) }));
  app.get('/api/shipments/:awb', auth, async (req, res) => {
    res.json(await shipping.get(req.params.awb));
  });
  app.post('/api/shipments/:awb/deliver', auth, async (req, res) => {
    await shipping.deliver(req.params.awb, req.body?.pin);
    res.json({ status: 'DELIVERED' });
  });

  app.get('/api/scanner-qr', auth, async (req, res) => {
    res.type('png').send(await QRCode.toBuffer(baseUrl + '/scan', { width: 240, margin: 2 }));
  });
  app.get('/api/shipments/:awb/qr', auth, async (req, res) => {
    const { awb, details, status } = await shipping.get(req.params.awb);
    if (!/^MKS/.test(awb) || ['NEW','CONFIRMED','PACKING','CANCELLED'].includes(status)) throw new HttpError(409, 'Finish packing to print the label.');
    const params = new URLSearchParams({ awb: req.query.return ? details.returnAwb : awb,
      order: details.orderReference, seller: details.sellerReference, pin: req.query.return ? details.from.pin : details.to.pin,
      codPaise: details.payment === 'COD' ? String(details.lines.reduce((sum, line) => sum + line.quantity * line.unitPaise, 0)) : '0' });
    if (req.query.return && !details.returnAwb) throw new HttpError(404, 'No return AWB.');
    res.type('png').send(await QRCode.toBuffer(baseUrl + '/scan?' + params, { width: 300, margin: 3 }));
  });
  app.get('/api/shipments/:awb/barcode', auth, async (req, res) => {
    const { awb, details, status } = await shipping.get(req.params.awb);
    if (!/^MKS/.test(awb) || ['NEW','CONFIRMED','PACKING','CANCELLED'].includes(status)) throw new HttpError(409, 'Finish packing to print the label.');
    const value = req.query.return ? details.returnAwb : req.query.order ? details.orderReference : awb;
    if (!value) throw new HttpError(404, 'Barcode reference unavailable.');
    res.type('png').send(await bwipjs.toBuffer({ bcid: 'code128', text: value, scale: 3, height: 16, paddingwidth: 10 }));
  });

  installPickupAgents(app, { db, shipping, secure });
  app.get('/vendor/zxing.js', (req, res) => res.sendFile(scanner));
  app.use(express.static(assets, { index: false }));
  app.get('/agent', (_req, res) => res.set('Cache-Control', 'no-store').sendFile(assets + 'agent.html'));
  app.get(['/', '/scan', '/label/:awb', '/recipient/:token', '/manifest/:id', '/invoice/:awb', '/pick-list'], (req, res) => {
    res.set('Cache-Control', 'no-store').sendFile(assets + 'index.html');
  });
  app.use((req, res) => res.status(404).json({ error: 'Page or endpoint not found.' }));
  app.use((error, req, res, next) => {
    const status = Number(error.status) || 500;
    if (status >= 500) console.error(error);
    res.status(status).json({ error: status >= 500 ? 'The simulator could not complete the request.' : error.message });
  });
  return app;
}
