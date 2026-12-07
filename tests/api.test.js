process.env.NODE_ENV = 'test';
process.env.ALLOW_INSECURE_TEST_AUTH = 'true';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/index.js';

async function startTestServer(options = {}) {
  const { app, engine } = createApp(options);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { server, engine, baseUrl };
}

async function api(baseUrl, path, { method = 'GET', body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  return { status: res.status, data };
}

describe('ResQnet Backend API Lifecycle', () => {
  let server;
  let engine;
  let baseUrl;

  before(async () => {
    ({ server, engine, baseUrl } = await startTestServer({
      heartbeatIntervalMs: 15000,
      calmDowngradeMs: 60000,
      storePath: null
    }));
  });

  after(async () => {
    engine.shutdown();
    await new Promise((resolve) => server.close(resolve));
  });

  it('GET /api/config returns default wake-phrase and contacts, and POST /api/config updates them', async () => {
    const initial = await api(baseUrl, '/api/config');
    assert.equal(initial.status, 200);
    assert.equal(initial.data.ok, true);
    assert.equal(initial.data.config.wakePhrase, 'Check the blue notebook');
    assert.ok(Array.isArray(initial.data.config.contacts.circle1));
    assert.ok(Array.isArray(initial.data.config.contacts.circle2));
    assert.equal(typeof initial.data.config.contacts.securityWebhook, 'string');

    const updated = await api(baseUrl, '/api/config', {
      method: 'POST',
      body: {
        wakePhrase: 'Bhaiya main station pe hoon',
        contacts: {
          circle1: [{ name: 'Maa', phone: '+91-9000000001', whatsapp: '+91-9000000001' }],
          circle2: [{ name: 'Papa', phone: '+91-9000000002', email: 'papa@example.com' }],
          securityWebhook: 'https://sec.example.local/hook'
        }
      }
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.config.wakePhrase, 'Bhaiya main station pe hoon');
    assert.equal(updated.data.config.contacts.circle1[0].name, 'Maa');
    assert.equal(updated.data.config.contacts.securityWebhook, 'https://sec.example.local/hook');
  });

  it('full lifecycle: arm -> SSE stream -> heartbeat -> heartbeat loss -> Tier 2 -> checkin -> Tier 3 -> disarm', async () => {
    await api(baseUrl, '/api/config', { method: 'POST', body: { contacts: { circle1: [{ name: 'Test guardian', phone: '+15555550111', whatsapp: '+15555550111' }], circle2: [{ name: 'Backup', phone: '+15555550112', whatsapp: '+15555550112' }], securityWebhook: 'https://campus-security.local/webhook/resqnet-sos' } } });
    // 1. Arm silently with live GPS location
    const armRes = await api(baseUrl, '/api/arm', {
      method: 'POST',
      body: {
        source: 'wake_phrase',
        threatScore: 88,
        signals: ['wake_phrase', 'audio_spike'],
        location: { lat: 28.6139, lng: 77.2090, accuracy: 10 }
      }
    });
    assert.equal(armRes.status, 200);
    assert.deepEqual(Object.keys(armRes.data).sort(), ['ok', 'silent', 'token']);
    assert.equal(armRes.data.ok, true);
    assert.equal(armRes.data.silent, true);
    assert.ok(typeof armRes.data.token === 'string' && armRes.data.token.length >= 16);

    const { token } = armRes.data;

    // Verify immediate Ghost Dispatch includes "help me now" + Google Maps live link
    const initialLogs = await api(baseUrl, `/api/logs/${token}`);
    assert.equal(initialLogs.status, 200);
    assert.ok(
      initialLogs.data.dispatches.some(
        (d) =>
          typeof d.payload?.message === 'string' &&
          d.payload.message.includes('help me now') &&
          d.payload.message.includes('https://www.google.com/maps?q=28.6139,77.209')
      ),
      'Expected Tier 1 Ghost Dispatch message to include "help me now" and Google Maps live location link'
    );
    assert.ok(
      initialLogs.data.dispatches.some(
        (d) =>
          d.channel === 'voice_call' &&
          d.payload?.voiceMessage === 'Emergency alert from ResQnet. Please check your message.' &&
          d.payload?.hangupAfterSay === true
      ),
      'Expected Tier 1 Ghost Dispatch to emit voice_call log entry with hangupAfterSay: true'
    );

    // 2. Connect SSE and verify snapshot + stream event
    const abortController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events/${token}`, {
      signal: abortController.signal
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type'), /text\/event-stream/);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    async function waitForSseEvent(eventName) {
      while (!sseBuffer.includes(`event: ${eventName}`)) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
      }
      assert.ok(sseBuffer.includes(`event: ${eventName}`), `Expected SSE event ${eventName}`);
    }

    await waitForSseEvent('snapshot');

    // 3. Stream encrypted AES-GCM location payload
    const streamRes = await api(baseUrl, '/api/stream', {
      method: 'POST',
      body: {
        token,
        iv: 'a1b2c3d4e5f6a1b2c3d4e5f6',
        ciphertext: '9f8e7d6c5b4a3210deadbeef',
        threatScore: 91,
        signals: ['wake_phrase', 'motion_jolt']
      }
    });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.data.tier, 'TIER_1_SILENT_WATCH');

    await waitForSseEvent('stream');
    abortController.abort();

    // 4. Victim heartbeat
    const hbRes = await api(baseUrl, '/api/heartbeat', {
      method: 'POST',
      body: { token }
    });
    assert.equal(hbRes.status, 200);
    assert.equal(hbRes.data.missedHeartbeats, 0);

    // 5. Simulate 2 missed heartbeats -> auto-escalate to TIER_2_ACTIVE_ESCALATION
    const lossRes = await api(baseUrl, '/api/simulate-heartbeat-loss', {
      method: 'POST',
      body: { token, missedCount: 2 }
    });
    assert.equal(lossRes.status, 200);
    assert.equal(lossRes.data.tier, 'TIER_2_ACTIVE_ESCALATION');

    // 6. Disguised Calendar Check-in
    const checkinRes = await api(baseUrl, '/api/checkin', {
      method: 'POST',
      body: { token, template: 'calendar_meeting' }
    });
    assert.equal(checkinRes.status, 200);
    assert.equal(checkinRes.data.checkIn.status, 'SENT_DISGUISED');
    assert.match(checkinRes.data.checkIn.disguisedNotification, /Calendar/i);

    // 7. Manual Guardian escalation to TIER_3_CRITICAL
    const escRes = await api(baseUrl, '/api/escalate', {
      method: 'POST',
      body: { token, tier: 'TIER_3_CRITICAL', reason: 'GUARDIAN_CONFIRMED_DANGER' }
    });
    assert.equal(escRes.status, 200);
    assert.equal(escRes.data.tier, 'TIER_3_CRITICAL');

    // 8. Ghost Dispatch logs & sessions check
    const logsRes = await api(baseUrl, `/api/logs/${token}`);
    assert.equal(logsRes.status, 200);
    assert.equal(logsRes.data.tier, 'TIER_3_CRITICAL');
    assert.ok(logsRes.data.dispatches.length >= 4);
    assert.ok(logsRes.data.dispatches.every((d) => d.victimPhoneTrace === false));
    assert.ok(logsRes.data.dispatches.some((d) => d.channel === 'webhook'));

    const sessionsRes = await api(baseUrl, '/api/sessions');
    assert.equal(sessionsRes.status, 200);
    assert.ok(sessionsRes.data.sessions.some((s) => s.token === token && s.tier === 'TIER_3_CRITICAL'));

    // 9. Safe Disarm
    const disarmRes = await api(baseUrl, '/api/disarm', {
      method: 'POST',
      body: { token, reason: 'USER_ENTERED_PIN' }
    });
    assert.equal(disarmRes.status, 200);
    assert.equal(disarmRes.data.tier, 'DISARMED');
  });

  it('POST /api/ble-witness processes 24-byte blind BLE packet and jumps to TIER_2_ACTIVE_ESCALATION', async () => {
    await api(baseUrl, '/api/config', { method: 'POST', body: { contacts: { circle1: [{ name: 'Test guardian', phone: '+15555550111', whatsapp: '+15555550111' }], circle2: [] } } });
    // 24 bytes = 48 hex chars: "4348" ("CH") + 8B tokenHash + 1B score (0x5a=90) + 1B mask (0x07) + 12B encrypted vector
    const beaconHex = '4348' + 'aabbccddeeff0011' + '5a' + '07' + '00112233445566778899aabb';
    assert.equal(beaconHex.length, 48);

    const bleRes = await api(baseUrl, '/api/ble-witness', {
      method: 'POST',
      body: {
        beaconHex,
        witnessId: 'bystander-node-42',
        witnessGps: { lat: 28.6139, lng: 77.209, accuracy: 12 }
      }
    });

    assert.equal(bleRes.status, 200);
    assert.equal(bleRes.data.ok, true);
    assert.equal(bleRes.data.blePacketBytes, 24);
    assert.equal(bleRes.data.tier, 'TIER_2_ACTIVE_ESCALATION');
    assert.equal(bleRes.data.witness.threatScore, 90);
    assert.equal(bleRes.data.witness.witnessGps.lat, 28.6139);

    const logsRes = await api(baseUrl, `/api/logs/${bleRes.data.token}`);
    assert.equal(logsRes.status, 200);
    assert.equal(logsRes.data.bleWitnesses.length, 1);
    const tier2Dispatches = logsRes.data.dispatches.filter((d) => d.tier === 'TIER_2_ACTIVE_ESCALATION');
    assert.ok(tier2Dispatches.length > 0, 'Tier 2 escalation must create outbound dispatches');
    assert.ok(tier2Dispatches.some((d) => d.channel === 'sms' || d.channel === 'whatsapp'), 'Tier 2 must alert contacts over a delivery channel');
  });

  it('auto-downgrades TIER_1_SILENT_WATCH to DISARMED after calm window elapses', async () => {
    const fast = await startTestServer({
      heartbeatIntervalMs: 5000,
      calmDowngradeMs: 120,
      storePath: null
    });

    try {
      const armRes = await api(fast.baseUrl, '/api/arm', {
        method: 'POST',
        body: { source: 'passive_fusion', threatScore: 76 }
      });
      const { token } = armRes.data;

      // Wait for calm window to elapse
      await new Promise((r) => setTimeout(r, 220));

      const logsRes = await api(fast.baseUrl, `/api/logs/${token}`);
      assert.equal(logsRes.status, 200);
      assert.equal(logsRes.data.tier, 'DISARMED');
      assert.ok(logsRes.data.timeline.some((t) => t.event === 'CALM_AUTO_DOWNGRADE'));
    } finally {
      fast.engine.shutdown();
      await new Promise((r) => fast.server.close(r));
    }
  });

  it('uses per-session contacts and dispatches only to the configured test recipient', async () => {
    const instA = await startTestServer({ storePath: null });

    try {
      // Configure an obviously fake recipient for this test session.
      const cfgRes = await api(instA.baseUrl, '/api/config', {
        method: 'POST',
        body: {
          wakePhrase: 'Check the blue notebook',
          contacts: {
            circle1: [{ name: 'Primary', phone: '+15555550100', whatsapp: '+15555550100' }],
            circle2: []
          }
        }
      });
      assert.equal(cfgRes.status, 200);

      // Arm with the account's contacts and a synthetic GPS location.
      const armRes = await api(instA.baseUrl, '/api/arm', {
        method: 'POST',
        body: {
          source: 'wake_phrase',
          location: { lat: 26.8467, lng: 80.9462, accuracy: 8 },
          contacts: {
            circle1: [{ name: 'Primary', phone: '+15555550100', whatsapp: '+15555550100' }],
            circle2: []
          }
        }
      });
      assert.equal(armRes.status, 200);
      const { token } = armRes.data;

      const logsRes = await api(instA.baseUrl, `/api/logs/${token}`);
      assert.equal(logsRes.status, 200);
      const targetDispatch = logsRes.data.dispatches.find(
        (d) =>
          d.recipient === '+15555550100' &&
          typeof d.payload?.message === 'string' &&
          d.payload.message.includes('help me now') &&
          d.payload.message.includes('https://www.google.com/maps?q=26.8467,80.9462')
      );
      assert.ok(targetDispatch, 'Expected dispatch to the fake test recipient with "help me now" + Google Maps URL');
      assert.equal(targetDispatch.deliveryMode, 'simulated_dispatch');

      await api(instA.baseUrl, '/api/config', { method: 'POST', body: { contacts: { circle1: [{ name: 'Second guardian', phone: '+15555550101', whatsapp: '+15555550101' }], circle2: [] } } });
      const secondArm = await api(instA.baseUrl, '/api/arm', { method: 'POST', body: { source: 'wake_phrase' } });
      const secondLogs = await api(instA.baseUrl, `/api/logs/${secondArm.data.token}`);
      assert.ok(secondLogs.data.dispatches.some((d) => d.recipient === '+15555550101'));
      assert.ok(!secondLogs.data.dispatches.some((d) => d.recipient === '+15555550100'));
      const firstLogsAgain = await api(instA.baseUrl, `/api/logs/${token}`);
      assert.ok(firstLogsAgain.data.dispatches.some((d) => d.recipient === '+15555550100'));
      assert.ok(!firstLogsAgain.data.dispatches.some((d) => d.recipient === '+15555550101'));
    } finally {
      instA.engine.shutdown();
      await new Promise((r) => instA.server.close(r));
    }
  });
});
