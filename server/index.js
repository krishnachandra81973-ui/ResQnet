import express from 'express';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEscalationEngine } from './escalationEngine.js';
import { deliverExternalWhatsApp } from './ghostDispatch.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApp(options = {}) {
  const app = express();
  const engine = createEscalationEngine(options);
  const publicDir = options.publicDir || path.resolve(__dirname, '../public');

  app.use(express.json({ limit: '1mb' }));

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  app.use(
    express.static(publicDir, {
      setHeaders(res, filePath) {
        if (filePath.endsWith(`${path.sep}manifest.json`)) {
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        } else if (filePath.endsWith(`${path.sep}sw.js`)) {
          res.setHeader('Service-Worker-Allowed', '/');
          res.setHeader('Cache-Control', 'no-cache');
        } else if (filePath.includes(`${path.sep}downloads${path.sep}`)) {
          res.setHeader('Content-Disposition', `attachment; filename="${path.basename(filePath)}"`);
        }
      }
    })
  );

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'chaitanya', timestamp: new Date().toISOString() });
  });

  app.get('/api/config', (_req, res) => {
    res.json({ ok: true, config: engine.getConfig() });
  });

  app.post('/api/config', (req, res) => {
    const config = engine.updateConfig(req.body || {});
    res.json({ ok: true, config });
  });

  app.post('/api/arm', async (req, res, next) => {
    try {
      const result = engine.armSession(req.body || {});
      const logsData = engine.getSessionLogs(result.token);
      await deliverExternalWhatsApp(logsData.dispatches);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/stream', (req, res, next) => {
    try {
      const { token, iv, ciphertext, threatScore, signals } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      const result = engine.recordStream(token, { iv, ciphertext, threatScore, signals });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/events/:token', (req, res, next) => {
    try {
      const { token } = req.params;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      const unregister = engine.registerSseClient(token, res);
      const keepAlive = setInterval(() => {
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(keepAlive);
        }
      }, 20000);
      if (typeof keepAlive.unref === 'function') keepAlive.unref();

      req.on('close', () => {
        clearInterval(keepAlive);
        unregister();
      });
    } catch (err) {
      if (!res.headersSent) {
        next(err);
      }
    }
  });

  app.post('/api/heartbeat', (req, res, next) => {
    try {
      const { token } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      res.json(engine.recordHeartbeat(token));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/simulate-heartbeat-loss', (req, res, next) => {
    try {
      const { token, missedCount } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      res.json(engine.simulateHeartbeatLoss(token, missedCount));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ble-witness', (req, res, next) => {
    try {
      res.json(engine.processBleWitness(req.body || {}));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/escalate', (req, res, next) => {
    try {
      const { token, tier, reason } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      res.json(engine.escalateSession(token, { tier, reason }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/checkin', (req, res, next) => {
    try {
      const { token, template, message } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      res.json(engine.disguisedCheckIn(token, { template, message }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/disarm', (req, res, next) => {
    try {
      const { token, reason } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      res.json(engine.disarmSession(token, { reason }));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/logs/:token', (req, res, next) => {
    try {
      res.json(engine.getSessionLogs(req.params.token));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/sessions', (_req, res) => {
    res.json({ ok: true, sessions: engine.listSessions() });
  });

  app.use((err, _req, res, _next) => {
    const status = err.statusCode || 500;
    res.status(status).json({
      ok: false,
      error: err.message || 'Internal server error'
    });
  });

  return { app, engine };
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const port = Number(process.env.PORT || 3000);
  const { app } = createApp();
  app.listen(port, () => {
    console.log(`Chaitanya server listening on http://localhost:${port}`);
  });
}

// Export Express app for Vercel Serverless Functions
export default createApp().app;
