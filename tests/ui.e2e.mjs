process.env.NODE_ENV = 'test';
process.env.ALLOW_INSECURE_TEST_AUTH = 'true';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';

const CHROMIUM_BIN = process.env.CHROMIUM_BIN || '/usr/bin/chromium';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message}`));
          } else {
            entry.resolve(msg.result);
          }
        }
        return;
      }
      if (msg.method) {
        const key = msg.sessionId ? `${msg.sessionId}:${msg.method}` : msg.method;
        const handlers = this.listeners.get(key) || [];
        for (const h of handlers) h(msg.params);
      }
    });
  }

  on(method, handler, sessionId = null) {
    const key = sessionId ? `${sessionId}:${method}` : method;
    if (!this.listeners.has(key)) this.listeners.set(key, []);
    this.listeners.get(key).push(handler);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function launchChromium() {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'resqnet-cdp-'));
  const proc = spawn(
    CHROMIUM_BIN,
    [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let stderrBuf = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Chromium failed to expose DevTools WS URL. stderr: ${stderrBuf}`));
    }, 15000);

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });

    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited prematurely with code ${code}. stderr: ${stderrBuf}`));
    });
  });

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  const cdp = new CdpConnection(ws);
  return {
    cdp,
    async close() {
      cdp.close();
      proc.kill('SIGKILL');
      await new Promise((r) => proc.once('exit', r)).catch(() => {});
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

class PageSession {
  constructor(cdp, browserContextId, targetId, sessionId) {
    this.cdp = cdp;
    this.browserContextId = browserContextId;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.pageErrors = [];
    this.consoleErrors = [];
  }

  static async create(cdp, { width, height, isMobile, micPermissionState = 'prompt', initialLocalStorage = {} }) {
    const { browserContextId } = await cdp.send('Target.createBrowserContext');
    const { targetId } = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      browserContextId
    });
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true
    });

    const page = new PageSession(cdp, browserContextId, targetId, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: isMobile ? 2 : 1,
      mobile: Boolean(isMobile)
    }, sessionId);

    cdp.on('Runtime.exceptionThrown', (params) => {
      const desc =
        params?.exceptionDetails?.exception?.description ||
        params?.exceptionDetails?.text ||
        'Unknown page exception';
      page.pageErrors.push(desc);
    }, sessionId);

    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params?.type === 'error') {
        const text = (params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        page.consoleErrors.push(text);
      }
    }, sessionId);

    // Block external CDN/fonts/map iframe network chatter so offline sandboxes have zero console noise
    await cdp.send('Fetch.enable', {
      patterns: [
        { urlPattern: 'https://cdn.tailwindcss.com*' },
        { urlPattern: 'https://fonts.googleapis.com*' },
        { urlPattern: 'https://fonts.gstatic.com*' },
        { urlPattern: 'https://maps.google.com*' }
      ]
    }, sessionId);
    cdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
      try {
        const url = request?.url || '';
        if (url.includes('cdn.tailwindcss.com')) {
          await cdp.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }],
            body: Buffer.from('window.tailwind = window.tailwind || {};').toString('base64')
          }, sessionId);
        } else if (url.includes('maps.google.com')) {
          await cdp.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
            body: Buffer.from('<!doctype html><html><body>Map Stub</body></html>').toString('base64')
          }, sessionId);
        } else {
          await cdp.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/css' }],
            body: Buffer.from('').toString('base64')
          }, sessionId);
        }
      } catch {}
    }, sessionId);

    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        (() => {
          const initialLs = ${JSON.stringify(initialLocalStorage)};
          for (const [k, v] of Object.entries(initialLs)) {
            if (localStorage.getItem(k) === null) {
              localStorage.setItem(k, v);
            }
          }

          const micPermState = ${JSON.stringify(micPermissionState)};
          if (micPermState === 'unavailable') {
            Object.defineProperty(navigator, 'permissions', {
              configurable: true,
              value: undefined
            });
          } else {
            const origPermissions = navigator.permissions;
            const origQuery = origPermissions && typeof origPermissions.query === 'function'
              ? origPermissions.query.bind(origPermissions)
              : null;
            Object.defineProperty(navigator, 'permissions', {
              configurable: true,
              value: {
                query: async (desc) => {
                  if (desc && desc.name === 'microphone') {
                    return { state: micPermState, onchange: null };
                  }
                  if (origQuery) return origQuery(desc);
                  return { state: 'prompt', onchange: null };
                }
              }
            });
          }

          window.tailwind = window.tailwind || {};
          const spies = {
            vibrateCalls: [],
            notifications: [],
            audioOscillatorsStarted: 0,
            speechInstances: []
          };
          window.__resqnetTestSpies = spies;

          navigator.vibrate = function(pattern) {
            spies.vibrateCalls.push(Array.isArray(pattern) ? [...pattern] : pattern);
            return true;
          };

          if (navigator.mediaDevices) {
            navigator.mediaDevices.getUserMedia = async () => ({
              getTracks: () => [{ stop() {} }]
            });
          } else {
            Object.defineProperty(navigator, 'mediaDevices', {
              configurable: true,
              value: {
                getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] })
              }
            });
          }

          function MockAudioContext() {
            this.state = 'running';
            this.currentTime = 0;
            this.destination = {};
            this.resume = async () => { this.state = 'running'; };
            this.close = async () => { this.state = 'closed'; };
            this.createOscillator = () => ({
              type: 'sawtooth',
              frequency: {
                setValueAtTime() {},
                linearRampToValueAtTime() {}
              },
              connect() {},
              start() { spies.audioOscillatorsStarted += 1; },
              stop() {},
              disconnect() {}
            });
            this.createGain = () => ({
              gain: { setValueAtTime() {} },
              connect() {},
              disconnect() {}
            });
            this.createMediaStreamSource = () => ({ connect() {} });
            this.createAnalyser = () => ({
              fftSize: 256,
              frequencyBinCount: 128,
              getByteTimeDomainData(arr) { arr.fill(128); }
            });
          }
          window.AudioContext = MockAudioContext;
          window.webkitAudioContext = MockAudioContext;

          function MockNotification(title, options) {
            spies.notifications.push({ title, options });
            this.title = title;
            this.options = options;
            this.onclick = null;
          }
          MockNotification.permission = 'granted';
          MockNotification.requestPermission = async () => 'granted';
          window.Notification = MockNotification;

          class MockSpeechRecognition {
            constructor() {
              this.continuous = false;
              this.interimResults = false;
              this.lang = 'en-IN';
              this.onstart = null;
              this.onresult = null;
              this.onerror = null;
              this.onend = null;
              spies.speechInstances.push(this);
            }
            start() {
              setTimeout(() => this.onstart && this.onstart(), 10);
            }
            stop() {}
            emitTranscript(text) {
              if (!this.onresult) return;
              const resultList = {
                0: { 0: { transcript: text }, isFinal: true, length: 1 },
                length: 1
              };
              this.onresult({ resultIndex: 0, results: resultList });
            }
          }
          window.SpeechRecognition = MockSpeechRecognition;
          window.webkitSpeechRecognition = MockSpeechRecognition;
        })();
      `
    }, sessionId);

    return page;
  }

  async goto(url) {
    const loadPromise = new Promise((resolve) => {
      const handler = () => resolve();
      this.cdp.on('Page.loadEventFired', handler, this.sessionId);
    });
    await this.cdp.send('Page.navigate', { url }, this.sessionId);
    await loadPromise;
    await sleep(250);
  }

  async reload() {
    const loadPromise = new Promise((resolve) => {
      const handler = () => resolve();
      this.cdp.on('Page.loadEventFired', handler, this.sessionId);
    });
    await this.cdp.send('Page.reload', { ignoreCache: false }, this.sessionId);
    await loadPromise;
    await sleep(250);
  }

  async eval(fnOrExpr, ...args) {
    const expression =
      typeof fnOrExpr === 'function'
        ? `(${fnOrExpr.toString()})(...${JSON.stringify(args)})`
        : fnOrExpr;
    const res = await this.cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    }, this.sessionId);
    if (res.exceptionDetails) {
      throw new Error(`Eval exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async click(selector) {
    const clicked = await this.eval((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      el.click();
      return true;
    }, selector);
    assert.equal(clicked, true, `Expected element "${selector}" to exist for click`);
  }

  async fill(selector, value) {
    const filled = await this.eval((sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      el.focus();
      el.value = val;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }, selector, value);
    assert.equal(filled, true, `Expected element "${selector}" to exist for fill`);
  }

  async isVisible(selector) {
    return this.eval((sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      if (el.classList.contains('hidden')) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }, selector);
  }

  assertClean(contextLabel) {
    assert.deepEqual(this.pageErrors, [], `Expected zero pageerror exceptions (${contextLabel})`);
    assert.deepEqual(this.consoleErrors, [], `Expected zero console.error logs (${contextLabel})`);
  }

  async close() {
    await this.cdp.send('Target.disposeBrowserContext', {
      browserContextId: this.browserContextId
    }).catch(() => {});
  }
}

function createMockSafePlacesFetch() {
  return async (url) => {
    if (url.includes('overpass-api.de')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          elements: [
            {
              type: 'node',
              id: 5001,
              lat: 28.6229,
              lon: 77.2139,
              tags: {
                amenity: 'police',
                name: 'Connaught Place Police Station',
                'addr:street': 'Baba Kharak Singh Marg',
                phone: '+91-11-23361100'
              }
            },
            {
              type: 'way',
              id: 5002,
              center: { lat: 28.6345, lon: 77.2111 },
              tags: {
                amenity: 'hospital',
                name: 'Lady Hardinge Hospital',
                'addr:city': 'New Delhi'
              }
            }
          ]
        })
      };
    }
    return { ok: false, status: 502, json: async () => ({}) };
  };
}

async function runViewportScenario(browser, baseUrl, viewport) {
  console.log(`\n▶ Running UI E2E scenario on ${viewport.name} (${viewport.width}x${viewport.height})...`);

  // 1. Authenticated Victim / Setup + Voice Shield + Safe Places flow
  const ownerPage = await PageSession.create(browser.cdp, viewport);
  try {
    await ownerPage.goto(baseUrl);

    // Wait for #view-setup + #guardian-dashboard-overview to become visible
    await waitFor(() => ownerPage.isVisible('#view-setup'), { label: `${viewport.name} #view-setup` });
    assert.equal(await ownerPage.isVisible('#guardian-dashboard-overview'), true, 'Dashboard overview must be visible');

    // R3: With explicit 'prompt' mic permission, Voice Shield must NOT auto-start on load
    await sleep(300);
    const initialVoiceState = await ownerPage.eval(() => ({
      btnText: document.getElementById('btn-toggle-voice-shield')?.textContent?.trim() || '',
      statusText: document.getElementById('voice-shield-status')?.textContent?.trim() || ''
    }));
    assert.equal(initialVoiceState.btnText, 'Start Voice Shield (Live Mic)', 'Voice Shield must NOT auto-start when mic permission is prompt');
    assert.equal(initialVoiceState.statusText, 'Standby', 'Voice Shield status must stay Standby when mic permission is prompt');

    // R1: #guardian-dashboard-overview Quick Safety Actions must have neither Call 112 nor Test Siren
    const dashQuickActions = await ownerPage.eval(() => {
      const dash = document.getElementById('guardian-dashboard-overview');
      if (!dash) return null;
      const actionTexts = Array.from(dash.querySelectorAll('button, a')).map((el) => el.textContent?.trim() || '');
      return {
        text: dash.innerText || '',
        actionTexts,
        hasOpenLock: Boolean(dash.querySelector('#dash-btn-open-lock')),
        hasOpenLive: Boolean(dash.querySelector('#dash-btn-open-live')),
        hasDashTestSiren: Boolean(dash.querySelector('#dash-btn-test-siren')),
        hasTel112: Boolean(dash.querySelector('a[href="tel:112"]'))
      };
    });
    assert.ok(dashQuickActions, '#guardian-dashboard-overview must exist');
    assert.equal(dashQuickActions.hasOpenLock, true);
    assert.equal(dashQuickActions.hasOpenLive, true);
    assert.equal(dashQuickActions.hasDashTestSiren, false, 'Dashboard overview must not contain #dash-btn-test-siren');
    assert.equal(dashQuickActions.hasTel112, false, 'Dashboard overview must not contain tel:112 link');
    assert.ok(!dashQuickActions.actionTexts.some((t) => /Call 112/i.test(t)), 'Dashboard Quick Safety Actions must not contain Call 112');
    assert.ok(!dashQuickActions.actionTexts.some((t) => /Test Siren/i.test(t)), 'Dashboard Quick Safety Actions must not contain Test Siren');

    // R5: Verify no deprecated automated voice call or CALL_PHONE UI copy
    const bodyText = await ownerPage.eval(() => document.body.innerText);
    assert.ok(!/automated voice call/i.test(bodyText), 'UI must not mention automated voice call');
    assert.ok(!/CALL_PHONE/.test(bodyText), 'UI must not mention CALL_PHONE');

    // R1: Add Circle 1, Circle 2, Additional contact (3+ total) + ntfyTopic -> Save -> verify ticks -> Reload
    await ownerPage.fill('#input-wake-phrase', 'Check the blue notebook');
    await ownerPage.fill('#input-circle1', '+919876543210');
    await ownerPage.fill('#input-circle2', '+919876543211');
    await ownerPage.click('#btn-add-contact');
    await ownerPage.fill('#additional-contacts-list .extra-contact-name', 'Sister');
    await ownerPage.fill('#additional-contacts-list .extra-contact-phone', '+919876543212');
    await ownerPage.fill('#input-ntfy-topic', 'resqnet-e2e-topic');
    await ownerPage.click('#config-form button[type="submit"]');

    await waitFor(async () => {
      const count = await ownerPage.eval(() => document.querySelectorAll('#view-setup .contact-saved-tick:not(.hidden)').length);
      return count >= 3;
    }, { label: `${viewport.name} 3+ saved contact ticks` });

    // R1: #config-form displays exact text "Saved your phrase" on save
    await waitFor(async () => {
      return ownerPage.eval(() => {
        const form = document.getElementById('config-form');
        if (!form) return false;
        const els = Array.from(form.querySelectorAll('*'));
        return els.some((el) => {
          if (el.classList.contains('hidden')) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          return el.textContent?.trim() === 'Saved your phrase';
        });
      });
    }, { label: `${viewport.name} #config-form displays exact "Saved your phrase"` });

    const dashCountText = await ownerPage.eval(() => document.getElementById('dash-contacts-count')?.textContent || '');
    assert.match(dashCountText, /3 Saved/, 'Dashboard overview must reflect 3 Saved contacts');

    // Reload and verify backend persistence hydrates all >2 contacts + ticks
    await ownerPage.reload();
    await waitFor(async () => {
      const val = await ownerPage.eval(() => document.getElementById('input-circle1')?.value || '');
      const ticks = await ownerPage.eval(() => document.querySelectorAll('#view-setup .contact-saved-tick:not(.hidden)').length);
      return val === '+919876543210' && ticks >= 3;
    }, { label: `${viewport.name} reloaded contacts & ticks` });

    const persisted = await ownerPage.eval(() => ({
      c1: document.getElementById('input-circle1')?.value,
      c2: document.getElementById('input-circle2')?.value,
      extraPhone: document.querySelector('#additional-contacts-list .extra-contact-phone')?.value,
      ntfy: document.getElementById('input-ntfy-topic')?.value
    }));
    assert.equal(persisted.c1, '+919876543210');
    assert.equal(persisted.c2, '+919876543211');
    assert.equal(persisted.extraPhone, '+919876543212');
    assert.equal(persisted.ntfy, 'resqnet-e2e-topic');

    // Regression: editing a saved contact clears its .contact-saved-tick and updates #dash-contacts-count
    await ownerPage.fill('#input-circle1', '+919876543299');
    const afterOneEdit = await ownerPage.eval(() => ({
      tick1Hidden: document.getElementById('tick-circle1')?.classList.contains('hidden'),
      visibleTicks: document.querySelectorAll('#view-setup .contact-saved-tick:not(.hidden)').length,
      dashText: document.getElementById('dash-contacts-count')?.textContent || ''
    }));
    assert.equal(afterOneEdit.tick1Hidden, true, 'Editing Circle 1 must clear its saved tick');
    assert.equal(afterOneEdit.visibleTicks, 2);
    assert.match(afterOneEdit.dashText, /2 Saved/);

    await ownerPage.fill('#input-circle2', '+919876543298');
    await ownerPage.fill('#additional-contacts-list .extra-contact-phone', '+919876543297');
    const afterAllEdits = await ownerPage.eval(() => ({
      visibleTicks: document.querySelectorAll('#view-setup .contact-saved-tick:not(.hidden)').length,
      dashText: document.getElementById('dash-contacts-count')?.textContent || ''
    }));
    assert.equal(afterAllEdits.visibleTicks, 0, 'Editing all contacts must leave 0 saved ticks');
    assert.match(afterAllEdits.dashText, /3 Unsaved/, 'Dashboard overview must show "3 Unsaved" when 0 ticks remain');

    // Restore original contacts and re-save before Voice Shield checks
    await ownerPage.fill('#input-circle1', '+919876543210');
    await ownerPage.fill('#input-circle2', '+919876543211');
    await ownerPage.fill('#additional-contacts-list .extra-contact-phone', '+919876543212');
    await ownerPage.click('#config-form button[type="submit"]');
    await waitFor(async () => {
      const count = await ownerPage.eval(() => document.querySelectorAll('#view-setup .contact-saved-tick:not(.hidden)').length);
      return count >= 3;
    }, { label: `${viewport.name} restored 3+ saved ticks` });
    // Config save auto-starts Voice Shield; stop it so explicit Start button test below runs from Standby
    await waitFor(async () => {
      const txt = await ownerPage.eval(() => document.getElementById('btn-toggle-voice-shield')?.textContent?.trim());
      return txt === 'Stop Voice Shield';
    }, { label: `${viewport.name} voice shield auto-started after save` });
    await ownerPage.click('#btn-toggle-voice-shield');
    await waitFor(async () => {
      const txt = await ownerPage.eval(() => document.getElementById('btn-toggle-voice-shield')?.textContent?.trim());
      return txt === 'Start Voice Shield (Live Mic)';
    }, { label: `${viewport.name} voice shield returned to standby` });

    // R1/R2: Critical selector & Step 3 UI (#btn-activate-lock removed/hidden) + Voice Shield & Covert Lock verification
    const selectorOk = await ownerPage.eval(() => {
      const card = document.querySelector('#view-setup > div:nth-of-type(2) > div:nth-of-type(2)');
      const lockBtn = document.getElementById('btn-activate-lock');
      const lockBtnVisible = Boolean(
        lockBtn &&
        !lockBtn.classList.contains('hidden') &&
        window.getComputedStyle(lockBtn).display !== 'none' &&
        window.getComputedStyle(lockBtn).visibility !== 'hidden'
      );
      return Boolean(
        card &&
        card.querySelector('#btn-toggle-voice-shield') &&
        card.querySelector('#btn-test-voice') &&
        !lockBtnVisible
      );
    });
    assert.equal(selectorOk, true, '#view-setup > div:nth-of-type(2) > div:nth-of-type(2) must resolve to Voice Shield Step 3 without visible #btn-activate-lock');

    await ownerPage.eval(() => {
      window.__resqnetTestSpies.vibrateCalls.length = 0;
      window.__resqnetTestSpies.notifications.length = 0;
      window.__resqnetTestSpies.audioOscillatorsStarted = 0;
    });

    await ownerPage.click('#btn-toggle-voice-shield');
    await waitFor(async () => {
      const txt = await ownerPage.eval(() => document.getElementById('btn-toggle-voice-shield')?.textContent?.trim());
      return txt === 'Stop Voice Shield';
    }, { label: `${viewport.name} voice shield start` });

    await ownerPage.click('#btn-test-voice');
    await waitFor(() => ownerPage.isVisible('#covert-lock-overlay'), { label: `${viewport.name} covert lock overlay visible` });
    assert.equal(await ownerPage.isVisible('#covert-lock-overlay .lock-clock'), true);
    assert.equal(await ownerPage.isVisible('#btn-unlock-screen'), true);

    // Wait for background silent arm to complete (it stops the active mic listener once armed)
    await waitFor(async () => {
      const txt = await ownerPage.eval(() => document.getElementById('btn-toggle-voice-shield')?.textContent?.trim());
      return txt === 'Start Voice Shield (Live Mic)';
    }, { label: `${viewport.name} silent arm completed & mic stopped` });

    const victimIsolation = await ownerPage.eval(() => ({
      nonZeroVibrateCalls: window.__resqnetTestSpies.vibrateCalls.filter((c) => c !== 0),
      notifications: window.__resqnetTestSpies.notifications.length,
      oscillators: window.__resqnetTestSpies.audioOscillatorsStarted,
      alarmState: document.getElementById('guardian-alarm-state')?.textContent?.trim()
    }));
    assert.deepEqual(victimIsolation.nonZeroVibrateCalls, [], 'Victim covert lock must trigger ZERO vibrations');
    assert.equal(victimIsolation.notifications, 0, 'Victim covert lock must trigger ZERO notifications');
    assert.equal(victimIsolation.oscillators, 0, 'Victim covert lock must trigger ZERO WebAudio siren oscillators');
    assert.equal(victimIsolation.alarmState, 'SIREN STANDBY');

    await ownerPage.click('#btn-unlock-screen');
    await waitFor(async () => !(await ownerPage.isVisible('#covert-lock-overlay')), { label: `${viewport.name} covert lock unlock` });

    // Also test simulated SpeechRecognition transcript match opens #covert-lock-overlay immediately
    await ownerPage.click('#btn-toggle-voice-shield');
    await waitFor(async () => {
      const txt = await ownerPage.eval(() => document.getElementById('btn-toggle-voice-shield')?.textContent?.trim());
      return txt === 'Stop Voice Shield';
    }, { label: `${viewport.name} voice shield restart for SpeechRecognition` });

    await ownerPage.eval(() => {
      const spies = window.__resqnetTestSpies;
      const latestRec = spies.speechInstances[spies.speechInstances.length - 1];
      if (latestRec) {
        latestRec.emitTranscript('hey check the blue notebook please');
      }
    });
    await waitFor(() => ownerPage.isVisible('#covert-lock-overlay'), { label: `${viewport.name} SpeechRecognition covert lock` });
    await ownerPage.click('#btn-unlock-screen');
    await waitFor(async () => !(await ownerPage.isVisible('#covert-lock-overlay')), { label: `${viewport.name} SpeechRecognition covert lock unlock` });

    // R3: Switch to Live Alert & verify Nearest Safe Places + Show on Map / Back to Victim GPS
    await ownerPage.click('.tab-btn[data-tab="live"]');
    await waitFor(() => ownerPage.isVisible('#view-live'), { label: `${viewport.name} #view-live` });

    await waitFor(async () => {
      const html = await ownerPage.eval(() => document.getElementById('safe-places-list')?.innerHTML || '');
      return html.includes('Connaught Place Police Station') && html.includes('Lady Hardinge Hospital');
    }, { label: `${viewport.name} safe places rendered` });

    const safePlacesInfo = await ownerPage.eval(() => {
      const list = document.getElementById('safe-places-list');
      const dirLink = list?.querySelector('a[href*="google.com/maps/dir"]');
      return {
        text: list?.textContent || '',
        dirHref: dirLink?.getAttribute('href') || ''
      };
    });
    assert.match(safePlacesInfo.text, /Police Station/);
    assert.match(safePlacesInfo.text, /\d+(\.\d+)?\s*(m|km)/);
    assert.match(safePlacesInfo.dirHref, /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/);

    await ownerPage.click('.btn-show-safe-place');
    await waitFor(() => ownerPage.isVisible('#btn-reset-map-victim'), { label: `${viewport.name} Back to Victim GPS button` });
    const pinnedIframeSrc = await ownerPage.eval(() => document.getElementById('google-map-iframe')?.getAttribute('src') || '');
    assert.match(pinnedIframeSrc, /28\.6229/);

    await ownerPage.click('#btn-reset-map-victim');
    await waitFor(async () => !(await ownerPage.isVisible('#btn-reset-map-victim')), { label: `${viewport.name} Back to Victim GPS hidden` });

    // Cleanly disarm so background intervals stop
    await ownerPage.click('#btn-guardian-disarm');
    await waitFor(async () => {
      const tier = await ownerPage.eval(() => document.getElementById('guardian-tier-badge')?.textContent?.trim());
      return tier === 'DISARMED';
    }, { label: `${viewport.name} disarm` });

    // Regression: #btn-test-siren -> #btn-acknowledge-alarm clears test state so a subsequent live SOS activates SIREN ACTIVE
    await ownerPage.click('#btn-test-siren');
    await waitFor(async () => {
      const stateText = await ownerPage.eval(() => document.getElementById('guardian-alarm-state')?.textContent?.trim());
      return stateText === 'SIREN ACTIVE';
    }, { label: `${viewport.name} test siren SIREN ACTIVE` });
    await ownerPage.click('#btn-acknowledge-alarm');
    await waitFor(async () => {
      const stateText = await ownerPage.eval(() => document.getElementById('guardian-alarm-state')?.textContent?.trim());
      return stateText === 'SIREN STANDBY';
    }, { label: `${viewport.name} test siren cleared to SIREN STANDBY` });

    const postTestArm = await fetch(`${baseUrl}/api/arm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'wake_phrase',
        threatScore: 91,
        location: { lat: 28.6139, lng: 77.2090, accuracy: 9 }
      })
    }).then((r) => r.json());
    assert.equal(postTestArm.ok, true);

    await ownerPage.fill('#guardian-token-input', postTestArm.token);
    await ownerPage.click('#btn-connect-sse');
    await waitFor(async () => {
      const stateText = await ownerPage.eval(() => document.getElementById('guardian-alarm-state')?.textContent?.trim());
      return stateText === 'SIREN ACTIVE';
    }, { label: `${viewport.name} live SOS after test siren activates SIREN ACTIVE` });

    await ownerPage.click('#btn-guardian-disarm');
    await waitFor(async () => {
      const tier = await ownerPage.eval(() => document.getElementById('guardian-tier-badge')?.textContent?.trim());
      return tier === 'DISARMED';
    }, { label: `${viewport.name} disarm post-test SOS` });

    ownerPage.assertClean(`${viewport.name} owner flow`);
  } finally {
    await ownerPage.close();
  }

  // 2. Unauthenticated Public Guardian Tracking (?track=<token>) flow (R4 + R3 + UX gating)
  const armRes = await fetch(`${baseUrl}/api/arm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'wake_phrase',
      threatScore: 93,
      location: { lat: 28.6139, lng: 77.2090, accuracy: 9 }
    })
  }).then((r) => r.json());
  assert.equal(armRes.ok, true);

  const guardianPage = await PageSession.create(browser.cdp, viewport);
  try {
    await guardianPage.goto(`${baseUrl}/?track=${encodeURIComponent(armRes.token)}`);
    await waitFor(() => guardianPage.isVisible('#view-live'), { label: `${viewport.name} guardian #view-live` });

    // Verify owner-only controls are hidden when unauthenticated in ?track= mode
    const controlStates = await guardianPage.eval(() => ({
      ownerBarHidden: document.getElementById('live-owner-controls')?.classList.contains('hidden'),
      checkinHidden: document.getElementById('btn-guardian-checkin')?.classList.contains('hidden'),
      tier3Hidden: document.getElementById('btn-guardian-tier3')?.classList.contains('hidden'),
      disarmHidden: document.getElementById('btn-guardian-disarm')?.classList.contains('hidden'),
      copyLinkVisible: !document.getElementById('btn-copy-track-link')?.classList.contains('hidden'),
      call112Visible: !document.getElementById('btn-call-112')?.classList.contains('hidden')
    }));
    assert.equal(controlStates.ownerBarHidden, true);
    assert.equal(controlStates.checkinHidden, true);
    assert.equal(controlStates.tier3Hidden, true);
    assert.equal(controlStates.disarmHidden, true);
    assert.equal(controlStates.copyLinkVisible, true);
    assert.equal(controlStates.call112Visible, true);

    // Wait for siren activation, vibration, persistent notification, and safe places
    await waitFor(async () => {
      const stateText = await guardianPage.eval(() => document.getElementById('guardian-alarm-state')?.textContent?.trim());
      return stateText === 'SIREN ACTIVE';
    }, { label: `${viewport.name} guardian SIREN ACTIVE` });

    const r4Spies = await guardianPage.eval(() => window.__resqnetTestSpies);
    assert.ok(r4Spies.audioOscillatorsStarted >= 1, 'Guardian siren must start WebAudio oscillator');
    assert.ok(r4Spies.vibrateCalls.some((c) => Array.isArray(c) && c.length >= 3), 'Guardian siren must call navigator.vibrate');
    assert.ok(
      r4Spies.notifications.some((n) => n.options?.requireInteraction === true),
      'Guardian view must fire persistent Notification with requireInteraction: true'
    );

    await waitFor(async () => {
      const html = await guardianPage.eval(() => document.getElementById('safe-places-list')?.innerHTML || '');
      return html.includes('Connaught Place Police Station');
    }, { label: `${viewport.name} guardian safe places` });

    // Acknowledge & Mute Siren
    await guardianPage.click('#btn-acknowledge-alarm');
    await waitFor(async () => {
      const stateText = await guardianPage.eval(() => document.getElementById('guardian-alarm-state')?.textContent?.trim());
      return stateText === 'ACKNOWLEDGED & MUTED';
    }, { label: `${viewport.name} guardian ACKNOWLEDGED & MUTED` });

    const lastVibrate = await guardianPage.eval(() => {
      const calls = window.__resqnetTestSpies.vibrateCalls;
      return calls[calls.length - 1];
    });
    assert.equal(lastVibrate, 0, 'Acknowledge & Mute must call navigator.vibrate(0)');

    // Regression: escalating from TIER_1_SILENT_WATCH to TIER_2_ACTIVE_ESCALATION re-triggers SIREN ACTIVE
    const escRes = await fetch(`${baseUrl}/api/escalate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: armRes.token,
        tier: 'TIER_2_ACTIVE_ESCALATION',
        reason: 'REGRESSION_ESCALATION_RETRIGGER'
      })
    }).then((r) => r.json());
    assert.equal(escRes.ok, true);
    assert.equal(escRes.tier, 'TIER_2_ACTIVE_ESCALATION');

    let lastTier2Diag = '';
    await waitFor(async () => {
      const diag = await guardianPage.eval(() => ({
        stateText: document.getElementById('guardian-alarm-state')?.textContent?.trim(),
        tierText: document.getElementById('guardian-tier-badge')?.textContent?.trim()
      }));
      lastTier2Diag = `state=${diag.stateText}, tier=${diag.tierText}`;
      return diag.stateText === 'SIREN ACTIVE' && diag.tierText === 'TIER_2_ACTIVE_ESCALATION';
    }, { timeoutMs: 20000, label: `${viewport.name} escalation to TIER_2 re-triggers SIREN ACTIVE (${lastTier2Diag})` });

    guardianPage.assertClean(`${viewport.name} guardian ?track= flow`);
  } finally {
    await guardianPage.close();
  }

  // 3. R3: Voice Shield auto-starts on authenticated load when mic permission is already granted
  const autoVoicePage = await PageSession.create(browser.cdp, {
    ...viewport,
    micPermissionState: 'granted'
  });
  try {
    await autoVoicePage.goto(baseUrl);
    await waitFor(() => autoVoicePage.isVisible('#view-setup'), { label: `${viewport.name} autoVoice #view-setup` });
    await waitFor(async () => {
      const status = await autoVoicePage.eval(() => ({
        btnText: document.getElementById('btn-toggle-voice-shield')?.textContent?.trim(),
        shieldText: document.getElementById('voice-shield-status')?.textContent?.trim() || '',
        micPermText: document.getElementById('perm-mic-status')?.textContent?.trim() || ''
      }));
      return (
        status.btnText === 'Stop Voice Shield' &&
        status.shieldText.includes('Listening (Live Mic)') &&
        status.micPermText.startsWith('Granted')
      );
    }, { timeoutMs: 10000, label: `${viewport.name} Voice Shield auto-start via granted mic permission` });
    autoVoicePage.assertClean(`${viewport.name} Voice Shield auto-start (permissions.query granted)`);
  } finally {
    await autoVoicePage.close();
  }

  // 3b. R3 fallback: Voice Shield auto-starts from persisted resqnet_permissions when Permissions API is unavailable
  const fallbackAutoPage = await PageSession.create(browser.cdp, {
    ...viewport,
    micPermissionState: 'unavailable',
    initialLocalStorage: {
      resqnet_permissions: JSON.stringify({ mic: 'Granted (Saved)' })
    }
  });
  try {
    await fallbackAutoPage.goto(baseUrl);
    await waitFor(() => fallbackAutoPage.isVisible('#view-setup'), { label: `${viewport.name} fallbackAuto #view-setup` });
    await waitFor(async () => {
      const status = await fallbackAutoPage.eval(() => ({
        btnText: document.getElementById('btn-toggle-voice-shield')?.textContent?.trim(),
        shieldText: document.getElementById('voice-shield-status')?.textContent?.trim() || ''
      }));
      return status.btnText === 'Stop Voice Shield' && status.shieldText.includes('Listening (Live Mic)');
    }, { timeoutMs: 10000, label: `${viewport.name} Voice Shield auto-start via persisted resqnet_permissions fallback` });
    fallbackAutoPage.assertClean(`${viewport.name} Voice Shield auto-start (persisted fallback)`);
  } finally {
    await fallbackAutoPage.close();
  }

  console.log(`✔ Passed ${viewport.name} (${viewport.width}x${viewport.height})`);
}

async function main() {
  const { app, engine } = createApp({
    heartbeatIntervalMs: 15000,
    calmDowngradeMs: 60000,
    storePath: null,
    safePlacesFetchImpl: createMockSafePlacesFetch()
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const browser = await launchChromium();

  try {
    await runViewportScenario(browser, baseUrl, { name: 'desktop', width: 1280, height: 800, isMobile: false });
    await runViewportScenario(browser, baseUrl, { name: 'mobile', width: 390, height: 844, isMobile: true });
    console.log('\n✔ All headless Chromium UI E2E scenarios passed with 0 pageerrors and 0 console.errors.');
  } finally {
    await browser.close();
    engine.shutdown();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((err) => {
  console.error('\n✘ UI E2E failure:', err);
  process.exit(1);
});
