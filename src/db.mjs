import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

const schema = `
CREATE TABLE IF NOT EXISTS shipments (
  id TEXT PRIMARY KEY,
  awb TEXT NOT NULL UNIQUE,
  recipient_token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  details JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  pin_failures INTEGER NOT NULL DEFAULT 0,
  pin_locked_until TIMESTAMPTZ
);
ALTER TABLE shipments ALTER COLUMN awb DROP NOT NULL;
ALTER TABLE shipments ALTER COLUMN recipient_token DROP NOT NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS marketly_order_reference TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS shipments_marketly_order_reference ON shipments (marketly_order_reference);
CREATE INDEX IF NOT EXISTS shipments_status_created ON shipments (status, created_at DESC);
CREATE TABLE IF NOT EXISTS marketly_manifests (
  id TEXT PRIMARY KEY,
  seller_reference TEXT NOT NULL,
  awbs TEXT[] NOT NULL
);
ALTER TABLE marketly_manifests ADD COLUMN IF NOT EXISTS pickup_receipt JSONB;
ALTER TABLE marketly_manifests ADD COLUMN IF NOT EXISTS pickup_qr_hash TEXT;
ALTER TABLE marketly_manifests ADD COLUMN IF NOT EXISTS pickup_qr_expires_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS pickup_agents (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS pickup_agent_sessions (
  token_hash TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES pickup_agents(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS warehouse_tags (id TEXT PRIMARY KEY, shipment_id TEXT NOT NULL REFERENCES shipments(id));
CREATE TABLE IF NOT EXISTS webhook_inbox (id TEXT PRIMARY KEY, body JSONB NOT NULL, received_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS scans (
  id TEXT PRIMARY KEY,
  shipment_id TEXT NOT NULL REFERENCES shipments(id),
  sequence INTEGER NOT NULL,
  status TEXT NOT NULL,
  location TEXT NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  occurred_at TIMESTAMPTZ,
  source TEXT NOT NULL,
  UNIQUE (shipment_id, sequence)
);
ALTER TABLE scans ADD COLUMN IF NOT EXISTS activity TEXT;
CREATE INDEX IF NOT EXISTS scans_due ON scans (due_at) WHERE occurred_at IS NULL;
CREATE TABLE IF NOT EXISTS webhook_outbox (
  event_id TEXT PRIMARY KEY REFERENCES scans(id),
  body TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS webhook_due ON webhook_outbox (next_attempt_at) WHERE sent_at IS NULL;
`;

export async function openDatabase({ url, directory = 'memory://' } = {}) {
  if (!url) {
    if (directory !== 'memory://') await mkdir(dirname(directory), { recursive: true });
    const database = new PGlite(directory);
    await database.exec(schema);
    return database;
  }

  const pool = new pg.Pool({ connectionString: url });
  pool.on('error', error => console.error('Idle database connection:', error.message));
  try {
    await pool.query(schema);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    query: (...args) => pool.query(...args),
    close: () => pool.end(),
    async transaction(run) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await run(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  };
}
