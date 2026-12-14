import {
  deriveKeyFromToken,
  encryptLocation,
  decryptLocation,
} from './crypto.js';
import { EdgeEngine } from './edgeEngine.js';
import { GoogleMapView } from './map.js';
import { SirenAlarmController, showPersistentGuardianNotification } from './sirenAlarm.js';
import { SafePlacesController, escapeHtml, sanitizeHttpUrl } from './safePlaces.js';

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
  userStoppedVoiceShield: false,
  guardianMonitorActive: false,
  guardianMonitorArmed: false,
  mapPinnedToPlace: false,
  savedContactsCount: 0,
  ntfyTopic: '',
  alarmElapsedTimer: null,
  lastRealGps: null,
  latestPosition: null,
  initialLocation: null,
  demoLat: 28.6139,
  demoLng: 77.2090,
};

const googleMap = new GoogleMapView('google-map-iframe', 'google-maps-link');

// ==================== DOM HELPERS ====================
const $ = (id) => document.getElementById(id);

function isCovertLockVisible() {
  const overlay = $('covert-lock-overlay');
  return Boolean(overlay && !overlay.classList.contains('hidden'));
}

function renderGuardianAlarmBanner(alarm) {
  const banner = $('guardian-alarm-banner');
  const stateBadge = $('guardian-alarm-state');
  const tierLabel = $('guardian-alarm-tier-label');
  const elapsedEl = $('guardian-alarm-elapsed');
  const hintEl = $('guardian-alarm-hint');
  const btnUnmute = $('btn-unmute-siren');
  const btnAck = $('btn-acknowledge-alarm');
  const btnStopPhoneSiren = $('btn-stop-phone-siren');
  if (!banner) return;

  const isTrackMode = Boolean(new URLSearchParams(window.location.search).get('track'));
  const canStopPhoneSiren = typeof window.ResQnetBridge?.stopGuardianSiren === 'function';
  if (btnStopPhoneSiren) {
    btnStopPhoneSiren.classList.toggle(
      'hidden',
      !(canStopPhoneSiren && (isTrackMode || state.guardianMonitorArmed || alarm?.isActive))
    );
  }

  if (state.alarmElapsedTimer) {
    clearInterval(state.alarmElapsedTimer);
    state.alarmElapsedTimer = null;
  }

  if (!alarm?.isActive) {
    banner.className = 'glass-card rounded-3xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4';
    if (stateBadge) {
      stateBadge.textContent = 'SIREN STANDBY';
      stateBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-white/15 text-rose-100 border border-rose-200/30';
    }
    if (tierLabel) tierLabel.textContent = 'Guardian Monitor Ready';
    elapsedEl?.classList.add('hidden');
    if (hintEl) {
      hintEl.className = 'text-xs text-rose-100/90';
      hintEl.textContent = 'Plays a loud WebAudio siren, triggers vibration, and sends a persistent browser notification when SOS activates in Guardian view.';
    }
    if (btnUnmute) {
      btnUnmute.textContent = 'Tap to Unmute Loud Siren';
      btnUnmute.className = 'hidden min-h-[40px] px-4 py-2 rounded-2xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold transition shadow-md animate-pulse';
    }
    btnAck?.classList.add('hidden');
    return;
  }

  const updateElapsed = () => {
    if (!elapsedEl || !alarm.startedAt) return;
    const secs = Math.max(0, Math.floor((Date.now() - alarm.startedAt) / 1000));
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    elapsedEl.textContent = `${mm}:${ss}`;
  };
  elapsedEl?.classList.remove('hidden');
  updateElapsed();
  state.alarmElapsedTimer = setInterval(updateElapsed, 1000);

  if (tierLabel) {
    tierLabel.textContent = alarm.isTestMode
      ? 'Siren Audio Test Active'
      : `SOS Active: ${alarm.currentTier || 'TIER_1_SILENT_WATCH'}`;
  }

  if (alarm.isMuted) {
    banner.className = 'glass-card rounded-3xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-emerald-400/50';
    if (stateBadge) {
      stateBadge.textContent = 'ACKNOWLEDGED & MUTED';
      stateBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-emerald-500/25 text-emerald-200 border border-emerald-400/45';
    }
    if (hintEl) {
      hintEl.className = 'text-xs text-rose-100/90';
      hintEl.textContent = 'Siren & vibration silenced for this tier. Alarm will automatically re-trigger if the SOS escalates to a higher tier.';
    }
    btnUnmute?.classList.add('hidden');
    btnAck?.classList.add('hidden');
  } else if (alarm.needsGesture) {
    banner.className = 'rounded-3xl p-4 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-gradient-to-r from-amber-950/95 via-rose-950/95 to-amber-900/95 border-2 border-amber-400 ring-4 ring-amber-400/50 shadow-2xl shadow-amber-500/30';
    if (stateBadge) {
      stateBadge.textContent = 'TAP TO UNMUTE';
      stateBadge.className = 'px-3 py-1 rounded-full text-xs sm:text-sm font-mono font-black bg-amber-400 text-slate-950 border border-amber-200 animate-pulse';
    }
    if (hintEl) {
      hintEl.className = 'text-xs sm:text-sm font-bold text-amber-100 leading-relaxed';
      hintEl.textContent = isTrackMode
        ? 'Mobile browser suspended autoplay audio. Tap the bright yellow button below right now to sound the loud Guardian SOS siren!'
        : 'Browser blocked autoplay audio before tap. Tap "TAP TO UNMUTE LOUD SIREN" to sound the guardian alarm.';
    }
    if (btnUnmute) {
      btnUnmute.textContent = '🔊 TAP TO UNMUTE LOUD SIREN';
      btnUnmute.className = 'w-full sm:w-auto min-h-[48px] px-5 py-3 rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 text-sm font-black tracking-wide transition shadow-xl shadow-amber-500/30 animate-pulse';
    }
    btnAck?.classList.remove('hidden');
  } else {
    banner.className = 'rounded-3xl p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-gradient-to-r from-rose-700/95 via-red-700/95 to-rose-800/95 border border-rose-300/70 shadow-2xl shadow-rose-950/60';
    if (stateBadge) {
      stateBadge.textContent = 'SIREN ACTIVE';
      stateBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-white text-rose-800 border border-rose-200 animate-pulse';
    }
    if (hintEl) {
      hintEl.className = 'text-xs text-rose-100/90';
      hintEl.textContent = 'Guardian loud siren alarm & vibration active! Click Acknowledge & Mute Siren once you have seen the alert.';
    }
    btnUnmute?.classList.add('hidden');
    btnAck?.classList.remove('hidden');
  }
}

const sirenAlarm = new SirenAlarmController({
  onStateChange: renderGuardianAlarmBanner,
});

const safePlaces = new SafePlacesController({
  apiBase: API_BASE,
  onShowOnMap: (place) => {
    const lat = Number(place?.lat);
    const lng = Number(place?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    state.mapPinnedToPlace = true;
    $('btn-reset-map-victim')?.classList.remove('hidden');
    googleMap.updateLocation(lat, lng);
    if ($('guardian-gps-readout')) {
      $('guardian-gps-readout').textContent = `Pinned Safe Place: ${place.name || place.categoryLabel || 'Safe Place'} (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
    }
    $('google-map-iframe')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  },
});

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
    localStorage.removeItem(GPS_STORAGE_KEY);
    const raw = JSON.parse(sessionStorage.getItem(GPS_STORAGE_KEY) || 'null');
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
    sessionStorage.setItem(GPS_STORAGE_KEY, JSON.stringify(gps));
    localStorage.removeItem(GPS_STORAGE_KEY);
  } catch {}
  updateGpsReadouts(gps);
}

function updateLiveMap(lat, lng, { forceCenter = false } = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  if (!state.mapPinnedToPlace || forceCenter) {
    googleMap.updateLocation(lat, lng);
  }
  if (state.activeTab === 'live' || state.token || state.guardianMonitorActive) {
    void safePlaces.load(lat, lng);
  }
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
  const lat = Number(gps.lat);
  const lng = Number(gps.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const setupText = `GPS: ${lat.toFixed(4)}, ${lng.toFixed(4)} (±${gps.accuracy || 10}m)`;
  if ($('setup-gps-readout')) $('setup-gps-readout').textContent = setupText;
  const formatted = formatLocReadout(gps);
  if ($('guardian-gps-readout') && formatted && !state.mapPinnedToPlace) {
    $('guardian-gps-readout').textContent = `Live GPS: ${formatted}`;
  }
  if ($('live-current-loc') && formatted) {
    $('live-current-loc').textContent = formatted;
  }
  if ($('live-initial-loc') && state.initialLocation) {
    const initFormatted = formatLocReadout(state.initialLocation);
    if (initFormatted) $('live-initial-loc').textContent = initFormatted;
  }
  updateLiveMap(lat, lng);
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

let micPermissionListenerBound = false;

function clearStaleGrantedMicPermission() {
  try {
    const current = loadSavedPermissions();
    if (String(current.mic || '').startsWith('Granted')) {
      delete current.mic;
      localStorage.setItem(PERM_STORAGE_KEY, JSON.stringify(current));
    }
  } catch {}
}

async function checkMicPermissionGranted() {
  if (navigator.permissions && typeof navigator.permissions.query === 'function') {
    try {
      const permStatus = await navigator.permissions.query({ name: 'microphone' });
      if (!micPermissionListenerBound) {
        micPermissionListenerBound = true;
        permStatus.onchange = () => {
          if (permStatus.state === 'granted') {
            if (!window.ResQnetBridge) {
              setPermStatus($('perm-mic-status'), 'Granted (Saved)');
              savePermission('mic', 'Granted (Saved)');
            }
            void maybeAutoStartVoiceShield();
          } else if (permStatus.state === 'denied') {
            if (!window.ResQnetBridge) {
              setPermStatus($('perm-mic-status'), 'Denied');
              savePermission('mic', 'Denied');
            }
          } else if (permStatus.state === 'prompt') {
            if (!window.ResQnetBridge) {
              setPermStatus($('perm-mic-status'), 'Pending');
              clearStaleGrantedMicPermission();
            }
          }
        };
      }

      if (permStatus.state === 'granted') {
        if (!window.ResQnetBridge) {
          setPermStatus($('perm-mic-status'), 'Granted (Saved)');
          savePermission('mic', 'Granted (Saved)');
        }
        return true;
      }
      if (permStatus.state === 'denied') {
        if (!window.ResQnetBridge) {
          setPermStatus($('perm-mic-status'), 'Denied');
          savePermission('mic', 'Denied');
        }
        return false;
      }
      if (permStatus.state === 'prompt') {
        if (!window.ResQnetBridge) {
          setPermStatus($('perm-mic-status'), 'Pending');
          clearStaleGrantedMicPermission();
        }
        return false;
      }
    } catch (_) {
      // Fallback to localStorage only when Permissions API is unavailable or throws
    }
  }

  return String(loadSavedPermissions().mic || '').startsWith('Granted');
}

async function maybeAutoStartVoiceShield({ force = false } = {}) {
  if (window.ResQnetBridge) return false;
  if (new URLSearchParams(window.location.search).get('track') || state.guardianMonitorActive) {
    return false;
  }
  if (!loadSavedAccount()) return false;
  if (state.isArmed || isCovertLockVisible()) return false;
  if (state.userStoppedVoiceShield && !force) return false;
  if (edgeEngine.isListening) return true;

  const granted = await checkMicPermissionGranted();
  if (!granted) return false;
  if (state.isArmed || isCovertLockVisible() || edgeEngine.isListening) return false;
  if (state.userStoppedVoiceShield && !force) return false;

  if (force) state.userStoppedVoiceShield = false;
  await edgeEngine.start().catch(() => {});
  return edgeEngine.isListening;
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

// ==================== COVERT LOCK SCREEN HELPERS ====================
async function showCovertLockScreen() {
  // Victim covert invariant: NEVER fire sirens, vibrations, or SOS popups on victim lock screen
  state.guardianMonitorActive = false;
  sirenAlarm.stop();
  const overlay = $('covert-lock-overlay');
  if (overlay) {
    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
  }
  updateLockClocks();
  void acquireWakeLock();
}

async function hideCovertLockScreen() {
  const overlay = $('covert-lock-overlay');
  if (overlay) {
    overlay.classList.add('hidden');
    overlay.classList.remove('flex');
  }
  await releaseWakeLock();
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
    updateDashboardOverview();
  },
  onWakePhraseMatch: async (evt) => {
    // Immediately display realistic covert phone lock screen with zero SOS indicators
    await showCovertLockScreen();

    const wasAlreadyArmed = Boolean(state.isArmed && state.token);
    const token = await triggerSilentArm('wake_phrase', evt.threatScore, [
      `wake_phrase:${evt.method}`,
    ]);
    if (token) {
      if (!wasAlreadyArmed) {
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
      }
      await refreshLogsAndRender(token);
    }
  },
});

window.__resqnetEdgeEngine = edgeEngine;

// ==================== DASHBOARD, CONTACTS & NTFY HELPERS ====================
function sanitizeNtfyTopicInput(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\/ntfy\.sh\//i, '')
    .replace(/^\/+|\/+$/g, '');
}

function updateNtfySubscribeLink(rawTopic) {
  const topic = sanitizeNtfyTopicInput(rawTopic);
  state.ntfyTopic = topic;
  const link = $('ntfy-subscribe-link');
  const apkLinkRow = $('guardian-apk-link-row');
  const isValid = /^[A-Za-z0-9_-]{1,64}$/.test(topic);
  if (link) {
    if (isValid) {
      const url = `https://ntfy.sh/${encodeURIComponent(topic)}`;
      link.href = url;
      link.textContent = `Subscribe: ${url}`;
      link.classList.remove('hidden');
    } else {
      link.href = 'https://ntfy.sh/';
      link.classList.add('hidden');
    }
  }
  if (apkLinkRow) {
    apkLinkRow.classList.toggle('hidden', !isValid);
  }
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
}

function setTickState(tickEl, isSaved) {
  if (!tickEl) return;
  tickEl.classList.toggle('hidden', !isSaved);
}

function createAdditionalContactRow({ name = '', phone = '', circle = 'additional', saved = false } = {}) {
  const list = $('additional-contacts-list');
  if (!list) return null;

  const row = document.createElement('div');
  row.className = 'extra-contact-row glass-sub rounded-2xl p-3 space-y-2 border border-rose-300/25';

  row.innerHTML = `
    <div class="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
      <div class="sm:col-span-4">
        <input type="text" placeholder="Name (e.g. Sister)"
          class="extra-contact-name w-full min-h-[40px] px-3 py-2 rounded-xl bg-[#3b0e24]/85 border border-rose-300/30 text-xs text-white placeholder-rose-200/60 focus:outline-none focus:border-rose-300" />
      </div>
      <div class="sm:col-span-4">
        <input type="tel" placeholder="+919876543212"
          class="extra-contact-phone w-full min-h-[40px] px-3 py-2 rounded-xl bg-[#3b0e24]/85 border border-rose-300/30 text-xs text-white placeholder-rose-200/60 focus:outline-none focus:border-rose-300" />
      </div>
      <div class="sm:col-span-4 flex items-center justify-between gap-2">
        <select class="extra-contact-circle flex-1 min-h-[40px] px-2.5 py-2 rounded-xl bg-[#3b0e24]/85 border border-rose-300/30 text-xs text-white focus:outline-none focus:border-rose-300">
          <option value="additional">Additional Phone</option>
          <option value="circle1">Circle 1</option>
          <option value="circle2">Circle 2</option>
        </select>
        <span class="contact-saved-tick hidden inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-emerald-500/25 text-emerald-200 border border-emerald-400/40 shrink-0">
          <svg class="w-3 h-3" fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" /></svg>
          <span>Saved</span>
        </span>
        <button type="button" class="btn-remove-contact min-h-[36px] px-2.5 py-1 rounded-xl bg-white/10 hover:bg-rose-500/35 border border-rose-200/25 text-rose-100 text-xs font-semibold transition shrink-0" aria-label="Remove contact">
          ✕
        </button>
      </div>
    </div>`;

  const nameInput = row.querySelector('.extra-contact-name');
  const phoneInput = row.querySelector('.extra-contact-phone');
  const circleSelect = row.querySelector('.extra-contact-circle');
  const tickEl = row.querySelector('.contact-saved-tick');
  const removeBtn = row.querySelector('.btn-remove-contact');

  if (nameInput) nameInput.value = name || '';
  if (phoneInput) phoneInput.value = phone || '';
  if (circleSelect) {
    circleSelect.value = ['circle1', 'circle2', 'additional'].includes(circle) ? circle : 'additional';
  }
  setTickState(tickEl, Boolean(saved && phone));

  const markUnsaved = () => {
    setTickState(tickEl, false);
    updateDashboardOverview();
  };
  nameInput?.addEventListener('input', markUnsaved);
  phoneInput?.addEventListener('input', markUnsaved);
  circleSelect?.addEventListener('change', markUnsaved);
  removeBtn?.addEventListener('click', () => {
    hideConfigSaveFeedback();
    row.remove();
    updateDashboardOverview();
  });

  list.appendChild(row);
  updateDashboardOverview();
  return row;
}

function buildContactsPayload() {
  const c1 = normalizePhoneInput($('input-circle1')?.value.trim() || '');
  const c2 = normalizePhoneInput($('input-circle2')?.value.trim() || '');
  const payload = {
    circle1: c1 ? [{ name: 'Circle 1', phone: c1, sms: true }] : [],
    circle2: c2 ? [{ name: 'Circle 2', phone: c2, sms: true }] : [],
    additional: [],
  };

  document.querySelectorAll('#additional-contacts-list .extra-contact-row').forEach((row) => {
    const name = row.querySelector('.extra-contact-name')?.value.trim() || '';
    const phone = normalizePhoneInput(row.querySelector('.extra-contact-phone')?.value.trim() || '');
    const circle = row.querySelector('.extra-contact-circle')?.value || 'additional';
    if (!phone) return;
    const entry = {
      name: name || (circle === 'circle1' ? 'Circle 1' : circle === 'circle2' ? 'Circle 2' : 'Additional Contact'),
      phone,
      sms: true,
    };
    if (circle === 'circle1') payload.circle1.push(entry);
    else if (circle === 'circle2') payload.circle2.push(entry);
    else payload.additional.push(entry);
  });

  return payload;
}

function markPersistedContactTicks(contactsPayload) {
  const c1 = normalizePhoneInput($('input-circle1')?.value.trim() || '');
  const c2 = normalizePhoneInput($('input-circle2')?.value.trim() || '');
  setTickState($('tick-circle1'), Boolean(c1));
  setTickState($('tick-circle2'), Boolean(c2));

  document.querySelectorAll('#additional-contacts-list .extra-contact-row').forEach((row) => {
    const phoneInput = row.querySelector('.extra-contact-phone');
    const norm = normalizePhoneInput(phoneInput?.value.trim() || '');
    if (phoneInput && norm) phoneInput.value = norm;
    setTickState(row.querySelector('.contact-saved-tick'), Boolean(norm));
  });

  const total =
    (contactsPayload?.circle1?.length || 0) +
    (contactsPayload?.circle2?.length || 0) +
    (contactsPayload?.additional?.length || 0);
  state.savedContactsCount = total;
  updateDashboardOverview();
}

function updateDashboardOverview() {
  const contactsCountEl = $('dash-contacts-count');
  const voiceStatusEl = $('dash-voice-status');
  const wakePhraseEl = $('dash-wake-phrase');
  const alertStatusEl = $('dash-alert-status');
  const readinessEl = $('dash-readiness-badge');

  const hasContactInputs = Boolean($('input-circle1') || $('input-circle2'));
  const savedTicksCount = document.querySelectorAll('#view-setup .contact-saved-tick:not(.hidden)').length;
  const payload = buildContactsPayload();
  const enteredCount =
    payload.circle1.length + payload.circle2.length + payload.additional.length;
  if (hasContactInputs) {
    state.savedContactsCount = savedTicksCount;
  }
  const displaySaved = hasContactInputs ? savedTicksCount : state.savedContactsCount;

  if (contactsCountEl) {
    if (displaySaved > 0) {
      contactsCountEl.innerHTML = `
        <span class="text-emerald-200">${displaySaved} Saved</span>
        <span class="inline-flex items-center justify-center w-4 h-4 rounded-full bg-emerald-500/30 text-emerald-200 border border-emerald-400/50 text-[10px]">✓</span>
        ${enteredCount > displaySaved ? `<span class="text-[11px] font-normal text-amber-200">(${enteredCount} entered)</span>` : ''}`;
    } else {
      contactsCountEl.textContent = enteredCount > 0 ? `${enteredCount} Unsaved` : '0 Saved';
    }
  }

  const phrase = $('input-wake-phrase')?.value.trim() || edgeEngine.wakePhrase || 'Check the blue notebook';
  if (wakePhraseEl) {
    wakePhraseEl.textContent = `Phrase: "${phrase}"`;
  }
  if (voiceStatusEl) {
    if (state.isArmed) {
      voiceStatusEl.textContent = 'SOS Armed (Silent)';
      voiceStatusEl.className = 'text-sm font-extrabold text-rose-200';
    } else if (edgeEngine.isListening) {
      voiceStatusEl.textContent = 'Live Mic Active';
      voiceStatusEl.className = 'text-sm font-extrabold text-emerald-300';
    } else {
      voiceStatusEl.textContent = 'Standby';
      voiceStatusEl.className = 'text-sm font-extrabold text-white';
    }
  }

  const ntfyTopic = sanitizeNtfyTopicInput($('input-ntfy-topic')?.value || state.ntfyTopic);
  const notifPerm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
  if (alertStatusEl) {
    if (ntfyTopic && notifPerm === 'granted') {
      alertStatusEl.textContent = 'ntfy.sh + Browser Ready';
      alertStatusEl.className = 'text-sm font-extrabold text-emerald-300';
    } else if (ntfyTopic) {
      alertStatusEl.textContent = `ntfy.sh: ${ntfyTopic}`;
      alertStatusEl.className = 'text-sm font-extrabold text-emerald-200 truncate';
    } else if (notifPerm === 'granted') {
      alertStatusEl.textContent = 'Browser Push Ready';
      alertStatusEl.className = 'text-sm font-extrabold text-emerald-200';
    } else {
      alertStatusEl.textContent = 'Siren Ready (ntfy Optional)';
      alertStatusEl.className = 'text-sm font-extrabold text-white';
    }
  }

  if (readinessEl) {
    if (displaySaved > 0 && edgeEngine.isListening) {
      readinessEl.textContent = 'Fully Protected ✓';
      readinessEl.className = 'self-start sm:self-auto px-3 py-1 rounded-full text-[11px] font-mono font-semibold bg-emerald-500/25 text-emerald-200 border border-emerald-400/40';
    } else if (displaySaved > 0) {
      readinessEl.textContent = `${displaySaved} Guardian(s) Saved ✓`;
      readinessEl.className = 'self-start sm:self-auto px-3 py-1 rounded-full text-[11px] font-mono font-semibold bg-emerald-500/20 text-emerald-200 border border-emerald-400/35';
    } else {
      readinessEl.textContent = 'Ready to Configure';
      readinessEl.className = 'self-start sm:self-auto px-3 py-1 rounded-full text-[11px] font-mono font-semibold bg-white/15 text-rose-100 border border-rose-200/30';
    }
  }
}

function updateFallbackLinks() {
  // Dispatch happens automatically via server SMS, Guardian Loud Siren Alarm, ntfy.sh, and Android APK.
}

function formatDispatchStatusNote(dispatches) {
  if (!Array.isArray(dispatches) || !dispatches.length) return '';
  if (dispatches.some((d) => d.status === 'SENT_SMS_TWILIO' || d.status === 'SENT_NTFY')) {
    return 'Live SMS / ntfy.sh alert dispatched';
  }
  if (dispatches.some((d) => d.status === 'NOT_CONFIGURED_SMS')) {
    return 'SMS simulated (set TWILIO_* env vars on Vercel or use ResQnet.apk for SIM SMS)';
  }
  return '';
}

// ==================== COVERT ARM & STREAMING ====================
async function triggerSilentArm(source, threatScore, signals) {
  if (state.isArmed && state.token) return state.token;

  // Victim device isolation: ensure no guardian siren/vibration runs on victim device
  state.guardianMonitorActive = false;
  sirenAlarm.stop();

  try {
    const gps = await getCurrentPositionOrFallback(1500);
    const wakePhrase = $('input-wake-phrase')?.value.trim() || edgeEngine.wakePhrase;
    const contacts = buildContactsPayload();
    const ntfyTopic = sanitizeNtfyTopicInput(($('input-ntfy-topic')?.value || state.ntfyTopic || '').trim());

    // Trigger Android APK native SIM SMS bridge if running inside WebView
    try {
      const nativePayload = JSON.stringify({ source, wakePhrase, ntfyTopic, contacts, location: gps, threatScore });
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

    // 1. Silent arming call passing contacts + ntfyTopic + wakePhrase + exact location (stateless Vercel safe)
    const res = await apiJson('/api/arm', {
      method: 'POST',
      body: JSON.stringify({
        source,
        wakePhrase,
        ntfyTopic,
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

    // 3. Connect SSE telemetry silently (monitorAsGuardian: false so victim phone never sounds siren)
    await connectGuardianSse(state.token, { monitorAsGuardian: false }).catch(() => {});
    startLogsPolling(state.token);

    // 4. Stop mic listener immediately once armed so mic does not stay active
    if (edgeEngine.isListening) {
      edgeEngine.stop();
    }

    // 5. Start periodic encrypted stream + heartbeat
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

function handleSessionDisarmed({ stopTestSiren = false } = {}) {
  state.isArmed = false;
  stopVictimBackgroundLoops();
  stopLogsPolling();
  if (state.trackPollTimer) {
    clearInterval(state.trackPollTimer);
    state.trackPollTimer = null;
  }
  if (stopTestSiren || !sirenAlarm.isTestMode) {
    sirenAlarm.stop();
  }
  updateDashboardOverview();
}

async function connectGuardianSse(token, { monitorAsGuardian = true } = {}) {
  if (!token) return;
  if (monitorAsGuardian && !isCovertLockVisible()) {
    state.guardianMonitorActive = true;
  }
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
    handleSessionDisarmed();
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
    if (res.status === 404) {
      handleSessionDisarmed();
      updateTierUI('CLOSED');
      if ($('sent-emergency-message')) {
        $('sent-emergency-message').textContent = 'Tracking session not found or expired.';
      }
      if ($('guardian-sse-status')) {
        $('guardian-sse-status').textContent = 'Session Ended / Not Found';
        $('guardian-sse-status').className = 'text-xs font-mono text-rose-200';
      }
      return;
    }
    if (!res.ok) return;
    const data = await res.json();
    if (!data?.ok) return;

    const effectiveTier = data.tier || data.status || 'ACTIVE';
    updateTierUI(effectiveTier);
    if (data.initialLocation) {
      state.initialLocation = data.initialLocation;
      const initText = formatLocReadout(data.initialLocation);
      if (initText && $('live-initial-loc')) $('live-initial-loc').textContent = initText;
    }
    const curr = data.currentLocation || data.initialLocation;
    if (curr && Number.isFinite(Number(curr.lat)) && Number.isFinite(Number(curr.lng))) {
      state.latestPosition = { lat: Number(curr.lat), lng: Number(curr.lng), accuracy: curr.accuracy };
      const currText = formatLocReadout(curr);
      if (currText && $('live-current-loc')) $('live-current-loc').textContent = currText;
      if (currText && $('guardian-gps-readout') && !state.mapPinnedToPlace) {
        $('guardian-gps-readout').textContent = `Live GPS: ${currText}`;
      }
      updateLiveMap(Number(curr.lat), Number(curr.lng));
    }
    if ($('sent-emergency-message') && effectiveTier) {
      $('sent-emergency-message').textContent = `Live Tracking (${effectiveTier}) — Token ${trackToken.slice(0, 8)}...`;
    }
    if (data.tier === 'DISARMED' || data.status === 'CLOSED') {
      handleSessionDisarmed();
    }
  } catch {}
}

function startPublicTracking(trackToken) {
  if (!trackToken) return;
  state.token = trackToken;
  state.guardianMonitorActive = !isCovertLockVisible();
  if (typeof window.ResQnetBridge?.enableGuardianMonitor === 'function') {
    const paramTopic = sanitizeNtfyTopicInput(new URLSearchParams(window.location.search).get('guardian_topic') || '');
    const knownTopic = /^[A-Za-z0-9_-]{1,64}$/.test(paramTopic)
      ? paramTopic
      : /^[A-Za-z0-9_-]{1,64}$/.test(state.ntfyTopic || '')
        ? state.ntfyTopic
        : '';
    try {
      window.ResQnetBridge.enableGuardianMonitor(knownTopic, trackToken);
      state.guardianMonitorArmed = true;
    } catch (_) {}
  }
  if (typeof window.ResQnetBridge?.stopGuardianSiren === 'function') {
    $('btn-stop-phone-siren')?.classList.remove('hidden');
  }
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
    if (data.tier === 'DISARMED' || data.status === 'CLOSED') {
      handleSessionDisarmed();
    }
  } catch (_) {}
}

function updateTierUI(tier) {
  state.tier = tier;
  setTierBadge($('guardian-tier-badge'), tier);

  const upperTier = String(tier || '').toUpperCase();
  if (upperTier === 'DISARMED' || upperTier === 'CLOSED' || upperTier === 'IDLE') {
    if (!sirenAlarm.isTestMode) {
      sirenAlarm.stop();
    }
    return;
  }

  if (state.guardianMonitorActive && !isCovertLockVisible()) {
    void sirenAlarm.activateForTier(upperTier);
    if (
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted' &&
      sirenAlarm.lastNotifiedTier !== upperTier
    ) {
      sirenAlarm.lastNotifiedTier = upperTier;
      const bodyText =
        $('sent-emergency-message')?.textContent ||
        `help me now — ResQnet SOS [${upperTier}] active.`;
      void showPersistentGuardianNotification({
        title: `RESQNET SOS ALERT [${upperTier}]`,
        body: bodyText,
        tag: `resqnet-sos-${state.token || 'live'}`,
        url: window.location.href,
      });
    }
  }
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
          const msg = escapeHtml(d.payload?.message || d.payload?.body || d.summary || d.tier || '');
          const rawLocUrl = d.payload?.liveLocationUrl;
          const locUrl = rawLocUrl ? sanitizeHttpUrl(rawLocUrl) : '';
          const isLiveTwilio =
            d.status === 'SENT_SMS_TWILIO' ||
            d.deliveryMode === 'live_twilio_sms';
          const isLiveNtfy = d.channel === 'ntfy' && d.status === 'SENT_NTFY';
          const isNotConfigured = d.status === 'NOT_CONFIGURED_SMS';
          const modeLabel = isLiveTwilio
            ? `Live Twilio (${escapeHtml(d.status || 'SENT')})`
            : isLiveNtfy
              ? 'Live ntfy.sh Alert'
              : d.channel === 'ntfy'
                ? `ntfy.sh (${escapeHtml(d.status || 'PENDING')})`
                : isNotConfigured
                  ? 'SMS simulated (set TWILIO_* env vars or use ResQnet.apk for SIM SMS)'
                  : escapeHtml(d.status || 'Ghost Dispatch');
          const modeClass =
            isLiveTwilio || isLiveNtfy
              ? 'bg-emerald-500/25 text-emerald-200 border-emerald-400/40'
              : 'bg-amber-500/25 text-amber-200 border-amber-400/40';

          return `
        <div class="p-3 rounded-2xl glass-sub space-y-1.5">
          <div class="flex flex-wrap items-center justify-between gap-1.5">
            <div class="flex items-center gap-1.5">
              <span class="px-2 py-0.5 rounded-full bg-rose-500/25 text-rose-100 border border-rose-300/35 font-mono text-[10px] font-semibold">${escapeHtml(d.channel)}</span>
              <span class="px-2 py-0.5 rounded-full border font-mono text-[10px] ${modeClass}">${modeLabel}</span>
            </div>
            <span class="text-[10px] font-mono text-rose-200/80">${escapeHtml(formatTime(d.timestamp))}</span>
          </div>
          <div class="text-[11px] text-rose-200 font-semibold">${escapeHtml(d.recipient)}</div>
          <div class="text-xs text-white leading-relaxed">${msg}</div>
          ${
            locUrl && locUrl !== '#'
              ? `<a href="${escapeHtml(locUrl)}" target="_blank" rel="noopener noreferrer" class="inline-block text-[11px] font-mono text-emerald-200 hover:text-white underline break-all">${escapeHtml(rawLocUrl)}</a>`
              : ''
          }
        </div>`;
        })
        .join('')
    : '<p class="text-rose-200 font-mono">Waiting for server dispatch events...</p>';

  if ($('guardian-dispatch-feed')) $('guardian-dispatch-feed').innerHTML = html;
}

function syncLiveActionBarMode() {
  const isAuthenticated = Boolean(loadSavedAccount());
  const trackParam = new URLSearchParams(window.location.search).get('track');
  const isPublicTrackOnly = Boolean(trackParam && !isAuthenticated);

  $('live-owner-controls')?.classList.toggle('hidden', isPublicTrackOnly);
  document.querySelectorAll('.owner-only-control').forEach((el) => {
    el.classList.toggle('hidden', isPublicTrackOnly);
  });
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
  } else if (tab === 'live') {
    syncLiveActionBarMode();
    if (state.token && $('guardian-token-input') && !$('guardian-token-input').value) {
      $('guardian-token-input').value = state.token;
    }
    const pos = state.latestPosition || state.lastRealGps || { lat: state.demoLat, lng: state.demoLng };
    if (pos && Number.isFinite(Number(pos.lat)) && Number.isFinite(Number(pos.lng))) {
      void safePlaces.load(Number(pos.lat), Number(pos.lng));
    }
  } else if (tab === 'setup') {
    updateDashboardOverview();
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

function syncAndroidAuthCookies() {
  try {
    if (window.ResQnetBridge && typeof window.ResQnetBridge.syncAuthCookies === 'function') {
      window.ResQnetBridge.syncAuthCookies();
    }
  } catch (_) {}
}

function syncAndroidBridge(wakePhrase, contactsOrCircle1, legacyCircle2, ntfyTopic) {
  try {
    if (
      window.ResQnetBridge &&
      (typeof window.ResQnetBridge.saveConfigWithNtfy === 'function' ||
        typeof window.ResQnetBridge.saveConfig === 'function')
    ) {
      let c1Joined = '';
      let c2Joined = '';
      if (contactsOrCircle1 && typeof contactsOrCircle1 === 'object' && !Array.isArray(contactsOrCircle1)) {
        const c1List = (contactsOrCircle1.circle1 || [])
          .map((c) => normalizePhoneInput(typeof c === 'string' ? c : c?.phone))
          .filter(Boolean);
        const c2List = [
          ...(contactsOrCircle1.circle2 || []),
          ...(contactsOrCircle1.additional || []),
        ]
          .map((c) => normalizePhoneInput(typeof c === 'string' ? c : c?.phone))
          .filter(Boolean);
        c1Joined = c1List.join(',');
        c2Joined = c2List.join(',');
      } else {
        c1Joined = normalizePhoneInput(contactsOrCircle1);
        c2Joined = normalizePhoneInput(legacyCircle2);
      }
      const cleanNtfy = sanitizeNtfyTopicInput(
        ntfyTopic ?? $('input-ntfy-topic')?.value ?? state.ntfyTopic ?? ''
      );
      if (typeof window.ResQnetBridge.saveConfigWithNtfy === 'function') {
        window.ResQnetBridge.saveConfigWithNtfy(wakePhrase || '', c1Joined, c2Joined, cleanNtfy);
      } else {
        window.ResQnetBridge.saveConfig(wakePhrase || '', c1Joined, c2Joined);
      }
      syncAndroidAuthCookies();
      setPermStatus($('perm-mic-status'), 'Granted (Android Service)');
      savePermission('mic', 'Granted (Android Service)');
    }
  } catch (_) {}
}

function hideConfigSaveFeedback() {
  $('config-save-feedback')?.classList.add('hidden');
  $('config-save-status')?.classList.add('hidden');
}

function hydrateConfigForm(config, { markSaved = false } = {}) {
  if (!config) return;
  if (config.wakePhrase) {
    if ($('input-wake-phrase')) $('input-wake-phrase').value = config.wakePhrase;
    edgeEngine.setWakePhrase(config.wakePhrase);
  }
  if (typeof config.ntfyTopic === 'string') {
    const topic = sanitizeNtfyTopicInput(config.ntfyTopic);
    if ($('input-ntfy-topic')) $('input-ntfy-topic').value = topic;
    updateNtfySubscribeLink(topic);
  }

  const contacts = config.contacts || {};
  const defaults = new Set(['+91-9876543210', '+91-9876543211', '+91-9123456780']);
  const normalizeList = (arr) =>
    (Array.isArray(arr) ? arr : [])
      .map((item) => {
        if (typeof item === 'string') return { name: '', phone: item };
        if (item && typeof item === 'object') return { name: item.name || '', phone: item.phone || '' };
        return null;
      })
      .filter((c) => c && c.phone && !defaults.has(c.phone));

  const c1 = normalizeList(contacts.circle1);
  const c2 = normalizeList(contacts.circle2);
  const extra = normalizeList(contacts.additional);

  if ($('input-circle1')) {
    $('input-circle1').value = c1[0]?.phone || '';
    setTickState($('tick-circle1'), Boolean(markSaved && c1[0]?.phone));
  }
  if ($('input-circle2')) {
    $('input-circle2').value = c2[0]?.phone || '';
    setTickState($('tick-circle2'), Boolean(markSaved && c2[0]?.phone));
  }

  const list = $('additional-contacts-list');
  if (list) {
    list.innerHTML = '';
    c1.slice(1).forEach((c) => createAdditionalContactRow({ ...c, circle: 'circle1', saved: markSaved }));
    c2.slice(1).forEach((c) => createAdditionalContactRow({ ...c, circle: 'circle2', saved: markSaved }));
    extra.forEach((c) => createAdditionalContactRow({ ...c, circle: 'additional', saved: markSaved }));
  }

  state.savedContactsCount = markSaved ? c1.length + c2.length + extra.length : 0;
  updateDashboardOverview();
}

function saveConfigToLocalStorage({ wakePhrase, ntfyTopic, contacts } = {}) {
  try {
    const cleanContacts = contacts || buildContactsPayload();
    const circle1Phone = cleanContacts.circle1?.[0]?.phone || '';
    const circle2Phone = cleanContacts.circle2?.[0]?.phone || '';
    const additionalContacts = [
      ...(cleanContacts.circle1 || []).slice(1).map((c) => ({ ...c, circle: 'circle1' })),
      ...(cleanContacts.circle2 || []).slice(1).map((c) => ({ ...c, circle: 'circle2' })),
      ...(cleanContacts.additional || []).map((c) => ({ ...c, circle: 'additional' })),
    ];
    const cleanPhrase = (
      wakePhrase ||
      $('input-wake-phrase')?.value ||
      edgeEngine.wakePhrase ||
      'Check the blue notebook'
    ).trim();
    const cleanTopic = sanitizeNtfyTopicInput(
      ntfyTopic ?? $('input-ntfy-topic')?.value ?? state.ntfyTopic ?? ''
    );

    localStorage.setItem(
      CONFIG_STORAGE_KEY,
      JSON.stringify({
        wakePhrase: cleanPhrase,
        ntfyTopic: cleanTopic,
        circle1Phone,
        circle2Phone,
        additionalContacts,
        contacts: cleanContacts,
      })
    );
  } catch {}
}

function readConfigFromLocalStorage() {
  try {
    const raw = JSON.parse(localStorage.getItem(CONFIG_STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;

    let contacts = raw.contacts;
    if (!contacts) {
      const c1 = [];
      const c2 = [];
      const additional = [];
      const p1 = raw.circle1Phone || raw.circle1 || '';
      const p2 = raw.circle2Phone || raw.circle2 || '';
      if (p1) c1.push({ name: 'Circle 1', phone: p1 });
      if (p2) c2.push({ name: 'Circle 2', phone: p2 });
      if (Array.isArray(raw.additionalContacts)) {
        raw.additionalContacts.forEach((c) => {
          if (!c || !c.phone) return;
          if (c.circle === 'circle1') c1.push({ name: c.name || '', phone: c.phone });
          else if (c.circle === 'circle2') c2.push({ name: c.name || '', phone: c.phone });
          else additional.push({ name: c.name || '', phone: c.phone });
        });
      }
      contacts = { circle1: c1, circle2: c2, additional };
    }

    return {
      wakePhrase: raw.wakePhrase || 'Check the blue notebook',
      ntfyTopic: sanitizeNtfyTopicInput(raw.ntfyTopic || ''),
      contacts,
    };
  } catch {
    return null;
  }
}

async function loadConfig() {
  const localSaved = readConfigFromLocalStorage();

  // Always fetch GET /api/config when authenticated so multi-contact state stays synced across reloads/devices
  try {
    const { config } = await apiJson('/api/config');
    const c = config?.contacts || {};
    const backendCount =
      (Array.isArray(c.circle1) ? c.circle1.length : 0) +
      (Array.isArray(c.circle2) ? c.circle2.length : 0) +
      (Array.isArray(c.additional) ? c.additional.length : 0);

    if (backendCount > 0 || config?.ntfyTopic) {
      hydrateConfigForm(config, { markSaved: true });
      const payload = buildContactsPayload();
      syncAndroidBridge(config.wakePhrase, payload, undefined, config.ntfyTopic);
      saveConfigToLocalStorage({
        wakePhrase: config.wakePhrase || 'Check the blue notebook',
        ntfyTopic: config.ntfyTopic || '',
        contacts: payload,
      });
      return;
    }

    if (localSaved) {
      const localCount =
        (localSaved.contacts?.circle1?.length || 0) +
        (localSaved.contacts?.circle2?.length || 0) +
        (localSaved.contacts?.additional?.length || 0);

      if (localCount > 0 || localSaved.ntfyTopic) {
        hydrateConfigForm(localSaved, { markSaved: true });
        syncAndroidBridge(localSaved.wakePhrase, localSaved.contacts, undefined, localSaved.ntfyTopic);
        const res = await apiJson('/api/config', {
          method: 'POST',
          body: JSON.stringify({
            wakePhrase: localSaved.wakePhrase,
            ntfyTopic: localSaved.ntfyTopic,
            contacts: localSaved.contacts,
          }),
        }).catch(() => null);
        if (res?.ok && res.config) {
          hydrateConfigForm(res.config, { markSaved: true });
          syncAndroidBridge(res.config.wakePhrase, res.config.contacts, undefined, res.config.ntfyTopic);
          saveConfigToLocalStorage({
            wakePhrase: res.config.wakePhrase,
            ntfyTopic: res.config.ntfyTopic,
            contacts: res.config.contacts,
          });
        }
      } else {
        hydrateConfigForm(config || localSaved, { markSaved: false });
      }
      return;
    }

    hydrateConfigForm(config, { markSaved: false });
  } catch (_) {
    if (localSaved) {
      const localCount =
        (localSaved.contacts?.circle1?.length || 0) +
        (localSaved.contacts?.circle2?.length || 0) +
        (localSaved.contacts?.additional?.length || 0);
      hydrateConfigForm(localSaved, { markSaved: localCount > 0 || Boolean(localSaved.ntfyTopic) });
      syncAndroidBridge(localSaved.wakePhrase, localSaved.contacts, undefined, localSaved.ntfyTopic);
    }
  }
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
        state.userStoppedVoiceShield = false;
        if (!window.ResQnetBridge && !edgeEngine.isListening) void edgeEngine.start();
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

  // Dashboard quick actions & multi-contact / ntfy listeners
  $('dash-btn-open-lock')?.addEventListener('click', () => {
    void showCovertLockScreen();
  });
  $('dash-btn-open-live')?.addEventListener('click', () => {
    switchTab('live');
  });

  $('btn-add-contact')?.addEventListener('click', () => {
    hideConfigSaveFeedback();
    createAdditionalContactRow({ name: '', phone: '', circle: 'additional', saved: false });
  });

  $('config-form')?.addEventListener('input', hideConfigSaveFeedback);
  $('config-form')?.addEventListener('change', hideConfigSaveFeedback);

  $('input-wake-phrase')?.addEventListener('input', (e) => {
    edgeEngine.setWakePhrase(e.target.value);
    updateDashboardOverview();
  });

  $('input-circle1')?.addEventListener('input', () => {
    setTickState($('tick-circle1'), false);
    updateDashboardOverview();
  });
  $('input-circle2')?.addEventListener('input', () => {
    setTickState($('tick-circle2'), false);
    updateDashboardOverview();
  });
  $('input-ntfy-topic')?.addEventListener('input', (e) => {
    updateNtfySubscribeLink(e.target.value);
    updateDashboardOverview();
  });

  // Step 2: Config save (localStorage + backend + saved ticks)
  $('config-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideConfigSaveFeedback();
    const errEl = $('config-error');
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }

    try {
      const wakePhrase = $('input-wake-phrase').value.trim() || 'Check the blue notebook';
      const circle1 = normalizePhoneInput($('input-circle1').value.trim());
      const circle2 = normalizePhoneInput($('input-circle2').value.trim());
      const ntfyTopic = sanitizeNtfyTopicInput($('input-ntfy-topic')?.value || '');
      $('input-circle1').value = circle1;
      $('input-circle2').value = circle2;
      if ($('input-ntfy-topic')) $('input-ntfy-topic').value = ntfyTopic;
      updateNtfySubscribeLink(ntfyTopic);

      if (ntfyTopic && !/^[A-Za-z0-9_-]{1,64}$/.test(ntfyTopic)) {
        throw new Error('ntfy.sh topic may only use letters, numbers, hyphens (-), or underscores (_).');
      }

      const contactsPayload = buildContactsPayload();
      const allContacts = [
        ...contactsPayload.circle1,
        ...contactsPayload.circle2,
        ...contactsPayload.additional,
      ];
      for (const c of allContacts) {
        if (!/^\+[1-9]\d{7,14}$/.test(c.phone)) {
          throw new Error(`Invalid phone format "${c.phone}". Use international format, e.g. +919876543210.`);
        }
      }

      edgeEngine.setWakePhrase(wakePhrase);
      saveConfigToLocalStorage({ wakePhrase, ntfyTopic, contacts: contactsPayload });

      const res = await apiJson('/api/config', {
        method: 'POST',
        body: JSON.stringify({
          wakePhrase,
          ntfyTopic,
          contacts: contactsPayload,
        }),
      });

      const savedConfig = res?.config || { wakePhrase, ntfyTopic, contacts: contactsPayload };
      syncAndroidBridge(
        savedConfig.wakePhrase || wakePhrase,
        savedConfig.contacts || contactsPayload,
        undefined,
        savedConfig.ntfyTopic ?? ntfyTopic
      );
      saveConfigToLocalStorage({
        wakePhrase: savedConfig.wakePhrase || wakePhrase,
        ntfyTopic: savedConfig.ntfyTopic ?? ntfyTopic,
        contacts: savedConfig.contacts || contactsPayload,
      });

      markPersistedContactTicks(savedConfig.contacts || contactsPayload);

      const feedback = $('config-save-feedback');
      if (feedback) {
        feedback.textContent = 'Saved your phrase';
        feedback.classList.remove('hidden');
      }
      const badge = $('config-save-status');
      if (badge) {
        badge.textContent = 'Saved your phrase';
        badge.classList.remove('hidden');
      }
      state.userStoppedVoiceShield = false;
      if (!window.ResQnetBridge && !edgeEngine.isListening) void edgeEngine.start();
    } catch (err) {
      hideConfigSaveFeedback();
      if (errEl) {
        errEl.textContent = err?.message || 'Failed to save configuration.';
        errEl.classList.remove('hidden');
      }
    }
  });

  // Step 3: Voice Shield & Covert Lock Screen + WakeLock
  $('btn-toggle-voice-shield')?.addEventListener('click', () => {
    edgeEngine.setWakePhrase($('input-wake-phrase')?.value);
    if (edgeEngine.isListening) {
      state.userStoppedVoiceShield = true;
      edgeEngine.stop();
    } else {
      state.userStoppedVoiceShield = false;
      void edgeEngine.start();
    }
  });

  $('btn-unlock-screen')?.addEventListener('click', async () => {
    await hideCovertLockScreen();
  });

  $('btn-test-voice')?.addEventListener('click', async () => {
    try {
      edgeEngine.setWakePhrase($('input-wake-phrase')?.value);
      await edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'test_button', true);
    } catch (_) {}
  });

  $('btn-demo-trigger-hidden')?.addEventListener('click', async () => {
    try {
      edgeEngine.setWakePhrase($('input-wake-phrase')?.value);
      await edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'covert_lock_trigger', true);
    } catch (_) {}
  });

  // Guardian Siren & Notification Controls
  const handleStopPhoneSiren = (btn) => {
    if (typeof window.ResQnetBridge?.stopGuardianSiren === 'function') {
      try {
        window.ResQnetBridge.stopGuardianSiren();
      } catch (_) {}
    }
    sirenAlarm.acknowledge();
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = 'Phone Siren Stopped ✓';
      setTimeout(() => {
        btn.textContent = orig;
      }, 2500);
    }
  };
  $('btn-unmute-siren')?.addEventListener('click', async () => {
    await sirenAlarm.resumeFromGesture();
  });
  $('btn-acknowledge-alarm')?.addEventListener('click', () => {
    sirenAlarm.acknowledge();
    if (typeof window.ResQnetBridge?.stopGuardianSiren === 'function') {
      try {
        window.ResQnetBridge.stopGuardianSiren();
      } catch (_) {}
    }
  });
  $('btn-stop-phone-siren')?.addEventListener('click', () => {
    handleStopPhoneSiren($('btn-stop-phone-siren'));
  });
  $('btn-stop-phone-siren-banner')?.addEventListener('click', () => {
    handleStopPhoneSiren($('btn-stop-phone-siren-banner'));
  });
  $('btn-copy-guardian-apk-link')?.addEventListener('click', async () => {
    const btn = $('btn-copy-guardian-apk-link');
    const topic = sanitizeNtfyTopicInput($('input-ntfy-topic')?.value || state.ntfyTopic || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) return;
    const url = `https://resqnet-safety.vercel.app/?guardian_topic=${encodeURIComponent(topic)}`;
    try {
      await copyTextToClipboard(url);
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = 'APK Link Copied ✓';
        setTimeout(() => {
          btn.textContent = orig;
        }, 2000);
      }
    } catch (_) {
      window.prompt('Copy Guardian APK Alert Link:', url);
    }
  });
  $('btn-test-siren')?.addEventListener('click', async () => {
    if (isCovertLockVisible()) return;
    state.guardianMonitorActive = true;
    await sirenAlarm.activateForTier('TIER_2_ACTIVE_ESCALATION', { isTest: true });
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      await showPersistentGuardianNotification({
        title: 'RESQNET SIREN TEST',
        body: 'Guardian persistent alert & loud siren alarm is working.',
        tag: 'resqnet-sos-test',
        url: window.location.href,
      });
    }
  });
  $('btn-enable-notifications')?.addEventListener('click', async () => {
    const btn = $('btn-enable-notifications');
    if (typeof Notification === 'undefined') {
      if (btn) btn.textContent = 'Notifications Unsupported';
      updateDashboardOverview();
      return;
    }
    try {
      const perm = await Notification.requestPermission();
      if (btn) {
        btn.textContent =
          perm === 'granted'
            ? 'Persistent Alerts Enabled ✓'
            : perm === 'denied'
              ? 'Alerts Blocked in Browser'
              : 'Enable Persistent Alerts';
      }
    } catch (_) {}
    updateDashboardOverview();
  });

  // Copy / Share Live Track Link
  $('btn-copy-track-link')?.addEventListener('click', async () => {
    const btn = $('btn-copy-track-link');
    const token = state.token || $('guardian-token-input')?.value.trim() || new URLSearchParams(window.location.search).get('track');
    const url = token
      ? `${window.location.origin}/?track=${encodeURIComponent(token)}`
      : window.location.href;
    try {
      await copyTextToClipboard(url);
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = 'Track Link Copied ✓';
        setTimeout(() => {
          btn.textContent = orig;
        }, 2000);
      }
    } catch (_) {}
  });

  // Safe Places Filter, Refresh & Reset Map Pin
  document.querySelectorAll('.safe-places-filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      safePlaces.setFilter(btn.dataset.filter || 'all');
    });
  });
  $('btn-refresh-safe-places')?.addEventListener('click', () => {
    const pos = state.latestPosition || state.lastRealGps || { lat: state.demoLat, lng: state.demoLng };
    if (pos && Number.isFinite(Number(pos.lat)) && Number.isFinite(Number(pos.lng))) {
      void safePlaces.load(Number(pos.lat), Number(pos.lng), { force: true });
    }
  });
  $('btn-reset-map-victim')?.addEventListener('click', () => {
    state.mapPinnedToPlace = false;
    $('btn-reset-map-victim')?.classList.add('hidden');
    const pos = state.latestPosition || state.lastRealGps || { lat: state.demoLat, lng: state.demoLng };
    if (pos && Number.isFinite(Number(pos.lat)) && Number.isFinite(Number(pos.lng))) {
      updateGpsReadouts(pos);
      updateLiveMap(Number(pos.lat), Number(pos.lng), { forceCenter: true });
    }
  });

  // Live Alert & Google Map Controls
  const showLiveError = (msg) => {
    const errEl = $('live-action-error');
    if (!errEl) return;
    if (!msg) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
      return;
    }
    errEl.textContent = msg;
    errEl.classList.remove('hidden');
  };

  $('btn-connect-sse')?.addEventListener('click', async () => {
    showLiveError('');
    const token = $('guardian-token-input')?.value.trim();
    if (!token) {
      showLiveError('Enter an active SOS session token first.');
      return;
    }
    try {
      await connectGuardianSse(token, { monitorAsGuardian: true });
    } catch (err) {
      showLiveError(err?.message || 'Unable to connect to live session.');
    }
  });
  $('btn-guardian-checkin')?.addEventListener('click', async () => {
    if (!state.token) return;
    showLiveError('');
    try {
      await apiJson('/api/checkin', {
        method: 'POST',
        body: JSON.stringify({ token: state.token }),
      });
      await refreshLogsAndRender(state.token);
    } catch (err) {
      showLiveError(err?.message || 'Disguised check-in failed.');
    }
  });
  $('btn-guardian-tier3')?.addEventListener('click', async () => {
    if (!state.token) return;
    showLiveError('');
    try {
      await apiJson('/api/escalate', {
        method: 'POST',
        body: JSON.stringify({ token: state.token, tier: 'TIER_3_CRITICAL' }),
      });
      await refreshLogsAndRender(state.token);
    } catch (err) {
      showLiveError(err?.message || 'Tier 3 escalation failed.');
    }
  });
  $('btn-guardian-disarm')?.addEventListener('click', async () => {
    if (!state.token) return;
    showLiveError('');
    try {
      await apiJson('/api/disarm', {
        method: 'POST',
        body: JSON.stringify({ token: state.token }),
      });
      handleSessionDisarmed({ stopTestSiren: true });
      await refreshLogsAndRender(state.token);
    } catch (err) {
      showLiveError(err?.message || 'Disarm request failed.');
    }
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
    localStorage.removeItem(GPS_STORAGE_KEY);
    sessionStorage.removeItem(GPS_STORAGE_KEY);
    state.guardianMonitorActive = false;
    state.isArmed = false;
    state.userStoppedVoiceShield = false;
    state.token = null;
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    stopVictimBackgroundLoops();
    stopLogsPolling();
    if (state.trackPollTimer) {
      clearInterval(state.trackPollTimer);
      state.trackPollTimer = null;
    }
    sirenAlarm.stop();
    if (edgeEngine.isListening) edgeEngine.stop();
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
      syncAndroidAuthCookies();
      await loadConfig();
      await maybeAutoStartVoiceShield();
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
      syncAndroidAuthCookies();
      await loadConfig();
      await maybeAutoStartVoiceShield();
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

function initGuardianBridgeParams() {
  const params = new URLSearchParams(window.location.search);
  const rawGuardianTopic = params.get('guardian_topic');
  if (!rawGuardianTopic) return;

  const topic = sanitizeNtfyTopicInput(rawGuardianTopic);
  const isValid = /^[A-Za-z0-9_-]{1,64}$/.test(topic);
  const banner = $('guardian-topic-arm-banner');
  const badge = $('guardian-topic-arm-badge');
  const topicEl = $('guardian-topic-arm-topic');
  const textEl = $('guardian-topic-arm-text');
  const apkLink = $('guardian-topic-apk-link');
  const btnStop = $('btn-stop-phone-siren-banner');
  if (!banner) return;

  banner.classList.remove('hidden');

  if (!isValid) {
    banner.className = 'mb-6 glass-card rounded-3xl p-4 sm:p-5 border border-amber-400/50 flex flex-col sm:flex-row sm:items-center justify-between gap-4';
    if (badge) {
      badge.textContent = 'INVALID GUARDIAN TOPIC';
      badge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-amber-500/25 text-amber-200 border border-amber-400/45';
    }
    if (textEl) textEl.textContent = 'The guardian_topic link parameter is invalid. Ask the sender for a valid ntfy.sh topic link.';
    return;
  }

  if (topicEl) topicEl.textContent = `Topic: ${topic}`;

  if (typeof window.ResQnetBridge?.enableGuardianMonitor === 'function') {
    try {
      window.ResQnetBridge.enableGuardianMonitor(topic, '');
      state.guardianMonitorArmed = true;
    } catch (_) {}
    banner.className = 'mb-6 glass-card rounded-3xl p-4 sm:p-5 border border-emerald-400/60 flex flex-col sm:flex-row sm:items-center justify-between gap-4';
    if (badge) {
      badge.textContent = '24x7 BACKGROUND SIREN ARMED';
      badge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-emerald-500/25 text-emerald-200 border border-emerald-400/45';
    }
    if (textEl) {
      textEl.textContent = `Guardian 24x7 Background Siren Armed for topic: ${topic}. This phone will sound a loud siren even when the screen is off.`;
    }
    if (typeof window.ResQnetBridge?.stopGuardianSiren === 'function') {
      btnStop?.classList.remove('hidden');
    }
  } else {
    banner.className = 'mb-6 glass-card rounded-3xl p-4 sm:p-5 border border-amber-400/50 flex flex-col sm:flex-row sm:items-center justify-between gap-4';
    if (badge) {
      badge.textContent = 'RESQNET.APK REQUIRED FOR SCREEN-OFF SIREN';
      badge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold bg-amber-500/25 text-amber-200 border border-amber-400/45';
    }
    if (textEl) {
      textEl.textContent = `Opened in a normal browser for topic "${topic}". Installing ResQnet.apk on this guardian phone enables 24x7 screen-off background siren alerts — then re-open this link inside ResQnet.apk.`;
    }
    apkLink?.classList.remove('hidden');
  }
}

// Boot
updateLockClocks();
setInterval(updateLockClocks, 15000);
loadSavedGps();
restoreSavedPermissions();
bindEvents();
init3DScrollAndAccount();
initPwaAndInstallModal();
initGuardianBridgeParams();

const trackToken = new URLSearchParams(window.location.search).get('track');
const initialHash = window.location.hash.replace('#', '');
const savedAccount = loadSavedAccount();
if (trackToken) {
  startPublicTracking(trackToken);
} else {
  if (!savedAccount) {
    switchTab('welcome');
  } else {
    const localBootConfig = readConfigFromLocalStorage();
    if (localBootConfig) {
      hydrateConfigForm(localBootConfig, { markSaved: true });
    }
  }
  apiJson('/api/auth/me').then(async ({ user }) => {
    const account = { name: user.name || savedAccount?.name || 'Account', phone: user.phone || savedAccount?.phone || '' };
    localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(account));
    applyAccountHeader(account);
    syncAndroidAuthCookies();
    switchTab(['setup', 'live'].includes(initialHash) ? initialHash : 'setup');
    await loadConfig();
    await maybeAutoStartVoiceShield();
  }).catch(() => {
    localStorage.removeItem(ACCOUNT_STORAGE_KEY);
    applyAccountHeader(null);
    switchTab('welcome');
  });
}
