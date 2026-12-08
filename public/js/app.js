import {
  deriveKeyFromToken,
  encryptLocation,
  decryptLocation,
} from './crypto.js';
import { EdgeEngine } from './edgeEngine.js';
import { GoogleMapView } from './map.js';

const PERM_STORAGE_KEY = 'resqnet_permissions';
const GPS_STORAGE_KEY = 'resqnet_last_gps';
const CONFIG_STORAGE_KEY = 'resqnet_config';
const API_BASE = String(window.RESQNET_API_BASE || '').replace(/\/$/, '');
const apiUrl = (path) => `${API_BASE}${path}`;
const ACCOUNT_STORAGE_KEY = 'resqnet_account';
let accountMode = 'register';

// ==================== STATE ====================
const state = {
  activeTab: 'setup',
  token: null,
  cryptoKey: null,
  tier: 'IDLE',
  eventSource: null,
  logsPollTimer: null,
  trackPollTimer: null,
  streamTimer: null,
  heartbeatTimer: null,
  gpsWatchId: null,
  wakeLock: null,
  isArmed: false,
  lastRealGps: null,
  latestPosition: null,
  initialLocation: null,
  demoLat: 28.6139,
  demoLng: 77.2090,
};

const googleMap = new GoogleMapView('google-map-iframe', 'google-maps-link');

// ==================== DOM HELPERS ====================
const $ = (id) => document.getElementById(id);

function setTierBadge(el, tier) {
  if (!el) return;
  el.textContent = tier || 'IDLE';
  const base = 'px-3 py-1.5 rounded-full text-xs font-mono font-semibold border ';
  if (tier === 'TIER_3_CRITICAL') {
    el.className = base + 'bg-rose-600 text-white border-rose-700 animate-pulse';
  } else if (tier === 'TIER_2_ACTIVE_ESCALATION') {
    el.className = base + 'bg-amber-100 text-amber-900 border-amber-300';
  } else if (tier === 'TIER_1_SILENT_WATCH') {
    el.className = base + 'bg-pink-100 text-rose-800 border-pink-300';
  } else if (tier === 'DISARMED') {
    el.className = base + 'bg-emerald-100 text-emerald-800 border-emerald-300';
  } else {
    el.className = base + 'bg-pink-100 text-rose-800 border-pink-200';
  }
}

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour12: false });
  } catch {
    return '--:--:--';
  }
}

function updateLockClocks() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const dateStr = now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  document.querySelectorAll('.lock-clock').forEach((el) => (el.textContent = timeStr));
  document.querySelectorAll('.lock-date').forEach((el) => (el.textContent = dateStr));
}

// ==================== API HELPERS ====================
async function apiJson(url, options = {}) {
  const request = () => fetch(apiUrl(url), {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  let res = await request();
  if (res.status === 401 && !['/api/auth/login','/api/auth/register','/api/auth/verify-email','/api/auth/resend-email','/api/auth/forgot-password','/api/auth/reset-password','/api/auth/refresh','/api/auth/logout'].includes(url)) {
    const refresh = await fetch(apiUrl('/api/auth/refresh'), { method: 'POST', credentials: 'include' });
    if (refresh.ok) res = await request();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { data, status: res.status });
  return data;
}

// ==================== REAL GPS WATCHER & PERSISTENCE ====================
function loadSavedGps() {
  try {
    const raw = JSON.parse(localStorage.getItem(GPS_STORAGE_KEY) || 'null');
    if (raw && typeof raw.lat === 'number' && typeof raw.lng === 'number') {
      state.lastRealGps = raw;
      updateGpsReadouts(raw);
    }
  } catch {}
}

function saveRealGps(gps) {
  state.lastRealGps = gps;
  state.latestPosition = gps;
  try {
    localStorage.setItem(GPS_STORAGE_KEY, JSON.stringify(gps));
  } catch {}
  updateGpsReadouts(gps);
}

function updateLiveMap(lat, lng) {
  if (typeof lat !== 'number' || typeof lng !== 'number') return;
  googleMap.updateLocation(lat, lng);
}

function formatLocReadout(loc) {
  if (!loc || !Number.isFinite(Number(loc.lat)) || !Number.isFinite(Number(loc.lng))) return null;
  const lat = Number(loc.lat).toFixed(5);
  const lng = Number(loc.lng).toFixed(5);
  const acc = loc.accuracy != null && Number.isFinite(Number(loc.accuracy)) ? ` (±${Math.round(Number(loc.accuracy))}m)` : '';
  return `${lat}, ${lng}${acc}`;
}

function updateGpsReadouts(gps) {
  if (!gps) return;
  const setupText = `GPS: ${gps.lat.toFixed(4)}, ${gps.lng.toFixed(4)} (±${gps.accuracy || 10}m)`;
  if ($('setup-gps-readout')) $('setup-gps-readout').textContent = setupText;
  const formatted = formatLocReadout(gps);
  if ($('guardian-gps-readout') && formatted) {
    $('guardian-gps-readout').textContent = `Live GPS: ${formatted}`;
  }
  if ($('live-current-loc') && formatted) {
    $('live-current-loc').textContent = formatted;
  }
  if ($('live-initial-loc') && state.initialLocation) {
    const initFormatted = formatLocReadout(state.initialLocation);
    if (initFormatted) $('live-initial-loc').textContent = initFormatted;
  }
  updateLiveMap(Number(gps.lat), Number(gps.lng));
}

function startRealGpsWatcher() {
  if (!navigator.geolocation || state.gpsWatchId !== null) return;
  try {
    state.gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        saveRealGps({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy || 10),
          timestamp: new Date().toISOString(),
        });
      },
      () => {},
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
    );
  } catch {}
}

function getCurrentPositionOrFallback(maxWaitMs = 1500) {
  return new Promise((resolve) => {
    // Never add random jitter when real GPS is already known
    const cached = state.latestPosition || state.lastRealGps;
    if (cached) {
      resolve({
        lat: cached.lat,
        lng: cached.lng,
        accuracy: cached.accuracy || 10,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const fallback = () => ({
      lat: state.demoLat,
      lng: state.demoLng,
      accuracy: 14,
      timestamp: new Date().toISOString(),
    });

    if (!navigator.geolocation) {
      resolve(fallback());
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback());
      }
    }, maxWaitMs);

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const gps = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy || 10),
          timestamp: new Date().toISOString(),
        };
        saveRealGps(gps);
        resolve(gps);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback());
      },
      { enableHighAccuracy: true, timeout: Math.max(500, maxWaitMs - 200), maximumAge: 5000 }
    );
  });
}

// ==================== PERMISSIONS (LOCALSTORAGE PERSISTENCE) ====================
function loadSavedPermissions() {
  try {
    return JSON.parse(localStorage.getItem(PERM_STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function savePermission(key, value) {
  try {
    const current = loadSavedPermissions();
    current[key] = value;
    localStorage.setItem(PERM_STORAGE_KEY, JSON.stringify(current));
  } catch {}
}

function setPermStatus(el, stateLabel) {
  if (!el) return;
  el.textContent = stateLabel;
  const base = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono border ';
  if (stateLabel.startsWith('Granted')) {
    el.className = base + 'bg-emerald-100 text-emerald-800 border-emerald-300';
  } else if (stateLabel.startsWith('Simulated')) {
    el.className = base + 'bg-amber-100 text-amber-900 border-amber-300';
  } else if (stateLabel === 'Denied') {
    el.className = base + 'bg-rose-100 text-rose-800 border-rose-300';
  } else {
    el.className = base + 'bg-white text-[#5c3556] border-pink-200';
  }
}

function restoreSavedPermissions() {
  const saved = loadSavedPermissions();
  if (saved.mic) setPermStatus($('perm-mic-status'), saved.mic);
  if (saved.loc) {
    setPermStatus($('perm-loc-status'), saved.loc);
    if (saved.loc.startsWith('Granted')) {
      startRealGpsWatcher();
    }
  }
}

// ==================== WAKE LOCK (LOCKED-SCREEN VOICE) ====================
async function acquireWakeLock() {
  if (!('wakeLock' in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
  } catch {}
}

async function releaseWakeLock() {
  if (state.wakeLock) {
    try {
      await state.wakeLock.release();
    } catch {}
    state.wakeLock = null;
  }
}

// ==================== VOICE ENGINE ====================
const edgeEngine = new EdgeEngine({
  onUpdate: (stats) => {
    if ($('header-bytes-label')) {
      $('header-bytes-label').textContent = `${stats.bytesUploaded} bytes uploaded`;
    }
    if ($('voice-shield-status')) {
      if (state.isArmed) {
        $('voice-shield-status').textContent = 'Silent E2EE Armed';
        $('voice-shield-status').className = 'font-mono font-semibold text-rose-200';
      } else if (stats.isListening) {
        const speechStatus = stats.speechStatus || 'Mic ready';
        const isSpeechError = speechStatus.startsWith('Speech Error:') || speechStatus.startsWith('unsupported');
        const heard = stats.lastTranscript?.trim()
          ? ` — Heard: "${stats.lastTranscript.trim()}"`
          : '';
        if (isSpeechError) {
          $('voice-shield-status').textContent = `${speechStatus}${heard}`;
          $('voice-shield-status').className = 'font-mono font-semibold text-rose-200';
        } else {
          $('voice-shield-status').textContent = `Listening (Live Mic) — ${speechStatus}${heard}`;
          $('voice-shield-status').className = 'font-mono font-semibold text-emerald-300';
        }
      } else if (stats.speechStatus && stats.speechStatus !== 'Standby') {
        $('voice-shield-status').textContent = stats.speechStatus;
        $('voice-shield-status').className = 'font-mono font-semibold text-rose-200';
      } else {
        $('voice-shield-status').textContent = 'Standby';
        $('voice-shield-status').className = 'font-mono font-semibold text-rose-200';
      }
    }
    if ($('btn-toggle-voice-shield')) {
      $('btn-toggle-voice-shield').textContent = stats.isListening
        ? 'Stop Voice Shield'
        : 'Start Voice Shield (Live Mic)';
    }
  },
  onWakePhraseMatch: async (evt) => {
    const token = await triggerSilentArm('wake_phrase', evt.threatScore, [
      `wake_phrase:${evt.method}`,
    ]);
    if (token) {
      try {
        const escalateRes = await apiJson('/api/escalate', {
          method: 'POST',
          body: JSON.stringify({
            token,
            tier: 'TIER_2_ACTIVE_ESCALATION',
            reason: `WAKE_PHRASE_TRIGGERED:${evt.method || 'voice'}`,
          }),
        });
        const latestDispatchMsg = escalateRes?.dispatches?.find((d) => d.payload?.message)?.payload?.message;
        if (latestDispatchMsg && $('sent-emergency-message')) {
          $('sent-emergency-message').textContent = latestDispatchMsg;
        }
      } catch {}
      await refreshLogsAndRender(token);
    }
  },
});

// ==================== CONFIG & FALLBACK LINKS ====================
function buildContactsPayload() {
  const circle1 = $('input-circle1')?.value.trim() || '';
  const circle2 = $('input-circle2')?.value.trim() || '';
  return {
    circle1: circle1 ? [{ name: 'Circle 1', phone: circle1 }] : [],
    circle2: circle2 ? [{ name: 'Circle 2', phone: circle2 }] : [],
  };
}

function updateFallbackLinks() {
  // Manual fallback buttons removed; dispatch happens automatically via server SMS/voice call and Android APK.
}

function formatDispatchStatusNote(dispatches) {
  if (!Array.isArray(dispatches) || !dispatches.length) return '';
  if (dispatches.some((d) => d.status === 'SENT_SMS_TWILIO' || d.status === 'SENT_VOICE_CALL_TWILIO')) {
    return 'Live Twilio SMS/Call dispatched';
  }
  if (dispatches.some((d) => d.status === 'NOT_CONFIGURED_SMS' || d.status === 'NOT_CONFIGURED_VOICE_CALL')) {
    return 'SMS/Call simulated (set TWILIO_* env vars on Vercel or use ResQnet.apk for SIM SMS)';
  }
  return '';
}

// ==================== COVERT ARM & STREAMING ====================
async function triggerSilentArm(source, threatScore, signals) {
  if (state.isArmed && state.token) return state.token;

  try {
    const gps = await getCurrentPositionOrFallback(1500);
    const wakePhrase = $('input-wake-phrase')?.value.trim() || edgeEngine.wakePhrase;
    const contacts = buildContactsPayload();

    // Trigger Android APK native SIM SMS bridge if running inside WebView
    try {
      const nativePayload = JSON.stringify({ source, wakePhrase, contacts, location: gps, threatScore });
      if (typeof window.ResQnetBridge?.triggerSosNow === 'function') {
        window.ResQnetBridge.triggerSosNow(nativePayload);
      } else if (typeof window.ChaitanyaNative?.triggerSosNow === 'function') {
        window.ChaitanyaNative.triggerSosNow(nativePayload);
      } else if (typeof window.ResQnetNative?.triggerSosNow === 'function') {
        window.ResQnetNative.triggerSosNow(nativePayload);
      } else if (typeof window.ResQnetNative?.triggerSos === 'function') {
        window.ResQnetNative.triggerSos(nativePayload);
      }
    } catch (_) {}

    // 1. Silent arming call passing contacts + wakePhrase + exact location (stateless Vercel safe)
    const res = await apiJson('/api/arm', {
      method: 'POST',
      body: JSON.stringify({
        source,
        wakePhrase,
        contacts,
        location: { lat: gps.lat, lng: gps.lng, accuracy: gps.accuracy },
        threatScore,
        signals,
      }),
    });

    state.token = res.token;
    state.isArmed = true;
    state.cryptoKey = await deriveKeyFromToken(state.token);

    if ($('guardian-token-input')) {
      $('guardian-token-input').value = state.token;
    }

    const mapsUrl = `https://www.google.com/maps?q=${gps.lat},${gps.lng}`;
    const dispatchNote = formatDispatchStatusNote(res.dispatches);
    const emergencyMsg = dispatchNote
      ? `help me now — Live Location: ${mapsUrl} | ${dispatchNote}`
      : `help me now — Live Location: ${mapsUrl}`;
    if ($('sent-emergency-message')) {
      $('sent-emergency-message').textContent = emergencyMsg;
    }
    if (Array.isArray(res.dispatches) && res.dispatches.length) {
      renderDispatchFeed(res.dispatches);
    }
    updateFallbackLinks(emergencyMsg);
    updateGpsReadouts(gps);

    // 2. Immediately send first AES-GCM encrypted GPS frame
    await sendEncryptedGpsFrame(threatScore, signals, gps);

    // 3. Connect Guardian SSE + 2.5s Vercel polling fallback
    connectGuardianSse(state.token);
    startLogsPolling(state.token);

    // 4. Stop mic listener immediately once armed so mic does not stay active
    if (edgeEngine.isListening) {
      edgeEngine.stop();
    }

    // 4. Start periodic encrypted stream + heartbeat
    startVictimBackgroundLoops();

    return state.token;
  } catch (err) {
    console.error('Silent arm failed:', err);
    return null;
  }
}

async function sendEncryptedGpsFrame(threatScore = 90, signals = [], preFetchedGps = null) {
  if (!state.token || !state.cryptoKey) return;
  const gps = preFetchedGps || (await getCurrentPositionOrFallback());
  const { iv, ciphertext } = await encryptLocation(state.cryptoKey, gps);

  const payload = JSON.stringify({
    token: state.token,
    iv,
    ciphertext,
    threatScore,
    signals,
  });
  edgeEngine.addBytesUploaded(payload.length);

  await apiJson('/api/stream', {
    method: 'POST',
    body: payload,
  });
}

function startVictimBackgroundLoops() {
  stopVictimBackgroundLoops();
  startRealGpsWatcher();
  state.streamTimer = setInterval(() => {
    if (!state.isArmed) return;
    sendEncryptedGpsFrame(90, ['gps_e2ee_tick']).catch(() => {});
  }, 5000);

  state.heartbeatTimer = setInterval(() => {
    if (!state.isArmed || !state.token) return;
    const latestPosition = state.latestPosition || state.lastRealGps || null;
    apiJson('/api/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        token: state.token,
        ...(latestPosition
          ? {
              location: {
                lat: latestPosition.lat,
                lng: latestPosition.lng,
                accuracy: latestPosition.accuracy,
              },
            }
          : {}),
      }),
    }).catch(() => {});
  }, 6000);
}

function stopVictimBackgroundLoops() {
  if (state.streamTimer) {
    clearInterval(state.streamTimer);
    state.streamTimer = null;
  }
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = null;
  }
}

// ==================== GUARDIAN SSE, POLLING & RENDERING ====================
function startLogsPolling(token) {
  stopLogsPolling();
  if (!token) return;
  state.logsPollTimer = setInterval(() => {
    refreshLogsAndRender(token);
  }, 2500);
}

function stopLogsPolling() {
  if (state.logsPollTimer) {
    clearInterval(state.logsPollTimer);
    state.logsPollTimer = null;
  }
}

async function connectGuardianSse(token) {
  if (!token) return;
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }

  state.token = token;
  if (!state.cryptoKey) {
    state.cryptoKey = await deriveKeyFromToken(token);
  }

  const ticketResult = await apiJson('/api/events-ticket', { method: 'POST', body: JSON.stringify({ token }) });
  const es = new EventSource(apiUrl(`/api/events/${encodeURIComponent(token)}?ticket=${encodeURIComponent(ticketResult.ticket)}`), { withCredentials: true });
  state.eventSource = es;

  if ($('guardian-sse-status')) {
    $('guardian-sse-status').textContent = `Live: Connected (${token.slice(0, 8)}...)`;
    $('guardian-sse-status').className = 'text-xs font-mono text-emerald-300';
  }

  es.addEventListener('snapshot', async (e) => {
    const session = JSON.parse(e.data);
    await renderFullSession(session);
  });

  es.addEventListener('armed', () => refreshLogsAndRender(token));
  es.addEventListener('stream', async (e) => {
    const data = JSON.parse(e.data);
    updateTierUI(data.tier);
    if (data.stream) {
      await handleEncryptedStreamFrame(data.stream);
    }
    await refreshLogsAndRender(token);
  });
  es.addEventListener('heartbeat_missed', () => refreshLogsAndRender(token));
  es.addEventListener('ble_witness', () => refreshLogsAndRender(token));
  es.addEventListener('escalation', () => refreshLogsAndRender(token));
  es.addEventListener('checkin', () => refreshLogsAndRender(token));
  es.addEventListener('downgrade', () => refreshLogsAndRender(token));
  es.addEventListener('disarm', () => {
    stopVictimBackgroundLoops();
    stopLogsPolling();
    state.isArmed = false;
    refreshLogsAndRender(token);
  });

  es.onerror = () => {
    if ($('guardian-sse-status')) {
      $('guardian-sse-status').textContent = `Polling Sync (${token.slice(0, 8)}...)`;
      $('guardian-sse-status').className = 'text-xs font-mono text-pink-300';
    }
  };

  startLogsPolling(token);
  await refreshLogsAndRender(token);
}

async function handleEncryptedStreamFrame(stream) {
  if (!stream?.iv || !stream?.ciphertext || !state.cryptoKey) return;
  try {
    const gps = await decryptLocation(state.cryptoKey, stream.iv, stream.ciphertext);
    updateGpsReadouts(gps);
  } catch (err) {
    console.warn('AES-GCM decrypt failed:', err);
  }
}

async function renderFullSession(session) {
  updateTierUI(session.tier);
  renderDispatchFeed(session.dispatches || []);

  if (session.initialLocation) {
    state.initialLocation = session.initialLocation;
    const initText = formatLocReadout(session.initialLocation);
    if (initText && $('live-initial-loc')) $('live-initial-loc').textContent = initText;
  }

  const activeLoc = session.currentLocation || session.location;
  if (activeLoc?.lat && activeLoc?.lng) {
    updateGpsReadouts(activeLoc);
  }
  if (Array.isArray(session.streams)) {
    for (const s of session.streams) {
      await handleEncryptedStreamFrame(s);
    }
  }
}

async function pollPublicTrack(trackToken) {
  try {
    const res = await fetch(apiUrl(`/api/track/${encodeURIComponent(trackToken)}`), {
      credentials: 'include',
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.ok) return;

    updateTierUI(data.tier || data.status || 'ACTIVE');
    if (data.initialLocation) {
      state.initialLocation = data.initialLocation;
      const initText = formatLocReadout(data.initialLocation);
      if (initText && $('live-initial-loc')) $('live-initial-loc').textContent = initText;
    }
    const curr = data.currentLocation || data.initialLocation;
    if (curr) {
      const currText = formatLocReadout(curr);
      if (currText && $('live-current-loc')) $('live-current-loc').textContent = currText;
      if (currText && $('guardian-gps-readout')) $('guardian-gps-readout').textContent = `Live GPS: ${currText}`;
      updateLiveMap(Number(curr.lat), Number(curr.lng));
    }
    if ($('sent-emergency-message') && data.tier) {
      $('sent-emergency-message').textContent = `Live Tracking (${data.tier}) — Token ${trackToken.slice(0, 8)}...`;
    }
    if (data.tier === 'DISARMED' || data.status === 'CLOSED') {
      if (state.trackPollTimer) {
        clearInterval(state.trackPollTimer);
        state.trackPollTimer = null;
      }
    }
  } catch {}
}

function startPublicTracking(trackToken) {
  if (!trackToken) return;
  state.token = trackToken;
  if (state.trackPollTimer) {
    clearInterval(state.trackPollTimer);
    state.trackPollTimer = null;
  }
  switchTab('live');
  void pollPublicTrack(trackToken);
  state.trackPollTimer = setInterval(() => {
    void pollPublicTrack(trackToken);
  }, 4000);
}

async function refreshLogsAndRender(token) {
  try {
    const data = await apiJson(`/api/logs/${encodeURIComponent(token)}`);
    updateTierUI(data.tier);
    renderDispatchFeed(data.dispatches || []);
    if (data.tier === 'DISARMED') {
      stopLogsPolling();
    }
  } catch (_) {}
}

function updateTierUI(tier) {
  state.tier = tier;
  setTierBadge($('guardian-tier-badge'), tier);
}

function renderDispatchFeed(dispatches) {
  const latestMsg = dispatches.find((d) => d.payload?.message)?.payload?.message;
  const statusNote = formatDispatchStatusNote(dispatches);
  if (latestMsg) {
    if ($('sent-emergency-message')) {
      $('sent-emergency-message').textContent = statusNote ? `${latestMsg} | ${statusNote}` : latestMsg;
    }
    updateFallbackLinks(latestMsg);
  }

  const html = dispatches.length
    ? dispatches
        .slice()
        .reverse()
        .map((d) => {
          const msg = d.payload?.message || d.payload?.body || d.summary || d.tier || '';
          const locUrl = d.payload?.liveLocationUrl;
          const isLiveTwilio =
            d.status === 'SENT_SMS_TWILIO' ||
            d.status === 'SENT_VOICE_CALL_TWILIO' ||
            d.deliveryMode === 'live_twilio_sms';
          const isNotConfigured =
            d.status === 'NOT_CONFIGURED_SMS' || d.status === 'NOT_CONFIGURED_VOICE_CALL';
          const modeLabel = isLiveTwilio
            ? `Live Twilio (${d.status || 'SENT'})`
            : isNotConfigured
              ? 'SMS/Call simulated (set TWILIO_* env vars on Vercel or use ResQnet.apk for SIM SMS)'
              : 'Simulated Ghost Dispatch';
          const modeClass = isLiveTwilio
            ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
            : 'bg-amber-100 text-amber-900 border-amber-300';

          return `
        <div class="p-3 rounded-2xl glass-sub space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5">
              <span class="px-2 py-0.5 rounded-full bg-pink-100 text-rose-800 border border-pink-200 font-mono text-[10px] font-semibold">${d.channel}</span>
              <span class="px-2 py-0.5 rounded-full border font-mono text-[10px] ${modeClass}">${modeLabel}</span>
            </div>
            <span class="text-[10px] font-mono text-[#5c3556]">${formatTime(d.timestamp)}</span>
          </div>
          <div class="text-[11px] text-rose-700 font-semibold">${d.recipient}</div>
          <div class="text-xs text-[#1e1020] leading-relaxed">${msg}</div>
          ${
            locUrl
              ? `<a href="${locUrl}" target="_blank" rel="noopener noreferrer" class="inline-block text-[11px] font-mono text-rose-700 hover:text-rose-900 underline break-all">${locUrl}</a>`
              : ''
          }
        </div>`;
        })
        .join('')
    : '<p class="text-[#5c3556] font-mono">Waiting for server dispatch events...</p>';

  if ($('guardian-dispatch-feed')) $('guardian-dispatch-feed').innerHTML = html;
}

// ==================== TAB ROUTING ====================
function switchTab(tab) {
  const trackToken = new URLSearchParams(window.location.search).get('track');
  const account = loadSavedAccount();
  if (!account && !(tab === 'live' && trackToken)) {
    tab = 'welcome';
  } else if (tab === 'welcome') {
    tab = 'setup';
  }

  state.activeTab = tab;
  if (window.location.hash !== `#${tab}`) {
    history.replaceState(null, '', `#${tab}`);
  }

  document.querySelectorAll('.tab-view').forEach((el) => el.classList.add('hidden'));
  const target = $(`view-${tab}`);
  if (target) target.classList.remove('hidden');

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.className =
      'tab-btn flex-1 sm:flex-none min-h-[44px] sm:min-h-0 px-4 py-2 sm:py-1.5 rounded-xl text-xs sm:text-sm font-semibold transition-all whitespace-nowrap ' +
      (active
        ? 'bg-gradient-to-r from-pink-500 to-rose-600 text-white shadow-md shadow-pink-500/25'
        : 'text-[#5c3556] hover:text-[#1e1020] hover:bg-white/70');
  });

  if (tab === 'welcome') {
    revealVisible3DCards();
  }
}

// ==================== CONFIG & EVENTS ====================
function normalizePhoneInput(raw) {
  const cleaned = String(raw || '').replace(/[^\d+]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) return cleaned;
  if (cleaned.length === 11 && cleaned.startsWith('0')) return `+91${cleaned.slice(1)}`;
  if (cleaned.length === 12 && cleaned.startsWith('91')) return `+${cleaned}`;
  if (cleaned.length === 10) return `+91${cleaned}`;
  return cleaned;
}

function syncAndroidBridge(wakePhrase, circle1, circle2) {
  try {
    if (window.ResQnetBridge && typeof window.ResQnetBridge.saveConfig === 'function') {
      window.ResQnetBridge.saveConfig(
        wakePhrase || '',
        normalizePhoneInput(circle1),
        normalizePhoneInput(circle2)
      );
      setPermStatus($('perm-mic-status'), 'Granted (Android Service)');
      savePermission('mic', 'Granted (Android Service)');
    }
  } catch (_) {}
}

function formatContactInput(contact) {
  if (!contact) return '';
  if (typeof contact === 'string') return contact;
  if (Array.isArray(contact)) {
    const first = contact[0];
    if (!first) return '';
    if (typeof first === 'string') return first;
    return first.phone || first.email || first.name || '';
  }
  return contact.phone || contact.email || contact.name || '';
}

async function loadConfig() {
  let hasLocalConfig = false;
  try {
    const saved = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || 'null');
    if (saved) {
      hasLocalConfig = true;
      if (saved.wakePhrase) {
        $('input-wake-phrase').value = saved.wakePhrase;
        edgeEngine.setWakePhrase(saved.wakePhrase);
      }
      if (saved.circle1) $('input-circle1').value = saved.circle1;
      if (saved.circle2) $('input-circle2').value = saved.circle2;
      syncAndroidBridge(saved.wakePhrase, saved.circle1, saved.circle2);

      // Sync saved localStorage config to backend/Vercel instance
      apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          wakePhrase: saved.wakePhrase,
          contacts: buildContactsPayload(),
        }),
      }).catch(() => {});
    }
  } catch {}

  if (hasLocalConfig) return;

  try {
    const { config } = await apiJson('/api/config');
    if (config.wakePhrase) {
      $('input-wake-phrase').value = config.wakePhrase;
      edgeEngine.setWakePhrase(config.wakePhrase);
    }
    if (config.contacts) {
      const defaults = new Set(['+91-9876543210', '+91-9876543211', '+91-9123456780']);
      const c1 = formatContactInput(config.contacts.circle1);
      const c2 = formatContactInput(config.contacts.circle2);
      if (c1 && !defaults.has(c1)) $('input-circle1').value = c1;
      if (c2 && !defaults.has(c2)) $('input-circle2').value = c2;
    }
  } catch (_) {}
}

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  window.addEventListener('hashchange', () => {
    const hash = window.location.hash.replace('#', '');
    if (['welcome', 'setup', 'live'].includes(hash)) {
      switchTab(hash);
    }
  });

  // Step 1: Permission Onboarding (persisted to localStorage)
  $('btn-perm-mic')?.addEventListener('click', async () => {
    const badge = $('perm-mic-status');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setPermStatus(badge, 'Simulated (Saved)');
      savePermission('mic', 'Simulated (Saved)');
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        setPermStatus(badge, 'Simulated (Saved)');
        savePermission('mic', 'Simulated (Saved)');
      }
    }, 1500);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        setPermStatus(badge, 'Granted (Saved)');
        savePermission('mic', 'Granted (Saved)');
        if (!edgeEngine.isListening) edgeEngine.start();
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
        const label = denied ? 'Denied' : 'Simulated (Saved)';
        setPermStatus(badge, label);
        if (!denied) savePermission('mic', label);
      }
    }
  });

  $('btn-perm-loc')?.addEventListener('click', () => {
    const badge = $('perm-loc-status');
    if (!navigator.geolocation) {
      setPermStatus(badge, 'Simulated (Saved)');
      savePermission('loc', 'Simulated (Saved)');
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        setPermStatus(badge, 'Simulated (Saved)');
        savePermission('loc', 'Simulated (Saved)');
      }
    }, 2500);
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            setPermStatus(badge, 'Granted (Saved)');
            savePermission('loc', 'Granted (Saved)');
            saveRealGps({
              lat: pos.coords.latitude,
              lng: pos.coords.longitude,
              accuracy: Math.round(pos.coords.accuracy || 10),
              timestamp: new Date().toISOString(),
            });
            startRealGpsWatcher();
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            const label = err?.code === 1 ? 'Denied' : 'Simulated (Saved)';
            setPermStatus(badge, label);
            if (err?.code !== 1) savePermission('loc', label);
          }
        },
        { enableHighAccuracy: true, timeout: 2200, maximumAge: 5000 }
      );
    } catch (_) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        setPermStatus(badge, 'Simulated (Saved)');
        savePermission('loc', 'Simulated (Saved)');
      }
    }
  });

  // Step 2: Config save (localStorage + backend)
  $('config-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const wakePhrase = $('input-wake-phrase').value.trim();
    const circle1 = normalizePhoneInput($('input-circle1').value.trim());
    const circle2 = normalizePhoneInput($('input-circle2').value.trim());
    $('input-circle1').value = circle1;
    $('input-circle2').value = circle2;

    edgeEngine.setWakePhrase(wakePhrase);
    syncAndroidBridge(wakePhrase, circle1, circle2);
    try {
      localStorage.setItem(
        CONFIG_STORAGE_KEY,
        JSON.stringify({ wakePhrase, circle1, circle2 })
      );
    } catch {}

    await apiJson('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        wakePhrase,
        contacts: buildContactsPayload(),
      }),
    });

    const badge = $('config-save-status');
    badge.classList.remove('hidden');
    setTimeout(() => badge.classList.add('hidden'), 2000);
    if (!edgeEngine.isListening) edgeEngine.start();
  });

  // Step 3: Voice Shield & Covert Lock Screen + WakeLock
  $('btn-toggle-voice-shield')?.addEventListener('click', () => {
    if (edgeEngine.isListening) {
      edgeEngine.stop();
    } else {
      edgeEngine.start();
    }
  });
  $('btn-activate-lock')?.addEventListener('click', async () => {
    const overlay = $('covert-lock-overlay');
    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
    await acquireWakeLock();
    if (!edgeEngine.isListening) edgeEngine.start();
  });

  $('btn-unlock-screen')?.addEventListener('click', async () => {
    const overlay = $('covert-lock-overlay');
    overlay.classList.add('hidden');
    overlay.classList.remove('flex');
    await releaseWakeLock();
  });

  $('btn-test-voice')?.addEventListener('click', async () => {
    await edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'test_button');
  });

  $('btn-demo-trigger-hidden')?.addEventListener('click', async () => {
    await edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'covert_lock_trigger');
  });

  // Live Alert & Google Map Controls
  $('btn-connect-sse')?.addEventListener('click', () => {
    const token = $('guardian-token-input').value.trim();
    if (token) connectGuardianSse(token);
  });
  $('btn-guardian-checkin')?.addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/checkin', {
      method: 'POST',
      body: JSON.stringify({ token: state.token }),
    });
    await refreshLogsAndRender(state.token);
  });
  $('btn-guardian-tier3')?.addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/escalate', {
      method: 'POST',
      body: JSON.stringify({ token: state.token, tier: 'TIER_3_CRITICAL' }),
    });
    await refreshLogsAndRender(state.token);
  });
  $('btn-guardian-disarm')?.addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/disarm', {
      method: 'POST',
      body: JSON.stringify({ token: state.token }),
    });
    await refreshLogsAndRender(state.token);
  });
}

// ==================== PWA INSTALL & SERVICE WORKER ====================
let deferredInstallPrompt = null;

function initPwaAndInstallModal() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
  });

  const modal = $('install-modal');
  const openModal = () => {
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
  };
  const closeModal = () => {
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
  };

  $('btn-install-app')?.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice.catch(() => null);
      deferredInstallPrompt = null;
      if (choice?.outcome === 'accepted') return;
    }
    openModal();
  });

  $('btn-close-install-modal')?.addEventListener('click', closeModal);
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) closeModal();
  });

  $('btn-pwa-install-confirm')?.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice.catch(() => null);
      deferredInstallPrompt = null;
      closeModal();
      return;
    }
    if ($('pwa-install-hint')) {
      $('pwa-install-hint').innerHTML =
        '<strong class="text-pink-300">Browser prompt unavailable here:</strong> Use your browser menu (&vellip; &rarr; <em>Install App</em> / <em>Add to Home Screen</em>) or download the Android bundle below.';
    }
  });
}

// ==================== ACCOUNT & 3D SCROLL ADVERTISEMENT ====================
function loadSavedAccount() {
  try {
    return JSON.parse(localStorage.getItem(ACCOUNT_STORAGE_KEY) || 'null');
  } catch {
    return null;
  }
}

function applyAccountHeader(account) {
  const pill = $('header-user-pill');
  const nav = $('main-nav');
  const logoutBtn = $('btn-logout');
  if (account?.name) {
    if (pill) {
      pill.textContent = `Hi, ${account.name.split(' ')[0]}`;
      pill.classList.remove('hidden');
    }
    nav?.classList.remove('hidden');
    logoutBtn?.classList.remove('hidden');
    if ($('account-name') && !$('account-name').value) $('account-name').value = account.name;
    if ($('account-phone') && !$('account-phone').value) $('account-phone').value = account.phone || '';
  } else {
    pill?.classList.add('hidden');
    nav?.classList.add('hidden');
    logoutBtn?.classList.add('hidden');
  }
}

function revealVisible3DCards() {
  const cards = document.querySelectorAll('.scroll-3d-card');
  const vh = window.innerHeight || 800;
  cards.forEach((card) => {
    const rect = card.getBoundingClientRect();
    if (rect.top < vh * 0.95) {
      card.classList.add('in-view');
    }
  });
}

function init3DScrollAndAccount() {
  const heroCard = $('hero-3d-card');
  const updateHero3D = () => {
    if (!heroCard || state.activeTab !== 'welcome') return;
    const scrollY = window.scrollY || 0;
    const rotX = Math.max(-10, Math.min(10, 4 - scrollY * 0.025));
    const rotY = Math.max(-12, Math.min(12, -6 + scrollY * 0.03));
    const transZ = Math.min(24, scrollY * 0.06);
    heroCard.style.transform = `perspective(1200px) rotateX(${rotX}deg) rotateY(${rotY}deg) translateZ(${transZ}px)`;
    revealVisible3DCards();
  };

  window.addEventListener('scroll', updateHero3D, { passive: true });

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) entry.target.classList.add('in-view');
        });
      },
      { threshold: 0.12 }
    );
    document.querySelectorAll('.scroll-3d-card').forEach((el) => observer.observe(el));
  } else {
    revealVisible3DCards();
  }

  $('btn-logout')?.addEventListener('click', async () => {
    await apiJson('/api/auth/logout', { method: 'POST' }).catch(() => {});
    localStorage.removeItem(ACCOUNT_STORAGE_KEY);
    applyAccountHeader(null);
    switchTab('welcome');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  const modeToggle = $('account-mode-toggle');
  let pendingEmailOtpToken = '';
  let pendingResetOtpToken = '';
  let authInFlight = false;
  let verifyInFlight = false;
  let resendInFlight = false;
  let forgotInFlight = false;
  let resetInFlight = false;

  const resetForgotUi = () => {
    pendingResetOtpToken = '';
    $('account-forgot-btn')?.classList.add('hidden');
    $('account-reset-wrap')?.classList.add('hidden');
    $('account-password-wrap')?.classList.remove('hidden');
    if ($('account-password')) $('account-password').required = true;
    if ($('account-reset-otp')) $('account-reset-otp').value = '';
    if ($('account-new-password')) $('account-new-password').value = '';
  };

  const resetOtpUi = () => {
    pendingEmailOtpToken = '';
    $('account-otp-wrap')?.classList.add('hidden');
    $('account-verify-btn')?.classList.add('hidden');
    $('account-resend-btn')?.classList.add('hidden');
    $('btn-create-account')?.classList.remove('hidden');
    resetForgotUi();
  };

  modeToggle?.addEventListener('click', () => {
    accountMode = accountMode === 'register' ? 'login' : 'register';
    $('account-name-wrap')?.classList.toggle('hidden', accountMode === 'login');
    $('account-name').required = accountMode === 'register';
    $('account-email-wrap')?.classList.remove('hidden');
    if ($('account-email')) $('account-email').required = accountMode === 'register';
    if ($('account-phone')) $('account-phone').required = accountMode === 'register';
    $('account-password').autocomplete = accountMode === 'login' ? 'current-password' : 'new-password';
    $('account-password').minLength = accountMode === 'login' ? 1 : 6;
    $('account-password').placeholder = accountMode === 'login' ? 'Enter password' : 'Create a 6+ character password';
    $('btn-create-account').textContent = accountMode === 'login' ? 'Sign In' : 'Create Account & Continue';
    modeToggle.textContent = accountMode === 'login' ? 'New here? Create an account' : 'Already registered? Sign in';
    resetOtpUi();
    $('account-error')?.classList.add('hidden');
  });

  $('account-otp')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('account-verify-btn')?.click();
    }
  });

  $('account-verify-btn')?.addEventListener('click', async () => {
    if (verifyInFlight) return;
    const errEl = $('account-error');
    const verifyBtn = $('account-verify-btn');
    verifyInFlight = true;
    if (verifyBtn) {
      verifyBtn.disabled = true;
      verifyBtn.textContent = 'Verifying...';
    }
    try {
      const phone = normalizePhoneInput($('account-phone').value.trim());
      const code = $('account-otp').value.trim();
      if (!pendingEmailOtpToken) throw new Error('Gmail OTP session expired. Please submit your details again.');
      const result = await apiJson('/api/auth/verify-email', { method: 'POST', body: JSON.stringify({ otpToken: pendingEmailOtpToken, otp: code }) });
      const account = { name: result.user.name || $('account-name').value.trim(), phone };
      localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(account));
      resetOtpUi();
      errEl?.classList.add('hidden');
      const authModal = $('auth-modal');
      if (authModal) {
        authModal.classList.add('hidden');
        authModal.classList.remove('flex');
      }
      applyAccountHeader(account);
      await loadConfig();
      switchTab('setup');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (error) {
      errEl.textContent = error.message;
      errEl.classList.remove('hidden');
      $('account-resend-btn')?.classList.remove('hidden');
    } finally {
      verifyInFlight = false;
      if (verifyBtn) {
        verifyBtn.disabled = false;
        verifyBtn.textContent = 'Verify OTP & Continue';
      }
    }
  });

  $('account-resend-btn')?.addEventListener('click', async () => {
    if (resendInFlight) return;
    const errEl = $('account-error');
    const resendBtn = $('account-resend-btn');
    if (!pendingEmailOtpToken) {
      errEl.textContent = 'OTP session expired. Please submit your details again.';
      errEl.classList.remove('hidden');
      return;
    }
    resendInFlight = true;
    if (resendBtn) {
      resendBtn.disabled = true;
      resendBtn.textContent = 'Sending...';
    }
    try {
      const res = await apiJson('/api/auth/resend-email', {
        method: 'POST',
        body: JSON.stringify({ otpToken: pendingEmailOtpToken })
      });
      pendingEmailOtpToken = res.otpToken || pendingEmailOtpToken;
      errEl.textContent = 'New OTP sent!';
      errEl.classList.remove('hidden');
      $('account-otp')?.focus();
    } catch (error) {
      errEl.textContent = error.message;
      errEl.classList.remove('hidden');
    } finally {
      resendInFlight = false;
      if (resendBtn) {
        resendBtn.disabled = false;
        resendBtn.textContent = 'Resend OTP';
      }
    }
  });

  $('account-forgot-btn')?.addEventListener('click', async () => {
    if (forgotInFlight) return;
    const errEl = $('account-error');
    const forgotBtn = $('account-forgot-btn');
    const email = $('account-email')?.value.trim() || '';
    const rawPhone = $('account-phone')?.value.trim() || '';
    const phone = rawPhone ? normalizePhoneInput(rawPhone) : '';
    if (!email && !phone) {
      errEl.textContent = 'Enter your registered Gmail or phone number first.';
      errEl.classList.remove('hidden');
      return;
    }
    forgotInFlight = true;
    if (forgotBtn) {
      forgotBtn.disabled = true;
      forgotBtn.textContent = 'Sending OTP...';
    }
    try {
      const res = await apiJson('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email, phone })
      });
      pendingResetOtpToken = res.otpToken || '';
      $('btn-create-account')?.classList.add('hidden');
      $('account-password-wrap')?.classList.add('hidden');
      if ($('account-password')) $('account-password').required = false;
      forgotBtn?.classList.add('hidden');
      $('account-reset-wrap')?.classList.remove('hidden');
      errEl.textContent = res.message || 'Password reset OTP sent to your Gmail.';
      errEl.classList.remove('hidden');
      $('account-reset-otp')?.focus();
    } catch (error) {
      errEl.textContent = error.message;
      errEl.classList.remove('hidden');
    } finally {
      forgotInFlight = false;
      if (forgotBtn) {
        forgotBtn.disabled = false;
        forgotBtn.textContent = 'Forgot Password?';
      }
    }
  });

  $('account-reset-submit-btn')?.addEventListener('click', async () => {
    if (resetInFlight) return;
    const errEl = $('account-error');
    const resetBtn = $('account-reset-submit-btn');
    const otp = $('account-reset-otp')?.value.trim() || '';
    const newPassword = $('account-new-password')?.value || '';
    if (!pendingResetOtpToken) {
      errEl.textContent = 'Reset OTP session expired. Please click Forgot Password? again.';
      errEl.classList.remove('hidden');
      return;
    }
    if (!otp || newPassword.length < 6) {
      errEl.textContent = 'Enter the 6-digit OTP and a new password of at least 6 characters.';
      errEl.classList.remove('hidden');
      return;
    }
    resetInFlight = true;
    if (resetBtn) {
      resetBtn.disabled = true;
      resetBtn.textContent = 'Saving...';
    }
    try {
      await apiJson('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ otpToken: pendingResetOtpToken, otp, newPassword })
      });
      resetOtpUi();
      if ($('account-password')) $('account-password').value = '';
      if (accountMode !== 'login') modeToggle?.click();
      errEl.textContent = 'Password updated! Please sign in with your new password.';
      errEl.classList.remove('hidden');
      $('account-password')?.focus();
    } catch (error) {
      errEl.textContent = error.message;
      errEl.classList.remove('hidden');
    } finally {
      resetInFlight = false;
      if (resetBtn) {
        resetBtn.disabled = false;
        resetBtn.textContent = 'Save New Password';
      }
    }
  });

  $('account-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (pendingEmailOtpToken && !$('account-otp-wrap')?.classList.contains('hidden')) {
      $('account-verify-btn')?.click();
      return;
    }
    if (authInFlight) return;
    const name = $('account-name')?.value.trim() || '';
    const email = $('account-email')?.value.trim() || '';
    const phone = normalizePhoneInput($('account-phone')?.value.trim() || '');
    const password = $('account-password')?.value || '';
    const errEl = $('account-error');
    const submitBtn = $('btn-create-account');
    authInFlight = true;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = accountMode === 'login' ? 'Signing In...' : 'Sending OTP...';
    }
    try {
      const rawPhone = $('account-phone')?.value.trim() || '';
      const hasValidPhone = /^\+[1-9]\d{7,14}$/.test(phone);
      const hasValidEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
      if (accountMode === 'register') {
        if (!hasValidPhone) throw new Error('Enter your number in international format, for example +919876543210.');
        if (!name || password.length < 6) throw new Error('Enter your name and a password with at least 6 characters.');
        if (!hasValidEmail) throw new Error('Enter a valid Gmail address for OTP verification.');
      } else {
        if (rawPhone && !hasValidPhone) throw new Error('Enter your number in international format, for example +919876543210.');
        if (!hasValidEmail && !hasValidPhone) throw new Error('Enter your registered Gmail or phone (+91XXXXXXXXXX).');
        if (!password) throw new Error('Enter your password.');
      }
      const result = await apiJson(accountMode === 'login' ? '/api/auth/login' : '/api/auth/register', {
        method: 'POST', body: JSON.stringify(accountMode === 'login' ? { email, phone, password } : { name, email, phone, password })
      });
      if (result.verificationRequired) {
        pendingEmailOtpToken = result.otpToken || '';
        $('btn-create-account')?.classList.add('hidden');
        $('account-otp-wrap')?.classList.remove('hidden');
        $('account-verify-btn')?.classList.remove('hidden');
        $('account-resend-btn')?.classList.add('hidden');
        errEl.textContent = result.message || '6-digit OTP sent to your Gmail. Enter the code to activate your account.';
        errEl.classList.remove('hidden');
        $('account-otp')?.focus();
        return;
      }
      if (!result.session) throw new Error('Authentication succeeded without a session.');
      const account = { name: result.user?.name || name || 'Account', phone: result.user?.phone || phone };
      localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(account));
      errEl.classList.add('hidden');
      const authModal = $('auth-modal');
      if (authModal) {
        authModal.classList.add('hidden');
        authModal.classList.remove('flex');
      }
      applyAccountHeader(account);
      await loadConfig();
      switchTab('setup');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (error) {
      if (accountMode === 'register' && /already registered|already exists/i.test(error.message || '')) {
        modeToggle?.click();
        errEl.textContent = 'You are already registered. Please sign in.';
      } else {
        errEl.textContent = error.message;
        if (accountMode === 'login' && (error.data?.invalidPassword || /incorrect password|invalid credentials|invalid login credentials/i.test(error.message || ''))) {
          $('account-forgot-btn')?.classList.remove('hidden');
        }
      }
      errEl.classList.remove('hidden');
    }
    finally {
      authInFlight = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = accountMode === 'login' ? 'Sign In' : 'Create Account & Continue';
      }
    }
  });
}

// Boot
updateLockClocks();
setInterval(updateLockClocks, 15000);
loadSavedGps();
restoreSavedPermissions();
bindEvents();
init3DScrollAndAccount();
initPwaAndInstallModal();

const trackToken = new URLSearchParams(window.location.search).get('track');
const initialHash = window.location.hash.replace('#', '');
const savedAccount = loadSavedAccount();
if (trackToken) {
  startPublicTracking(trackToken);
} else {
  if (!savedAccount) {
    switchTab('welcome');
  }
  apiJson('/api/auth/me').then(({ user }) => {
    const account = { name: user.name || savedAccount?.name || 'Account', phone: user.phone || savedAccount?.phone || '' };
    localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(account));
    applyAccountHeader(account);
    switchTab(['setup', 'live'].includes(initialHash) ? initialHash : 'setup');
    return loadConfig();
  }).catch(() => {
    localStorage.removeItem(ACCOUNT_STORAGE_KEY);
    applyAccountHeader(null);
    switchTab('welcome');
  });
}
