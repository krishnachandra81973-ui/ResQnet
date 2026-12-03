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

export function formatE164(raw) {
  if (!raw) return '';
  const cleaned = String(raw).replace(/[^\d+]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) return cleaned;
  if (cleaned.length === 10) return `+91${cleaned}`;
  return `+${cleaned}`;
}

function isTwilioWhatsAppConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    (process.env.TWILIO_WHATSAPP_FROM || process.env.TWILIO_FROM_NUMBER)
  );
}

function isMetaWhatsAppConfigured() {
  return Boolean(
    process.env.WHATSAPP_CLOUD_TOKEN &&
    process.env.WHATSAPP_PHONE_NUMBER_ID
  );
}

function isCallMeBotConfigured() {
  return Boolean(process.env.CALLMEBOT_APIKEY);
}

function getDeliveryMode(channel) {
  if (channel === 'whatsapp') {
    if (isMetaWhatsAppConfigured()) return 'live_meta_whatsapp';
    if (isTwilioWhatsAppConfigured()) return 'live_twilio_whatsapp';
    if (isCallMeBotConfigured()) return 'live_callmebot_whatsapp';
  }
  if (isTwilioWhatsAppConfigured()) return 'live_twilio_sms';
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

/**
 * Actually sends WhatsApp messages via Twilio WhatsApp Sandbox/API or Meta Cloud API
 * when credentials are present in environment variables.
 */
export async function deliverExternalWhatsApp(logs = []) {
  const whatsappLogs = (logs || []).filter((l) => l.channel === 'whatsapp');
  if (!whatsappLogs.length) return;

  const useMeta = isMetaWhatsAppConfigured();
  const useTwilio = isTwilioWhatsAppConfigured();
  const useCallMeBot = isCallMeBotConfigured();
  if (!useMeta && !useTwilio && !useCallMeBot) return;

  await Promise.all(
    whatsappLogs.map(async (entry) => {
      const toE164 = formatE164(entry.recipient);
      const bodyText = entry.payload?.message || entry.payload?.body || 'help me now';
      if (!toE164) return;

      try {
        if (useMeta) {
          const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
          const res = await fetch(`https://graph.facebook.com/v19.0/${phoneId}/messages`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${process.env.WHATSAPP_CLOUD_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              to: toE164.replace(/^\+/, ''),
              type: 'text',
              text: { body: bodyText }
            })
          });
          entry.status = res.ok ? 'SENT_WHATSAPP_META' : `META_HTTP_${res.status}`;
        } else if (useTwilio) {
          const sid = process.env.TWILIO_ACCOUNT_SID;
          const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
          const rawFrom = process.env.TWILIO_WHATSAPP_FROM || process.env.TWILIO_FROM_NUMBER;
          const fromWa = rawFrom.startsWith('whatsapp:') ? rawFrom : `whatsapp:${formatE164(rawFrom)}`;
          const toWa = `whatsapp:${toE164}`;
          const form = new URLSearchParams({ From: fromWa, To: toWa, Body: bodyText });
          const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${auth}`,
              'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: form.toString()
          });
          entry.status = res.ok ? 'SENT_WHATSAPP_TWILIO' : `TWILIO_HTTP_${res.status}`;
        } else if (useCallMeBot) {
          const targetPhone = process.env.CALLMEBOT_PHONE ? formatE164(process.env.CALLMEBOT_PHONE) : toE164;
          const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(targetPhone)}&text=${encodeURIComponent(bodyText)}&apikey=${encodeURIComponent(process.env.CALLMEBOT_APIKEY)}`;
          const res = await fetch(url, { method: 'GET' });
          entry.status = res.ok ? 'SENT_WHATSAPP_CALLMEBOT' : `CALLMEBOT_HTTP_${res.status}`;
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
