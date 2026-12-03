import {
  deriveKeyFromToken,
  encryptLocation,
  decryptLocation,
} from './crypto.js';
import { EdgeEngine } from './edgeEngine.js';
import { GuardianMap } from './map.js';

// ==================== STATE ====================
const state = {
  activeTab: 'victim',
  token: null,
  cryptoKey: null,
  tier: 'IDLE',
  eventSource: null,
  streamTimer: null,
  heartbeatTimer: null,
  isArmed: false,
  isPhoneSmashed: false,
  demoLat: 28.6139,
  demoLng: 77.2090,
};

const guardianMap = new GuardianMap('guardian-map');
const demoMap = new GuardianMap('demo-map');

// ==================== DOM HELPERS ====================
const $ = (id) => document.getElementById(id);

function setTierBadge(el, tier) {
  if (!el) return;
  el.textContent = tier || 'IDLE';
  const base = 'px-3 py-1 rounded-full text-xs font-mono font-semibold border ';
  if (tier === 'TIER_3_CRITICAL') {
    el.className = base + 'bg-red-500/20 text-red-400 border-red-500/40 animate-pulse';
  } else if (tier === 'TIER_2_ACTIVE_ESCALATION') {
    el.className = base + 'bg-amber-500/20 text-amber-300 border-amber-500/40';
  } else if (tier === 'TIER_1_SILENT_WATCH') {
    el.className = base + 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40';
  } else if (tier === 'DISARMED') {
    el.className = base + 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
  } else {
    el.className = base + 'bg-slate-800 text-slate-300 border-slate-700';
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

function getCurrentPositionOrFallback() {
  return new Promise((resolve) => {
    // Slight drift for realistic live breadcrumb demo
    state.demoLat += (Math.random() - 0.35) * 0.0007;
    state.demoLng += (Math.random() - 0.35) * 0.0007;

    if (!navigator.geolocation) {
      resolve({
        lat: Number(state.demoLat.toFixed(6)),
        lng: Number(state.demoLng.toFixed(6)),
        accuracy: 14,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: Math.round(pos.coords.accuracy || 10),
          timestamp: new Date().toISOString(),
        });
      },
      () => {
        resolve({
          lat: Number(state.demoLat.toFixed(6)),
          lng: Number(state.demoLng.toFixed(6)),
          accuracy: 14,
          timestamp: new Date().toISOString(),
        });
      },
      { timeout: 1500, maximumAge: 5000 }
    );
  });
}

// ==================== EDGE ENGINE ====================
const edgeEngine = new EdgeEngine({
  onUpdate: (stats) => {
    const bytesText = `${stats.bytesUploaded} bytes uploaded`;
    if ($('header-bytes-label')) $('header-bytes-label').textContent = bytesText;
    if ($('victim-bytes-badge')) $('victim-bytes-badge').textContent = bytesText;
    if ($('demo-victim-telemetry')) {
      $('demo-victim-telemetry').textContent = state.isArmed
        ? `RAM: ${stats.bytesUploaded}B E2EE Armed`
        : `RAM: ${bytesText}`;
    }

    // Update Victim Mode meters
    if ($('victim-db-val')) $('victim-db-val').textContent = `${stats.decibelLevel} dB`;
    if ($('victim-db-bar')) {
      const pct = Math.min(100, Math.max(5, Math.round((stats.decibelLevel / 110) * 100)));
      $('victim-db-bar').style.width = `${pct}%`;
    }

    if ($('victim-jolt-val')) $('victim-jolt-val').textContent = `${stats.joltMagnitude.toFixed(2)} m/s²`;
    if ($('victim-jolt-bar')) {
      const pct = Math.min(100, Math.max(2, Math.round((stats.joltMagnitude / 20) * 100)));
      $('victim-jolt-bar').style.width = `${pct}%`;
    }

    if ($('victim-threat-score')) {
      $('victim-threat-score').textContent = `${stats.threatScore} / 100`;
      $('victim-threat-score').className =
        'text-lg font-mono font-bold ' +
        (stats.threatScore >= 70
          ? 'text-rose-400'
          : stats.threatScore >= 40
            ? 'text-amber-400'
            : 'text-emerald-400');
    }
    if ($('victim-threat-bar')) {
      $('victim-threat-bar').style.width = `${stats.threatScore}%`;
      $('victim-threat-bar').className =
        'h-full transition-all duration-300 ' +
        (stats.threatScore >= 70
          ? 'bg-rose-500'
          : stats.threatScore >= 40
            ? 'bg-amber-500'
            : 'bg-emerald-500');
    }

    if ($('victim-transcript') && stats.lastTranscript) {
      $('victim-transcript').textContent = stats.lastTranscript;
    }

    if ($('listen-btn-label')) {
      $('listen-btn-label').textContent = stats.isListening
        ? 'Stop Edge Listener'
        : 'Start Edge Listener';
    }
  },
  onWakePhraseMatch: async (evt) => {
    await triggerSilentArm('wake_phrase', evt.threatScore, [
      `wake_phrase:${evt.method}`,
      `db:${evt.signals.decibel}`,
    ]);
  },
  onPassiveTrigger: async (evt) => {
    await triggerSilentArm('passive_fusion', evt.threatScore, [
      `db:${evt.signals.decibel}`,
      `jolt:${evt.signals.jolt}`,
    ]);
  },
});

// ==================== COVERT ARM & STREAMING ====================
async function triggerSilentArm(source, threatScore, signals) {
  if (state.isArmed && state.token) return state.token;
  state.isPhoneSmashed = false;

  try {
    // 1. Silent arming call (returns { ok: true, silent: true, token })
    const res = await apiJson('/api/arm', {
      method: 'POST',
      body: JSON.stringify({ source, threatScore, signals }),
    });

    state.token = res.token;
    state.isArmed = true;
    state.cryptoKey = await deriveKeyFromToken(state.token);

    if ($('victim-arm-status')) {
      $('victim-arm-status').textContent = `Silent E2EE Armed (${state.token.slice(0, 8)}...)`;
      $('victim-arm-status').className = 'font-mono text-rose-400 shrink-0';
    }
    if ($('guardian-token-input')) {
      $('guardian-token-input').value = state.token;
    }

    // 2. Immediately send first AES-GCM encrypted GPS frame
    await sendEncryptedGpsFrame(threatScore, signals);

    // 3. Connect Guardian SSE so #guardian and #demo update live
    connectGuardianSse(state.token);

    // 4. Start periodic encrypted stream + heartbeat
    startVictimBackgroundLoops();

    return state.token;
  } catch (err) {
    console.error('Silent arm failed:', err);
    return null;
  }
}

async function sendEncryptedGpsFrame(threatScore = edgeEngine.threatScore || 85, signals = []) {
  if (!state.token || !state.cryptoKey || state.isPhoneSmashed) return;
  const gps = await getCurrentPositionOrFallback();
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
    if (!state.isArmed || state.isPhoneSmashed) return;
    sendEncryptedGpsFrame(Math.max(edgeEngine.threatScore, 82), ['gps_e2ee_tick']).catch(() => {});
  }, 5000);

  state.heartbeatTimer = setInterval(() => {
    if (!state.isArmed || state.isPhoneSmashed || !state.token) return;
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

// ==================== GUARDIAN SSE & RENDERING ====================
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
    $('guardian-sse-status').textContent = `SSE: Connected (${token.slice(0, 8)}...)`;
    $('guardian-sse-status').className = 'text-xs font-mono text-emerald-400';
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
  es.addEventListener('ble_witness', async (e) => {
    const data = JSON.parse(e.data);
    updateTierUI(data.tier);
    if (data.witness?.witnessGps) {
      const { lat, lng } = data.witness.witnessGps;
      guardianMap.addWitnessMarker(lat, lng);
      demoMap.addWitnessMarker(lat, lng);
    }
    await refreshLogsAndRender(token);
  });
  es.addEventListener('escalation', () => refreshLogsAndRender(token));
  es.addEventListener('checkin', () => refreshLogsAndRender(token));
  es.addEventListener('downgrade', () => refreshLogsAndRender(token));
  es.addEventListener('disarm', () => {
    stopVictimBackgroundLoops();
    state.isArmed = false;
    refreshLogsAndRender(token);
  });

  es.onerror = () => {
    if ($('guardian-sse-status')) {
      $('guardian-sse-status').textContent = 'SSE: Reconnecting...';
      $('guardian-sse-status').className = 'text-xs font-mono text-amber-400';
    }
  };

  await refreshLogsAndRender(token);
}

async function handleEncryptedStreamFrame(stream) {
  if (!stream?.iv || !stream?.ciphertext || !state.cryptoKey) return;
  try {
    const gps = await decryptLocation(state.cryptoKey, stream.iv, stream.ciphertext);
    const label = `Decrypted GPS: ${gps.lat.toFixed(5)}, ${gps.lng.toFixed(5)} (±${gps.accuracy || 12}m)`;
    if ($('guardian-gps-readout')) $('guardian-gps-readout').textContent = label;
    if ($('demo-gps-readout')) $('demo-gps-readout').textContent = label;

    guardianMap.updateVictimLocation(gps.lat, gps.lng);
    demoMap.updateVictimLocation(gps.lat, gps.lng);

    if (stream.threatScore != null) {
      updateThreatScoreUI(stream.threatScore);
    }
  } catch (err) {
    console.warn('AES-GCM decrypt failed:', err);
  }
}

async function renderFullSession(session) {
  updateTierUI(session.tier);
  updateThreatScoreUI(session.lastThreatScore || 0);
  renderTimeline(session.timeline || []);
  renderDispatchFeed(session.dispatches || []);

  if (Array.isArray(session.streams)) {
    for (const s of session.streams) {
      await handleEncryptedStreamFrame(s);
    }
  }
  if (Array.isArray(session.bleWitnesses)) {
    for (const w of session.bleWitnesses) {
      if (w.witnessGps) {
        guardianMap.addWitnessMarker(w.witnessGps.lat, w.witnessGps.lng);
        demoMap.addWitnessMarker(w.witnessGps.lat, w.witnessGps.lng);
      }
    }
  }
}

async function refreshLogsAndRender(token) {
  try {
    const data = await apiJson(`/api/logs/${encodeURIComponent(token)}`);
    updateTierUI(data.tier);
    renderTimeline(data.timeline || []);
    renderDispatchFeed(data.dispatches || []);
  } catch (_) {}
}

function updateTierUI(tier) {
  state.tier = tier;
  setTierBadge($('guardian-tier-badge'), tier);
  setTierBadge($('demo-tier-badge'), tier);
}

function updateThreatScoreUI(score) {
  if ($('guardian-threat-score')) $('guardian-threat-score').textContent = `${score} / 100`;
  if ($('guardian-threat-bar')) $('guardian-threat-bar').style.width = `${score}%`;
  if ($('demo-threat-score')) $('demo-threat-score').textContent = `Threat: ${score}/100`;
}

function renderTimeline(items) {
  const html = items.length
    ? items
        .slice()
        .reverse()
        .map(
          (item) => `
        <li class="flex items-start gap-2 border-l-2 border-indigo-500/60 pl-2.5 py-0.5">
          <span class="text-slate-500 shrink-0">${formatTime(item.timestamp)}</span>
          <div>
            <span class="text-indigo-300 font-semibold">${item.event}</span>
            <span class="text-slate-400 block text-[11px]">${item.detail || ''}</span>
          </div>
        </li>`
        )
        .join('')
    : '<li class="text-slate-500">No signals recorded yet.</li>';

  if ($('guardian-timeline')) $('guardian-timeline').innerHTML = html;
  if ($('demo-timeline')) $('demo-timeline').innerHTML = html;
}

function renderDispatchFeed(dispatches) {
  const html = dispatches.length
    ? dispatches
        .slice()
        .reverse()
        .map(
          (d) => {
            const msg = d.payload?.message || d.summary || d.tier || '';
            const locUrl = d.payload?.liveLocationUrl;
            return `
        <div class="p-2.5 rounded-xl bg-slate-950/90 border border-slate-800/90 space-y-1">
          <div class="flex items-center justify-between">
            <span class="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 font-mono text-[10px] font-semibold">${d.channel}</span>
            <span class="text-[10px] font-mono text-slate-500">${formatTime(d.timestamp)}</span>
          </div>
          <div class="text-[11px] text-slate-300 font-medium">${d.recipient}</div>
          <div class="text-[11px] text-slate-200 leading-relaxed">${msg}</div>
          ${locUrl ? `<div class="text-[10px] font-mono text-cyan-400 truncate">${locUrl}</div>` : ''}
        </div>`;
          }
        )
        .join('')
    : '<p class="text-slate-500 font-mono">Waiting for server dispatch events...</p>';

  if ($('guardian-dispatch-feed')) $('guardian-dispatch-feed').innerHTML = html;
  if ($('demo-dispatch-feed')) $('demo-dispatch-feed').innerHTML = html;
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
      'tab-btn flex-1 sm:flex-none min-h-[44px] sm:min-h-0 px-3 sm:px-3.5 py-2 sm:py-1.5 rounded-xl text-xs sm:text-sm font-semibold transition-all whitespace-nowrap ' +
      (active
        ? 'bg-gradient-to-r from-cyan-500 to-indigo-600 text-white shadow-lg shadow-cyan-500/20'
        : 'text-slate-400 hover:text-white hover:bg-white/[0.04]');
  });

  if (tab === 'guardian') {
    guardianMap.init();
    guardianMap.invalidate();
  } else if (tab === 'demo') {
    demoMap.init();
    demoMap.invalidate();
  }
}

// ==================== INIT & EVENT LISTENERS ====================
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
      if (config.contacts.securityWebhook) $('input-webhook').value = config.contacts.securityWebhook;
    }
  } catch (_) {}
}

function bindEvents() {
  // Tab buttons
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  window.addEventListener('hashchange', () => {
    const hash = window.location.hash.replace('#', '');
    if (['victim', 'guardian', 'demo'].includes(hash)) {
      switchTab(hash);
    }
  });

  // Config save
  $('config-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const wakePhrase = $('input-wake-phrase').value.trim();
    const circle1 = $('input-circle1').value.trim();
    const circle2 = $('input-circle2').value.trim();
    const securityWebhook = $('input-webhook').value.trim();

    edgeEngine.setWakePhrase(wakePhrase);
    await apiJson('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        wakePhrase,
        contacts: {
          circle1: circle1 ? [{ name: 'Circle 1', phone: circle1, whatsapp: circle1 }] : [],
          circle2: circle2 ? [{ name: 'Circle 2', phone: circle2, whatsapp: circle2 }] : [],
          securityWebhook,
        },
      }),
    });

    const badge = $('config-save-status');
    badge.classList.remove('hidden');
    setTimeout(() => badge.classList.add('hidden'), 2000);
  });

  // Step 1: Permission Onboarding (Microphone & Location)
  const setPermStatus = (el, stateLabel) => {
    if (!el) return;
    el.textContent = stateLabel;
    const base = 'px-2.5 py-0.5 rounded-full text-[11px] font-mono border ';
    if (stateLabel === 'Granted') {
      el.className = base + 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30';
    } else if (stateLabel === 'Simulated') {
      el.className = base + 'bg-amber-500/15 text-amber-300 border-amber-400/30';
    } else {
      el.className = base + 'bg-rose-500/15 text-rose-300 border-rose-400/30';
    }
  };

  $('btn-perm-mic')?.addEventListener('click', async () => {
    const badge = $('perm-mic-status');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setPermStatus(badge, 'Simulated');
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        setPermStatus(badge, 'Simulated');
      }
    }, 1500);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        setPermStatus(badge, 'Granted');
      }
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
        setPermStatus(badge, denied ? 'Denied' : 'Simulated');
      }
    }
  });

  $('btn-perm-loc')?.addEventListener('click', () => {
    const badge = $('perm-loc-status');
    if (!navigator.geolocation) {
      setPermStatus(badge, 'Simulated');
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        setPermStatus(badge, 'Simulated');
      }
    }, 1500);
    try {
      navigator.geolocation.getCurrentPosition(
        () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            setPermStatus(badge, 'Granted');
          }
        },
        (err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            setPermStatus(badge, err?.code === 1 ? 'Denied' : 'Simulated');
          }
        },
        { timeout: 1200, maximumAge: 10000 }
      );
    } catch (_) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        setPermStatus(badge, 'Simulated');
      }
    }
  });

  // Edge Listener toggle
  $('btn-toggle-listen').addEventListener('click', () => {
    if (edgeEngine.isListening) {
      edgeEngine.stop();
    } else {
      edgeEngine.start();
    }
  });

  // Simulate Voice Phrase & Jolt
  $('btn-sim-voice').addEventListener('click', () => {
    edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'simulated_button');
  });
  $('btn-sim-spike').addEventListener('click', () => {
    edgeEngine.simulatePassiveSpike();
  });

  // Covert Lock Screen Overlay
  $('btn-lock-screen').addEventListener('click', () => {
    const overlay = $('covert-lock-overlay');
    overlay.classList.remove('hidden');
    overlay.classList.add('flex');
    if (!edgeEngine.isListening) edgeEngine.start();
  });
  $('btn-unlock-screen').addEventListener('click', () => {
    const overlay = $('covert-lock-overlay');
    overlay.classList.add('hidden');
    overlay.classList.remove('flex');
  });
  // Hidden demo trigger spot on lock screen for stage demos
  $('btn-demo-trigger-hidden').addEventListener('click', () => {
    edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'covert_lock_trigger');
  });

  // Guardian Dashboard Controls
  $('btn-connect-sse').addEventListener('click', () => {
    const token = $('guardian-token-input').value.trim();
    if (token) connectGuardianSse(token);
  });
  $('btn-guardian-checkin').addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/checkin', {
      method: 'POST',
      body: JSON.stringify({ token: state.token }),
    });
  });
  $('btn-guardian-tier3').addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/escalate', {
      method: 'POST',
      body: JSON.stringify({ token: state.token, tier: 'TIER_3_CRITICAL' }),
    });
  });
  $('btn-guardian-disarm').addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/disarm', {
      method: 'POST',
      body: JSON.stringify({ token: state.token }),
    });
  });

  // Split-Screen Demo Controls
  $('demo-btn-wake').addEventListener('click', () => {
    edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'hackathon_demo');
  });
  $('demo-btn-smash').addEventListener('click', async () => {
    if (!state.token) {
      await edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'hackathon_demo');
    }
    state.isPhoneSmashed = true;
    stopVictimBackgroundLoops();
    await apiJson('/api/simulate-heartbeat-loss', {
      method: 'POST',
      body: JSON.stringify({ token: state.token, missedCount: 2 }),
    });
  });
  $('demo-btn-ble').addEventListener('click', async () => {
    if (!state.token) {
      await edgeEngine.triggerWakePhrase(edgeEngine.wakePhrase, 'hackathon_demo');
    }
    await apiJson('/api/ble-witness', {
      method: 'POST',
      body: JSON.stringify({
        token: state.token,
        witnessId: 'ble-witness-node-07',
        witnessGps: {
          lat: Number((state.demoLat + 0.0018).toFixed(6)),
          lng: Number((state.demoLng + 0.0021).toFixed(6)),
          accuracy: 11,
        },
        threatScore: 95,
      }),
    });
  });
  $('demo-btn-checkin').addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/checkin', {
      method: 'POST',
      body: JSON.stringify({ token: state.token }),
    });
  });
  $('demo-btn-tier3').addEventListener('click', async () => {
    if (!state.token) return;
    await apiJson('/api/escalate', {
      method: 'POST',
      body: JSON.stringify({ token: state.token, tier: 'TIER_3_CRITICAL' }),
    });
  });
  $('demo-btn-reset').addEventListener('click', () => {
    stopVictimBackgroundLoops();
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    state.token = null;
    state.cryptoKey = null;
    state.isArmed = false;
    state.isPhoneSmashed = false;
    edgeEngine.resetTriggerState();
    edgeEngine.resetBytesUploaded();
    guardianMap.reset();
    demoMap.reset();
    updateTierUI('IDLE');
    updateThreatScoreUI(0);
    renderTimeline([]);
    renderDispatchFeed([]);
    if ($('guardian-gps-readout')) $('guardian-gps-readout').textContent = 'Waiting for AES-GCM encrypted stream...';
    if ($('demo-gps-readout')) $('demo-gps-readout').textContent = 'Waiting for E2EE stream...';
    if ($('victim-arm-status')) {
      $('victim-arm-status').textContent = 'Status: Standby';
      $('victim-arm-status').className = 'font-mono text-slate-400 shrink-0';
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
        '<strong class="text-cyan-300">Browser prompt unavailable here:</strong> Use your browser menu (&vellip; &rarr; <em>Install App</em> / <em>Add to Home Screen</em>) or download the Android APK/Service bundle below.';
    }
  });
}

// Boot
updateLockClocks();
setInterval(updateLockClocks, 15000);
bindEvents();
initPwaAndInstallModal();
loadConfig();

const initialHash = window.location.hash.replace('#', '');
switchTab(['victim', 'guardian', 'demo'].includes(initialHash) ? initialHash : 'victim');
