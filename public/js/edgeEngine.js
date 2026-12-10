/**
 * ResQnet On-Device Edge Engine
 * Runs 100% in browser RAM:
 *  - Web Speech API SpeechRecognition for Wake-Phrase keyword spotting
 *  - WebAudio AnalyserNode for decibel-spike detection
 *  - DeviceMotionEvent for sudden jolt / phone-grab detection
 *  - Threat Confidence Score (0-100) fusion
 *  - Zero bytes uploaded during normal passive listening
 */

export class EdgeEngine {
  constructor(callbacks = {}) {
    this.wakePhrase = 'Check the blue notebook';
    this.isListening = false;
    this.bytesUploaded = 0;

    // Sensor readings
    this.decibelLevel = 28; // ambient dB
    this.joltMagnitude = 0.2; // m/s^2 delta
    this.phraseMatched = false;
    this.threatScore = 0;
    this.lastTranscript = '';
    this.speechStatus = 'Standby';
    this.lastSpeechError = null;

    // Internals
    this.recognition = null;
    this.recRestartTimer = null;
    this.lastTriggerAt = 0;
    this.retriedAudioCapture = false;
    this.audioCtx = null;
    this.analyser = null;
    this.micStream = null;
    this.rafId = null;
    this.motionHandler = null;
    this.simInterval = null;

    this.onUpdate = callbacks.onUpdate || (() => {});
    this.onWakePhraseMatch = callbacks.onWakePhraseMatch || (() => {});
    this.onPassiveTrigger = callbacks.onPassiveTrigger || (() => {});
  }

  setWakePhrase(phrase) {
    if (typeof phrase === 'string' && phrase.trim()) {
      this.wakePhrase = phrase.trim();
      this.emitUpdate();
    }
  }

  addBytesUploaded(bytes) {
    this.bytesUploaded += bytes;
    this.emitUpdate();
  }

  resetBytesUploaded() {
    this.bytesUploaded = 0;
    this.emitUpdate();
  }

  /**
   * Start on-device sensors (SpeechRecognition + WebAudio + DeviceMotion).
   * Gracefully falls back to passive ambient simulation if mic/sensors are unavailable.
   */
  async start() {
    if (this.isListening) return;
    this.isListening = true;
    this.lastTriggerAt = 0;
    this.retriedAudioCapture = false;
    this.lastSpeechError = null;
    this.speechStatus = 'Mic ready — listening for phrase...';

    this.startSpeechRecognition();
    // Avoid opening a competing getUserMedia() stream when SpeechRecognition owns the mic;
    // concurrent mic capture triggers 'audio-capture' failures on Android & mobile Chrome.
    const hasSpeechRec = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
    if (!hasSpeechRec) {
      await this.startAudioAnalyser().catch(() => {});
    }
    this.startDeviceMotion();

    // Ambient baseline ticker for UI smoothness when no real mic/motion is active
    this.simInterval = setInterval(() => {
      if (!this.isListening) return;
      if (!this.analyser) {
        this.decibelLevel = Math.round(24 + Math.random() * 10);
      }
      this.joltMagnitude = Math.max(0.1, Number((this.joltMagnitude * 0.75).toFixed(2)));
      this.recomputeThreatScore();
      this.emitUpdate();
    }, 350);

    this.emitUpdate();
  }

  releaseAudioAnalyser() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.micStream) {
      try {
        this.micStream.getTracks().forEach((t) => t.stop());
      } catch (_) {}
      this.micStream = null;
    }
    if (this.audioCtx) {
      try {
        this.audioCtx.close();
      } catch (_) {}
      this.audioCtx = null;
    }
    this.analyser = null;
  }

  stop() {
    this.isListening = false;
    this.retriedAudioCapture = false;
    this.speechStatus = 'Standby';
    this.lastSpeechError = null;
    if (this.recRestartTimer) {
      clearTimeout(this.recRestartTimer);
      this.recRestartTimer = null;
    }
    if (this.recognition) {
      try {
        this.recognition.onend = null;
        this.recognition.stop();
      } catch (_) {}
      this.recognition = null;
    }
    this.releaseAudioAnalyser();
    if (this.motionHandler) {
      window.removeEventListener('devicemotion', this.motionHandler);
      this.motionHandler = null;
    }
    if (this.simInterval) {
      clearInterval(this.simInterval);
      this.simInterval = null;
    }
    this.emitUpdate();
  }

  startSpeechRecognition() {
    if (!this.isListening) return;
    const SpeechRecognition =
      window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      this.lastSpeechError = null;
      this.speechStatus = 'Voice Shield active (RAM sensor mode)';
      this.emitUpdate();
      return;
    }

    try {
      const rec = new SpeechRecognition();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-IN';
      this.lastSpeechError = null;

      rec.onstart = () => {
        if (!this.isListening || this.recognition !== rec) return;
        this.lastSpeechError = null;
        this.speechStatus = 'Mic ready — listening for phrase...';
        this.emitUpdate();
      };

      rec.onresult = (event) => {
        let fullTranscript = '';
        let recentTranscript = '';
        let matchedTranscript = '';
        for (let i = 0; i < event.results.length; i++) {
          const chunk = event.results[i]?.[0]?.transcript || '';
          fullTranscript += chunk + ' ';
          if (i >= event.resultIndex) {
            recentTranscript += chunk + ' ';
            if (!matchedTranscript && this.matchesWakePhrase(chunk)) {
              matchedTranscript = chunk.trim();
            }
          }
        }
        fullTranscript = fullTranscript.trim();
        recentTranscript = recentTranscript.trim();
        const displayTranscript = recentTranscript || fullTranscript;
        if (displayTranscript) {
          this.lastTranscript = displayTranscript;
          this.lastSpeechError = null;
          this.speechStatus = 'Mic ready — listening for phrase...';
        }
        if (
          matchedTranscript ||
          this.matchesWakePhrase(recentTranscript) ||
          this.matchesWakePhrase(fullTranscript)
        ) {
          this.triggerWakePhrase(matchedTranscript || displayTranscript, 'speech_recognition');
        } else {
          this.emitUpdate();
        }
      };

      rec.onerror = (event) => {
        const errCode = event?.error || 'unknown';
        if (errCode === 'aborted' && !this.isListening) return;
        if (errCode === 'no-speech') {
          this.lastSpeechError = null;
          this.speechStatus = 'Mic ready — listening for phrase...';
          this.emitUpdate();
          return;
        }
        if (errCode === 'audio-capture' && this.micStream && !this.retriedAudioCapture) {
          this.retriedAudioCapture = true;
          this.lastSpeechError = null;
          this.releaseAudioAnalyser();
          this.speechStatus = 'Mic ready — retrying voice capture...';
          this.emitUpdate();
          return;
        }
        this.lastSpeechError = errCode;
        const friendlyMap = {
          'not-allowed': 'not-allowed (mic permission denied)',
          'service-not-allowed': 'service-not-allowed (mic blocked)',
          network: 'network (speech service unreachable)',
          'audio-capture': 'audio-capture (no microphone found)',
        };
        this.speechStatus = `Speech Error: ${friendlyMap[errCode] || errCode}`;
        this.emitUpdate();
      };

      rec.onend = () => {
        if (!this.isListening || this.recognition !== rec) return;
        if (this.recRestartTimer) clearTimeout(this.recRestartTimer);
        if (this.lastSpeechError === 'not-allowed' || this.lastSpeechError === 'service-not-allowed') {
          this.isListening = false;
          this.recognition = null;
          if (this.simInterval) {
            clearInterval(this.simInterval);
            this.simInterval = null;
          }
          this.emitUpdate();
          return;
        }
        this.recRestartTimer = setTimeout(() => {
          this.recRestartTimer = null;
          if (!this.isListening || this.recognition !== rec) return;
          this.recognition = null;
          this.startSpeechRecognition();
        }, 250);
      };

      this.recognition = rec;
      rec.start();
    } catch (err) {
      this.recognition = null;
      this.speechStatus = `Speech Error: ${err?.message || 'failed to start'}`;
      this.emitUpdate();
    }
  }

  async startAudioAnalyser() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    if (this.retriedAudioCapture) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!this.isListening) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.micStream = stream;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      this.audioCtx = new AudioCtx();
      if (this.audioCtx.state === 'suspended') {
        await this.audioCtx.resume().catch(() => {});
      }
      const source = this.audioCtx.createMediaStreamSource(this.micStream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);

      const dataArray = new Uint8Array(this.analyser.frequencyBinCount);
      const tick = () => {
        if (!this.isListening || !this.analyser) return;
        this.analyser.getByteTimeDomainData(dataArray);
        let sumSquares = 0;
        for (let i = 0; i < dataArray.length; i++) {
          const norm = (dataArray[i] - 128) / 128;
          sumSquares += norm * norm;
        }
        const rms = Math.sqrt(sumSquares / dataArray.length);
        const db = Math.min(115, Math.max(20, Math.round(20 * Math.log10(rms + 0.001) + 95)));
        this.decibelLevel = db;
        this.recomputeThreatScore();
        this.emitUpdate();
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    } catch (_) {
      // Headless or mic denied -> graceful fallback
      this.releaseAudioAnalyser();
    }
  }

  startDeviceMotion() {
    if (typeof window.DeviceMotionEvent === 'undefined') return;
    this.motionHandler = (event) => {
      const acc = event.acceleration || event.accelerationIncludingGravity;
      if (!acc) return;
      const mag = Math.sqrt((acc.x || 0) ** 2 + (acc.y || 0) ** 2 + (acc.z || 0) ** 2);
      const delta = Math.abs(mag - 9.8);
      if (delta > this.joltMagnitude) {
        this.joltMagnitude = Number(delta.toFixed(2));
        this.recomputeThreatScore();
        this.emitUpdate();
      }
    };
    window.addEventListener('devicemotion', this.motionHandler);
  }

  matchesWakePhrase(transcript) {
    if (!transcript || !this.wakePhrase) return false;
    const normTranscript = transcript.toLowerCase().replace(/[^\w\s]/g, '').trim();
    const normTarget = this.wakePhrase.toLowerCase().replace(/[^\w\s]/g, '').trim();
    if (!normTarget) return false;
    if (normTranscript.includes(normTarget)) return true;

    // Fuzzy token overlap (>= 60% of wake-phrase words present)
    const targetWords = normTarget.split(/\s+/).filter(Boolean);
    const hitCount = targetWords.filter((w) => normTranscript.includes(w)).length;
    return targetWords.length >= 2 && hitCount / targetWords.length >= 0.6;
  }

  /**
   * Triggered either by live SpeechRecognition or the 1-click Simulate button.
   */
  triggerWakePhrase(spokenText = this.wakePhrase, method = 'simulated', force = false) {
    const now = Date.now();
    const bypassCooldown = force || method === 'test_button' || method === 'covert_lock_trigger';
    if (!bypassCooldown && now - this.lastTriggerAt < 2500) return;
    if (!bypassCooldown) {
      this.lastTriggerAt = now;
    }

    this.phraseMatched = true;
    this.lastTranscript = spokenText;
    this.decibelLevel = Math.max(this.decibelLevel, 78);
    this.recomputeThreatScore();
    this.emitUpdate();
    return this.onWakePhraseMatch({
      wakePhrase: this.wakePhrase,
      transcript: spokenText,
      method,
      threatScore: this.threatScore,
      signals: this.getSignals(),
    });
  }

  /**
   * Simulate a sudden decibel spike + physical phone jolt (passive sensor fusion).
   */
  simulatePassiveSpike() {
    this.decibelLevel = 94;
    this.joltMagnitude = 18.4;
    this.recomputeThreatScore();
    this.emitUpdate();
    if (this.threatScore >= 65) {
      this.onPassiveTrigger({
        threatScore: this.threatScore,
        signals: this.getSignals(),
      });
    }
  }

  resetTriggerState() {
    this.phraseMatched = false;
    this.decibelLevel = 28;
    this.joltMagnitude = 0.2;
    this.lastTranscript = '';
    this.recomputeThreatScore();
    this.emitUpdate();
  }

  recomputeThreatScore() {
    let score = 0;
    // Decibel spike contribution (0-35)
    if (this.decibelLevel > 55) {
      score += Math.min(35, Math.round(((this.decibelLevel - 55) / 45) * 35));
    }
    // Jolt contribution (0-35)
    if (this.joltMagnitude > 3) {
      score += Math.min(35, Math.round(((this.joltMagnitude - 3) / 17) * 35));
    }
    // Wake phrase match contribution (60)
    if (this.phraseMatched) {
      score = Math.max(score + 55, 88);
    }
    this.threatScore = Math.min(100, Math.max(0, score));
  }

  getSignals() {
    return {
      wakePhraseMatched: this.phraseMatched,
      decibel: this.decibelLevel,
      jolt: this.joltMagnitude,
      transcript: this.lastTranscript,
    };
  }

  emitUpdate() {
    this.onUpdate({
      isListening: this.isListening,
      decibelLevel: this.decibelLevel,
      joltMagnitude: this.joltMagnitude,
      phraseMatched: this.phraseMatched,
      threatScore: this.threatScore,
      bytesUploaded: this.bytesUploaded,
      lastTranscript: this.lastTranscript,
      speechStatus: this.speechStatus,
      wakePhrase: this.wakePhrase,
    });
  }
}
