import {
  deriveKeyFromToken,
  encryptLocation,
  decryptLocation,
} from './crypto.js';
import { EdgeEngine } from './edgeEngine.js';
import { GoogleMapView } from './map.js';

const PERM_STORAGE_KEY = 'chaitanya_permissions';
const GPS_STORAGE_KEY = 'chaitanya_last_gps';
const CONFIG_STORAGE_KEY = 'chaitanya_config';

// ==================== STATE ====================
const state = {
  activeTab: 'setup',
  token: null,
  cryptoKey: null,
  tier: 'IDLE',
  eventSource: null,
  logsPollTimer: null,
  streamTimer: null,
  heartbeatTimer: null,
  gpsWatchId: null,
  wakeLock: null,
  isArmed: false,
  lastRealGps: null,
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
    el.className = base + 'bg-rose-500/25 text-rose-200 border-rose-400/50 animate-pulse';
  } else if (tier === 'TIER_2_ACTIVE_ESCALATION') {
    el.className = base + 'bg-amber-500/20 text-amber-200 border-amber-400/40';
  } else if (tier === 'TIER_1_SILENT_WATCH') {
    el.className = base + 'bg-pink-500/20 text-pink-200 border-pink-400/40';
  } else if (tier === 'DISARMED') {
    el.className = base + 'bg-emerald-500/20 text-emerald-200 border-emerald-400/40';
  } else {
    el.className = base + 'bg-pink-950/70 text-pink-200 border-pink-400/25';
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
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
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
  try {
    localStorage.setItem(GPS_STORAGE_KEY, JSON.stringify(gps));
  } catch {}
  updateGpsReadouts(gps);
}

function updateGpsReadouts(gps) {
  if (!gps) return;
  const setupText = `GPS: ${gps.lat.toFixed(4)}, ${gps.lng.toFixed(4)} (±${gps.accuracy || 10}m)`;
  if ($('setup-gps-readout')) $('setup-gps-readout').textContent = setupText;
  if ($('guardian-gps-readout')) {
    $('guardian-gps-readout').textContent = `Live GPS: ${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)} (±${gps.accuracy || 10}m)`;
  }
  googleMap.updateLocation(gps.lat, gps.lng);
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

function getCurrentPositionOrFallback() {
  return new Promise((resolve) => {
    // Never add random jitter when real GPS is already known
    if (state.lastRealGps) {
      resolve({
        lat: state.lastRealGps.lat,
        lng: state.lastRealGps.lng,
        accuracy: state.lastRealGps.accuracy || 10,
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
    }, 2000);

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
      { enableHighAccuracy: true, timeout: 1800, maximumAge: 5000 }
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
    el.className = base + 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30';
  } else if (stateLabel.startsWith('Simulated')) {
    el.className = base + 'bg-amber-500/15 text-amber-300 border-amber-400/30';
  } else if (stateLabel === 'Denied') {
    el.className = base + 'bg-rose-500/20 text-rose-300 border-rose-400/35';
  } else {
    el.className = base + 'bg-pink-950/80 text-pink-200/80 border-pink-400/20';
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
        $('voice-shield-status').className = 'font-mono font-semibold text-rose-300';
      } else if (stats.isListening) {
        $('voice-shield-status').textContent = 'Listening (On-Device)';
        $('voice-shield-status').className = 'font-mono font-semibold text-emerald-300';
      } else {
        $('voice-shield-status').textContent = 'Standby';
        $('voice-shield-status').className = 'font-mono font-semibold text-pink-300';
      }
    }
  },
  onWakePhraseMatch: async (evt) => {
    await triggerSilentArm('wake_phrase', evt.threatScore, [
      `wake_phrase:${evt.method}`,
    ]);
  },
});

// ==================== CONFIG & FALLBACK LINKS ====================
function buildContactsPayload() {
  const circle1 = $('input-circle1')?.value.trim() || '';
  const circle2 = $('input-circle2')?.value.trim() || '';
  return {
    circle1: circle1 ? [{ name: 'Circle 1', phone: circle1, whatsapp: circle1 }] : [],
    circle2: circle2 ? [{ name: 'Circle 2', phone: circle2, whatsapp: circle2 }] : [],
  };
}

function updateFallbackLinks(messageText) {
  const primaryRaw = $('input-circle1')?.value.trim() || '';
  const digits = primaryRaw.replace(/[^\d]/g, '');
  const encoded = encodeURIComponent(messageText);

  if ($('btn-whatsapp-fallback')) {
    $('btn-whatsapp-fallback').href = digits
      ? `https://wa.me/${digits}?text=${encoded}`
      : `https://wa.me/?text=${encoded}`;
  }
  if ($('btn-sms-fallback')) {
    $('btn-sms-fallback').href = digits
      ? `sms:${digits}?body=${encoded}`
      : `sms:?body=${encoded}`;
  }
}

// ==================== COVERT ARM & STREAMING ====================
async function triggerSilentArm(source, threatScore, signals) {
  if (state.isArmed && state.token) return state.token;

  try {
    const gps = await getCurrentPositionOrFallback();
    const wakePhrase = $('input-wake-phrase')?.value.trim() || edgeEngine.wakePhrase;
    const contacts = buildContactsPayload();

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
    const emergencyMsg = `help me now — Live Location: ${mapsUrl}`;
    if ($('sent-emergency-message')) {
      $('sent-emergency-message').textContent = emergencyMsg;
    }
    updateFallbackLinks(emergencyMsg);
    updateGpsReadouts(gps);

    // 2. Immediately send first AES-GCM encrypted GPS frame
    await sendEncryptedGpsFrame(threatScore, signals, gps);

    // 3. Connect Guardian SSE + 2.5s Vercel polling fallback
    connectGuardianSse(state.token);
    startLogsPolling(state.token);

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
  state.streamTimer = setInterval(() => {
    if (!state.isArmed) return;
    sendEncryptedGpsFrame(90, ['gps_e2ee_tick']).catch(() => {});
  }, 5000);

  state.heartbeatTimer = setInterval(() => {
    if (!state.isArmed || !state.token) return;
    apiJson('/api/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ token: state.token }),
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

  const es = new EventSource(`/api/events/${encodeURIComponent(token)}`);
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

  if (session.location?.lat && session.location?.lng) {
    updateGpsReadouts(session.location);
  }
  if (Array.isArray(session.streams)) {
    for (const s of session.streams) {
      await handleEncryptedStreamFrame(s);
    }
  }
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
  if (latestMsg) {
    if ($('sent-emergency-message')) {
      $('sent-emergency-message').textContent = latestMsg;
    }
    updateFallbackLinks(latestMsg);
  }

  const html = dispatches.length
    ? dispatches
        .slice()
        .reverse()
        .map((d) => {
          const msg = d.payload?.message || d.summary || d.tier || '';
          const locUrl = d.payload?.liveLocationUrl;
          const isLiveTwilio = d.deliveryMode === 'live_twilio_sms';
          const modeLabel = isLiveTwilio ? 'Live Twilio SMS' : 'Simulated Ghost Dispatch';
          const modeClass = isLiveTwilio
            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30'
            : 'bg-amber-500/15 text-amber-200 border-amber-400/25';

          return `
        <div class="p-3 rounded-2xl glass-sub space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5">
              <span class="px-2 py-0.5 rounded-full bg-pink-500/20 text-pink-200 font-mono text-[10px] font-semibold">${d.channel}</span>
              <span class="px-2 py-0.5 rounded-full border font-mono text-[10px] ${modeClass}">${modeLabel}</span>
            </div>
            <span class="text-[10px] font-mono text-pink-200/50">${formatTime(d.timestamp)}</span>
          </div>
          <div class="text-[11px] text-pink-200 font-semibold">${d.recipient}</div>
          <div class="text-xs text-white leading-relaxed">${msg}</div>
          ${
            locUrl
              ? `<a href="${locUrl}" target="_blank" rel="noopener noreferrer" class="inline-block text-[11px] font-mono text-pink-300 hover:text-pink-200 underline break-all">${locUrl}</a>`
              : ''
          }
        </div>`;
        })
        .join('')
    : '<p class="text-pink-200/50 font-mono">Waiting for server dispatch events...</p>';

  if ($('guardian-dispatch-feed')) $('guardian-dispatch-feed').innerHTML = html;
}

// ==================== TAB ROUTING ====================
function switchTab(tab) {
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
        ? 'bg-gradient-to-r from-pink-500 to-rose-600 text-white shadow-lg shadow-pink-500/25'
        : 'text-pink-200/70 hover:text-white hover:bg-white/[0.05]');
  });
}

// ==================== CONFIG & EVENTS ====================
function formatContactInput(contact) {
  if (!contact) return '';
  if (typeof contact === 'string') return contact;
  if (Array.isArray(contact)) {
    const first = contact[0];
    if (!first) return '';
    if (typeof first === 'string') return first;
    return first.phone || first.whatsapp || first.email || first.name || '';
  }
  return contact.phone || contact.whatsapp || contact.email || contact.name || '';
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
      const c1 = formatContactInput(config.contacts.circle1);
      const c2 = formatContactInput(config.contacts.circle2);
      if (c1) $('input-circle1').value = c1;
      if (c2) $('input-circle2').value = c2;
    }
  } catch (_) {}
}

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  window.addEventListener('hashchange', () => {
    const hash = window.location.hash.replace('#', '');
    if (['setup', 'live'].includes(hash)) {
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
    const circle1 = $('input-circle1').value.trim();
    const circle2 = $('input-circle2').value.trim();

    edgeEngine.setWakePhrase(wakePhrase);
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
  });

  // Step 3: Voice Shield & Covert Lock Screen + WakeLock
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

// Boot
updateLockClocks();
setInterval(updateLockClocks, 15000);
loadSavedGps();
restoreSavedPermissions();
bindEvents();
initPwaAndInstallModal();
loadConfig();

const initialHash = window.location.hash.replace('#', '');
switchTab(['setup', 'live'].includes(initialHash) ? initialHash : 'setup');
