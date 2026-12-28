import express from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import bwipjs from 'bwip-js';
import { HttpError, directorySize, pincode, quote } from './lanes.mjs';
import { sign } from './shipments.mjs';

const assets = fileURLToPath(new URL('../public/', import.meta.url));
const scanner = fileURLToPath(new URL('../node_modules/@zxing/browser/umd/zxing-browser.min.js', import.meta.url));
const sessionAge = 12 * 3600;
const digest = value => createHash('sha256').update(value).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));

export function makeApp({ shipping, db, password, secret, baseUrl }) {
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
    await db.query('SELECT 1');
    res.json({ ok: true });
  });
  app.get('/api/session', (req, res) => res.json({ authenticated: authenticated(req), directorySize }));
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
  app.post('/api/quotes', auth, (req, res) => {
    const { from, to, chargeableGrams, rates } = quote(req.body ?? {});
    res.json({ from: { district: from.district, state: from.state }, to: { district: to.district, state: to.state },
      chargeableGrams, rates });
  });
  app.get('/api/shipments', auth, async (req, res) => {
    res.json(await shipping.list(req.query.search, req.query.status));
  });
  app.post('/api/shipments', auth, async (req, res) => {
    res.status(201).json({ awb: await shipping.book(req.body ?? {}) });
  });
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
    const { awb } = await shipping.get(req.params.awb);
    res.type('png').send(await QRCode.toBuffer(baseUrl + '/scan?awb=' + awb, { width: 240, margin: 3 }));
  });
  app.get('/api/shipments/:awb/barcode', auth, async (req, res) => {
    const { awb } = await shipping.get(req.params.awb);
    res.type('png').send(await bwipjs.toBuffer({ bcid: 'code128', text: awb, scale: 3, height: 16, paddingwidth: 10 }));
  });

  app.get('/vendor/zxing.js', (req, res) => res.sendFile(scanner));
  app.use(express.static(assets, { index: false }));
  app.get(['/', '/scan', '/label/:awb', '/recipient/:token'], (req, res) => {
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
