import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createEscalationEngine } from './escalationEngine.js';
import { deliverExternalNotifications, formatE164, isValidNtfyTopic, normalizeNtfyTopic, resolvePublicBaseUrl } from './ghostDispatch.js';
import { parseBleWitnessPayload } from './bleWitness.js';
import { createSafePlacesLookup, lookupSafePlaces } from './safePlaces.js';
import authRouter from './auth.js';
import { getSupabaseAdmin, isSupabaseConfigured, requireAuth, requireOwnedSession, requireSseTicket } from './supabase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXTRA_CONTACT_PREFIX = '[Extra] ';

function isMissingColumnError(error) {
  if (!error) return false;
  return (
    error.status === 400 ||
    error.code === 'PGRST204' ||
    error.code === '42703' ||
    /could not find .* column|column .* does not exist/i.test(error.message || '')
  );
}

function isPermissionDeniedError(error) {
  if (!error) return false;
  return (
    error.status === 401 ||
    error.status === 403 ||
    error.code === '42501' ||
    /permission denied|row-level security|insufficient_privilege/i.test(error.message || '')
  );
}

function normalizeContactListInput(list, defaultName = 'Emergency contact') {
  if (!Array.isArray(list)) return [];
  const normalized = [];
  for (const item of list) {
    if (typeof item === 'string') {
      const raw = item.trim();
      if (!raw) continue;
      const phone = formatE164(raw);
      normalized.push({
        name: defaultName,
        phone: phone || raw,
        whatsapp: phone || raw,
        sms: true,
        saved: true
      });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const rawPhone = item.phone != null ? String(item.phone).trim() : '';
    const phone = rawPhone ? formatE164(rawPhone) : '';
    const email = item.email ? String(item.email).trim() : '';
    if (!rawPhone && !email) continue;
    const cleanName = String(item.name || defaultName)
      .replace(/^\[Extra\]\s*/i, '')
      .trim()
      .slice(0, 80) || defaultName;
    normalized.push({
      ...(item.id ? { id: item.id } : {}),
      name: cleanName,
      phone: phone || rawPhone,
      whatsapp: item.whatsapp !== undefined ? (item.whatsapp ? (formatE164(item.whatsapp) || String(item.whatsapp).trim()) : '') : (phone || rawPhone),
      ...(email ? { email } : {}),
      sms: item.sms !== false && item.sms_enabled !== false && item.smsEnabled !== false,
      saved: true
    });
  }
  return normalized;
}

function normalizeContactsPayload(contacts = {}) {
  return {
    circle1: normalizeContactListInput(contacts.circle1, 'Guardian 1'),
    circle2: normalizeContactListInput(contacts.circle2, 'Guardian 2'),
    additional: normalizeContactListInput(contacts.additional, 'Additional Contact'),
    securityWebhook: typeof contacts.securityWebhook === 'string' ? contacts.securityWebhook.trim() : ''
  };
}

function hasAnyContacts(contacts) {
  if (!contacts || typeof contacts !== 'object') return false;
  return Boolean(
    (Array.isArray(contacts.circle1) && contacts.circle1.length > 0) ||
    (Array.isArray(contacts.circle2) && contacts.circle2.length > 0) ||
    (Array.isArray(contacts.additional) && contacts.additional.length > 0)
  );
}

export function createApp(options = {}) {
  const app = express();
  const pendingDispatchPromises = new Set();
  const safePlacesLookup =
    typeof options.safePlacesLookup === 'function'
      ? options.safePlacesLookup
      : (options.safePlacesFetchImpl ? createSafePlacesLookup({ fetchImpl: options.safePlacesFetchImpl }) : lookupSafePlaces);

  const engine = createEscalationEngine({
    ...options,
    onDispatch: (dispatches) => {
      // Each callback receives only the newly-created records, including timer/BLE paths.
      const deliveryPromise = deliverExternalNotifications(dispatches, {
        fetchImpl: options.fetchImpl,
        ntfyEnabled: options.ntfyEnabled
      })
        .catch(() => {})
        .finally(() => pendingDispatchPromises.delete(deliveryPromise));
      pendingDispatchPromises.add(deliveryPromise);
      if (typeof options.onDispatch === 'function') options.onDispatch(dispatches);
      return deliveryPromise;
    }
  });

  async function flushPendingDispatches() {
    await engine.flushPendingDispatches();
    while (pendingDispatchPromises.size) {
      await Promise.all([...pendingDispatchPromises]);
    }
  }

  const publicDir = options.publicDir || path.resolve(__dirname, '../public');

  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), payment=(), usb=()');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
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

  app.use('/api', (req, res, next) =>
    (req.path === '/health' ||
      req.path.startsWith('/events/') ||
      (req.method === 'GET' && req.path === '/safe-places') ||
      (req.method === 'GET' && req.path.startsWith('/track/')))
      ? next()
      : requireAuth(req, res, next)
  );

  app.get('/api/safe-places', async (req, res, next) => {
    try {
      const result = await safePlacesLookup({
        lat: req.query.lat,
        lng: req.query.lng,
        radius: req.query.radius
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  const testMode = process.env.NODE_ENV === 'test' && process.env.ALLOW_INSECURE_TEST_AUTH === 'true';
  const useMemoryStore = testMode || !isSupabaseConfigured();

  async function readUserContacts(userId, dbClient = null) {
    if (useMemoryStore) {
      const contacts = engine.getConfig().contacts;
      return {
        circle1: (contacts.circle1 || []).map((c) => ({ ...c, saved: true })),
        circle2: (contacts.circle2 || []).map((c) => ({ ...c, saved: true })),
        additional: (contacts.additional || []).map((c) => ({ ...c, saved: true })),
        securityWebhook: contacts.securityWebhook || ''
      };
    }
    const clients = dbClient ? [dbClient, getSupabaseAdmin()] : [getSupabaseAdmin()];
    let data = null;
    let lastError = null;
    for (const db of clients) {
      const res = await db
        .from('emergency_contacts')
        .select('id,name,phone,whatsapp_enabled,sms_enabled,circle')
        .eq('user_id', userId)
        .order('created_at');
      if (!res.error) {
        data = res.data;
        lastError = null;
        break;
      }
      lastError = res.error;
      if (!isPermissionDeniedError(res.error)) break;
    }
    if (lastError) {
      if (isPermissionDeniedError(lastError)) {
        return { circle1: [], circle2: [], additional: [], securityWebhook: '' };
      }
      throw lastError;
    }

    const circle1 = [];
    const circle2 = [];
    const additional = [];
    for (const c of data || []) {
      const base = {
        id: c.id,
        name: c.name,
        phone: c.phone,
        whatsapp: c.whatsapp_enabled ? c.phone : '',
        sms: c.sms_enabled,
        saved: true
      };
      if (c.circle === 1) {
        circle1.push(base);
      } else if (c.circle === 2 && typeof c.name === 'string' && c.name.startsWith(EXTRA_CONTACT_PREFIX)) {
        additional.push({
          ...base,
          name: c.name.slice(EXTRA_CONTACT_PREFIX.length).trim() || 'Additional Contact'
        });
      } else {
        circle2.push(base);
      }
    }
    return { circle1, circle2, additional, securityWebhook: '' };
  }

  async function readUserProfileConfig(userId, dbClient = null) {
    if (useMemoryStore) return {};
    const clients = dbClient ? [dbClient, getSupabaseAdmin()] : [getSupabaseAdmin()];
    let lastError = null;
    for (const db of clients) {
      const { data, error } = await db
        .from('profiles')
        .select('wake_phrase,ntfy_topic')
        .eq('id', userId)
        .maybeSingle();
      if (!error) {
        const out = {};
        if (typeof data?.wake_phrase === 'string' && data.wake_phrase.trim()) {
          out.wakePhrase = data.wake_phrase.trim();
        }
        if (typeof data?.ntfy_topic === 'string') {
          out.ntfyTopic = normalizeNtfyTopic(data.ntfy_topic);
        }
        return out;
      }
      if (isMissingColumnError(error)) return {};
      if (isPermissionDeniedError(error)) {
        lastError = error;
        continue;
      }
      throw error;
    }
    if (lastError && isPermissionDeniedError(lastError)) return {};
    return {};
  }

  async function writeUserProfileConfig(userId, { wakePhrase, ntfyTopic }, dbClient = null) {
    if (useMemoryStore) return;
    const patch = {};
    if (typeof wakePhrase === 'string' && wakePhrase.trim()) {
      patch.wake_phrase = wakePhrase.trim();
    }
    if (ntfyTopic !== undefined) {
      patch.ntfy_topic = ntfyTopic || null;
    }
    if (!Object.keys(patch).length) return;
    patch.updated_at = new Date().toISOString();
    const clients = dbClient ? [dbClient, getSupabaseAdmin()] : [getSupabaseAdmin()];
    for (const db of clients) {
      const { error } = await db
        .from('profiles')
        .update(patch)
        .eq('id', userId);
      if (!error || isMissingColumnError(error)) return;
      if (isPermissionDeniedError(error)) continue;
      throw error;
    }
  }

  async function ensureSessionHydrated(token, { userId, publicBaseUrl, tokenPrefix } = {}) {
    if (useMemoryStore) return null;
    if (token && engine.hasSession(token)) return null;

    const db = getSupabaseAdmin();
    let query = db
      .from('sos_sessions')
      .select('id, token, user_id, status, tier, source, latitude, longitude, accuracy_m, last_heartbeat_at, next_deadline_at, created_at, updated_at, ended_at');

    if (token) {
      query = query.eq('token', token);
    } else if (tokenPrefix) {
      query = query.like('token', `${tokenPrefix}%`).order('created_at', { ascending: false }).limit(1);
    } else {
      return null;
    }

    if (userId) {
      query = query.eq('user_id', userId);
    }

    const { data: sessionRow, error: sessionErr } = await query.maybeSingle();
    if (sessionErr) throw sessionErr;
    if (!sessionRow) return null;
    if (engine.hasSession(sessionRow.token)) return sessionRow;

    const ownerId = sessionRow.user_id || userId || null;
    const [contacts, profileCfg, eventsRes] = await Promise.all([
      ownerId ? readUserContacts(ownerId).catch(() => ({ circle1: [], circle2: [], additional: [], securityWebhook: '' })) : Promise.resolve(null),
      ownerId ? readUserProfileConfig(ownerId).catch(() => ({})) : Promise.resolve({}),
      sessionRow.id
        ? Promise.resolve(
            db
              .from('sos_events')
              .select('event_type, payload, created_at')
              .eq('session_id', sessionRow.id)
              .order('created_at', { ascending: true })
              .limit(100)
          ).catch(() => ({ data: [], error: null }))
        : Promise.resolve({ data: [], error: null })
    ]);

    const events = Array.isArray(eventsRes?.data) ? eventsRes.data : [];
    let ntfyTopic = profileCfg?.ntfyTopic;
    let initialLocation = null;
    const locationHistory = [];
    const timeline = [];

    for (const ev of events) {
      if (ev.event_type === 'SOS_ARMED' && ev.payload?.ntfyTopic) {
        ntfyTopic = ev.payload.ntfyTopic;
      }
      const evLoc = ev.payload?.location;
      if (evLoc && Number.isFinite(Number(evLoc.lat)) && Number.isFinite(Number(evLoc.lng))) {
        const norm = {
          lat: Number(evLoc.lat),
          lng: Number(evLoc.lng),
          accuracy: evLoc.accuracy != null && Number.isFinite(Number(evLoc.accuracy)) ? Number(evLoc.accuracy) : null
        };
        if (!initialLocation) initialLocation = norm;
        locationHistory.push({ ...norm, recordedAt: ev.created_at });
      }
      timeline.push({
        timestamp: ev.created_at,
        event: ev.event_type,
        tier: sessionRow.tier,
        detail: ev.payload?.reason || ''
      });
    }

    const dbLoc =
      sessionRow.latitude != null &&
      sessionRow.longitude != null &&
      Number.isFinite(Number(sessionRow.latitude)) &&
      Number.isFinite(Number(sessionRow.longitude))
        ? {
            lat: Number(sessionRow.latitude),
            lng: Number(sessionRow.longitude),
            accuracy: sessionRow.accuracy_m != null && Number.isFinite(Number(sessionRow.accuracy_m)) ? Number(sessionRow.accuracy_m) : null
          }
        : null;

    engine.hydrateSession({
      token: sessionRow.token,
      userId: ownerId,
      publicBaseUrl,
      contacts,
      ntfyTopic,
      tier: sessionRow.status === 'CLOSED' ? 'DISARMED' : sessionRow.tier,
      source: sessionRow.source,
      initialLocation: initialLocation || dbLoc,
      location: dbLoc || initialLocation,
      currentLocation: dbLoc || (locationHistory.length ? locationHistory.at(-1) : initialLocation),
      locationHistory: locationHistory.slice(-50),
      createdAt: sessionRow.created_at,
      updatedAt: sessionRow.updated_at,
      lastHeartbeatAt: sessionRow.last_heartbeat_at || sessionRow.updated_at || sessionRow.created_at,
      nextDeadlineAt: sessionRow.next_deadline_at,
      timeline
    });

    return sessionRow;
  }

  app.get('/api/config', async (req, res, next) => {
    try {
      const config = engine.getConfig();
      config.contacts = await readUserContacts(req.user.id, req.supabase);
      if (!useMemoryStore) {
        const profileCfg = await readUserProfileConfig(req.user.id, req.supabase);
        if (profileCfg.wakePhrase) config.wakePhrase = profileCfg.wakePhrase;
        if (profileCfg.ntfyTopic !== undefined) config.ntfyTopic = profileCfg.ntfyTopic;
      }
      res.json({ ok: true, config });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/config', async (req, res, next) => {
    try {
      const body = req.body || {};
      let sanitizedNtfyTopic;
      if (body.ntfyTopic !== undefined) {
        sanitizedNtfyTopic = normalizeNtfyTopic(body.ntfyTopic);
        if (sanitizedNtfyTopic && !isValidNtfyTopic(sanitizedNtfyTopic)) {
          return res.status(400).json({
            ok: false,
            error: 'Invalid ntfy.sh topic. Use 1-64 letters, numbers, underscores, or hyphens.'
          });
        }
      }

      const contacts = normalizeContactsPayload(body.contacts || {});

      for (const c of [...contacts.circle1, ...contacts.circle2, ...contacts.additional]) {
        if (c.phone && !/^\+[1-9]\d{7,14}$/.test(c.phone)) {
          return res.status(400).json({
            ok: false,
            error: 'Emergency contact numbers must use international format, e.g. +919876543210.'
          });
        }
      }

      if (useMemoryStore) {
        const config = engine.updateConfig({
          wakePhrase: body.wakePhrase,
          ...(sanitizedNtfyTopic !== undefined ? { ntfyTopic: sanitizedNtfyTopic } : {}),
          contacts
        });
        return res.json({ ok: true, config });
      }

      const db = getSupabaseAdmin();
      const rows = [
        ...contacts.circle1.map((c) => ({
          name: String(c.name || 'Guardian 1').replace(/^\[Extra\]\s*/i, '').slice(0, 80),
          phone: c.phone,
          whatsapp_enabled: c.whatsapp !== '' && c.whatsapp_enabled !== false,
          sms_enabled: c.sms !== false && c.sms_enabled !== false,
          circle: 1
        })),
        ...contacts.circle2.map((c) => ({
          name: String(c.name || 'Guardian 2').replace(/^\[Extra\]\s*/i, '').slice(0, 80),
          phone: c.phone,
          whatsapp_enabled: c.whatsapp !== '' && c.whatsapp_enabled !== false,
          sms_enabled: c.sms !== false && c.sms_enabled !== false,
          circle: 2
        })),
        ...contacts.additional.map((c) => {
          const baseName = String(c.name || 'Additional Contact').replace(/^\[Extra\]\s*/i, '').trim() || 'Additional Contact';
          return {
            name: `${EXTRA_CONTACT_PREFIX}${baseName.slice(0, 80 - EXTRA_CONTACT_PREFIX.length)}`,
            phone: c.phone,
            whatsapp_enabled: c.whatsapp !== '' && c.whatsapp_enabled !== false,
            sms_enabled: c.sms !== false && c.sms_enabled !== false,
            circle: 2
          };
        })
      ].filter((c) => c.phone);

      const dbClients = req.supabase ? [req.supabase, getSupabaseAdmin()] : [getSupabaseAdmin()];
      let replaceError = null;
      for (const db of dbClients) {
        const resRpc = await db.rpc('replace_emergency_contacts', {
          p_user_id: req.user.id,
          p_contacts: rows
        });
        replaceError = resRpc.error || null;
        if (!replaceError || !isPermissionDeniedError(replaceError)) break;
      }
      if (replaceError && !isPermissionDeniedError(replaceError)) throw replaceError;

      await writeUserProfileConfig(req.user.id, {
        wakePhrase: body.wakePhrase,
        ntfyTopic: sanitizedNtfyTopic
      }, req.supabase);

      const config = engine.updateConfig({
        wakePhrase: body.wakePhrase,
        ...(sanitizedNtfyTopic !== undefined ? { ntfyTopic: sanitizedNtfyTopic } : {})
      });
      config.contacts = await readUserContacts(req.user.id, req.supabase);
      const profileCfg = await readUserProfileConfig(req.user.id, req.supabase);
      if (profileCfg.wakePhrase) config.wakePhrase = profileCfg.wakePhrase;
      if (profileCfg.ntfyTopic !== undefined) config.ntfyTopic = profileCfg.ntfyTopic;

      res.json({ ok: true, config });
    } catch (e) {
      next(e);
    }
  });

  app.get('/api/contacts', async (req, res, next) => {
    try {
      const contacts = await readUserContacts(req.user.id, req.supabase);
      res.json({ ok: true, contacts });
    } catch (e) {
      next(e);
    }
  });

  app.post('/api/arm', async (req, res, next) => {
    try {
      const body = req.body || {};
      let ntfyTopic;
      if (body.ntfyTopic !== undefined) {
        ntfyTopic = normalizeNtfyTopic(body.ntfyTopic);
        if (ntfyTopic && !isValidNtfyTopic(ntfyTopic)) {
          return res.status(400).json({
            ok: false,
            error: 'Invalid ntfy.sh topic. Use 1-64 letters, numbers, underscores, or hyphens.'
          });
        }
      }

      let contacts = await readUserContacts(req.user.id, req.supabase);
      if (!hasAnyContacts(contacts) && body.contacts && typeof body.contacts === 'object') {
        const bodyContacts = normalizeContactsPayload(body.contacts);
        if (hasAnyContacts(bodyContacts)) {
          contacts = bodyContacts;
        }
      }

      if (!useMemoryStore && !ntfyTopic) {
        const profileCfg = await readUserProfileConfig(req.user.id, req.supabase);
        if (profileCfg.ntfyTopic) ntfyTopic = profileCfg.ntfyTopic;
      }

      const publicBaseUrl = resolvePublicBaseUrl({ req });
      const result = engine.armSession({
        ...body,
        contacts,
        publicBaseUrl,
        ...(ntfyTopic ? { ntfyTopic } : {})
      });
      await flushPendingDispatches();

      const loc = body.location || {};
      const resolvedNtfyTopic = ntfyTopic || engine.getConfig().ntfyTopic || '';
      if (!useMemoryStore) {
        const { error: saveError } = await getSupabaseAdmin().from('sos_sessions').insert({
          token: result.token,
          user_id: req.user.id,
          source: body.source || 'passive_fusion',
          latitude: Number.isFinite(Number(loc.lat)) ? Number(loc.lat) : null,
          longitude: Number.isFinite(Number(loc.lng)) ? Number(loc.lng) : null,
          accuracy_m: Number.isFinite(Number(loc.accuracy)) ? Number(loc.accuracy) : null,
          last_heartbeat_at: new Date().toISOString(),
          next_deadline_at: new Date(Date.now() + Number(process.env.HEARTBEAT_INTERVAL_MS || 15000) * 2).toISOString()
        });
        if (saveError) throw saveError;

        const sessionRow = await getSupabaseAdmin().from('sos_sessions').select('id').eq('token', result.token).single();
        if (sessionRow.error) throw sessionRow.error;
        await getSupabaseAdmin().from('sos_events').insert({
          user_id: req.user.id,
          session_id: sessionRow.data.id,
          event_type: 'SOS_ARMED',
          payload: {
            source: body.source,
            location: loc,
            ...(resolvedNtfyTopic ? { ntfyTopic: resolvedNtfyTopic } : {})
          }
        });
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/events-ticket', async (req,res,next) => {
    try {
      const token=req.body?.token;
      if (!token) return res.status(400).json({ok:false,error:'Session token is required.'});
      if (useMemoryStore) return res.json({ok:true,ticket:'test-ticket'});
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
      await ensureSessionHydrated(token, { userId: req.user?.id });
      const result = engine.recordStream(token, { iv, ciphertext, threatScore, signals });
      if (!useMemoryStore) {
        const now = new Date();
        const interval = Number(process.env.HEARTBEAT_INTERVAL_MS || 15000);
        const row = await getSupabaseAdmin()
          .from('sos_sessions')
          .update({
            last_heartbeat_at: now.toISOString(),
            next_deadline_at: new Date(now.getTime() + interval * 2).toISOString(),
            updated_at: now.toISOString()
          })
          .eq('token', token)
          .eq('user_id', req.user.id)
          .select('id')
          .single();
        if (row.error) throw row.error;
        const { error } = await getSupabaseAdmin().from('sos_events').insert({
          user_id: req.user.id,
          session_id: row.data.id,
          event_type: 'ENCRYPTED_LOCATION_STREAM',
          payload: { iv, ciphertext, threatScore, signals }
        });
        if (error) throw error;
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/events/:token', requireSseTicket, requireOwnedSession, async (req, res, next) => {
    try {
      const { token } = req.params;
      await ensureSessionHydrated(token, { userId: req.user?.id });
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

  app.post('/api/heartbeat', requireOwnedSession, async (req, res, next) => {
    try {
      const { token, location } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      await ensureSessionHydrated(token, { userId: req.user?.id });
      const result = engine.recordHeartbeat(token, { location });
      if (!useMemoryStore) {
        const now = new Date();
        const interval = Number(process.env.HEARTBEAT_INTERVAL_MS || 15000);
        const hasLoc = location && Number.isFinite(Number(location.lat)) && Number.isFinite(Number(location.lng));
        const updatePayload = {
          last_heartbeat_at: now.toISOString(),
          next_deadline_at: new Date(now.getTime() + interval * 2).toISOString(),
          updated_at: now.toISOString()
        };
        if (hasLoc) {
          updatePayload.latitude = Number(location.lat);
          updatePayload.longitude = Number(location.lng);
          updatePayload.accuracy_m = location.accuracy != null && Number.isFinite(Number(location.accuracy)) ? Number(location.accuracy) : null;
        }
        const { data: updatedSession, error } = await getSupabaseAdmin()
          .from('sos_sessions')
          .update(updatePayload)
          .eq('token', token)
          .eq('user_id', req.user.id)
          .select('id')
          .maybeSingle();
        if (error) throw error;
        if (hasLoc && updatedSession?.id) {
          const { error: eventErr } = await getSupabaseAdmin().from('sos_events').insert({
            user_id: req.user.id,
            session_id: updatedSession.id,
            event_type: 'LOCATION_UPDATE',
            payload: {
              location: {
                lat: updatePayload.latitude,
                lng: updatePayload.longitude,
                accuracy: updatePayload.accuracy_m
              }
            }
          });
          if (eventErr) throw eventErr;
        }
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/simulate-heartbeat-loss', requireOwnedSession, async (req, res, next) => {
    try {
      const { token, missedCount } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      const publicBaseUrl = resolvePublicBaseUrl({ req });
      await ensureSessionHydrated(token, { userId: req.user?.id, publicBaseUrl });
      const result = engine.simulateHeartbeatLoss(token, missedCount, { publicBaseUrl });
      await flushPendingDispatches();
      if (!useMemoryStore) {
        const { data: updatedRow, error: updateErr } = await getSupabaseAdmin()
          .from('sos_sessions')
          .update({ tier: result.tier, updated_at: new Date().toISOString() })
          .eq('token', token)
          .eq('user_id', req.user.id)
          .select('id')
          .maybeSingle();
        if (updateErr) throw updateErr;
        if (updatedRow?.id) {
          const { error: eventErr } = await getSupabaseAdmin().from('sos_events').insert({
            user_id: req.user.id,
            session_id: updatedRow.id,
            event_type: 'HEARTBEAT_LOSS_SIMULATED',
            payload: { missedHeartbeats: result.missedHeartbeats, tier: result.tier }
          });
          if (eventErr) throw eventErr;
        }
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/ble-witness', async (req, res, next) => {
    try {
      const publicBaseUrl = resolvePublicBaseUrl({ req });
      const body = req.body || {};
      let hydratedRow = null;
      if (!useMemoryStore) {
        let tokenPrefix = null;
        if (!body.token) {
          try {
            tokenPrefix = parseBleWitnessPayload(body).victimTokenHash;
          } catch {
            // Let engine.processBleWitness throw the canonical 400 validation error
          }
        }
        hydratedRow = await ensureSessionHydrated(body.token || null, {
          userId: req.user?.id,
          publicBaseUrl,
          tokenPrefix
        });
      }
      const result = engine.processBleWitness(body, { publicBaseUrl });
      await flushPendingDispatches();
      if (!useMemoryStore) {
        const db = getSupabaseAdmin();
        const ownerId = hydratedRow?.user_id || req.user?.id;
        if (hydratedRow?.id) {
          const { error: updateErr } = await db
            .from('sos_sessions')
            .update({ tier: result.tier, updated_at: new Date().toISOString() })
            .eq('id', hydratedRow.id);
          if (updateErr) throw updateErr;
          const { error: eventErr } = await db.from('sos_events').insert({
            user_id: ownerId,
            session_id: hydratedRow.id,
            event_type: 'BLE_WITNESS_RELAY',
            payload: { witness: result.witness, tier: result.tier }
          });
          if (eventErr) throw eventErr;
        } else if (ownerId) {
          const { data: createdRow, error: insertErr } = await db
            .from('sos_sessions')
            .insert({
              token: result.token,
              user_id: ownerId,
              tier: result.tier,
              source: 'ble_witness',
              last_heartbeat_at: new Date().toISOString(),
              next_deadline_at: new Date(Date.now() + Number(process.env.HEARTBEAT_INTERVAL_MS || 15000) * 2).toISOString()
            })
            .select('id')
            .single();
          if (insertErr) throw insertErr;
          const { error: eventErr } = await db.from('sos_events').insert({
            user_id: ownerId,
            session_id: createdRow.id,
            event_type: 'BLE_WITNESS_RELAY',
            payload: { witness: result.witness, tier: result.tier }
          });
          if (eventErr) throw eventErr;
        }
      }
      res.json(result);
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
      const publicBaseUrl = resolvePublicBaseUrl({ req });
      await ensureSessionHydrated(token, { userId: req.user?.id, publicBaseUrl });
      const result = engine.escalateSession(token, { tier, reason, publicBaseUrl });
      await flushPendingDispatches();
      if (!useMemoryStore) { const row=await getSupabaseAdmin().from('sos_sessions').select('id').eq('token',token).eq('user_id',req.user.id).single(); if(row.error) throw row.error; await getSupabaseAdmin().from('sos_events').insert({user_id:req.user.id,session_id:row.data.id,event_type:'SOS_ESCALATED',payload:{tier:result.tier,reason}}); }
      if (!useMemoryStore) await getSupabaseAdmin().from('sos_sessions').update({tier:result.tier,updated_at:new Date().toISOString()}).eq('token',token).eq('user_id',req.user.id);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/checkin', requireOwnedSession, async (req, res, next) => {
    try {
      const { token, template, message } = req.body || {};
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Missing required field "token"' });
      }
      await ensureSessionHydrated(token, { userId: req.user?.id });
      const result = engine.disguisedCheckIn(token, { template, message });
      if (!useMemoryStore) {
        const row = await getSupabaseAdmin().from('sos_sessions').select('id').eq('token', token).eq('user_id', req.user.id).maybeSingle();
        if (row.error) throw row.error;
        if (row.data?.id) {
          const { error } = await getSupabaseAdmin().from('sos_events').insert({
            user_id: req.user.id,
            session_id: row.data.id,
            event_type: 'DISGUISED_CHECKIN',
            payload: { checkIn: result.checkIn }
          });
          if (error) throw error;
        }
      }
      res.json(result);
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
      const publicBaseUrl = resolvePublicBaseUrl({ req });
      await ensureSessionHydrated(token, { userId: req.user?.id, publicBaseUrl });
      const result = engine.disarmSession(token, { reason, publicBaseUrl });
      await flushPendingDispatches();
      if (!useMemoryStore) await getSupabaseAdmin().from('sos_sessions').update({status:'CLOSED',tier:result.tier,ended_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq('token',token).eq('user_id',req.user.id);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/track/:token', async (req, res, next) => {
    try {
      const { token } = req.params;
      if (!token) {
        return res.status(400).json({ ok: false, error: 'Session token is required.' });
      }

      const toTrackLocation = (loc) => {
        if (!loc || typeof loc !== 'object') return null;
        const lat = Number(loc.lat);
        const lng = Number(loc.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        return {
          lat,
          lng,
          accuracy: loc.accuracy != null && Number.isFinite(Number(loc.accuracy)) ? Number(loc.accuracy) : null
        };
      };

      if (useMemoryStore) {
        const snap = engine.getSessionSnapshot(token);
        return res.json({
          ok: true,
          token: snap.token,
          status: snap.status,
          tier: snap.tier,
          initialLocation: snap.initialLocation,
          currentLocation: snap.currentLocation,
          locationHistory: snap.locationHistory,
          updatedAt: snap.updatedAt
        });
      }

      const db = getSupabaseAdmin();
      const { data: sessionRow, error: sessionErr } = await db
        .from('sos_sessions')
        .select('id, token, status, tier, latitude, longitude, accuracy_m, created_at, updated_at')
        .eq('token', token)
        .maybeSingle();
      if (sessionErr) throw sessionErr;

      if (!sessionRow) {
        const snap = engine.getSessionSnapshot(token);
        return res.json({
          ok: true,
          token: snap.token,
          status: snap.status,
          tier: snap.tier,
          initialLocation: snap.initialLocation,
          currentLocation: snap.currentLocation,
          locationHistory: snap.locationHistory,
          updatedAt: snap.updatedAt
        });
      }

      const { data: events, error: eventsErr } = await db
        .from('sos_events')
        .select('event_type, payload, created_at')
        .eq('session_id', sessionRow.id)
        .in('event_type', ['SOS_ARMED', 'LOCATION_UPDATE'])
        .order('created_at', { ascending: true })
        .limit(100);
      if (eventsErr) throw eventsErr;

      const history = [];
      for (const ev of events || []) {
        const loc = toTrackLocation(ev.payload?.location);
        if (loc) {
          history.push({ ...loc, recordedAt: ev.created_at });
        }
      }
      const locationHistory = history.slice(-50);

      const dbLoc =
        sessionRow.latitude != null && sessionRow.longitude != null &&
        Number.isFinite(Number(sessionRow.latitude)) && Number.isFinite(Number(sessionRow.longitude))
          ? {
              lat: Number(sessionRow.latitude),
              lng: Number(sessionRow.longitude),
              accuracy: sessionRow.accuracy_m != null && Number.isFinite(Number(sessionRow.accuracy_m)) ? Number(sessionRow.accuracy_m) : null
            }
          : null;

      const initialLocation = locationHistory[0]
        ? { lat: locationHistory[0].lat, lng: locationHistory[0].lng, accuracy: locationHistory[0].accuracy }
        : dbLoc;
      const currentLocation = dbLoc || (locationHistory.length
        ? { lat: locationHistory.at(-1).lat, lng: locationHistory.at(-1).lng, accuracy: locationHistory.at(-1).accuracy }
        : initialLocation);

      res.json({
        ok: true,
        token: sessionRow.token,
        status: sessionRow.status,
        tier: sessionRow.tier,
        initialLocation,
        currentLocation,
        locationHistory,
        updatedAt: sessionRow.updated_at
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/logs/:token', requireOwnedSession, async (req, res, next) => {
    try {
      await ensureSessionHydrated(req.params.token, { userId: req.user?.id });
      res.json(engine.getSessionLogs(req.params.token));
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/sessions', async (req, res, next) => {
    try { if(useMemoryStore) return res.json({ok:true,sessions:engine.listSessions()}); const {data,error}=await getSupabaseAdmin().from('sos_sessions').select('token,status,tier,source,latitude,longitude,created_at,updated_at,ended_at').eq('user_id',req.user.id).order('created_at',{ascending:false}).limit(50); if(error) throw error; res.json({ok:true,sessions:data}); } catch(e){next(e);} 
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
