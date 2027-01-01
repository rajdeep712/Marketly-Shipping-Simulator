import { randomUUID } from 'node:crypto';
import { openDatabase } from '../src/db.mjs';
import { hashAgentPassword, validUsername } from '../src/pickup-agents.mjs';

const [action, rawUsername, rawName] = process.argv.slice(2);
const username = rawUsername?.trim().toLowerCase();
const displayName = rawName?.trim();
const password = process.env.PICKUP_AGENT_PASSWORD;
if (!['set', 'disable'].includes(action) || !validUsername.test(username ?? '') ||
    (action === 'set' && (!displayName || displayName.length > 80 || !password || password.length < 12 || password.length > 200))) {
  console.error('Run pickup-agent.mjs set USERNAME "Display name" with PICKUP_AGENT_PASSWORD (12–200 characters), or run pickup-agent.mjs disable USERNAME.');
  process.exit(1);
}
const db = await openDatabase({ url: process.env.DATABASE_URL, directory: process.env.DATA_DIR || '.data/postgres' });
try {
  const passwordHash = action === 'set' ? await hashAgentPassword(password) : null;
  const id = await db.transaction(async tx => {
    const result = action === 'set'
      ? await tx.query(`INSERT INTO pickup_agents (id,username,display_name,password_hash) VALUES ($1,$2,$3,$4)
          ON CONFLICT (username) DO UPDATE SET display_name=EXCLUDED.display_name,password_hash=EXCLUDED.password_hash,active=true RETURNING id`,
        ['AGT-' + randomUUID().toUpperCase(), username, displayName, passwordHash])
      : await tx.query('UPDATE pickup_agents SET active=false WHERE username=$1 RETURNING id', [username]);
    const id = result.rows[0]?.id;
    if (!id) throw new Error('Agent not found.');
    await tx.query('DELETE FROM pickup_agent_sessions WHERE agent_id=$1', [id]);
    return id;
  });
  console.log(id);
} finally { await db.close(); }
