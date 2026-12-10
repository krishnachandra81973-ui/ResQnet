import crypto from 'node:crypto';

/**
 * Server-side Ghost Dispatch engine.
 * Dispatches SMS, Email, Security Webhook, and ntfy.sh alerts from the server
 * so zero messages or sent-folder traces appear on the victim's phone.
 */

const NATIVE_FETCH = globalThis.fetch;

function normalizeBaseUrl(raw) {
  if (raw == null) return '';
  let val = String(raw).trim();
  if (!val) return '';
  if (!/^https?:\/\//i.test(val)) {
    val = `https://${val}`;
  }
  return val.replace(/\/+$/, '');
}

function firstHeaderValue(val) {
  if (Array.isArray(val)) val = val[0];
  if (typeof val !== 'string') return '';
  return val.split(',')[0].trim();
}

export function resolvePublicBaseUrl({ explicitUrl, req, headers } = {}) {
  const envBase = normalizeBaseUrl(process.env.PUBLIC_BASE_URL);
  if (envBase) return envBase;

  const normalizedExplicit = normalizeBaseUrl(explicitUrl);
  if (normalizedExplicit) return normalizedExplicit;

  const hdrs = headers || req?.headers;
  if (hdrs && typeof hdrs === 'object') {
    const fwdHost = firstHeaderValue(hdrs['x-forwarded-host']);
    const host = fwdHost || firstHeaderValue(hdrs.host);
    if (host) {
      const fwdProto = firstHeaderValue(hdrs['x-forwarded-proto']);
      const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host);
      const proto = fwdProto || (isLocal ? 'http' : 'https');
      return `${proto}://${host}`.replace(/\/+$/, '');
    }
  }

  const vercelProd = normalizeBaseUrl(process.env.VERCEL_PROJECT_PRODUCTION_URL);
  if (vercelProd) return vercelProd;

  const vercelUrl = normalizeBaseUrl(process.env.VERCEL_URL);
  if (vercelUrl) return vercelUrl;

  return 'http://localhost:3000';
}

export function normalizeNtfyTopic(raw) {
  if (raw == null) return '';
  let val = String(raw).trim();
  val = val.replace(/^https?:\/\/ntfy\.sh\//i, '').replace(/^\/+|\/+$/g, '').trim();
  return val;
}

export function isValidNtfyTopic(topic) {
  if (!topic) return true;
  return /^[A-Za-z0-9_-]{1,64}$/.test(topic);
}

export function formatE164(raw) {
  if (!raw) return '';
  const cleaned = String(raw).replace(/[^\d+]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) return cleaned;
  if (cleaned.length === 10) return `+91${cleaned}`;
  return `+${cleaned}`;
}

function normalizeContactList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => {
      if (typeof entry === 'string') {
        return { name: entry, phone: entry, whatsapp: entry, email: null, smsEnabled: true };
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

function deduplicateContacts(lists) {
  const seenPhones = new Set();
  const seenEmails = new Set();
  const result = [];
  for (const contact of lists.flat()) {
    const normPhone = formatE164(contact.phone);
    const normEmail = String(contact.email || '').trim().toLowerCase();
    if (normPhone) {
      if (seenPhones.has(normPhone)) continue;
      seenPhones.add(normPhone);
    } else if (normEmail) {
      if (seenEmails.has(normEmail)) continue;
      seenEmails.add(normEmail);
    }
    result.push(contact);
  }
  return result;
}

export function getDeliveryMode(channel) {
  if (channel === 'ntfy') {
    return 'live_ntfy';
  }
  if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER) {
    if (channel === 'sms') return 'live_twilio_sms';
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

/**
 * Actually sends SMS via Twilio API and push alerts via ntfy.sh
 * when credentials or ntfy topics are present.
 */
export async function deliverExternalNotifications(logs = [], options = {}) {
  const outbound = (logs || []).filter(
    (l) => l.channel === 'sms' || l.channel === 'ntfy'
  );
  if (!outbound.length) return;
  const useTwilioSms = Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM_NUMBER);
  const hasInjectedFetch = typeof options.fetchImpl === 'function';
  const hasMockedGlobalFetch = globalThis.fetch !== NATIVE_FETCH;
  const fetchFn = hasInjectedFetch ? options.fetchImpl : globalThis.fetch;
  const allowNtfyInTest =
    process.env.NODE_ENV !== 'test' ||
    process.env.ALLOW_TEST_NTFY_FETCH === 'true' ||
    hasInjectedFetch ||
    hasMockedGlobalFetch ||
    Boolean(options.ntfyEnabled);

  await Promise.all(
    outbound.map(async (entry) => {
      try {
        if (entry.channel === 'ntfy') {
          const topic = normalizeNtfyTopic(entry.recipient || entry.payload?.topic);
          if (!topic || !isValidNtfyTopic(topic)) {
            entry.status = 'FAILED_INVALID_NTFY_TOPIC';
            return;
          }
          if (!allowNtfyInTest || typeof fetchFn !== 'function') {
            entry.status = 'SKIPPED_TEST_NTFY';
            return;
          }
          const headers = {
            Title: entry.payload?.title || (entry.tier === 'DISARMED' ? 'RESQNET SOS DISARMED' : `RESQNET SOS ALERT [${entry.tier}]`),
            Priority: entry.payload?.priority || (entry.tier === 'DISARMED' ? '3' : 'urgent'),
            Tags: entry.payload?.tags || (entry.tier === 'DISARMED' ? 'white_check_mark,resqnet' : 'rotating_light,sos,warning'),
            'Content-Type': 'text/plain; charset=utf-8'
          };
          const clickUrl = entry.payload?.click || entry.payload?.trackUrl;
          if (clickUrl) headers.Click = clickUrl;
          const bodyText = entry.payload?.body || entry.payload?.message || 'ResQnet emergency alert.';
          const res = await fetchFn(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
            method: 'POST',
            headers,
            body: bodyText,
            signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined
          });
          entry.status = res.ok ? 'SENT_NTFY' : `NTFY_HTTP_${res.status}`;
          return;
        }

        const toE164 = formatE164(entry.recipient);
        const bodyText = entry.payload?.message || entry.payload?.body || 'Emergency alert from ResQnet.';
        if (!toE164) {
          entry.status = 'FAILED_INVALID_RECIPIENT';
          return;
        }

        if (entry.channel === 'sms' && useTwilioSms) {
          const sid = process.env.TWILIO_ACCOUNT_SID;
          const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
          const form = new URLSearchParams({ From: process.env.TWILIO_FROM_NUMBER, To: toE164, Body: bodyText });
          const res = await fetchFn(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
            method: 'POST',
            headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form.toString()
          });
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
  const additional = normalizeContactList(config?.contacts?.additional);
  const allTargets = deduplicateContacts([circle1, circle2, additional]);
  const securityWebhook = config?.contacts?.securityWebhook || '';
  const rawNtfy = normalizeNtfyTopic(config?.ntfyTopic);
  const ntfyTopic = rawNtfy && isValidNtfyTopic(rawNtfy) ? rawNtfy : '';

  const baseUrl = resolvePublicBaseUrl({
    explicitUrl: context.publicBaseUrl || config?.publicBaseUrl,
    req: context.req,
    headers: context.headers
  });
  const dashboardUrl = `${baseUrl}/#guardian?token=${encodeURIComponent(session.token)}`;
  const trackUrl = `${baseUrl}/?track=${encodeURIComponent(session.token)}`;
  const loc = context.location || session.location || null;
  const hasLoc = loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng));
  const liveLocationUrl = hasLoc ? `https://www.google.com/maps?q=${Number(loc.lat)},${Number(loc.lng)}` : null;
  const helpNowMessage = liveLocationUrl
    ? `help me now — Live Location: ${liveLocationUrl}`
    : `help me now — Live encrypted feed: ${dashboardUrl}`;

  const emitNtfyLog = ({ title, priority, tags, body }) => {
    if (!ntfyTopic) return;
    logs.push(
      createLogEntry({
        token: session.token,
        tier,
        channel: 'ntfy',
        recipient: ntfyTopic,
        reason,
        payload: {
          topic: ntfyTopic,
          title,
          priority,
          tags,
          click: trackUrl,
          body,
          message: body,
          liveLocationUrl,
          trackUrl
        }
      })
    );
  };

  if (tier === 'TIER_1_SILENT_WATCH') {
    for (const contact of allTargets) {
      const alertText = `${helpNowMessage} | Live Track: ${trackUrl} (ResQnet emergency session ${session.token.slice(0, 8)} via ${session.source})`;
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
              message: alertText,
              body: alertText,
              liveLocationUrl,
              trackUrl
            }
          })
        );
      }
    }
    emitNtfyLog({
      title: `RESQNET SOS ALERT [${tier}]`,
      priority: 'urgent',
      tags: 'rotating_light,sos,warning',
      body: `help me now — Live Location: ${liveLocationUrl || 'Unavailable'}\nLive Track: ${trackUrl}`
    });
  } else if (tier === 'TIER_2_ACTIVE_ESCALATION') {
    const witnessNote = context.witnessGps
      ? ` Witness GPS: ${context.witnessGps.lat}, ${context.witnessGps.lng}.`
      : '';
    for (const contact of allTargets) {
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
    }
    emitNtfyLog({
      title: `RESQNET SOS ALERT [${tier}]`,
      priority: 'urgent',
      tags: 'rotating_light,sos,warning',
      body: `help me now — Live Location: ${liveLocationUrl || 'Unavailable'}\nReason: ${reason}.${witnessNote}\nLive Track: ${trackUrl}`
    });
  } else if (tier === 'TIER_3_CRITICAL') {
    for (const contact of allTargets) {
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
    emitNtfyLog({
      title: `RESQNET SOS ALERT [${tier}]`,
      priority: 'urgent',
      tags: 'rotating_light,sos,warning',
      body: `help me now — Live Location: ${liveLocationUrl || 'Unavailable'}\nCRITICAL SOS (${reason})\nLive Track: ${trackUrl}`
    });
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
    emitNtfyLog({
      title: 'RESQNET SOS DISARMED',
      priority: '3',
      tags: 'white_check_mark,resqnet',
      body: `ResQnet session ${session.token.slice(0, 8)} closed (${reason}). Victim marked safe.\nLive Track: ${trackUrl}`
    });
  }

  session.dispatches.push(...logs);
  return logs;
}
