/**
 * ResQnet Guardian Loud Siren Alarm & Persistent Notification Controller
 * Activates ONLY in Guardian monitoring mode (never on victim covert lock screen).
 */

const TIER_RANK = {
  IDLE: 0,
  DISARMED: 0,
  CLOSED: 0,
  TIER_1_SILENT_WATCH: 1,
  ACTIVE: 1,
  TIER_2_ACTIVE_ESCALATION: 2,
  TIER_3_CRITICAL: 3,
};

export function getTierRank(tier) {
  return TIER_RANK[String(tier || '').toUpperCase()] ?? 1;
}

export class SirenAlarmController {
  constructor({ onStateChange } = {}) {
    this.isActive = false;
    this.isMuted = false;
    this.needsGesture = false;
    this.isTestMode = false;
    this.currentTier = null;
    this.acknowledgedTier = null;
    this.startedAt = null;
    this.lastNotifiedTier = null;

    this.audioCtx = null;
    this.oscillator = null;
    this.gainNode = null;
    this.sweepTimer = null;
    this.vibrateTimer = null;
    this.gestureBound = false;
    this.onStateChange = onStateChange || (() => {});

    this._onGesture = this._onGesture.bind(this);
  }

  getStatus() {
    return {
      isActive: this.isActive,
      isMuted: this.isMuted,
      needsGesture: this.needsGesture,
      isTestMode: this.isTestMode,
      currentTier: this.currentTier,
      acknowledgedTier: this.acknowledgedTier,
      startedAt: this.startedAt,
    };
  }

  _emit() {
    try {
      this.onStateChange(this.getStatus());
    } catch (_) {}
  }

  _bindGestureUnlock() {
    if (this.gestureBound || typeof window === 'undefined') return;
    this.gestureBound = true;
    window.addEventListener('pointerdown', this._onGesture, { passive: true });
    window.addEventListener('keydown', this._onGesture, { passive: true });
  }

  _unbindGestureUnlock() {
    if (!this.gestureBound || typeof window === 'undefined') return;
    this.gestureBound = false;
    window.removeEventListener('pointerdown', this._onGesture);
    window.removeEventListener('keydown', this._onGesture);
  }

  async _onGesture() {
    if (!this.isActive || this.isMuted) {
      this._unbindGestureUnlock();
      return;
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      try {
        await this.audioCtx.resume();
      } catch (_) {}
    }
    if (!this.audioCtx || this.audioCtx.state === 'running') {
      this.needsGesture = false;
      this._unbindGestureUnlock();
      if (!this.oscillator) {
        await this._startAudio();
      }
      this._emit();
    }
  }

  async _startAudio() {
    if (typeof window === 'undefined') return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    try {
      if (!this.audioCtx || this.audioCtx.state === 'closed') {
        this.audioCtx = new AudioCtx();
      }
      if (this.audioCtx.state === 'suspended') {
        try {
          await this.audioCtx.resume();
        } catch (_) {}
      }

      if (this.audioCtx.state === 'suspended') {
        this.needsGesture = true;
        this._bindGestureUnlock();
        this._emit();
        return;
      }

      this.needsGesture = false;
      this._unbindGestureUnlock();

      this._stopAudioNodes();

      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(680, this.audioCtx.currentTime);
      gain.gain.setValueAtTime(0.75, this.audioCtx.currentTime);

      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      osc.start();

      this.oscillator = osc;
      this.gainNode = gain;

      let high = false;
      this.sweepTimer = setInterval(() => {
        if (!this.oscillator || !this.audioCtx || this.isMuted) return;
        high = !high;
        const targetFreq = high ? 980 : 680;
        try {
          this.oscillator.frequency.linearRampToValueAtTime(
            targetFreq,
            this.audioCtx.currentTime + 0.42
          );
        } catch (_) {}
      }, 450);
    } catch (_) {
      this.needsGesture = true;
      this._bindGestureUnlock();
    }
  }

  _stopAudioNodes() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.oscillator) {
      try {
        this.oscillator.stop();
      } catch (_) {}
      try {
        this.oscillator.disconnect();
      } catch (_) {}
      this.oscillator = null;
    }
    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch (_) {}
      this.gainNode = null;
    }
  }

  _startVibration() {
    this._stopVibration(false);
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    const pulse = () => {
      if (!this.isActive || this.isMuted) return;
      try {
        navigator.vibrate([500, 200, 500, 200, 800]);
      } catch (_) {}
    };
    pulse();
    this.vibrateTimer = setInterval(pulse, 2400);
  }

  _stopVibration(clearHardware = true) {
    if (this.vibrateTimer) {
      clearInterval(this.vibrateTimer);
      this.vibrateTimer = null;
    }
    if (clearHardware && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(0);
      } catch (_) {}
    }
  }

  /**
   * Activate or escalate siren for a given SOS tier.
   */
  async activateForTier(tier, { isTest = false } = {}) {
    const normalizedTier = String(tier || 'TIER_1_SILENT_WATCH').toUpperCase();
    if (normalizedTier === 'DISARMED' || normalizedTier === 'CLOSED' || normalizedTier === 'IDLE') {
      this.stop();
      return;
    }

    const incomingRank = getTierRank(normalizedTier);
    const ackRank = this.acknowledgedTier ? getTierRank(this.acknowledgedTier) : 0;

    // If user already acknowledged this or higher tier (and not an explicit test), keep muted
    if (!isTest && this.acknowledgedTier && incomingRank <= ackRank) {
      this.currentTier = normalizedTier;
      this.isActive = true;
      this.isMuted = true;
      this._emit();
      return;
    }

    const alreadySoundingSameTier =
      this.isActive && !this.isMuted && this.currentTier === normalizedTier && !isTest;

    this.currentTier = normalizedTier;
    this.acknowledgedTier = null;
    this.isActive = true;
    this.isMuted = false;
    this.isTestMode = Boolean(isTest);
    if (!this.startedAt) this.startedAt = Date.now();

    if (!alreadySoundingSameTier) {
      await this._startAudio();
      this._startVibration();
    }
    this._emit();
  }

  /**
   * User clicked "Tap to Unmute Loud Siren" or gesture unlocked audio.
   */
  async resumeFromGesture() {
    if (!this.isActive) return;
    this.isMuted = false;
    await this._startAudio();
    if (!this.vibrateTimer) {
      this._startVibration();
    }
    this._emit();
  }

  /**
   * Acknowledge & Mute Siren for the current tier (re-triggers if SOS escalates higher).
   */
  acknowledge() {
    if (!this.isActive) return;
    if (this.isTestMode) {
      this.stop();
      return;
    }
    this.acknowledgedTier = this.currentTier || 'TIER_1_SILENT_WATCH';
    this.isMuted = true;
    this.needsGesture = false;
    this._unbindGestureUnlock();
    this._stopAudioNodes();
    this._stopVibration(true);
    this._emit();
  }

  /**
   * Completely stop siren, vibration, and state (e.g., DISARMED / CLOSED / covert lock / logout).
   */
  stop() {
    this.isActive = false;
    this.isMuted = false;
    this.needsGesture = false;
    this.isTestMode = false;
    this.currentTier = null;
    this.acknowledgedTier = null;
    this.startedAt = null;
    this.lastNotifiedTier = null;
    this._unbindGestureUnlock();
    this._stopAudioNodes();
    this._stopVibration(true);
    this._emit();
  }
}

/**
 * Trigger a persistent `requireInteraction: true` browser notification safely.
 */
export async function showPersistentGuardianNotification({
  title,
  body,
  tag = 'resqnet-sos',
  url = '/',
} = {}) {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return false;
  if (Notification.permission !== 'granted') return false;

  const options = {
    body: body || 'Emergency SOS active — open Live Alert to view location.',
    tag,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    requireInteraction: true,
    renotify: true,
    data: { url },
  };

  try {
    if ('serviceWorker' in navigator) {
      let reg = null;
      if (typeof navigator.serviceWorker.getRegistration === 'function') {
        reg = await navigator.serviceWorker.getRegistration().catch(() => null);
      }
      if (!reg && navigator.serviceWorker.ready) {
        reg = await Promise.race([
          navigator.serviceWorker.ready.catch(() => null),
          new Promise((resolve) => setTimeout(() => resolve(null), 400)),
        ]);
      }
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title || 'RESQNET SOS ALERT', options);
        return true;
      }
    }
  } catch (_) {}

  try {
    const n = new Notification(title || 'RESQNET SOS ALERT', options);
    n.onclick = () => {
      try {
        window.focus();
      } catch (_) {}
    };
    return true;
  } catch (_) {
    return false;
  }
}
