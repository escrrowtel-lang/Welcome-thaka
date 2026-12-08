// Local-only health endpoint (bound to 127.0.0.1). Returns no secrets and no
// user data. Intended for `curl http://127.0.0.1:8787/health` and monitoring.

import http from 'node:http';

export function createHealthServer({ host, port, state, db, now = Date.now }) {
  return http.createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/health') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'not_found' }));
      return;
    }

    let databaseOk = true;
    try {
      await db.get('SELECT 1 AS ok');
    } catch {
      databaseOk = false;
    }

    const body = {
      status: databaseOk && state.polling !== 'error' ? 'ok' : 'degraded',
      uptime_seconds: Math.round(process.uptime()),
      database: databaseOk ? 'ok' : 'error',
      polling: {
        status: state.polling,
        last_success_at: state.lastPollOkAt ? new Date(state.lastPollOkAt).toISOString() : null,
        last_error_reason: state.lastPollError ?? null,
      },
      broadcast_running: state.broadcastRunning ? state.broadcastRunning() : false,
      checked_at: new Date(now()).toISOString(),
    };
    res.writeHead(body.status === 'ok' ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }).listen(port, host);
}
