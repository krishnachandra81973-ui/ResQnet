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
          whatsapp: entry.whatsapp || entry.phone || '',
          email: entry.email || ''
        };
      }
      return null;
    })
    .filter(Boolean);
}

function isTwilioConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_FROM_NUMBER
  );
}

function createLogEntry({ token, tier, channel, recipient, payload, reason }) {
  const twilioConfigured = isTwilioConfigured();
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    token,
    tier,
    channel,
    recipient,
    reason,
    payload,
    deliveryMode: twilioConfigured ? 'live_twilio_sms' : 'simulated_dispatch',
    victimPhoneTrace: false,
    status: 'DISPATCHED_SERVER_SIDE'
  };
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
  const dashboardUrl = `/#guardian?token=${session.token}`;
  const loc = context.location || session.location || null;
  const hasLoc = loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng));
  const liveLocationUrl = hasLoc ? `https://www.google.com/maps?q=${Number(loc.lat)},${Number(loc.lng)}` : null;
  const helpNowMessage = liveLocationUrl
    ? `help me now — Live Location: ${liveLocationUrl}`
    : `help me now — Live encrypted feed: ${dashboardUrl}`;

  if (tier === 'TIER_1_SILENT_WATCH') {
    const targets = [...circle1, ...circle2];
    for (const contact of targets) {
      logs.push(
        createLogEntry({
          token: session.token,
          tier,
          channel: 'whatsapp',
          recipient: contact.whatsapp || contact.phone || contact.name,
          reason,
          payload: {
            to: contact.whatsapp || contact.phone || contact.name,
            contactName: contact.name,
            message: `${helpNowMessage} (Covert session ${session.token.slice(0, 8)} via ${session.source})`,
            liveLocationUrl,
            silent: true
          }
        })
      );
    }
  } else if (tier === 'TIER_2_ACTIVE_ESCALATION') {
    const targets = [...circle1, ...circle2];
    const witnessNote = context.witnessGps
      ? ` Witness GPS: ${context.witnessGps.lat}, ${context.witnessGps.lng}.`
      : '';
    for (const contact of targets) {
      if (contact.phone) {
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
              body: `ALERT [Tier 2]: ${helpNowMessage}. ${reason}.${witnessNote} Live Guardian Link: ${dashboardUrl}`,
              liveLocationUrl
            }
          })
        );
      }
      if (contact.whatsapp || contact.phone) {
        logs.push(
          createLogEntry({
            token: session.token,
            tier,
            channel: 'whatsapp',
            recipient: contact.whatsapp || contact.phone,
            reason,
            payload: {
              to: contact.whatsapp || contact.phone,
              contactName: contact.name,
              message: `ALERT [Tier 2 - Active Escalation]: ${helpNowMessage}. ${reason}.${witnessNote} Open Guardian Dashboard: ${dashboardUrl}`,
              liveLocationUrl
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
              subject: `[Chaitanya Tier 2] Active Escalation (${session.token.slice(0, 8)})`,
              body: `Reason: ${reason}.${witnessNote} View live encrypted telemetry at ${dashboardUrl}`
            }
          })
        );
      }
    }
  } else if (tier === 'TIER_3_CRITICAL') {
    const targets = [...circle1, ...circle2];
    for (const contact of targets) {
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
            body: `CRITICAL SOS [Tier 3]: ${reason}. Emergency response requested immediately. Live feed: ${dashboardUrl}`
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
            event: 'CHAITANYA_TIER_3_CRITICAL',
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
          channel: 'whatsapp',
          recipient: contact.whatsapp || contact.phone || contact.name,
          reason,
          payload: {
            to: contact.whatsapp || contact.phone || contact.name,
            contactName: contact.name,
            message: `[Chaitanya] Session ${session.token.slice(0, 8)} closed (${reason}). Victim marked safe.`
          }
        })
      );
    }
  }

  session.dispatches.push(...logs);
  return logs;
}
