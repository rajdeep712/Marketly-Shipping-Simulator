import { sign } from './shipments.mjs';

export async function deliverWebhook(db, url, secret) {
  const { rows: [event] } = await db.query(`
    UPDATE webhook_outbox SET attempts = attempts + 1, next_attempt_at = NOW() + INTERVAL '30 seconds'
    WHERE event_id = (
      SELECT w.event_id FROM webhook_outbox w JOIN scans s ON s.id = w.event_id
      WHERE w.sent_at IS NULL AND w.attempts < 10 AND w.next_attempt_at <= NOW()
        AND NOT EXISTS (
          SELECT 1 FROM webhook_outbox prev JOIN scans p ON p.id = prev.event_id
          WHERE p.shipment_id = s.shipment_id AND p.sequence < s.sequence
            AND prev.sent_at IS NULL AND (prev.attempts < 10 OR prev.next_attempt_at > NOW())
        )
      ORDER BY w.next_attempt_at, s.sequence LIMIT 1 FOR UPDATE OF w SKIP LOCKED
    ) RETURNING *
  `);
  if (!event) return false;
  const timestamp = String(Math.floor(Date.now() / 1000));
  try {
    const response = await fetch(url, {
      method: 'POST', body: event.body, redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        'content-type': 'application/json',
        'x-shipping-event-id': event.event_id, 'x-shipping-timestamp': timestamp,
        'x-shipping-signature': sign(secret, timestamp + '.' + event.body)
      }
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error('Receiver returned HTTP ' + response.status);
    await db.query('UPDATE webhook_outbox SET sent_at=NOW(), last_error=NULL WHERE event_id=$1', [event.event_id]);
  } catch (error) {
    const retrySeconds = event.attempts >= 10 ? 0 : Math.min(3600, 5 * 2 ** (event.attempts - 1));
    await db.query(`
      UPDATE webhook_outbox SET next_attempt_at=NOW() + $2::int * INTERVAL '1 second', last_error=$3
      WHERE event_id=$1
    `, [event.event_id, retrySeconds, error.message.slice(0, 180)]);
  }
  return true;
}
