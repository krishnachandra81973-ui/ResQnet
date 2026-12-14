import crypto from 'node:crypto';
import express from 'express';
import nodemailer from 'nodemailer';
import {
  getServerSigningSecret,
  getSupabaseAnonConfig,
  getSupabaseAdmin,
  isSupabaseConfigured,
  requireAuth,
  signFallbackToken,
  verifyFallbackToken
} from './supabase.js';

const router = express.Router();
const fallbackUsers = new Map();

function formatE164(value) {
  const cleaned = String(value || '').replace(/[\s()-]/g, '');
  return /^\+[1-9]\d{7,14}$/.test(cleaned) ? cleaned : '';
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, expected] = String(storedHash || '').split(':');
  if (!salt || !expected) return false;
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(derived, 'hex'), Buffer.from(expected, 'hex'));
}

function fallbackUserId(phone) {
  return `fallback-${crypto.createHash('sha256').update(phone).digest('hex').slice(0, 24)}`;
}

function buildFallbackSession(user) {
  const expiresIn = 604800;
  const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
  const accessToken = signFallbackToken(user, expiresIn);
  const publicUser = { id: user.id, name: user.name, fullName: user.fullName, phone: user.phone };
  return {
    access_token: accessToken,
    refresh_token: accessToken,
    expires_in: expiresIn,
    expires_at: expiresAt,
    user: publicUser
  };
}
function setAuthCookies(res, session) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const sameSite = process.env.NODE_ENV === 'production' ? 'None' : 'Lax';
  const rawExpiresIn = Number(session.expires_in) || (session.expires_at ? Math.floor(Number(session.expires_at) - Date.now() / 1000) : 3600);
  const accessAge = Math.max(60, rawExpiresIn || 3600);
  res.setHeader('Set-Cookie', [
    `resqnet_access=${encodeURIComponent(session.access_token)}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${accessAge}${secure}`,
    `resqnet_refresh=${encodeURIComponent(session.refresh_token)}; HttpOnly; SameSite=${sameSite}; Path=/api/auth; Max-Age=2592000${secure}`
  ]);
}
function clearAuthCookies(res) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const sameSite = process.env.NODE_ENV === 'production' ? 'None' : 'Lax';
  res.setHeader('Set-Cookie', [
    `resqnet_access=; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=0${secure}`,
    `resqnet_refresh=; HttpOnly; SameSite=${sameSite}; Path=/api/auth; Max-Age=0${secure}`
  ]);
}
function cookie(req,name) { const part=String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(`${name}=`)); return part?decodeURIComponent(part.slice(name.length+1)):''; }
async function supabaseAuth(path, body) {
  const { url, key } = getSupabaseAnonConfig();
  const response = await fetch(`${url}/auth/v1/${path}`, {
    method: 'POST', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.msg || data.message || data.error_description || data.error || 'Authentication request failed.');
    error.statusCode = response.status; throw error;
  }
  return data;
}

async function supabaseAdminCreateUser({ phone, email, password, fullName }) {
  const { url, key } = getSupabaseAdmin();
  const payload = {
    phone,
    password,
    phone_confirm: true,
    user_metadata: { full_name: fullName }
  };
  if (email) {
    payload.email = email;
    payload.email_confirm = true;
  }
  const response = await fetch(`${url}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.msg || data.message || data.error_description || data.error || 'Account creation failed.');
    error.statusCode = response.status;
    throw error;
  }
  return data;
}

function isGmailOtpConfigured() {
  return Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD);
}

function getOtpKey() {
  return crypto.createHash('sha256').update(getServerSigningSecret()).digest();
}

function hashOtpCode(otp) {
  return crypto.createHmac('sha256', getOtpKey()).update(String(otp || '')).digest('base64url');
}

function verifyOtpCode(challenge, enteredOtp) {
  const expected = String(challenge?.otpHash || '');
  if (!expected || !enteredOtp) return false;
  const actual = hashOtpCode(enteredOtp);
  const expBuf = Buffer.from(expected, 'utf8');
  const actBuf = Buffer.from(actual, 'utf8');
  return expBuf.length === actBuf.length && crypto.timingSafeEqual(expBuf, actBuf);
}

function signEmailOtpChallenge(payload) {
  const { otp, ...rest } = payload || {};
  const data = {
    ...rest,
    ...(otp ? { otpHash: hashOtpCode(otp) } : {}),
    exp: Date.now() + 10 * 60 * 1000
  };
  const key = getOtpKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(data), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function verifyEmailOtpChallenge(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const encrypted = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', getOtpKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    const data = JSON.parse(decrypted.toString('utf8'));
    if (!data || Date.now() > Number(data.exp || 0)) return null;
    return data;
  } catch {
    return null;
  }
}

let cachedMailTransporter = null;
function getMailTransporter() {
  if (!cachedMailTransporter) {
    cachedMailTransporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      pool: true,
      maxConnections: 3,
      auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD
      }
    });
  }
  return cachedMailTransporter;
}

async function sendEmailOtp(email, otp) {
  const transporter = getMailTransporter();
  await transporter.sendMail({
    from: `"ResQnet Security" <${process.env.GMAIL_USER}>`,
    to: email,
    subject: 'Your ResQnet Verification OTP',
    text: `Your ResQnet verification code is: ${otp}\n\nThis code expires in 10 minutes.`,
    html: `<div style="font-family:sans-serif;padding:16px"><h2>ResQnet Verification</h2><p>Your 6-digit verification OTP is:</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#e11d48">${otp}</p><p>This code expires in 10 minutes.</p></div>`
  });
}

async function findSupabaseAdminUser({ email, phone }) {
  const { url, key } = getSupabaseAdmin();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const digits = String(phone || '').replace(/[^\d]/g, '');
  if (!cleanEmail && !digits) return { ok: true, user: null };

  for (let page = 1; page <= 5; page += 1) {
    const adminRes = await fetch(`${url}/auth/v1/admin/users?page=${page}&per_page=200`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(5000)
    }).catch(() => null);
    if (!adminRes?.ok) return { ok: false, user: null };
    const adminData = await adminRes.json().catch(() => ({}));
    const users = Array.isArray(adminData.users) ? adminData.users : [];
    const found = users.find((u) => {
      const uEmail = String(u.email || '').trim().toLowerCase();
      const uDigits = String(u.phone || '').replace(/[^\d]/g, '');
      if (cleanEmail && uEmail === cleanEmail) return true;
      if (!cleanEmail && digits && uDigits === digits) return true;
      return false;
    });
    if (found) return { ok: true, user: found };
    if (users.length < 200) break;
  }
  return { ok: true, user: null };
}

async function checkUserAlreadyRegistered({ phone, email }) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!isSupabaseConfigured()) {
    if (phone && fallbackUsers.has(phone)) return true;
    if (cleanEmail) {
      for (const u of fallbackUsers.values()) {
        if (String(u.email || '').toLowerCase() === cleanEmail) return true;
      }
    }
    return false;
  }
  const { url, key } = getSupabaseAdmin();
  try {
    if (digits || phone) {
      const clauses = [];
      if (digits) clauses.push(`phone.eq.${digits}`);
      if (phone) clauses.push(`phone.eq.${phone}`);
      const orParam = encodeURIComponent(`(${clauses.join(',')})`);
      const res = await fetch(`${url}/rest/v1/profiles?or=${orParam}&select=id&limit=1`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(1500)
      });
      if (res.ok) {
        const rows = await res.json().catch(() => []);
        if (Array.isArray(rows) && rows.length > 0) return true;
      }
    }
    const adminLookup = await findSupabaseAdminUser({ email: cleanEmail, phone });
    if (adminLookup.ok && adminLookup.user) return true;
  } catch {
    // Fall through if lookup times out; supabaseAdminCreateUser enforces uniqueness
  }
  return false;
}

function extractSupabaseSession(result) {
  const s = result?.session || result;
  if (!s?.access_token || !s?.refresh_token || !result?.user?.id) return null;
  return s;
}

router.post('/register', async (req, res, next) => {
  try {
    const { name, fullName: bodyFullName, phone, email, password } = req.body || {};
    const e164Phone = formatE164(phone);
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if ((e164Phone || cleanEmail) && await checkUserAlreadyRegistered({ phone: e164Phone, email: cleanEmail })) {
      return res.status(409).json({
        ok: false,
        alreadyRegistered: true,
        error: 'You are already registered. Please sign in.'
      });
    }
    if (isGmailOtpConfigured()) {
      if (!cleanEmail) {
        return res.status(400).json({ ok: false, error: 'Gmail address is required for OTP verification.' });
      }
      const resolvedName = (bodyFullName ?? name ?? '').trim() || 'ResQnet User';
      if (!e164Phone || typeof password !== 'string' || password.length < 6 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ ok: false, error: 'Enter your name, valid Gmail, phone (+91XXXXXXXXXX), and a 6+ character password.' });
      }
      const otp = String(crypto.randomInt(100000, 1000000));
      const otpToken = signEmailOtpChallenge({
        email: cleanEmail,
        phone: e164Phone,
        fullName: resolvedName,
        ...(isSupabaseConfigured() ? { password } : { passwordHash: hashPassword(password) }),
        otp
      });
      await sendEmailOtp(cleanEmail, otp);
      return res.status(200).json({
        ok: true,
        verificationRequired: true,
        channel: 'email',
        email: cleanEmail,
        otpToken,
        message: `6-digit OTP sent to ${cleanEmail}.`
      });
    }
    if (!isSupabaseConfigured()) {
      const rawName = bodyFullName !== undefined ? bodyFullName : name;
      const resolvedName = typeof rawName === 'string' ? rawName.trim() : '';
      if ((rawName !== undefined && !resolvedName) || !e164Phone || typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ ok: false, error: 'Enter your name, phone in +91XXXXXXXXXX format, and a password of at least 6 characters.' });
      }
      const finalName = resolvedName || 'ResQnet User';
      const user = { id: fallbackUserId(e164Phone), name: finalName, fullName: finalName, phone: e164Phone };
      fallbackUsers.set(e164Phone, { ...user, passwordHash: hashPassword(password) });
      const session = buildFallbackSession(user);
      setAuthCookies(res, session);
      return res.status(201).json({
        ok: true,
        verificationRequired: false,
        message: 'Account created and signed in.',
        user: session.user,
        session: { access_token: session.access_token, expires_at: session.expires_at, user: session.user }
      });
    }
    const resolvedSupabaseName = (bodyFullName ?? name ?? '').trim();
    if (!resolvedSupabaseName || !e164Phone || typeof password !== 'string' || password.length < 6) {
      return res.status(400).json({ ok: false, error: 'Enter your name, phone in +91XXXXXXXXXX format, and a password of at least 6 characters.' });
    }
    const fullName = resolvedSupabaseName;
    await supabaseAdminCreateUser({ phone: e164Phone, email: cleanEmail || undefined, password, fullName });
    const result = await supabaseAuth('token?grant_type=password', cleanEmail ? { email: cleanEmail, password } : { phone: e164Phone, password });
    const supaSession = extractSupabaseSession(result);
    if (!supaSession) {
      return res.status(401).json({ ok: false, error: 'Account created, but automatic sign-in failed.' });
    }
    setAuthCookies(res, supaSession);
    res.status(201).json({
      ok: true,
      verificationRequired: false,
      message: 'Account created and signed in.',
      session: { expires_at: supaSession.expires_at },
      user: { id: result.user.id, phone: result.user.phone, name: result.user.user_metadata?.full_name || fullName }
    });
  } catch (error) { next(error); }
});

router.post('/verify-email', async (req, res, next) => {
  try {
    const { otpToken, otp, code } = req.body || {};
    const entered = String(otp || code || '').trim();
    const challenge = verifyEmailOtpChallenge(otpToken);
    if (!challenge || !verifyOtpCode(challenge, entered)) {
      return res.status(400).json({ ok: false, error: 'Invalid or expired Gmail OTP code.' });
    }
    if (isSupabaseConfigured() && challenge.password) {
      try {
        await supabaseAdminCreateUser({ phone: challenge.phone, email: challenge.email, password: challenge.password, fullName: challenge.fullName });
      } catch (createErr) {
        if (!/already|exists|registered/i.test(String(createErr?.message || ''))) {
          throw createErr;
        }
      }
      const result = await supabaseAuth('token?grant_type=password', { email: challenge.email, password: challenge.password });
      const supaSession = extractSupabaseSession(result);
      if (!supaSession) {
        return res.status(401).json({ ok: false, error: 'Gmail verified, but Supabase sign-in failed.' });
      }
      setAuthCookies(res, supaSession);
      return res.status(200).json({
        ok: true,
        verificationRequired: false,
        message: 'Gmail verified and signed in to Supabase.',
        session: { expires_at: supaSession.expires_at },
        user: { id: result.user.id, phone: result.user.phone, name: result.user.user_metadata?.full_name || challenge.fullName }
      });
    }
    const user = {
      id: fallbackUserId(challenge.phone),
      name: challenge.fullName,
      fullName: challenge.fullName,
      phone: challenge.phone,
      email: challenge.email
    };
    fallbackUsers.set(challenge.phone, { ...user, passwordHash: challenge.passwordHash });
    const session = buildFallbackSession(user);
    setAuthCookies(res, session);
    return res.status(200).json({
      ok: true,
      verificationRequired: false,
      message: 'Gmail verified and signed in.',
      user: session.user,
      session: { access_token: session.access_token, expires_at: session.expires_at, user: session.user }
    });
  } catch (error) { next(error); }
});

router.post('/resend-email', async (req, res, next) => {
  try {
    const { otpToken } = req.body || {};
    const challenge = verifyEmailOtpChallenge(otpToken);
    if (!challenge) {
      return res.status(400).json({ ok: false, error: 'Invalid or expired Gmail OTP session. Please submit your details again.' });
    }
    const newOtp = String(crypto.randomInt(100000, 1000000));
    const newOtpToken = signEmailOtpChallenge({
      email: challenge.email,
      phone: challenge.phone,
      fullName: challenge.fullName,
      passwordHash: challenge.passwordHash,
      ...(challenge.password ? { password: challenge.password } : {}),
      otp: newOtp
    });
    await sendEmailOtp(challenge.email, newOtp);
    return res.status(200).json({
      ok: true,
      otpToken: newOtpToken,
      message: `New 6-digit OTP sent to ${challenge.email}.`
    });
  } catch (error) { next(error); }
});

router.post('/login', async (req, res, next) => {
  try {
    const { phone, email, identifier, password } = req.body || {};
    const rawEmail = typeof email === 'string' && email.trim()
      ? email.trim().toLowerCase()
      : (typeof identifier === 'string' && identifier.includes('@') ? identifier.trim().toLowerCase() : (typeof phone === 'string' && phone.includes('@') ? phone.trim().toLowerCase() : ''));
    const cleanEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
    const e164Phone = formatE164(phone) || (!cleanEmail ? formatE164(identifier) : '');

    if (!isSupabaseConfigured()) {
      if ((!e164Phone && !cleanEmail) || typeof password !== 'string' || password.length < 6) {
        return res.status(400).json({ ok: false, error: 'Enter your phone (+91XXXXXXXXXX) or Gmail and a password of at least 6 characters.' });
      }
      let existing = e164Phone ? fallbackUsers.get(e164Phone) : fallbackUsers.get(cleanEmail);
      if (!existing && cleanEmail) {
        for (const candidate of fallbackUsers.values()) {
          if (candidate.email === cleanEmail) {
            existing = candidate;
            break;
          }
        }
      }
      if (!existing) {
        return res.status(404).json({ ok: false, notRegistered: true, error: 'Not registered yet. Please create an account.' });
      }
      if (!verifyPassword(password, existing.passwordHash)) {
        return res.status(401).json({ ok: false, invalidPassword: true, error: 'Incorrect password. Please try again or click Forgot Password.' });
      }
      const user = { id: existing.id, name: existing.name, fullName: existing.fullName, phone: existing.phone, ...(existing.email ? { email: existing.email } : {}) };
      const session = buildFallbackSession(user);
      setAuthCookies(res, session);
      return res.json({
        ok: true,
        verificationRequired: false,
        user: session.user,
        session: { access_token: session.access_token, expires_at: session.expires_at, user: session.user }
      });
    }
    if ((!e164Phone && !cleanEmail) || typeof password !== 'string' || !password) {
      return res.status(400).json({ ok: false, error: 'Enter your Gmail or phone (+91XXXXXXXXXX) and password.' });
    }
    let loginEmail = cleanEmail;
    let loginPhone = e164Phone;
    const digits = e164Phone.replace(/[^\d]/g, '');

    if (cleanEmail) {
      const adminLookup = await findSupabaseAdminUser({ email: cleanEmail });
      if (adminLookup.ok) {
        if (!adminLookup.user) {
          return res.status(404).json({ ok: false, notRegistered: true, error: 'Not registered yet. Please create an account.' });
        }
        if (digits) {
          const foundDigits = String(adminLookup.user.phone || '').replace(/[^\d]/g, '');
          if (foundDigits && foundDigits !== digits) {
            return res.status(401).json({ ok: false, error: 'Phone number does not match the registered account.' });
          }
        }
        loginEmail = adminLookup.user.email || cleanEmail;
      }
    } else if (e164Phone) {
      const adminLookup = await findSupabaseAdminUser({ phone: e164Phone });
      if (adminLookup.ok) {
        if (!adminLookup.user) {
          return res.status(404).json({ ok: false, notRegistered: true, error: 'Not registered yet. Please create an account.' });
        }
        loginEmail = adminLookup.user.email || '';
        loginPhone = adminLookup.user.phone || e164Phone;
      }
    }

    let result;
    try {
      const credentials = loginEmail ? { email: loginEmail, password } : { phone: loginPhone, password };
      result = await supabaseAuth('token?grant_type=password', credentials);
    } catch (authErr) {
      const errMsg = String(authErr?.message || '');
      if (/email not confirmed|phone not confirmed/i.test(errMsg)) {
        return res.status(403).json({ ok: false, error: errMsg });
      }
      if (authErr?.statusCode === 400 || authErr?.statusCode === 401 || /invalid login credentials|invalid credentials/i.test(errMsg)) {
        return res.status(401).json({ ok: false, invalidPassword: true, error: 'Incorrect password. Please try again or click Forgot Password.' });
      }
      throw authErr;
    }
    const supaSession = extractSupabaseSession(result);
    if (!supaSession) {
      return res.status(401).json({ ok: false, invalidPassword: true, error: 'Incorrect password. Please try again or click Forgot Password.' });
    }
    if (e164Phone && result.user?.phone) {
      const reqDigits = e164Phone.replace(/[^\d]/g, '');
      const userDigits = String(result.user.phone).replace(/[^\d]/g, '');
      if (userDigits && reqDigits && userDigits !== reqDigits) {
        return res.status(401).json({ ok: false, error: 'Phone number does not match the registered account.' });
      }
    }
    setAuthCookies(res, supaSession);
    res.json({
      ok: true,
      session: { expires_at: supaSession.expires_at },
      user: { id: result.user.id, phone: result.user.phone, email: result.user.email || cleanEmail || '', name: result.user.user_metadata?.full_name || '' }
    });
  } catch (error) { next(error); }
});

router.post('/forgot-password', async (req, res, next) => {
  try {
    const { email, phone } = req.body || {};
    const rawEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) ? rawEmail : '';
    const e164Phone = formatE164(phone);
    const digits = e164Phone.replace(/[^\d]/g, '');
    if (!cleanEmail && !e164Phone) {
      return res.status(400).json({ ok: false, error: 'Enter your registered Gmail or phone number.' });
    }

    let userId = '';
    let resolvedEmail = cleanEmail;
    let resolvedPhone = e164Phone;

    if (!isSupabaseConfigured()) {
      let existing = e164Phone ? fallbackUsers.get(e164Phone) : null;
      if (!existing && cleanEmail) {
        for (const candidate of fallbackUsers.values()) {
          if (String(candidate.email || '').toLowerCase() === cleanEmail) {
            existing = candidate;
            break;
          }
        }
      }
      if (!existing || (cleanEmail && existing.email && String(existing.email).toLowerCase() !== cleanEmail)) {
        return res.status(404).json({ ok: false, notRegistered: true, error: 'Not registered yet. Please create an account.' });
      }
      userId = existing.id;
      resolvedEmail = existing.email || cleanEmail;
      resolvedPhone = existing.phone || e164Phone;
    } else {
      const { url, key } = getSupabaseAdmin();
      const adminRes = await fetch(`${url}/auth/v1/admin/users?page=1&per_page=200`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` }
      }).catch(() => null);
      if (!adminRes?.ok) {
        return res.status(502).json({ ok: false, error: 'Unable to look up account right now.' });
      }
      const adminData = await adminRes.json().catch(() => ({}));
      const found = (adminData.users || []).find((u) => {
        const uEmail = String(u.email || '').toLowerCase();
        const uDigits = String(u.phone || '').replace(/[^\d]/g, '');
        if (cleanEmail && digits) {
          return uEmail === cleanEmail && (!uDigits || uDigits === digits);
        }
        if (cleanEmail) return uEmail === cleanEmail;
        return Boolean(digits && uDigits === digits);
      });
      if (!found) {
        return res.status(404).json({ ok: false, notRegistered: true, error: 'Not registered yet. Please create an account.' });
      }
      userId = found.id;
      resolvedEmail = found.email || cleanEmail;
      resolvedPhone = found.phone || e164Phone;
    }

    if (!isGmailOtpConfigured() && process.env.NODE_ENV !== 'test') {
      return res.status(503).json({ ok: false, error: 'Gmail OTP service is not configured on this server.' });
    }
    const otp = String(crypto.randomInt(100000, 1000000));
    const otpToken = signEmailOtpChallenge({
      purpose: 'reset',
      userId,
      email: resolvedEmail,
      phone: resolvedPhone,
      otp
    });
    if (isGmailOtpConfigured() && resolvedEmail) {
      await sendEmailOtp(resolvedEmail, otp);
    }
    return res.status(200).json({
      ok: true,
      otpToken,
      email: resolvedEmail,
      message: 'Password reset OTP sent to your Gmail.'
    });
  } catch (error) { next(error); }
});

router.post('/reset-password', async (req, res, next) => {
  try {
    const { otpToken, otp, newPassword } = req.body || {};
    const entered = String(otp || '').trim();
    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters.' });
    }
    const challenge = verifyEmailOtpChallenge(otpToken);
    if (!challenge || challenge.purpose !== 'reset' || !verifyOtpCode(challenge, entered)) {
      return res.status(400).json({ ok: false, error: 'Invalid or expired Gmail OTP code.' });
    }

    if (isSupabaseConfigured()) {
      const { url, key } = getSupabaseAdmin();
      const updateRes = await fetch(`${url}/auth/v1/admin/users/${challenge.userId}`, {
        method: 'PUT',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ password: newPassword })
      });
      const updateData = await updateRes.json().catch(() => ({}));
      if (!updateRes.ok) {
        const err = new Error(updateData.msg || updateData.message || updateData.error_description || updateData.error || 'Failed to update password.');
        err.statusCode = updateRes.status;
        throw err;
      }
    } else {
      let existing = challenge.phone ? fallbackUsers.get(challenge.phone) : null;
      if (!existing) {
        for (const candidate of fallbackUsers.values()) {
          if (candidate.id === challenge.userId || (challenge.email && String(candidate.email || '').toLowerCase() === String(challenge.email).toLowerCase())) {
            existing = candidate;
            break;
          }
        }
      }
      if (!existing) {
        return res.status(404).json({ ok: false, notRegistered: true, error: 'Not registered yet. Please create an account.' });
      }
      existing.passwordHash = hashPassword(newPassword);
      fallbackUsers.set(existing.phone || challenge.phone, existing);
    }

    return res.status(200).json({
      ok: true,
      message: 'Password updated successfully. Please sign in.'
    });
  } catch (error) { next(error); }
});

router.post('/refresh', async (req,res,next) => {
  try {
    if (!isSupabaseConfigured()) {
      const token = cookie(req, 'resqnet_refresh') || cookie(req, 'resqnet_access');
      const user = verifyFallbackToken(token);
      if (!user) {
        clearAuthCookies(res);
        return res.status(401).json({ ok: false, error: 'Please sign in again.' });
      }
      const session = buildFallbackSession(user);
      setAuthCookies(res, session);
      return res.json({ ok: true, session: { access_token: session.access_token, expires_at: session.expires_at, user: session.user } });
    }
    const refresh_token=cookie(req,'resqnet_refresh'); if(!refresh_token) return res.status(401).json({ok:false,error:'Please sign in again.'}); const result=await supabaseAuth('token?grant_type=refresh_token',{refresh_token}); setAuthCookies(res,result); res.json({ok:true});
  }
  catch(error){ clearAuthCookies(res); next(error); }
});
router.post('/logout', (_req,res) => { clearAuthCookies(res); res.json({ok:true}); });

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    if (!isSupabaseConfigured()) {
      const fullName = req.user.fullName || req.user.name || req.user.user_metadata?.full_name || '';
      return res.json({
        ok: true,
        authenticated: true,
        user: { id: req.user.id, phone: req.user.phone || '', name: fullName, fullName }
      });
    }
    const { data } = await getSupabaseAdmin().from('profiles').select('full_name, phone').eq('id', req.user.id).maybeSingle().catch(() => ({ data: null }));
    res.json({ ok: true, user: { id: req.user.id, phone: req.user.phone || data?.phone || '', name: data?.full_name || req.user.user_metadata?.full_name || '' } });
  } catch (error) { next(error); }
});
export { requireAuth };
export default router;
