import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEscalationEngine } from './escalationEngine.js';
import { deliverExternalNotifications } from './ghostDispatch.js';
import authRouter from './auth.js';
import { getSupabaseAdmin, requireAuth, requireOwnedSession, requireSseTicket } from './supabase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApp(options = {}) {
  const app = express();
  const engine = createEscalationEngine(options);
  const publicDir = options.publicDir || path.resolve(__dirname, '../public');

  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim()).filter(Boolean);
    const origin = req.headers.origin;
    if (origin && allowed.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Access-Control-Allow-Credentials', 'true'); }
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  app.use('/api/auth', authRouter);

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
    res.json({ ok: true, service: 'resqnet', timestamp: new Date().toISOString() });
  });

  app.use('/api', (req, res, next) => (req.path === '/health' || req.path.startsWith('/events/')) ? next() : requireAuth(req, res, next));

  const testMode = process.env.NODE_ENV === 'test' && process.env.ALLOW_INSECURE_TEST_AUTH === 'true';

  async function readUserContacts(userId) {
    if (testMode) return engine.getConfig().contacts;
    const { data, error } = await getSupabaseAdmin().from('emergency_contacts').select('id,name,phone,whatsapp_enabled,sms_enabled,circle').eq('user_id', userId).order('created_at');
    if (error) throw error;
    return { circle1: data.filter((c) => c.circle === 1).map((c) => ({ id:c.id,name:c.name,phone:c.phone,whatsapp:c.whatsapp_enabled?c.phone:'',sms:c.sms_enabled })), circle2: data.filter((c) => c.circle === 2).map((c) => ({ id:c.id,name:c.name,phone:c.phone,whatsapp:c.whatsapp_enabled?c.phone:'',sms:c.sms_enabled })), securityWebhook: '' };
  }

  app.get('/api/config', async (req, res, next) => {
    try { const config = engine.getConfig(); config.contacts = await readUserContacts(req.user.id); res.json({ ok: true, config }); } catch (e) { next(e); }
  });

  app.post('/api/config', async (req, res, next) => {
    try {
      const body = req.body || {};
      const contacts = body.contacts || {};
      if (testMode) { const config=engine.updateConfig({wakePhrase:body.wakePhrase,contacts}); return res.json({ok:true,config}); }
      const db = getSupabaseAdmin();
      const rows = [...(contacts.circle1 || []).map((c) => ({...c,circle:1})), ...(contacts.circle2 || []).map((c) => ({...c,circle:2}))].filter((c) => c.phone);
      for (const c of rows) { if (!/^\+[1-9]\d{7,14}$/.test(c.phone)) return res.status(400).json({ok:false,error:'Emergency contact numbers must use international format, e.g. +919876543210.'}); }
      const { error: delError } = await db.from('emergency_contacts').delete().eq('user_id', req.user.id); if (delError) throw delError;
      if (rows.length) { const { error } = await db.from('emergency_contacts').insert(rows.map((c) => ({ user_id:req.user.id,name:String(c.name||'Emergency contact').slice(0,80),phone:c.phone,whatsapp_enabled:true,sms_enabled:true,circle:c.circle }))); if (error) throw error; }
      const config = engine.updateConfig({ wakePhrase: body.wakePhrase }); config.contacts = await readUserContacts(req.user.id);
      res.json({ ok: true, config });
    } catch (e) { next(e); }
  });

  app.get('/api/contacts', async (req,res,next) => { try { const contacts=await readUserContacts(req.user.id); res.json({ok:true,contacts}); } catch(e){next(e);} });

  async function persistDispatchAttempts(userId, token, dispatches) {
    if (testMode) return;
    const db = getSupabaseAdmin();
    const { data: session } = await db.from('sos_sessions').select('id').eq('token', token).eq('user_id', userId).maybeSingle();
    if (!session) return;
    const rows = (dispatches || []).filter((d) => d.channel === 'sms' || d.channel === 'whatsapp').map((d) => ({
      session_id:session.id,user_id:userId,channel:d.channel,recipient_masked:String(d.recipient||'').replace(/.(?=.{4})/g,'•'),provider_status:d.status || d.deliveryMode,provider_message_id:d.providerMessageId || null
    }));
    if (rows.length) { const { error } = await db.from('notification_attempts').insert(rows); if (error) console.error('notification audit insert failed', error.message); }
  }

  app.post('/api/arm', async (req, res, next) => {
    try {
      const contacts = await readUserContacts(req.user.id);
      engine.updateConfig({ contacts });
      const result = engine.armSession(req.body || {});
      const loc = req.body?.location || {};
      if (!testMode) {
        const { error: saveError } = await getSupabaseAdmin().from('sos_sessions').insert({ token:result.token,user_id:req.user.id,source:req.body?.source || 'passive_fusion',latitude:Number.isFinite(Number(loc.lat))?Number(loc.lat):null,longitude:Number.isFinite(Number(loc.lng))?Number(loc.lng):null,accuracy_m:Number.isFinite(Number(loc.accuracy))?Number(loc.accuracy):null });
        if (saveError) throw saveError;
      }
      const logsData = engine.getSessionLogs(result.token);
      await deliverExternalNotifications(logsData.dispatches);
      await persistDispatchAttempts(req.user.id, result.token, logsData.dispatches);
      if (!testMode) { const sessionRow=await getSupabaseAdmin().from('sos_sessions').select('id').eq('token',result.token).single(); if(sessionRow.error) throw sessionRow.error; await getSupabaseAdmin().from('sos_events').insert({user_id:req.user.id,session_id:sessionRow.data.id,event_type:'SOS_ARMED',payload:{source:req.body?.source,location:loc}}); }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/events-ticket', async (req,res,next) => {
    try {
      const token=req.body?.token;
      if (!token) return res.status(400).json({ok:false,error:'Session token is required.'});
      if (testMode) return res.json({ok:true,ticket:'test-ticket'});
      const {data:session,error:sessionError}=await getSupabaseAdmin().from('sos_sessions').select('id').eq('token',token).eq('user_id',req.user.id).maybeSingle();
      if (sessionError) throw sessionError; if (!session) return res.status(404).json({ok:false,error:'Session not found or access denied.'});
      const ticket=crypto.randomBytes(32).toString('hex');
      const {error}=await getSupabaseAdmin().from('sse_tickets').insert({ticket_hash:crypto.createHash('sha256').update(ticket).digest('hex'),user_id:req.user.id,session_token:token,expires_at:new Date(Date.now()+60_000).toISOString()});
      if (error) throw error;
      res.json({ok:true,ticket});
    } catch(error){next(error);}
  });

  app.post('/api/stream', requireOwnedSession, async (req, res, next) => {
    try {
      const { token, iv, ciphertext, threatScore, signals } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      const result = engine.recordStream(token, { iv, ciphertext, threatScore, signals });
      if (!testMode) { const row=await getSupabaseAdmin().from('sos_sessions').select('id').eq('token',token).eq('user_id',req.user.id).single(); if(row.error) throw row.error; const {error}=await getSupabaseAdmin().from('sos_events').insert({user_id:req.user.id,session_id:row.data.id,event_type:'ENCRYPTED_LOCATION_STREAM',payload:{iv,ciphertext,threatScore,signals}}); if(error) throw error; }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/events/:token', requireSseTicket, requireOwnedSession, (req, res, next) => {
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

  app.post('/api/heartbeat', requireOwnedSession, (req, res, next) => {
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

  app.post('/api/simulate-heartbeat-loss', requireOwnedSession, (req, res, next) => {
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

  app.post('/api/escalate', requireOwnedSession, async (req, res, next) => {
    try {
      const { token, tier, reason } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      const result = engine.escalateSession(token, { tier, reason });
      if (!testMode) { const row=await getSupabaseAdmin().from('sos_sessions').select('id').eq('token',token).eq('user_id',req.user.id).single(); if(row.error) throw row.error; await getSupabaseAdmin().from('sos_events').insert({user_id:req.user.id,session_id:row.data.id,event_type:'SOS_ESCALATED',payload:{tier:result.tier,reason}}); }
      await deliverExternalNotifications(engine.getSessionLogs(token).dispatches);
      await persistDispatchAttempts(req.user.id, token, engine.getSessionLogs(token).dispatches);
      if (!testMode) await getSupabaseAdmin().from('sos_sessions').update({tier:result.tier,updated_at:new Date().toISOString()}).eq('token',token).eq('user_id',req.user.id);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/checkin', requireOwnedSession, (req, res, next) => {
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

  app.post('/api/disarm', requireOwnedSession, async (req, res, next) => {
    try {
      const { token, reason } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      const result = engine.disarmSession(token, { reason });
      await deliverExternalNotifications(engine.getSessionLogs(token).dispatches);
      await persistDispatchAttempts(req.user.id, token, engine.getSessionLogs(token).dispatches);
      if (!testMode) await getSupabaseAdmin().from('sos_sessions').update({status:'CLOSED',tier:result.tier,ended_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('token',token).eq('user_id',req.user.id);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/logs/:token', requireOwnedSession, (req, res, next) => {
    try {
      res.json(engine.getSessionLogs(req.params.token));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/sessions', async (req, res, next) => {
    try { if(testMode) return res.json({ok:true,sessions:engine.listSessions()}); const {data,error}=await getSupabaseAdmin().from('sos_sessions').select('token,status,tier,source,latitude,longitude,created_at,updated_at,ended_at').eq('user_id',req.user.id).order('created_at',{ascending:false}).limit(50); if(error) throw error; res.json({ok:true,sessions:data}); } catch(e){next(e);} 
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
    console.log(`ResQnet server listening on http://localhost:${port}`);
  });
}

// Export Express app for Vercel Serverless Functions
export default createApp().app;
