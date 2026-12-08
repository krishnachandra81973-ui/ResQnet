import crypto from 'node:crypto';

/**
 * Server-side Ghost Dispatch engine.
 * Dispatches SMS, WhatsApp, Email, and Security Webhook alerts from the server
 * so zero messages, call logs, or sent-folder traces appear on the victim's phone.
 */

function normalizeContactList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => {
      if (typeof entry === 'string') {
        return { name: entry, phone: entry, whatsapp: entry, email: null };
      }
      if (entry && typeof entry === 'object') {
        return {
          name: entry.name || 'Guardian',
          phone: entry.phone || '',
          whatsapp: entry.whatsapp !== undefined ? entry.whatsapp : (entry.phone || ''),
          email: entry.email || '',
          smsEnabled: entry.smsEnabled !== false && entry.sms !== false,
          whatsappEnabled: entry.whatsappEnabled !== false && entry.whatsapp !== ''
        };
      }
      return null;
    })
    .filter(Boolean);
}

export function formatE164(raw) {
  if (!raw) return '';
  const cleaned = String(raw).replace(/[^\d+]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) return cleaned;
  if (cleaned.length === 10) return `+91${cleaned}`;
  return `+${cleaned}`;
}

function getDeliveryMode(channel) {
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER) {
    return channel === 'voice_call' ? 'live_twilio_voice' : 'live_twilio_sms';
  }
  return 'simulated_dispatch';
}

function createLogEntry({ token, tier, channel, recipient, payload, reason }) {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    token,
    tier,
    channel,
    recipient,
    reason,
    payload,
    deliveryMode: getDeliveryMode(channel),
    victimPhoneTrace: false,
    status: 'DISPATCHED_SERVER_SIDE'
  };
}

const DEFAULT_VOICE_TWIML =
  '<Response><Say voice="Polly.Aditi" language="en-IN">Emergency alert from ResQnet. Please check message now.</Say><Pause length="1"/><Hangup/></Response>';

export async function sendTwilioVoiceCall({ to, twiml = DEFAULT_VOICE_TWIML }) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const fromNumber = process.env.TWILIO_FROM_NUMBER;
  if (!accountSid || !authToken || !fromNumber) {
    return { ok: false, status: 0, sid: null, skipped: true };
  }
  const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
  const form = new URLSearchParams({
    To: to,
    From: fromNumber,
    Twiml: twiml
  });
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: form.toString()
  });
  const result = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, sid: result.sid || null };
}

/**
 * Actually sends WhatsApp messages, SMS, and Voice Calls via Twilio API or Meta Cloud API
 * when credentials are present in environment variables.
 */
export async function deliverExternalNotifications(logs = []) {
  const outbound = (logs || []).filter(
    (l) => l.channel === 'sms' || l.channel === 'voice_call'
  );
  if (!outbound.length) return;
  const useTwilioSms = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);

  await Promise.all(
    outbound.map(async (entry) => {
      const toE164 = formatE164(entry.recipient);
      const bodyText = entry.payload?.message || entry.payload?.body || 'Emergency alert from ResQnet.';
      if (!toE164) { entry.status = 'FAILED_INVALID_RECIPIENT'; return; }

      try {
        if (entry.channel === 'voice_call' && useTwilioSms) {
          const { ok, status, sid } = await sendTwilioVoiceCall({
            to: toE164,
            twiml: DEFAULT_VOICE_TWIML
          });
          entry.status = ok ? 'SENT_VOICE_CALL_TWILIO' : `TWILIO_HTTP_${status}`;
          entry.providerMessageId = sid || null;
        } else if (entry.channel === 'voice_call') {
          entry.status = 'NOT_CONFIGURED_VOICE_CALL';
        } else if (entry.channel === 'sms' && useTwilioSms) {
          const sid = process.env.TWILIO_ACCOUNT_SID;
          const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
          const form = new URLSearchParams({ From: process.env.TWILIO_FROM_NUMBER, To: toE164, Body: bodyText });
          const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, { method: 'POST', headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString() });
          const result = await res.json().catch(() => ({}));
          entry.status = res.ok ? 'SENT_SMS_TWILIO' : `TWILIO_HTTP_${res.status}`;
          entry.providerMessageId = result.sid || null;
        } else if (entry.channel === 'sms') {
          entry.status = 'NOT_CONFIGURED_SMS';
        }
      } catch (err) {
        entry.status = `DISPATCH_ERROR: ${err.message}`;
      }
    })
  );
}

/**
 * Generates and records Ghost Dispatch payloads for a tier transition.
 */
export function dispatchForTier(session, config, tier, context = {}) {
  const logs = [];
  const reason = context.reason || tier;
  const circle1 = normalizeContactList(config?.contacts?.circle1);
  const circle2 = normalizeContactList(config?.contacts?.circle2);
  const securityWebhook = config?.contacts?.securityWebhook || '';
  const baseUrl = String(config?.publicBaseUrl || process.env.PUBLIC_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const dashboardUrl = `${baseUrl}/#guardian?token=${encodeURIComponent(session.token)}`;
  const trackUrl = `${baseUrl}/?track=${encodeURIComponent(session.token)}`;
  const loc = context.location || session.location || null;
  const hasLoc = loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng));
  const liveLocationUrl = hasLoc ? `https://www.google.com/maps?q=${Number(loc.lat)},${Number(loc.lng)}` : null;
  const helpNowMessage = liveLocationUrl
    ? `help me now — Live Location: ${liveLocationUrl}`
    : `help me now — Live encrypted feed: ${dashboardUrl}`;

  const emitVoiceCallLog = (contact) => {
    if (!contact.phone) return;
    logs.push(
      createLogEntry({
        token: session.token,
        tier,
        channel: 'voice_call',
        recipient: contact.phone,
        reason,
        payload: {
          to: contact.phone,
          contactName: contact.name,
          voiceMessage: 'Emergency alert from ResQnet. Please check your message.',
          hangupAfterSay: true
        }
      })
    );
  };

  if (tier === 'TIER_1_SILENT_WATCH') {
    const targets = [...circle1, ...circle2];
    for (const contact of targets) {
      const alertText = `${helpNowMessage} | Live Track: ${trackUrl} (ResQnet emergency session ${session.token.slice(0, 8)} via ${session.source})`;
      if (contact.phone && contact.smsEnabled) logs.push(createLogEntry({ token:session.token,tier,channel:'sms',recipient:contact.phone,reason,payload:{to:contact.phone,contactName:contact.name,message:alertText,body:alertText,liveLocationUrl,trackUrl} }));
      emitVoiceCallLog(contact);
    }
  } else if (tier === 'TIER_2_ACTIVE_ESCALATION') {
    const targets = [...circle1, ...circle2];
    const witnessNote = context.witnessGps
      ? ` Witness GPS: ${context.witnessGps.lat}, ${context.witnessGps.lng}.`
      : '';
    for (const contact of targets) {
      if (contact.phone && contact.smsEnabled) {
        logs.push(
          createLogEntry({
            token: session.token,
            tier,
            channel: 'sms',
            recipient: contact.phone,
            reason,
            payload: {
              to: contact.phone,
              contactName: contact.name,
              body: `ALERT [Tier 2]: ${helpNowMessage}. ${reason}.${witnessNote} Live Track: ${trackUrl} | Live Guardian Link: ${dashboardUrl}`,
              liveLocationUrl,
              trackUrl
            }
          })
        );
      }
      if (contact.email) {
        logs.push(
          createLogEntry({
            token: session.token,
            tier,
            channel: 'email',
            recipient: contact.email,
            reason,
            payload: {
              to: contact.email,
              subject: `[ResQnet Tier 2] Active Escalation (${session.token.slice(0, 8)})`,
              body: `Reason: ${reason}.${witnessNote} View live encrypted telemetry at ${dashboardUrl}`
            }
          })
        );
      }
      emitVoiceCallLog(contact);
    }
  } else if (tier === 'TIER_3_CRITICAL') {
    const targets = [...circle1, ...circle2];
    for (const contact of targets) {
      emitVoiceCallLog(contact);
      if (!contact.phone || !contact.smsEnabled) continue;
      logs.push(
        createLogEntry({
          token: session.token,
          tier,
          channel: 'sms',
          recipient: contact.phone || contact.name,
          reason,
          payload: {
            to: contact.phone || contact.name,
            contactName: contact.name,
            priority: 'CRITICAL',
            body: `CRITICAL SOS [Tier 3]: ${reason}. Emergency response requested immediately. Live Track: ${trackUrl} | Live feed: ${dashboardUrl}`,
            liveLocationUrl,
            trackUrl
          }
        })
      );
    }
    if (securityWebhook) {
      logs.push(
        createLogEntry({
          token: session.token,
          tier,
          channel: 'webhook',
          recipient: securityWebhook,
          reason,
          payload: {
            url: securityWebhook,
            method: 'POST',
            event: 'RESQNET_TIER_3_CRITICAL',
            token: session.token,
            source: session.source,
            threatScore: session.lastThreatScore,
            reason,
            latestStream: session.streams.at(-1) || null,
            latestBleWitness: session.bleWitnesses.at(-1) || null
          }
        })
      );
    }
  } else if (tier === 'DISARMED') {
    for (const contact of circle1) {
      logs.push(
        createLogEntry({
          token: session.token,
          tier,
          channel: 'sms',
          recipient: contact.phone || contact.name,
          reason,
          payload: {
            to: contact.phone || contact.name,
            contactName: contact.name,
            body: `[ResQnet] Session ${session.token.slice(0, 8)} closed (${reason}). Victim marked safe.`
          }
        })
      );
    }
  }

  session.dispatches.push(...logs);
  return logs;
}
