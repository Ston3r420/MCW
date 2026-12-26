const axios = require('axios');
const fs = require('fs');
const path = require('path');

/**
 * Polls the Marbles on Stream local API event feed and records every event.
 * Once we have real race-finish event payloads, onEvent can map them directly
 * to POST /api/races without waiting for CSV files.
 */
function startMoSApiPoller({ baseUrl, token, pollMs = 2000, onEvent, debug = () => {} }) {
  if (!baseUrl || !token) return null;

  const client = axios.create({
    baseURL: baseUrl.replace(/\/$/, ''),
    headers: { Authorization: `Bearer ${token}` },
    timeout: 5000,
  });

  const logPath = path.join(__dirname, 'mos-events.log');
  let cursor = null;
  let stopped = false;

  async function tick() {
    try {
      if (!cursor) {
        const res = await client.get('/mos/local/v1/live/state');
        cursor = res.data.cursor || null;
        debug(`[MoS API] state: ${res.data.mode}/${res.data.phase}, cursor=${cursor}`);
      }

      const params = { limit: 50 };
      if (cursor) params.after = cursor;
      const res = await client.get('/mos/local/v1/live/events', { params });
      const events = res.data.events || [];

      for (const ev of events) {
        fs.appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), event: ev }) + '\n', 'utf8');
        console.log(`[MoS API] event: ${ev.type || ev.eventType || ev.name || JSON.stringify(ev).slice(0, 160)}`);
        if (onEvent) {
          try { await onEvent(ev); } catch (e) { console.error('[MoS API] handler error:', e.message); }
        }
      }

      if (res.data.nextCursor) cursor = res.data.nextCursor;
      if (res.data.hasMore) {
        setImmediate(tick);
        return;
      }
    } catch (err) {
      debug(`[MoS API] poll failed: ${err.message}`);
    }

    if (!stopped) setTimeout(tick, pollMs);
  }

  tick();
  return { stop() { stopped = true; } };
}

module.exports = { startMoSApiPoller };
