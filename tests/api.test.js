process.env.NODE_ENV = 'test';
process.env.ALLOW_INSECURE_TEST_AUTH = 'true';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/index.js';
import {
  deliverExternalNotifications,
  dispatchForTier,
  getDeliveryMode,
  resolvePublicBaseUrl
} from '../server/ghostDispatch.js';
import { createSafePlacesLookup } from '../server/safePlaces.js';
import { getSupabaseAdmin } from '../server/supabase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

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
      !initialLogs.data.dispatches.some((d) => d.channel === 'voice_call'),
      'Expected Tier 1 Ghost Dispatch NOT to emit deprecated voice_call channel'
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
    assert.ok(!logsRes.data.dispatches.some((d) => d.channel === 'voice_call'), 'voice_call must never appear across Tier 1/2/3');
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

  it('R1: POST/GET /api/config supports >2 contacts across circle1, circle2, additional + ntfyTopic validation and Tier 1/2/3 dispatch deduplication', async () => {
    const inst = await startTestServer({ storePath: null });
    try {
      // Invalid ntfyTopic -> 400
      const badTopicRes = await api(inst.baseUrl, '/api/config', {
        method: 'POST',
        body: {
          ntfyTopic: 'invalid topic with spaces!@#',
          contacts: { circle1: [], circle2: [], additional: [] }
        }
      });
      assert.equal(badTopicRes.status, 400);
      assert.equal(badTopicRes.data.ok, false);

      // Invalid phone numbers in useMemoryStore mode -> 400
      for (const badPhone of ['not-a-phone', '123', '+012345678']) {
        const badPhoneRes = await api(inst.baseUrl, '/api/config', {
          method: 'POST',
          body: {
            contacts: {
              circle1: [{ name: 'Bad', phone: badPhone }],
              circle2: [],
              additional: []
            }
          }
        });
        assert.equal(badPhoneRes.status, 400, `Expected 400 for invalid phone "${badPhone}"`);
        assert.equal(badPhoneRes.data.ok, false);
      }

      // Valid >2 contacts (5 total, including URL-style ntfyTopic normalization)
      const saveRes = await api(inst.baseUrl, '/api/config', {
        method: 'POST',
        body: {
          wakePhrase: 'Bring the green folder',
          ntfyTopic: 'https://ntfy.sh/resqnet_family_99/',
          contacts: {
            circle1: [
              { name: 'Maa', phone: '+919876543210' },
              { name: 'Sister', phone: '+919876543211' }
            ],
            circle2: [{ name: 'Papa', phone: '+919876543212', email: 'papa@example.com' }],
            additional: [
              { name: 'Hostel Warden', phone: '+919876543213' },
              { name: 'Duplicate Maa', phone: '+919876543210' }
            ]
          }
        }
      });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.data.config.ntfyTopic, 'resqnet_family_99');

      const getRes = await api(inst.baseUrl, '/api/config');
      assert.equal(getRes.status, 200);
      assert.equal(getRes.data.config.ntfyTopic, 'resqnet_family_99');
      assert.equal(getRes.data.config.contacts.circle1.length, 2);
      assert.equal(getRes.data.config.contacts.circle2.length, 1);
      assert.equal(getRes.data.config.contacts.additional.length, 2);
      assert.ok(getRes.data.config.contacts.circle1.every((c) => c.saved === true));
      assert.ok(getRes.data.config.contacts.additional.every((c) => c.saved === true));

      const armRes = await api(inst.baseUrl, '/api/arm', {
        method: 'POST',
        body: { source: 'wake_phrase', location: { lat: 28.6139, lng: 77.209, accuracy: 8 } }
      });
      assert.equal(armRes.status, 200);
      assert.deepEqual(Object.keys(armRes.data).sort(), ['ok', 'silent', 'token']);
      const { token } = armRes.data;

      await api(inst.baseUrl, '/api/escalate', {
        method: 'POST',
        body: { token, tier: 'TIER_2_ACTIVE_ESCALATION', reason: 'TEST_TIER_2' }
      });
      await api(inst.baseUrl, '/api/escalate', {
        method: 'POST',
        body: { token, tier: 'TIER_3_CRITICAL', reason: 'TEST_TIER_3' }
      });

      const logsRes = await api(inst.baseUrl, `/api/logs/${token}`);
      assert.equal(logsRes.status, 200);
      assert.ok(!logsRes.data.dispatches.some((d) => d.channel === 'voice_call'));

      for (const tier of ['TIER_1_SILENT_WATCH', 'TIER_2_ACTIVE_ESCALATION', 'TIER_3_CRITICAL']) {
        const smsRecipients = logsRes.data.dispatches
          .filter((d) => d.tier === tier && d.channel === 'sms')
          .map((d) => d.recipient);
        assert.deepEqual(
          smsRecipients.slice().sort(),
          ['+919876543210', '+919876543211', '+919876543212', '+919876543213'],
          `Expected deduplicated SMS dispatch to all 4 unique contacts on ${tier}`
        );
      }
    } finally {
      inst.engine.shutdown();
      await new Promise((r) => inst.server.close(r));
    }
  });

  it('R1/R4: dispatchForTier + deliverExternalNotifications dispatches ntfy.sh urgent/normal alerts and isolates per-session ntfyTopic', async () => {
    assert.equal(getDeliveryMode('ntfy'), 'live_ntfy');

    const ntfyCalls = [];
    const mockFetch = async (url, init) => {
      ntfyCalls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({}) };
    };

    const session = {
      token: 'tok-ntfy-unit-123456',
      source: 'wake_phrase',
      lastThreatScore: 92,
      location: { lat: 28.6139, lng: 77.209 },
      streams: [],
      bleWitnesses: [],
      dispatches: []
    };
    const cfg = {
      publicBaseUrl: 'https://resqnet-safety.vercel.app',
      ntfyTopic: 'resqnet_urgent_unit',
      contacts: { circle1: [{ name: 'Maa', phone: '+919876543210', sms: true }], circle2: [], additional: [] }
    };

    const tier1Logs = dispatchForTier(session, cfg, 'TIER_1_SILENT_WATCH', { reason: 'WAKE_PHRASE' });
    await deliverExternalNotifications(tier1Logs, { fetchImpl: mockFetch });

    const tier1Ntfy = tier1Logs.find((l) => l.channel === 'ntfy');
    assert.ok(tier1Ntfy, 'Expected ntfy dispatch log on TIER_1_SILENT_WATCH');
    assert.equal(tier1Ntfy.deliveryMode, 'live_ntfy');
    assert.equal(tier1Ntfy.status, 'SENT_NTFY');
    assert.equal(ntfyCalls.length, 1);
    assert.equal(ntfyCalls[0].url, 'https://ntfy.sh/resqnet_urgent_unit');
    assert.equal(ntfyCalls[0].init.method, 'POST');
    assert.equal(ntfyCalls[0].init.headers.Priority, 'urgent');
    assert.match(ntfyCalls[0].init.headers.Title, /TIER_1_SILENT_WATCH/);
    assert.match(ntfyCalls[0].init.body, /help me now/);

    const disarmLogs = dispatchForTier(session, cfg, 'DISARMED', { reason: 'SAFE_DISARM' });
    await deliverExternalNotifications(disarmLogs, { fetchImpl: mockFetch });
    const disarmNtfy = disarmLogs.find((l) => l.channel === 'ntfy');
    assert.ok(disarmNtfy);
    assert.equal(disarmNtfy.status, 'SENT_NTFY');
    assert.equal(ntfyCalls[1].init.headers.Priority, '3');

    // Per-session ntfyTopic isolation across concurrent sessions
    const recordedUrls = [];
    const inst = await startTestServer({
      storePath: null,
      fetchImpl: async (url, init) => {
        recordedUrls.push({ url, headers: init?.headers || {} });
        return { ok: true, status: 200, json: async () => ({}) };
      }
    });
    try {
      const armA = await api(inst.baseUrl, '/api/arm', {
        method: 'POST',
        body: { source: 'wake_phrase', ntfyTopic: 'topic-alpha-1' }
      });
      const armB = await api(inst.baseUrl, '/api/arm', {
        method: 'POST',
        body: { source: 'wake_phrase', ntfyTopic: 'topic-beta-2' }
      });
      assert.equal(armA.status, 200);
      assert.equal(armB.status, 200);

      await api(inst.baseUrl, '/api/escalate', {
        method: 'POST',
        body: { token: armA.data.token, tier: 'TIER_2_ACTIVE_ESCALATION', reason: 'SESSION_A_CHECK' }
      });

      const logsA = await api(inst.baseUrl, `/api/logs/${armA.data.token}`);
      const logsB = await api(inst.baseUrl, `/api/logs/${armB.data.token}`);
      assert.ok(logsA.data.dispatches.some((d) => d.channel === 'ntfy' && d.recipient === 'topic-alpha-1'));
      assert.ok(!logsA.data.dispatches.some((d) => d.recipient === 'topic-beta-2'));
      assert.ok(logsB.data.dispatches.some((d) => d.channel === 'ntfy' && d.recipient === 'topic-beta-2'));
      assert.ok(!logsB.data.dispatches.some((d) => d.recipient === 'topic-alpha-1'));
      assert.ok(recordedUrls.some((c) => c.url === 'https://ntfy.sh/topic-alpha-1' && c.headers.Priority === 'urgent'));
      assert.ok(recordedUrls.some((c) => c.url === 'https://ntfy.sh/topic-beta-2' && c.headers.Priority === 'urgent'));
    } finally {
      inst.engine.shutdown();
      await new Promise((r) => inst.server.close(r));
    }
  });

  it('R3: GET /api/safe-places validates coords and createSafePlacesLookup handles Overpass primary, Nominatim fallback, Haversine, and caching', async () => {
    let overpassCalls = 0;
    const mockOverpassFetch = async (url) => {
      overpassCalls += 1;
      assert.match(url, /overpass-api\.de/);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          elements: [
            {
              type: 'node',
              id: 101,
              lat: 28.6229,
              lon: 77.2139,
              tags: { amenity: 'police', name: 'Parliament Street Police Station', 'addr:street': 'Sansad Marg', phone: '+91-11-23361100' }
            },
            {
              type: 'way',
              id: 202,
              center: { lat: 28.6345, lon: 77.2111 },
              tags: { amenity: 'hospital', name: 'Lady Hardinge Hospital', 'addr:city': 'New Delhi' }
            }
          ]
        })
      };
    };

    const lookupPrimary = createSafePlacesLookup({ fetchImpl: mockOverpassFetch, cacheTtlMs: 60000 });
    const first = await lookupPrimary({ lat: 28.6139, lng: 77.2090, radius: 5000 });
    assert.equal(first.ok, true);
    assert.equal(first.source, 'openstreetmap_overpass');
    assert.equal(first.places.length, 2);
    assert.equal(first.places[0].category, 'police');
    assert.equal(first.places[0].categoryLabel, 'Police Station');
    assert.ok(first.places[0].distanceMeters > 0 && first.places[0].distanceMeters < 2000);
    assert.match(first.places[0].mapsUrl, /https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=/);
    assert.equal(overpassCalls, 1);

    // Cached repeat call does not invoke fetchImpl again
    const cached = await lookupPrimary({ lat: 28.61391, lng: 77.20901, radius: 5000 });
    assert.equal(cached.places.length, 2);
    assert.equal(overpassCalls, 1);

    // Nominatim fallback when Overpass primary and mirror fail
    const nominatimFetch = async (url, init) => {
      if (url.includes('overpass')) {
        return { ok: false, status: 504, json: async () => ({}) };
      }
      assert.match(url, /nominatim\.openstreetmap\.org\/search/);
      assert.equal(init.headers['User-Agent'], 'ResQnetSafetyApp/1.0');
      if (url.includes('police+station')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            {
              osm_type: 'node',
              osm_id: 9001,
              lat: '28.6180',
              lon: '77.2120',
              type: 'police',
              name: 'Connaught Place Police Station',
              display_name: 'Connaught Place Police Station, New Delhi'
            }
          ]
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            osm_type: 'node',
            osm_id: 9002,
            lat: '28.6250',
            lon: '77.2200',
            type: 'hospital',
            name: 'Central Emergency Hospital',
            display_name: 'Central Emergency Hospital, New Delhi'
          }
        ]
      };
    };

    const lookupFallback = createSafePlacesLookup({ fetchImpl: nominatimFetch });
    const fallbackRes = await lookupFallback({ lat: 28.6139, lng: 77.2090, radius: 5000 });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.source, 'openstreetmap_nominatim');
    assert.equal(fallbackRes.places.length, 2);
    assert.equal(fallbackRes.places[0].categoryLabel, 'Police Station');

    // HTTP route validation & public accessibility
    const inst = await startTestServer({ storePath: null, safePlacesFetchImpl: mockOverpassFetch });
    try {
      const missingRes = await api(inst.baseUrl, '/api/safe-places');
      assert.equal(missingRes.status, 400);
      assert.equal(missingRes.data.ok, false);

      const whitespaceRes = await api(inst.baseUrl, '/api/safe-places?lat=%20&lng=%20');
      assert.equal(whitespaceRes.status, 400);
      assert.equal(whitespaceRes.data.ok, false);

      const outOfRangeRes = await api(inst.baseUrl, '/api/safe-places?lat=120&lng=77.2090');
      assert.equal(outOfRangeRes.status, 400);
      assert.equal(outOfRangeRes.data.ok, false);

      const okRes = await api(inst.baseUrl, '/api/safe-places?lat=28.6139&lng=77.2090&radius=4000');
      assert.equal(okRes.status, 200);
      assert.equal(okRes.data.ok, true);
      assert.equal(okRes.data.places.length, 2);
    } finally {
      inst.engine.shutdown();
      await new Promise((r) => inst.server.close(r));
    }
  });

  it('R2/R5: static source check confirms phone calls and automated voice call symbols are removed from SOS flows across server, frontend & android-service', async () => {
    const ghostSrc = await fs.readFile(path.join(ROOT_DIR, 'server/ghostDispatch.js'), 'utf8');
    for (const forbidden of [
      'voice_call',
      'Calls.json',
      'sendTwilioVoiceCall',
      'DEFAULT_VOICE_TWIML',
      'CALL_PHONE',
      'ACTION_CALL',
      'ACTION_DIAL',
      'tel:'
    ]) {
      assert.ok(!ghostSrc.includes(forbidden), `server/ghostDispatch.js must not contain "${forbidden}"`);
    }

    for (const serverRel of ['server/index.js', 'server/escalationEngine.js']) {
      const serverSrc = await fs.readFile(path.join(ROOT_DIR, serverRel), 'utf8');
      for (const forbidden of ['voice_call', 'Calls.json', 'CALL_PHONE', 'ACTION_CALL', 'ACTION_DIAL', 'tel:']) {
        assert.ok(!serverSrc.includes(forbidden), `${serverRel} must not contain "${forbidden}"`);
      }
    }

    const appJsSrc = await fs.readFile(path.join(ROOT_DIR, 'public/js/app.js'), 'utf8');
    for (const forbidden of [
      'CALL_PHONE',
      'ACTION_CALL',
      'ACTION_DIAL',
      'tel:',
      'voice_call',
      'Calls.json',
      'placeEmergencyVoiceCall',
      'makeCall'
    ]) {
      assert.ok(!appJsSrc.includes(forbidden), `public/js/app.js must not contain "${forbidden}"`);
    }

    const androidFiles = [
      'android-service/app/src/main/AndroidManifest.xml',
      'android-service/app/src/main/java/com/chaitanya/guardian/MainActivity.kt',
      'android-service/app/src/main/java/com/chaitanya/guardian/ChaitanyaWakeService.kt',
      'android-service/app/src/main/java/com/chaitanya/guardian/BootReceiver.kt'
    ];
    for (const rel of androidFiles) {
      const content = await fs.readFile(path.join(ROOT_DIR, rel), 'utf8');
      for (const forbidden of ['CALL_PHONE', 'ACTION_CALL', 'ACTION_DIAL', 'tel:', 'voice_call', 'Calls.json', 'placeEmergencyVoiceCall']) {
        assert.ok(!content.includes(forbidden), `${rel} must not contain ${forbidden}`);
      }
    }
  });

  it('R3: static source check confirms Android background wake detection (BootReceiver, ResQnetWakeService, MainActivity, AndroidManifest)', async () => {
    const manifestSrc = await fs.readFile(path.join(ROOT_DIR, 'android-service/app/src/main/AndroidManifest.xml'), 'utf8');
    for (const required of [
      'ResQnetWakeService',
      'android:stopWithTask="false"',
      'android:foregroundServiceType="microphone"',
      'BOOT_COMPLETED',
      'LOCKED_BOOT_COMPLETED',
      'USER_UNLOCKED',
      'MY_PACKAGE_REPLACED',
      'FOREGROUND_SERVICE_MICROPHONE',
      'WAKE_LOCK',
      'RECEIVE_BOOT_COMPLETED'
    ]) {
      assert.ok(manifestSrc.includes(required), `AndroidManifest.xml must declare "${required}"`);
    }

    const bootSrc = await fs.readFile(path.join(ROOT_DIR, 'android-service/app/src/main/java/com/chaitanya/guardian/BootReceiver.kt'), 'utf8');
    for (const required of [
      'ResQnetWakeService',
      'ACTION_BOOT_COMPLETED',
      'ACTION_USER_UNLOCKED',
      'ACTION_MY_PACKAGE_REPLACED',
      'KEY_SERVICE_ENABLED',
      'ForegroundServiceStartNotAllowedException',
      'NotificationCompat'
    ]) {
      assert.ok(bootSrc.includes(required), `BootReceiver.kt must include "${required}"`);
    }

    const serviceSrc = await fs.readFile(path.join(ROOT_DIR, 'android-service/app/src/main/java/com/chaitanya/guardian/ChaitanyaWakeService.kt'), 'utf8');
    for (const required of [
      'class ResQnetWakeService',
      'PARTIAL_WAKE_LOCK',
      'FOREGROUND_SERVICE_TYPE_MICROPHONE',
      'onTaskRemoved',
      'KEY_SERVICE_ENABLED',
      'postArmToServer',
      '/api/auth/refresh',
      '/api/arm',
      'sendDirectSimSms'
    ]) {
      assert.ok(serviceSrc.includes(required), `ChaitanyaWakeService.kt must include "${required}"`);
    }
    const onTaskMatch = serviceSrc.match(/override fun onTaskRemoved[\s\S]*?override fun onDestroy/);
    assert.ok(onTaskMatch && onTaskMatch[0].includes('KEY_SERVICE_ENABLED'), 'ChaitanyaWakeService.kt onTaskRemoved must check KEY_SERVICE_ENABLED');

    const mainSrc = await fs.readFile(path.join(ROOT_DIR, 'android-service/app/src/main/java/com/chaitanya/guardian/MainActivity.kt'), 'utf8');
    for (const required of [
      'ResQnetWakeService',
      'ResQnetBridge',
      'saveConfig',
      'triggerSosNow',
      'syncAuthCookies',
      '/api/auth'
    ]) {
      assert.ok(mainSrc.includes(required), `MainActivity.kt must include "${required}"`);
    }
  });

  it('R6/Security: GET /api/track/:token omits ntfyTopic/secrets and RestQuery.execute preserves PostgREST error code', async () => {
    const inst = await startTestServer({ storePath: null });
    try {
      const armRes = await api(inst.baseUrl, '/api/arm', {
        method: 'POST',
        body: {
          source: 'wake_phrase',
          ntfyTopic: 'secret-guardian-topic',
          location: { lat: 28.6139, lng: 77.2090, accuracy: 10 }
        }
      });
      assert.equal(armRes.status, 200);

      const trackRes = await api(inst.baseUrl, `/api/track/${armRes.data.token}`);
      assert.equal(trackRes.status, 200);
      assert.equal(trackRes.data.ok, true);
      assert.equal('ntfyTopic' in trackRes.data, false);
      assert.equal('contacts' in trackRes.data, false);
      const serialized = JSON.stringify(trackRes.data);
      assert.ok(!serialized.includes('secret-guardian-topic'));
      assert.ok(!serialized.includes('SUPABASE_SERVICE_ROLE_KEY'));
    } finally {
      inst.engine.shutdown();
      await new Promise((r) => inst.server.close(r));
    }

    // Verify RestQuery.execute() preserves error.code (e.g. PGRST204)
    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevFetch = globalThis.fetch;
    try {
      process.env.SUPABASE_URL = 'https://mock-supabase.local';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      globalThis.fetch = async () => ({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ code: 'PGRST204', message: "Could not find the 'ntfy_topic' column of 'profiles' in the schema cache" })
      });
      const admin = getSupabaseAdmin();
      const { data, error } = await admin.from('profiles').select('wake_phrase,ntfy_topic').eq('id', 'u1').maybeSingle();
      assert.equal(data, null);
      assert.equal(error.status, 400);
      assert.equal(error.code, 'PGRST204');
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    }
  });

  it('Regression: GET /api/track/:token in mocked Supabase mode executes RestQuery.in() cleanly and returns initialLocation/currentLocation', async () => {
    const prevAllowTestAuth = process.env.ALLOW_INSECURE_TEST_AUTH;
    const prevUrl = process.env.SUPABASE_URL;
    const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAnonKey = process.env.SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;

    const supabaseUrls = [];
    let supaServer;
    let supaEngine;

    try {
      process.env.ALLOW_INSECURE_TEST_AUTH = 'false';
      process.env.SUPABASE_URL = 'https://mock-supabase.local';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      process.env.SUPABASE_ANON_KEY = 'mock-anon-key';

      globalThis.fetch = async (url, init) => {
        const strUrl = String(url);
        if (strUrl.startsWith('https://mock-supabase.local/rest/v1/')) {
          supabaseUrls.push(strUrl);
          if (strUrl.includes('/rest/v1/sos_sessions')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify([
                  {
                    id: 'sess-uuid-1',
                    token: 'tok-supa-track-123456',
                    status: 'ACTIVE',
                    tier: 'TIER_1_SILENT_WATCH',
                    latitude: 28.6201,
                    longitude: 77.2155,
                    accuracy_m: 11,
                    created_at: '2026-12-09T18:00:00.000Z',
                    updated_at: '2026-12-09T18:05:00.000Z'
                  }
                ])
            };
          }
          if (strUrl.includes('/rest/v1/sos_events')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify([
                  {
                    event_type: 'SOS_ARMED',
                    payload: { location: { lat: 28.6139, lng: 77.209, accuracy: 10 } },
                    created_at: '2026-12-09T18:00:00.000Z'
                  },
                  {
                    event_type: 'LOCATION_UPDATE',
                    payload: { location: { lat: 28.6201, lng: 77.2155, accuracy: 11 } },
                    created_at: '2026-12-09T18:05:00.000Z'
                  }
                ])
            };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify([]) };
        }
        return prevFetch(url, init);
      };

      ({ server: supaServer, engine: supaEngine } = await startTestServer({ storePath: null }));
      const { port } = supaServer.address();
      const supaBaseUrl = `http://127.0.0.1:${port}`;

      const trackRes = await api(supaBaseUrl, '/api/track/tok-supa-track-123456');
      assert.equal(trackRes.status, 200);
      assert.equal(trackRes.data.ok, true);
      assert.equal(trackRes.data.token, 'tok-supa-track-123456');
      assert.deepEqual(trackRes.data.initialLocation, { lat: 28.6139, lng: 77.209, accuracy: 10 });
      assert.deepEqual(trackRes.data.currentLocation, { lat: 28.6201, lng: 77.2155, accuracy: 11 });
      assert.equal(trackRes.data.locationHistory.length, 2);

      const eventsQueryUrl = supabaseUrls.find((u) => u.includes('/rest/v1/sos_events'));
      assert.ok(eventsQueryUrl, 'Expected sos_events query to Supabase REST');
      assert.match(eventsQueryUrl, /event_type=in\.\(SOS_ARMED,LOCATION_UPDATE\)/);
    } finally {
      if (supaEngine) supaEngine.shutdown();
      if (supaServer) await new Promise((r) => supaServer.close(r));
      globalThis.fetch = prevFetch;
      if (prevAllowTestAuth === undefined) delete process.env.ALLOW_INSECURE_TEST_AUTH;
      else process.env.ALLOW_INSECURE_TEST_AUTH = prevAllowTestAuth;
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      if (prevAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
      else process.env.SUPABASE_ANON_KEY = prevAnonKey;
    }
  });

  it('Bug 1: resolvePublicBaseUrl resolves PUBLIC_BASE_URL -> forwarded headers -> VERCEL_* -> localhost, and ntfy Click + SMS ?track= use live HTTPS URL', async () => {
    const prevPublic = process.env.PUBLIC_BASE_URL;
    const prevVercelProd = process.env.VERCEL_PROJECT_PRODUCTION_URL;
    const prevVercelUrl = process.env.VERCEL_URL;

    try {
      delete process.env.PUBLIC_BASE_URL;
      delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
      delete process.env.VERCEL_URL;

      // 1. Default fallback
      assert.equal(resolvePublicBaseUrl(), 'http://localhost:3000');

      // 2. VERCEL_URL fallback (without protocol)
      process.env.VERCEL_URL = 'resqnet-preview.vercel.app';
      assert.equal(resolvePublicBaseUrl(), 'https://resqnet-preview.vercel.app');

      // 3. VERCEL_PROJECT_PRODUCTION_URL takes precedence over VERCEL_URL
      process.env.VERCEL_PROJECT_PRODUCTION_URL = 'resqnet.vercel.app';
      assert.equal(resolvePublicBaseUrl(), 'https://resqnet.vercel.app');

      // 4. Request headers (x-forwarded-proto + x-forwarded-host) take precedence over VERCEL_*
      assert.equal(
        resolvePublicBaseUrl({
          req: {
            headers: {
              'x-forwarded-proto': 'https',
              'x-forwarded-host': 'guardian.resqnet.app'
            }
          }
        }),
        'https://guardian.resqnet.app'
      );

      // 5. PUBLIC_BASE_URL takes precedence over everything
      process.env.PUBLIC_BASE_URL = 'https://override.resqnet.org/';
      assert.equal(
        resolvePublicBaseUrl({
          req: { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'guardian.resqnet.app' } }
        }),
        'https://override.resqnet.org'
      );

      // 6. End-to-end /api/arm with x-forwarded-* headers and PUBLIC_BASE_URL unset
      delete process.env.PUBLIC_BASE_URL;
      const ntfyCalls = [];
      const inst = await startTestServer({
        storePath: null,
        ntfyEnabled: true,
        fetchImpl: async (url, init) => {
          ntfyCalls.push({ url: String(url), headers: init?.headers || {}, body: init?.body });
          return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
        }
      });

      try {
        const armRes = await fetch(`${inst.baseUrl}/api/arm`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'resqnet-live.vercel.app'
          },
          body: JSON.stringify({
            source: 'wake_phrase',
            ntfyTopic: 'resqnet-vercel-test',
            contacts: {
              circle1: [{ name: 'Guardian', phone: '+919876543210', sms: true }],
              circle2: [],
              additional: []
            },
            location: { lat: 28.6139, lng: 77.209 }
          })
        });
        assert.equal(armRes.status, 200);
        const armData = await armRes.json();
        const expectedTrackUrl = `https://resqnet-live.vercel.app/?track=${encodeURIComponent(armData.token)}`;

        assert.equal(ntfyCalls.length, 1);
        assert.equal(ntfyCalls[0].headers.Click, expectedTrackUrl);

        const logsRes = await api(inst.baseUrl, `/api/logs/${armData.token}`);
        assert.equal(logsRes.status, 200);
        const smsLog = logsRes.data.dispatches.find((d) => d.channel === 'sms');
        assert.ok(smsLog, 'Expected SMS dispatch log');
        assert.ok(smsLog.payload.message.includes(expectedTrackUrl), `Expected SMS message to include ${expectedTrackUrl}`);
        assert.equal(smsLog.payload.trackUrl, expectedTrackUrl);
      } finally {
        inst.engine.shutdown();
        await new Promise((r) => inst.server.close(r));
      }
    } finally {
      if (prevPublic === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = prevPublic;
      if (prevVercelProd === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
      else process.env.VERCEL_PROJECT_PRODUCTION_URL = prevVercelProd;
      if (prevVercelUrl === undefined) delete process.env.VERCEL_URL;
      else process.env.VERCEL_URL = prevVercelUrl;
    }
  });

  it('Bug 2: Serverless lambda hydrates missing session from Supabase sos_sessions for heartbeat, stream, simulate-heartbeat-loss, ble-witness, escalate, and disarm', async () => {
    const prevAllowTestAuth = process.env.ALLOW_INSECURE_TEST_AUTH;
    const prevUrl = process.env.SUPABASE_URL;
    const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAnonKey = process.env.SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;

    const sessionToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const sessionState = {
      id: 'supa-sess-uuid-1',
      token: sessionToken,
      user_id: 'user-123',
      status: 'ACTIVE',
      tier: 'TIER_1_SILENT_WATCH',
      source: 'wake_phrase',
      latitude: 28.6139,
      longitude: 77.209,
      accuracy_m: 12,
      last_heartbeat_at: '2026-12-10T01:00:00.000Z',
      next_deadline_at: '2026-12-10T01:00:30.000Z',
      created_at: '2026-12-10T01:00:00.000Z',
      updated_at: '2026-12-10T01:00:00.000Z',
      ended_at: null
    };
    const recordedEvents = [];
    const sessionPatches = [];

    let lambdaBServer;
    let lambdaBEngine;

    try {
      process.env.ALLOW_INSECURE_TEST_AUTH = 'false';
      process.env.SUPABASE_URL = 'https://mock-supabase.local';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      process.env.SUPABASE_ANON_KEY = 'mock-anon-key';

      globalThis.fetch = async (url, init = {}) => {
        const strUrl = String(url);
        const method = (init.method || 'GET').toUpperCase();

        if (strUrl === 'https://mock-supabase.local/auth/v1/user') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ id: 'user-123', phone: '+919876543210' })
          };
        }

        if (strUrl.startsWith('https://mock-supabase.local/rest/v1/')) {
          const body = init.body ? JSON.parse(init.body) : null;

          if (strUrl.includes('/rest/v1/sos_sessions')) {
            if (method === 'GET') {
              return { ok: true, status: 200, text: async () => JSON.stringify([{ ...sessionState }]) };
            }
            if (method === 'PATCH') {
              sessionPatches.push(body);
              Object.assign(sessionState, body);
              return { ok: true, status: 200, text: async () => JSON.stringify([{ ...sessionState }]) };
            }
          }

          if (strUrl.includes('/rest/v1/sos_events')) {
            if (method === 'POST') {
              recordedEvents.push(body);
              return { ok: true, status: 201, text: async () => JSON.stringify([body]) };
            }
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify([
                  {
                    event_type: 'SOS_ARMED',
                    payload: { location: { lat: 28.6139, lng: 77.209, accuracy: 12 }, ntfyTopic: 'resqnet-lambda-test' },
                    created_at: '2026-12-10T01:00:00.000Z'
                  }
                ])
            };
          }

          if (strUrl.includes('/rest/v1/emergency_contacts')) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify([
                  { id: 'c1', name: 'Maa', phone: '+919876543211', whatsapp_enabled: true, sms_enabled: true, circle: 1 }
                ])
            };
          }

          if (strUrl.includes('/rest/v1/profiles')) {
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify([{ wake_phrase: 'Check the blue notebook', ntfy_topic: 'resqnet-lambda-test' }])
            };
          }

          return { ok: true, status: 200, text: async () => JSON.stringify([]) };
        }

        return prevFetch(url, init);
      };

      // Lambda B starts with a completely empty in-memory sessions Map
      ({ server: lambdaBServer, engine: lambdaBEngine } = await startTestServer({ storePath: null }));
      const { port } = lambdaBServer.address();
      const lambdaBUrl = `http://127.0.0.1:${port}`;
      const authHeaders = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer mock-jwt-token'
      };

      // 1. /api/heartbeat hydrates session from Supabase and persists location update
      const hbRes = await fetch(`${lambdaBUrl}/api/heartbeat`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ token: sessionToken, location: { lat: 28.6200, lng: 77.2150, accuracy: 8 } })
      });
      assert.equal(hbRes.status, 200);
      const hbData = await hbRes.json();
      assert.equal(hbData.ok, true);
      assert.equal(hbData.currentLocation.lat, 28.62);

      // 2. /api/stream on a fresh lambda (simulate by testing another fresh instance)
      const lambdaC = await startTestServer({ storePath: null });
      try {
        const lambdaCUrl = `http://127.0.0.1:${lambdaC.server.address().port}`;
        const streamRes = await fetch(`${lambdaCUrl}/api/stream`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ token: sessionToken, iv: 'iv-hex', ciphertext: 'cipher-hex', threatScore: 91 })
        });
        assert.equal(streamRes.status, 200);

        // 3. /api/simulate-heartbeat-loss on fresh lambda D
        const lambdaD = await startTestServer({ storePath: null });
        try {
          const lambdaDUrl = `http://127.0.0.1:${lambdaD.server.address().port}`;
          const lossRes = await fetch(`${lambdaDUrl}/api/simulate-heartbeat-loss`, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ token: sessionToken, missedCount: 2 })
          });
          assert.equal(lossRes.status, 200);
          const lossData = await lossRes.json();
          assert.equal(lossData.tier, 'TIER_2_ACTIVE_ESCALATION');
          assert.equal(sessionState.tier, 'TIER_2_ACTIVE_ESCALATION');
        } finally {
          lambdaD.engine.shutdown();
          await new Promise((r) => lambdaD.server.close(r));
        }
      } finally {
        lambdaC.engine.shutdown();
        await new Promise((r) => lambdaC.server.close(r));
      }

      // 4. /api/ble-witness on fresh lambda E using victimTokenHash prefix
      const lambdaE = await startTestServer({ storePath: null });
      try {
        const lambdaEUrl = `http://127.0.0.1:${lambdaE.server.address().port}`;
        const bleRes = await fetch(`${lambdaEUrl}/api/ble-witness`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            victimTokenHash: sessionToken.slice(0, 16),
            threatScore: 95,
            witnessId: 'witness-lambda-e',
            witnessGps: { lat: 28.621, lng: 77.216 }
          })
        });
        assert.equal(bleRes.status, 200);
        const bleData = await bleRes.json();
        assert.equal(bleData.token, sessionToken);
        assert.equal(bleData.tier, 'TIER_2_ACTIVE_ESCALATION');
      } finally {
        lambdaE.engine.shutdown();
        await new Promise((r) => lambdaE.server.close(r));
      }

      // 5. /api/escalate and /api/disarm on fresh lambda F
      const lambdaF = await startTestServer({ storePath: null });
      try {
        const lambdaFUrl = `http://127.0.0.1:${lambdaF.server.address().port}`;
        const escRes = await fetch(`${lambdaFUrl}/api/escalate`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ token: sessionToken, tier: 'TIER_3_CRITICAL', reason: 'CROSS_LAMBDA_ESCALATE' })
        });
        assert.equal(escRes.status, 200);
        const escData = await escRes.json();
        assert.equal(escData.tier, 'TIER_3_CRITICAL');
        assert.equal(sessionState.tier, 'TIER_3_CRITICAL');

        const disarmRes = await fetch(`${lambdaFUrl}/api/disarm`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ token: sessionToken, reason: 'CROSS_LAMBDA_DISARM' })
        });
        assert.equal(disarmRes.status, 200);
        const disarmData = await disarmRes.json();
        assert.equal(disarmData.tier, 'DISARMED');
        assert.equal(sessionState.status, 'CLOSED');
        assert.equal(sessionState.tier, 'DISARMED');
      } finally {
        lambdaF.engine.shutdown();
        await new Promise((r) => lambdaF.server.close(r));
      }

      assert.ok(recordedEvents.some((e) => e.event_type === 'LOCATION_UPDATE'));
      assert.ok(recordedEvents.some((e) => e.event_type === 'ENCRYPTED_LOCATION_STREAM'));
      assert.ok(recordedEvents.some((e) => e.event_type === 'HEARTBEAT_LOSS_SIMULATED'));
      assert.ok(recordedEvents.some((e) => e.event_type === 'BLE_WITNESS_RELAY'));
      assert.ok(recordedEvents.some((e) => e.event_type === 'SOS_ESCALATED'));
    } finally {
      if (lambdaBEngine) lambdaBEngine.shutdown();
      if (lambdaBServer) await new Promise((r) => lambdaBServer.close(r));
      globalThis.fetch = prevFetch;
      if (prevAllowTestAuth === undefined) delete process.env.ALLOW_INSECURE_TEST_AUTH;
      else process.env.ALLOW_INSECURE_TEST_AUTH = prevAllowTestAuth;
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      if (prevAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
      else process.env.SUPABASE_ANON_KEY = prevAnonKey;
    }
  });

  it('Config endpoints use req.supabase and handle permission denied (42501) on profiles gracefully', async () => {
    const prevAllowTestAuth = process.env.ALLOW_INSECURE_TEST_AUTH;
    const prevUrl = process.env.SUPABASE_URL;
    const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAnonKey = process.env.SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;

    const profileAuthHeaders = [];
    let srv;
    let eng;

    try {
      process.env.ALLOW_INSECURE_TEST_AUTH = 'false';
      process.env.SUPABASE_URL = 'https://mock-supabase.local';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
      process.env.SUPABASE_ANON_KEY = 'mock-anon-key';

      globalThis.fetch = async (url, init = {}) => {
        const strUrl = String(url);
        if (strUrl === 'https://mock-supabase.local/auth/v1/user') {
          return { ok: true, status: 200, json: async () => ({ id: 'user-rls-1', phone: '+919876543210' }) };
        }
        if (strUrl.includes('/rest/v1/profiles')) {
          profileAuthHeaders.push(init.headers?.Authorization || '');
          return {
            ok: false,
            status: 403,
            text: async () => JSON.stringify({ code: '42501', message: 'permission denied for table profiles' })
          };
        }
        if (strUrl.includes('/rest/v1/rpc/replace_emergency_contacts')) {
          return { ok: true, status: 200, text: async () => JSON.stringify(null) };
        }
        if (strUrl.includes('/rest/v1/emergency_contacts')) {
          return { ok: true, status: 200, text: async () => JSON.stringify([]) };
        }
        return prevFetch(url, init);
      };

      ({ server: srv, engine: eng } = await startTestServer({ storePath: null }));
      const base = `http://127.0.0.1:${srv.address().port}`;
      const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer user-jwt-123' };

      const getRes = await fetch(`${base}/api/config`, { headers });
      const getData = await getRes.json();
      assert.equal(getRes.status, 200, JSON.stringify(getData));
      assert.equal(getData.ok, true);

      const postRes = await fetch(`${base}/api/config`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          wakePhrase: 'Check the blue notebook',
          ntfyTopic: 'resqnet-rls-test',
          contacts: { circle1: [{ name: 'Maa', phone: '+919876543211', sms: true }], circle2: [], additional: [] }
        })
      });
      const postData = await postRes.json();
      assert.equal(postRes.status, 200, JSON.stringify(postData));
      assert.equal(postData.ok, true);
      assert.equal(postData.config.ntfyTopic, 'resqnet-rls-test');
      assert.ok(profileAuthHeaders.includes('Bearer user-jwt-123'), 'Expected req.supabase to send user JWT');
    } finally {
      if (eng) eng.shutdown();
      if (srv) await new Promise((r) => srv.close(r));
      globalThis.fetch = prevFetch;
      if (prevAllowTestAuth === undefined) delete process.env.ALLOW_INSECURE_TEST_AUTH;
      else process.env.ALLOW_INSECURE_TEST_AUTH = prevAllowTestAuth;
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      if (prevAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
      else process.env.SUPABASE_ANON_KEY = prevAnonKey;
    }
  });

  it('Security: seals otpToken with AES-256-GCM + hashed OTP, rejects wrong OTP, and emits security headers', async () => {
    const prevAllowTestAuth = process.env.ALLOW_INSECURE_TEST_AUTH;
    const prevUrl = process.env.SUPABASE_URL;
    const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevAnonKey = process.env.SUPABASE_ANON_KEY;
    let srv;
    let eng;
    try {
      process.env.ALLOW_INSECURE_TEST_AUTH = 'false';
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_ANON_KEY;

      const built = createApp({
        publicBaseUrl: 'https://resqnet-safety.vercel.app',
        ntfyEnabled: false
      });
      eng = built.engine;
      srv = built.app.listen(0);
      await new Promise((r) => srv.once('listening', r));
      const { port } = srv.address();
      const base = `http://127.0.0.1:${port}`;

      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer');

      const regRes = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Test Security User',
          phone: '+919876540001',
          password: 'SuperSecretPassword!1'
        })
      });
      assert.equal(regRes.status, 201);

      const forgotRes = await fetch(`${base}/api/auth/forgot-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: '+919876540001' })
      });
      const forgotData = await forgotRes.json();
      assert.equal(forgotRes.status, 200);
      assert.ok(String(forgotData.otpToken || '').startsWith('v1.'), 'Expected AES-256-GCM sealed v1 token');
      const parts = forgotData.otpToken.split('.');
      assert.equal(parts.length, 4);
      const decodedSegments = parts.map((p) => Buffer.from(p, 'base64url').toString('utf8')).join(' ');
      assert.ok(!decodedSegments.includes('"otp"'), 'otpToken must never leak plaintext otp');
      assert.ok(!decodedSegments.includes('SuperSecretPassword'), 'otpToken must never leak password');

      const wrongReset = await fetch(`${base}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ otpToken: forgotData.otpToken, otp: '000000', newPassword: 'NewPassword123' })
      });
      assert.equal(wrongReset.status, 400);
    } finally {
      if (eng) eng.shutdown();
      if (srv) await new Promise((r) => srv.close(r));
      if (prevAllowTestAuth === undefined) delete process.env.ALLOW_INSECURE_TEST_AUTH;
      else process.env.ALLOW_INSECURE_TEST_AUTH = prevAllowTestAuth;
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      if (prevAnonKey === undefined) delete process.env.SUPABASE_ANON_KEY;
      else process.env.SUPABASE_ANON_KEY = prevAnonKey;
    }
  });
});
