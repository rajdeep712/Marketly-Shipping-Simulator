import { createHash, randomBytes, scrypt as derive, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './lanes.mjs';

const scrypt = promisify(derive);
const digest = value => createHash('sha256').update(value).digest('hex');
const lifetime = 8 * 3600 * 1000;
export const validUsername = /^[a-z0-9][a-z0-9._-]{2,39}$/;

export async function hashAgentPassword(password, salt = randomBytes(16).toString('hex')) {
  return salt + ':' + (await scrypt(password, salt, 64)).toString('hex');
}

export function installPickupAgents(app, { db, shipping, secure }) {
  const name = secure ? '__Host-marketly-pickup-agent' : 'marketly-pickup-agent';
  const options = { secure, httpOnly: true, sameSite: 'strict', path: '/' };
  const attempts = new Map();
  function sessionToken(req) {
    return (req.get('cookie') ?? '').match(new RegExp('(?:^|;\\s*)' + name + '=([a-f0-9]{64})(?:;|$)'))?.[1];
  }
  async function agentFor(req) {
    const token = sessionToken(req);
    if (!token) return null;
    const { rows: [agent] } = await db.query(
      'SELECT a.id, a.display_name FROM pickup_agent_sessions s JOIN pickup_agents a ON a.id=s.agent_id WHERE s.token_hash=$1 AND s.expires_at>NOW() AND a.active', [digest(token)]);
    return agent ?? null;
  }
  app.get('/api/agent/session', async (req, res) => {
    const agent = await agentFor(req);
    res.json({ agent: agent && { id: agent.id, name: agent.display_name } });
  });
  app.post('/api/agent/login', async (req, res) => {
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!validUsername.test(username) || typeof password !== 'string' || password.length < 12 || password.length > 200) {
      throw new HttpError(401, 'Incorrect username or password.');
    }
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key);
    const keys = ['ip:' + req.ip, 'user:' + username];
    for (const [index, key] of keys.entries()) {
      if ((attempts.get(key)?.count ?? 0) >= (index ? 8 : 80)) throw new HttpError(429, 'Too many login attempts. Try again later.');
    }
    for (const key of keys) {
      const entry = attempts.get(key) ?? { until: now + 10 * 60000, count: 0 };
      entry.count++;
      attempts.set(key, entry);
    }
    const { rows: [agent] } = await db.query('SELECT * FROM pickup_agents WHERE username=$1 AND active', [username]);
    const stored = agent?.password_hash ?? '0'.repeat(32) + ':' + '0'.repeat(128);
    const computed = await hashAgentPassword(password, stored.split(':')[0]);
    if (!agent || !timingSafeEqual(Buffer.from(stored), Buffer.from(computed))) {
      throw new HttpError(401, 'Incorrect username or password.');
    }
    attempts.delete(keys[1]);
    const token = randomBytes(32).toString('hex');
    await db.query('DELETE FROM pickup_agent_sessions WHERE expires_at<=NOW()');
    await db.query('INSERT INTO pickup_agent_sessions (token_hash,agent_id,expires_at) VALUES ($1,$2,$3)',
      [digest(token), agent.id, new Date(now + lifetime)]);
    res.cookie(name, token, { ...options, maxAge: lifetime }).json({ agent: { id: agent.id, name: agent.display_name } });
  });
  app.post('/api/agent/logout', async (req, res) => {
    const token = sessionToken(req);
    if (token) await db.query('DELETE FROM pickup_agent_sessions WHERE token_hash=$1', [digest(token)]);
    res.clearCookie(name, options).json({ ok: true });
  });
  async function verifiedPickup(req) {
    const agent = await agentFor(req);
    if (!agent) throw new HttpError(401, 'Sign in as a pickup agent.');
    const code = req.body?.code;
    if (typeof code !== 'string' || !/^MKM[A-F0-9]{12}\.[a-f0-9]{64}$/.test(code)) throw new HttpError(422, 'Scan a Marketly handover QR code.');
    const [id, proof] = code.split('.');
    return { id, proof, agent };
  }

  app.post('/api/agent/pickup-preview', async (req, res) => {
    const { id, proof, agent } = await verifiedPickup(req);
    res.json(await shipping.previewAgentPickup(id, proof, agent));
  });
  app.post('/api/agent/pickup', async (req, res) => {
    const { id, proof, agent } = await verifiedPickup(req);
    const count = req.body?.bagCount;
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new HttpError(422, 'Review the manifest and confirm the bag count before pickup.');
    }
    res.json(await shipping.pickupByAgent(id, proof, agent, count));
  });
}
