import crypto from 'node:crypto';
import { dispatchForTier, isValidNtfyTopic, normalizeNtfyTopic } from './ghostDispatch.js';
import { parseBleWitnessPayload } from './bleWitness.js';

export const TIERS = Object.freeze({
  TIER_1_SILENT_WATCH: 'TIER_1_SILENT_WATCH',
  TIER_2_ACTIVE_ESCALATION: 'TIER_2_ACTIVE_ESCALATION',
  TIER_3_CRITICAL: 'TIER_3_CRITICAL',
  DISARMED: 'DISARMED'
});

const VALID_SOURCES = new Set(['wake_phrase', 'passive_fusion', 'ble_witness']);

export function createEscalationEngine(options = {}) {
  const defaultHeartbeatMs = Number(options.heartbeatIntervalMs ?? process.env.HEARTBEAT_INTERVAL_MS ?? 15000);
  const defaultCalmMs = Number(options.calmDowngradeMs ?? process.env.CALM_DOWNGRADE_MS ?? 60000);
  // JSON files are deliberately not used as a shared session store. Production
  // session state belongs in Postgres; tests may still pass storePath for legacy fixtures.
  const storePath = null;
  const onDispatch = typeof options.onDispatch === 'function' ? options.onDispatch : () => {};

  const config = {
    wakePhrase: 'Check the blue notebook',
    heartbeatIntervalMs: defaultHeartbeatMs,
    calmDowngradeMs: defaultCalmMs,
    publicBaseUrl: options.publicBaseUrl ? String(options.publicBaseUrl).replace(/\/+$/, '') : '',
    ntfyTopic: '',
    contacts: {
      circle1: [],
      circle2: [],
      additional: [],
      securityWebhook: ''
    }
  };

  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Map<string, Set<import('node:http').ServerResponse>>} */
  const sseClients = new Map();
  /** @type {Map<string, { heartbeatTimer: any, calmTimer: any }>} */
  const timers = new Map();
  /** @type {Set<Promise<any>>} */
  const pendingDispatches = new Set();

  // No runtime reload: replacing Map entries from a file while timers hold object
  // references caused stale-object races and lost in-flight state.
  function loadStore() {}
  function saveStore() {}

  function sessionConfig(session) {
    return {
      ...config,
      publicBaseUrl: session.publicBaseUrl || config.publicBaseUrl,
      ntfyTopic: session.ntfyTopic ?? config.ntfyTopic,
      contacts: session.contacts || { circle1: [], circle2: [], additional: [], securityWebhook: '' }
    };
  }

  function trackDispatchPromise(maybePromise) {
    if (maybePromise && typeof maybePromise.then === 'function') {
      const tracked = Promise.resolve(maybePromise)
        .catch(() => {})
        .finally(() => pendingDispatches.delete(tracked));
      pendingDispatches.add(tracked);
    }
  }

  async function flushPendingDispatches() {
    while (pendingDispatches.size > 0) {
      await Promise.all([...pendingDispatches]);
    }
  }

  function dispatch(session, tier, context = {}) {
    const cfg = sessionConfig(session);
    if (context.publicBaseUrl) {
      const normalized = String(context.publicBaseUrl).replace(/\/+$/, '');
      cfg.publicBaseUrl = normalized;
      if (!session.publicBaseUrl) session.publicBaseUrl = normalized;
    }
    const created = dispatchForTier(session, cfg, tier, context);
    if (created.length) {
      try {
        const res = onDispatch(created, session);
        trackDispatchPromise(res);
      } catch (error) { /* dispatch persistence must not break state transitions */ }
    }
    return created;
  }

  function getConfig() {
    loadStore();
    return structuredClone(config);
  }

  function updateConfig(patch = {}) {
    loadStore();
    if (typeof patch.wakePhrase === 'string' && patch.wakePhrase.trim()) {
      config.wakePhrase = patch.wakePhrase.trim();
    }
    if (patch.heartbeatIntervalMs != null && Number(patch.heartbeatIntervalMs) > 0) {
      config.heartbeatIntervalMs = Number(patch.heartbeatIntervalMs);
    }
    if (patch.calmDowngradeMs != null && Number(patch.calmDowngradeMs) > 0) {
      config.calmDowngradeMs = Number(patch.calmDowngradeMs);
    }
    if (patch.ntfyTopic !== undefined) {
      const sanitizedTopic = normalizeNtfyTopic(patch.ntfyTopic);
      if (sanitizedTopic && !isValidNtfyTopic(sanitizedTopic)) {
        const err = new Error('Invalid ntfy.sh topic. Use 1-64 letters, numbers, underscores, or hyphens.');
        err.statusCode = 400;
        throw err;
      }
      config.ntfyTopic = sanitizedTopic;
    }
    if (patch.contacts && typeof patch.contacts === 'object') {
      if (Array.isArray(patch.contacts.circle1)) {
        config.contacts.circle1 = patch.contacts.circle1;
      }
      if (Array.isArray(patch.contacts.circle2)) {
        config.contacts.circle2 = patch.contacts.circle2;
      }
      if (Array.isArray(patch.contacts.additional)) {
        config.contacts.additional = patch.contacts.additional;
      }
      if (typeof patch.contacts.securityWebhook === 'string') {
        config.contacts.securityWebhook = patch.contacts.securityWebhook;
      }
    }
    saveStore();
    return structuredClone(config);
  }

  function addTimeline(session, event, detail = '') {
    session.timeline.push({
      timestamp: new Date().toISOString(),
      event,
      tier: session.tier,
      detail
    });
    session.updatedAt = new Date().toISOString();
  }

  function broadcastSse(token, eventName, data) {
    const clients = sseClients.get(token);
    if (!clients || clients.size === 0) return;
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }

  function clearSessionTimers(token) {
    const entry = timers.get(token);
    if (!entry) return;
    if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);
    if (entry.calmTimer) clearTimeout(entry.calmTimer);
    timers.delete(token);
  }

  function resetCalmTimer(session) {
    const entry = timers.get(session.token) || { heartbeatTimer: null, calmTimer: null };
    if (entry.calmTimer) clearTimeout(entry.calmTimer);

    if (session.tier !== TIERS.TIER_1_SILENT_WATCH) {
      timers.set(session.token, entry);
      return;
    }

    entry.calmTimer = setTimeout(() => {
      if (session.tier === TIERS.TIER_1_SILENT_WATCH) {
        session.tier = TIERS.DISARMED;
        session.downgradedFrom = TIERS.TIER_1_SILENT_WATCH;
        session.downgradeReason = 'CALM_AUTO_DOWNGRADE_60S';
        addTimeline(session, 'CALM_AUTO_DOWNGRADE', 'No high-threat signal for calm window; silently disarmed');
        const dispatches = dispatch(session, TIERS.DISARMED, {
          reason: 'CALM_AUTO_DOWNGRADE_60S'
        });
        clearSessionTimers(session.token);
        saveStore();
        broadcastSse(session.token, 'downgrade', {
          token: session.token,
          tier: session.tier,
          reason: 'CALM_AUTO_DOWNGRADE_60S',
          dispatches
        });
      }
    }, config.calmDowngradeMs);

    if (typeof entry.calmTimer.unref === 'function') entry.calmTimer.unref();
    timers.set(session.token, entry);
  }

  function startHeartbeatMonitor(session) {
    const entry = timers.get(session.token) || { heartbeatTimer: null, calmTimer: null };
    if (entry.heartbeatTimer) clearInterval(entry.heartbeatTimer);

    const intervalMs = config.heartbeatIntervalMs;
    entry.heartbeatTimer = setInterval(() => {
      if (session.tier !== TIERS.TIER_1_SILENT_WATCH) return;
      const elapsed = Date.now() - session.lastHeartbeatAt;
      if (elapsed >= intervalMs) {
        session.missedHeartbeats += 1;
        addTimeline(session, 'HEARTBEAT_MISSED', `Missed heartbeat #${session.missedHeartbeats}`);
        broadcastSse(session.token, 'heartbeat_missed', {
          token: session.token,
          missedHeartbeats: session.missedHeartbeats
        });

        if (session.missedHeartbeats >= 2) {
          transitionToTier2(session, 'HEARTBEAT_LOST_2X');
        }
      }
    }, intervalMs);

    if (typeof entry.heartbeatTimer.unref === 'function') entry.heartbeatTimer.unref();
    timers.set(session.token, entry);
  }

  function transitionToTier2(session, reason, extraContext = {}) {
    if (session.tier === TIERS.DISARMED || session.tier === TIERS.TIER_3_CRITICAL) {
      return session;
    }
    session.tier = TIERS.TIER_2_ACTIVE_ESCALATION;
    addTimeline(session, 'ESCALATED_TIER_2', reason);
    const dispatches = dispatch(session, TIERS.TIER_2_ACTIVE_ESCALATION, {
      reason,
      ...extraContext
    });
    const entry = timers.get(session.token);
    if (entry?.calmTimer) {
      clearTimeout(entry.calmTimer);
      entry.calmTimer = null;
    }
    saveStore();
    broadcastSse(session.token, 'escalation', {
      token: session.token,
      tier: session.tier,
      reason,
      dispatches,
      session: serializeSession(session)
    });
    return session;
  }

  function normalizeLocation(loc) {
    if (!loc || typeof loc !== 'object') return null;
    const lat = Number(loc.lat);
    const lng = Number(loc.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return {
      lat,
      lng,
      accuracy: loc.accuracy != null && Number.isFinite(Number(loc.accuracy)) ? Number(loc.accuracy) : null
    };
  }

  function armSession({
    source = 'passive_fusion',
    threatScore = 80,
    signals = [],
    token: customToken,
    location = null,
    contacts = null,
    wakePhrase = null,
    ntfyTopic = undefined,
    publicBaseUrl = ''
  } = {}) {
    if (!VALID_SOURCES.has(source)) {
      const err = new Error(`Invalid source "${source}". Expected one of: wake_phrase, passive_fusion, ble_witness`);
      err.statusCode = 400;
      throw err;
    }

    loadStore();
    if (wakePhrase) updateConfig({ wakePhrase });
    let sessionNtfyTopic = config.ntfyTopic || '';
    if (ntfyTopic !== undefined && ntfyTopic !== null) {
      const sanitizedTopic = normalizeNtfyTopic(ntfyTopic);
      if (sanitizedTopic && !isValidNtfyTopic(sanitizedTopic)) {
        const err = new Error('Invalid ntfy.sh topic. Use 1-64 letters, numbers, underscores, or hyphens.');
        err.statusCode = 400;
        throw err;
      }
      if (sanitizedTopic) {
        sessionNtfyTopic = sanitizedTopic;
      }
    }
    const rawContacts = contacts ? structuredClone(contacts) : structuredClone(config.contacts);
    const sessionContacts = {
      circle1: Array.isArray(rawContacts.circle1) ? rawContacts.circle1 : [],
      circle2: Array.isArray(rawContacts.circle2) ? rawContacts.circle2 : [],
      additional: Array.isArray(rawContacts.additional) ? rawContacts.additional : [],
      securityWebhook: typeof rawContacts.securityWebhook === 'string' ? rawContacts.securityWebhook : ''
    };

    const token = customToken || crypto.randomBytes(16).toString('hex');
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const normalizedLocation = normalizeLocation(location);
    const session = {
      token,
      publicBaseUrl: publicBaseUrl ? String(publicBaseUrl).replace(/\/+$/, '') : '',
      contacts: sessionContacts,
      ntfyTopic: sessionNtfyTopic,
      tier: TIERS.TIER_1_SILENT_WATCH,
      source,
      initialLocation: normalizedLocation,
      location: normalizedLocation,
      currentLocation: normalizedLocation,
      locationHistory: normalizedLocation ? [{ ...normalizedLocation, recordedAt: nowIso }] : [],
      createdAt: nowIso,
      updatedAt: nowIso,
      lastHeartbeatAt: now,
      nextDeadlineAt: now + defaultHeartbeatMs * 2,
      missedHeartbeats: 0,
      lastThreatScore: Number(threatScore) || 80,
      signals: Array.isArray(signals) ? signals : [],
      timeline: [],
      streams: [],
      bleWitnesses: [],
      checkIns: [],
      dispatches: []
    };

    addTimeline(session, 'ARMED_SILENT_WATCH', `Triggered via ${source} (score: ${session.lastThreatScore})`);
    dispatch(session, TIERS.TIER_1_SILENT_WATCH, {
      reason: `ARMED_${source.toUpperCase()}`,
      location: normalizedLocation
    });
    sessions.set(token, session);
    saveStore();

    startHeartbeatMonitor(session);
    resetCalmTimer(session);

    broadcastSse(token, 'armed', {
      token,
      tier: session.tier,
      source,
      threatScore: session.lastThreatScore,
      location: normalizedLocation
    });

    // Zero victim-side alert flags
    return { ok: true, silent: true, token };
  }

  function requireSession(token) {
    let session = sessions.get(token);
    if (!session) {
      loadStore();
      session = sessions.get(token);
    }
    if (!session) {
      const err = new Error(`Session not found for token "${token}"`);
      err.statusCode = 404;
      throw err;
    }
    return session;
  }

  function recordStream(token, { iv, ciphertext, threatScore, signals = [] } = {}) {
    const session = requireSession(token);
    if (!iv || !ciphertext) {
      const err = new Error('Encrypted payload requires both "iv" and "ciphertext"');
      err.statusCode = 400;
      throw err;
    }

    const score = threatScore != null ? Number(threatScore) : session.lastThreatScore;
    const entry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      iv,
      ciphertext,
      threatScore: score,
      signals: Array.isArray(signals) ? signals : []
    };

    session.streams.push(entry);
    session.lastThreatScore = score;
    session.lastHeartbeatAt = Date.now();
    session.nextDeadlineAt = session.lastHeartbeatAt + defaultHeartbeatMs * 2;
    session.missedHeartbeats = 0;

    if (score >= 50 && session.tier === TIERS.TIER_1_SILENT_WATCH) {
      resetCalmTimer(session);
    }

    addTimeline(session, 'ENCRYPTED_STREAM', `AES-GCM frame received (score: ${score})`);
    saveStore();
    broadcastSse(token, 'stream', {
      token,
      tier: session.tier,
      stream: entry
    });

    return { ok: true, token, tier: session.tier, streamId: entry.id };
  }

  function recordHeartbeat(token, { location } = {}) {
    const session = requireSession(token);
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    session.lastHeartbeatAt = now;
    session.nextDeadlineAt = now + defaultHeartbeatMs * 2;
    session.missedHeartbeats = 0;
    session.updatedAt = nowIso;

    const nextLoc = normalizeLocation(location);
    if (nextLoc) {
      const prevLoc = session.currentLocation || session.location || null;
      const moved = !prevLoc || prevLoc.lat !== nextLoc.lat || prevLoc.lng !== nextLoc.lng;
      if (!session.initialLocation) {
        session.initialLocation = nextLoc;
      }
      session.location = nextLoc;
      session.currentLocation = nextLoc;
      if (!Array.isArray(session.locationHistory)) {
        session.locationHistory = [];
      }
      session.locationHistory.push({ ...nextLoc, recordedAt: nowIso });
      if (session.locationHistory.length > 50) {
        session.locationHistory = session.locationHistory.slice(-50);
      }
      if (moved) {
        addTimeline(session, 'LOCATION_UPDATE', `${nextLoc.lat.toFixed(5)}, ${nextLoc.lng.toFixed(5)}`);
      }
    }

    saveStore();

    broadcastSse(token, 'heartbeat', {
      token,
      tier: session.tier,
      lastHeartbeatAt: nowIso,
      currentLocation: session.currentLocation || null
    });

    return {
      ok: true,
      token,
      tier: session.tier,
      missedHeartbeats: 0,
      currentLocation: session.currentLocation || null
    };
  }

  function simulateHeartbeatLoss(token, missedCount = 2, options = {}) {
    const session = requireSession(token);
    const count = Math.max(1, Number(missedCount) || 2);
    session.missedHeartbeats = count;
    addTimeline(session, 'HEARTBEAT_LOSS_SIMULATED', `Simulated ${count} missed heartbeats`);

    if (count >= 2 && session.tier === TIERS.TIER_1_SILENT_WATCH) {
      transitionToTier2(session, 'HEARTBEAT_LOST_2X', {
        ...(options.publicBaseUrl ? { publicBaseUrl: options.publicBaseUrl } : {})
      });
    } else {
      saveStore();
    }

    return {
      ok: true,
      token,
      tier: session.tier,
      missedHeartbeats: session.missedHeartbeats
    };
  }

  function processBleWitness(body = {}, options = {}) {
    let parsed;
    try {
      parsed = parseBleWitnessPayload(body);
    } catch (err) {
      err.statusCode = 400;
      throw err;
    }

    loadStore();
    let session = parsed.token ? sessions.get(parsed.token) : null;
    if (!session) {
      // Match by victimTokenHash prefix if an existing session matches
      for (const candidate of sessions.values()) {
        if (candidate.token.startsWith(parsed.victimTokenHash)) {
          session = candidate;
          break;
        }
      }
    }

    if (!session) {
      const armed = armSession({
        source: 'ble_witness',
        threatScore: parsed.threatScore,
        signals: parsed.signals,
        token: parsed.token || undefined,
        ...(options.publicBaseUrl ? { publicBaseUrl: options.publicBaseUrl } : {})
      });
      session = sessions.get(armed.token);
    }

    session.bleWitnesses.push(parsed);
    session.lastThreatScore = Math.max(session.lastThreatScore, parsed.threatScore);
    addTimeline(
      session,
      'BLE_WITNESS_RELAY',
      `24-byte blind relay from ${parsed.witnessId}${parsed.witnessGps ? ` @ (${parsed.witnessGps.lat}, ${parsed.witnessGps.lng})` : ''}`
    );

    transitionToTier2(session, 'BLE_WITNESS_OFFLINE_RELAY', {
      witnessGps: parsed.witnessGps,
      witnessId: parsed.witnessId,
      ...(options.publicBaseUrl ? { publicBaseUrl: options.publicBaseUrl } : {})
    });

    broadcastSse(session.token, 'ble_witness', {
      token: session.token,
      tier: session.tier,
      witness: parsed
    });

    return {
      ok: true,
      token: session.token,
      tier: session.tier,
      blePacketBytes: parsed.byteLength,
      witness: parsed
    };
  }

  function escalateSession(token, { tier = TIERS.TIER_3_CRITICAL, reason = 'MANUAL_GUARDIAN_ESCALATION', publicBaseUrl } = {}) {
    const session = requireSession(token);
    const targetTier = tier === TIERS.TIER_2_ACTIVE_ESCALATION ? TIERS.TIER_2_ACTIVE_ESCALATION : TIERS.TIER_3_CRITICAL;

    if (targetTier === TIERS.TIER_2_ACTIVE_ESCALATION) {
      transitionToTier2(session, reason, {
        ...(publicBaseUrl ? { publicBaseUrl } : {})
      });
    } else {
      session.tier = TIERS.TIER_3_CRITICAL;
      addTimeline(session, 'ESCALATED_TIER_3', reason);
      const dispatches = dispatch(session, TIERS.TIER_3_CRITICAL, {
        reason,
        ...(publicBaseUrl ? { publicBaseUrl } : {})
      });
      const entry = timers.get(session.token);
      if (entry?.calmTimer) {
        clearTimeout(entry.calmTimer);
        entry.calmTimer = null;
      }
      saveStore();
      broadcastSse(token, 'escalation', {
        token,
        tier: session.tier,
        reason,
        dispatches,
        session: serializeSession(session)
      });
    }

    return {
      ok: true,
      token,
      tier: session.tier,
      reason
    };
  }

  function disguisedCheckIn(token, { template = 'calendar_meeting', message } = {}) {
    const session = requireSession(token);
    const disguisedText =
      message ||
      'Google Calendar: "Project Sync" starts in 10 mins — Tap "Running 10m late" if safe.';

    const checkIn = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      template,
      disguisedNotification: disguisedText,
      status: 'SENT_DISGUISED'
    };

    session.checkIns.push(checkIn);
    addTimeline(session, 'DISGUISED_CHECKIN', disguisedText);
    saveStore();
    broadcastSse(token, 'checkin', {
      token,
      tier: session.tier,
      checkIn
    });

    return {
      ok: true,
      token,
      tier: session.tier,
      checkIn
    };
  }

  function disarmSession(token, { reason = 'SAFE_DISARM', publicBaseUrl } = {}) {
    const session = requireSession(token);
    session.tier = TIERS.DISARMED;
    addTimeline(session, 'DISARMED', reason);
    const dispatches = dispatch(session, TIERS.DISARMED, {
      reason,
      ...(publicBaseUrl ? { publicBaseUrl } : {})
    });
    clearSessionTimers(token);
    saveStore();

    broadcastSse(token, 'disarm', {
      token,
      tier: session.tier,
      reason,
      dispatches
    });

    return {
      ok: true,
      token,
      tier: session.tier,
      reason
    };
  }

  function registerSseClient(token, res) {
    const session = requireSession(token);
    if (!sseClients.has(token)) {
      sseClients.set(token, new Set());
    }
    sseClients.get(token).add(res);

    res.write(`event: snapshot\ndata: ${JSON.stringify(serializeSession(session))}\n\n`);

    return () => {
      const set = sseClients.get(token);
      if (set) {
        set.delete(res);
        if (set.size === 0) sseClients.delete(token);
      }
    };
  }

  function getSessionLogs(token) {
    const session = requireSession(token);
    return {
      ok: true,
      token,
      tier: session.tier,
      dispatches: session.dispatches.slice(-200),
      timeline: session.timeline.slice(-500),
      checkIns: session.checkIns.slice(-100),
      bleWitnesses: session.bleWitnesses.slice(-100)
    };
  }

  function serializeSession(session) {
    return {
      token: session.token,
      status: session.tier === TIERS.DISARMED ? 'CLOSED' : 'ACTIVE',
      tier: session.tier,
      source: session.source,
      initialLocation: session.initialLocation || null,
      location: session.location || null,
      currentLocation: session.currentLocation || session.location || null,
      locationHistory: Array.isArray(session.locationHistory) ? session.locationHistory : [],
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      lastHeartbeatAt: new Date(session.lastHeartbeatAt).toISOString(),
      nextDeadlineAt: new Date(session.nextDeadlineAt || (session.lastHeartbeatAt + defaultHeartbeatMs * 2)).toISOString(),
      missedHeartbeats: session.missedHeartbeats,
      lastThreatScore: session.lastThreatScore,
      signals: session.signals,
      streamCount: session.streams.length,
      latestStream: session.streams.at(-1) || null,
      bleWitnessCount: session.bleWitnesses.length,
      latestBleWitness: session.bleWitnesses.at(-1) || null,
      dispatchCount: session.dispatches.length,
      timeline: session.timeline
    };
  }

  function getSessionSnapshot(token) {
    const session = requireSession(token);
    return serializeSession(session);
  }

  function listSessions() {
    loadStore();
    return Array.from(sessions.values()).map(serializeSession);
  }

  function hasSession(token) {
    return sessions.has(token);
  }

  function hydrateSession(sessionData = {}) {
    if (!sessionData || !sessionData.token) {
      throw new Error('hydrateSession requires a session token');
    }
    if (sessions.has(sessionData.token)) {
      const existing = sessions.get(sessionData.token);
      if (sessionData.publicBaseUrl && !existing.publicBaseUrl) {
        existing.publicBaseUrl = String(sessionData.publicBaseUrl).replace(/\/+$/, '');
      }
      return existing;
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const rawContacts = sessionData.contacts ? structuredClone(sessionData.contacts) : structuredClone(config.contacts);
    const sessionContacts = {
      circle1: Array.isArray(rawContacts.circle1) ? rawContacts.circle1 : [],
      circle2: Array.isArray(rawContacts.circle2) ? rawContacts.circle2 : [],
      additional: Array.isArray(rawContacts.additional) ? rawContacts.additional : [],
      securityWebhook: typeof rawContacts.securityWebhook === 'string' ? rawContacts.securityWebhook : ''
    };
    const sanitizedNtfy = normalizeNtfyTopic(sessionData.ntfyTopic ?? config.ntfyTopic);
    const sessionNtfyTopic = sanitizedNtfy && isValidNtfyTopic(sanitizedNtfy) ? sanitizedNtfy : '';

    const initialLoc = normalizeLocation(sessionData.initialLocation ?? sessionData.location);
    const currentLoc = normalizeLocation(sessionData.currentLocation ?? sessionData.location ?? initialLoc);

    const session = {
      token: sessionData.token,
      userId: sessionData.userId || null,
      publicBaseUrl: sessionData.publicBaseUrl ? String(sessionData.publicBaseUrl).replace(/\/+$/, '') : '',
      contacts: sessionContacts,
      ntfyTopic: sessionNtfyTopic,
      tier: sessionData.tier || TIERS.TIER_1_SILENT_WATCH,
      source: VALID_SOURCES.has(sessionData.source) ? sessionData.source : 'passive_fusion',
      initialLocation: initialLoc,
      location: currentLoc,
      currentLocation: currentLoc,
      locationHistory: Array.isArray(sessionData.locationHistory) ? sessionData.locationHistory : (currentLoc ? [{ ...currentLoc, recordedAt: sessionData.updatedAt || nowIso }] : []),
      createdAt: sessionData.createdAt || nowIso,
      updatedAt: sessionData.updatedAt || nowIso,
      lastHeartbeatAt: sessionData.lastHeartbeatAt ? new Date(sessionData.lastHeartbeatAt).getTime() : now,
      nextDeadlineAt: sessionData.nextDeadlineAt ? new Date(sessionData.nextDeadlineAt).getTime() : (now + defaultHeartbeatMs * 2),
      missedHeartbeats: Number(sessionData.missedHeartbeats) || 0,
      lastThreatScore: Number(sessionData.lastThreatScore) || 80,
      signals: Array.isArray(sessionData.signals) ? sessionData.signals : [],
      timeline: Array.isArray(sessionData.timeline) ? sessionData.timeline : [],
      streams: Array.isArray(sessionData.streams) ? sessionData.streams : [],
      bleWitnesses: Array.isArray(sessionData.bleWitnesses) ? sessionData.bleWitnesses : [],
      checkIns: Array.isArray(sessionData.checkIns) ? sessionData.checkIns : [],
      dispatches: Array.isArray(sessionData.dispatches) ? sessionData.dispatches : []
    };

    sessions.set(session.token, session);
    return session;
  }

  function shutdown() {
    for (const token of timers.keys()) {
      clearSessionTimers(token);
    }
    for (const clients of sseClients.values()) {
      for (const res of clients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    }
    sseClients.clear();
  }

  return {
    getConfig,
    updateConfig,
    armSession,
    recordStream,
    recordHeartbeat,
    simulateHeartbeatLoss,
    processBleWitness,
    escalateSession,
    disguisedCheckIn,
    disarmSession,
    registerSseClient,
    getSessionLogs,
    getSessionSnapshot,
    listSessions,
    hasSession,
    hydrateSession,
    flushPendingDispatches,
    awaitPendingDispatches: flushPendingDispatches,
    shutdown
  };
}
