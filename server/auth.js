import crypto from 'node:crypto';
import express from 'express';
import nodemailer from 'nodemailer';
import {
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
  const secure=process.env.NODE_ENV==='production'?' Secure':'';
  const sameSite=process.env.NODE_ENV==='production'?'None':'Lax';
  const accessAge=Math.max(60,Number(session.expires_in)||3600);
  res.setHeader('Set-Cookie',[
    `resqnet_access=${encodeURIComponent(session.access_token)}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=${accessAge}${secure}`,
    `resqnet_refresh=${encodeURIComponent(session.refresh_token)}; HttpOnly; SameSite=${sameSite}; Path=/api/auth; Max-Age=2592000${secure}`
  ]);
}
function clearAuthCookies(res) {
  const secure=process.env.NODE_ENV==='production'?' Secure':'';
  const sameSite=process.env.NODE_ENV==='production'?'None':'Lax';
  res.setHeader('Set-Cookie',[`resqnet_access=; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=0${secure}`,`resqnet_refresh=; HttpOnly; SameSite=${sameSite}; Path=/api/auth; Max-Age=0${secure}`]);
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

async function supabaseAdminCreateUser({ phone, password, fullName }) {
  const { url, key } = getSupabaseAdmin();
  const response = await fetch(`${url}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password, phone_confirm: true, user_metadata: { full_name: fullName } })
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

function getOtpSecret() {
  return process.env.SESSION_SECRET || 'resqnet-fallback-session-secret';
}

function signEmailOtpChallenge(payload) {
  const data = { ...payload, exp: Date.now() + 10 * 60 * 1000 };
  const encoded = Buffer.from(JSON.stringify(data)).toString('base64url');
  const sig = crypto.createHmac('sha256', getOtpSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyEmailOtpChallenge(token) {
  const [encoded, sig] = String(token || '').split('.');
  if (!encoded || !sig) return null;
  const expected = crypto.createHmac('sha256', getOtpSecret()).update(encoded).digest('base64url');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return null;
  }
  const data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  if (!data || Date.now() > Number(data.exp || 0)) return null;
  return data;
}

async function sendEmailOtp(email, otp) {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD
    }
  });
  await transporter.sendMail({
    from: `"ResQnet Security" <${process.env.GMAIL_USER}>`,
    to: email,
    subject: 'Your ResQnet Verification OTP',
    text: `Your ResQnet verification code is: ${otp}\n\nThis code expires in 10 minutes.`,
    html: `<div style="font-family:sans-serif;padding:16px"><h2>ResQnet Verification</h2><p>Your 6-digit verification OTP is:</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px;color:#e11d48">${otp}</p><p>This code expires in 10 minutes.</p></div>`
  });
}

router.post('/register', async (req, res, next) => {
  try {
    const { name, fullName: bodyFullName, phone, email, password } = req.body || {};
    const e164Phone = formatE164(phone);
    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (isGmailOtpConfigured()) {
      if (!cleanEmail) {
        return res.status(400).json({ ok: false, error: 'Gmail address is required for OTP verification.' });
      }
      const resolvedName = (bodyFullName ?? name ?? '').trim() || 'ResQnet User';
      if (!e164Phone || typeof password !== 'string' || password.length < 10 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ ok: false, error: 'Enter your name, valid Gmail, phone (+91XXXXXXXXXX), and a 10+ character password.' });
      }
      const otp = String(crypto.randomInt(100000, 1000000));
      const otpToken = signEmailOtpChallenge({
        email: cleanEmail,
        phone: e164Phone,
        fullName: resolvedName,
        passwordHash: hashPassword(password),
        ...(isSupabaseConfigured() ? { password } : {}),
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
      if ((rawName !== undefined && !resolvedName) || !e164Phone || typeof password !== 'string' || password.length < 10) {
        return res.status(400).json({ ok: false, error: 'Enter your name, phone in +91XXXXXXXXXX format, and a password of at least 10 characters.' });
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
    if (!resolvedSupabaseName || !/^\+[1-9]\d{7,14}$/.test(String(phone || '')) || typeof password !== 'string' || password.length < 10) {
      return res.status(400).json({ ok: false, error: 'Enter your name, phone in +91XXXXXXXXXX format, and a password of at least 10 characters.' });
    }
    const fullName = resolvedSupabaseName;
    await supabaseAdminCreateUser({ phone, password, fullName });
    const result = await supabaseAuth('token?grant_type=password', { phone, password });
    if (!result.session?.access_token || !result.session?.refresh_token || !result.user?.id) {
      return res.status(401).json({ ok: false, error: 'Account created, but automatic sign-in failed.' });
    }
    setAuthCookies(res, result.session);
    res.status(201).json({
      ok: true,
      verificationRequired: false,
      message: 'Account created and signed in.',
      session: { expires_at: result.session.expires_at },
      user: { id: result.user.id, phone: result.user.phone, name: result.user.user_metadata?.full_name || fullName }
    });
  } catch (error) { next(error); }
});

router.post('/verify-email', async (req, res, next) => {
  try {
    const { otpToken, otp, code } = req.body || {};
    const entered = String(otp || code || '').trim();
    const challenge = verifyEmailOtpChallenge(otpToken);
    if (!challenge || !entered || entered !== challenge.otp) {
      return res.status(400).json({ ok: false, error: 'Invalid or expired Gmail OTP code.' });
    }
    if (isSupabaseConfigured() && challenge.password) {
      try {
        await supabaseAdminCreateUser({ phone: challenge.phone, password: challenge.password, fullName: challenge.fullName });
      } catch (createErr) {
        if (!/already|exists|registered/i.test(String(createErr?.message || ''))) {
          throw createErr;
        }
      }
      const result = await supabaseAuth('token?grant_type=password', { phone: challenge.phone, password: challenge.password });
      if (!result.session?.access_token || !result.session?.refresh_token || !result.user?.id) {
        return res.status(401).json({ ok: false, error: 'Gmail verified, but Supabase sign-in failed.' });
      }
      setAuthCookies(res, result.session);
      return res.status(200).json({
        ok: true,
        verificationRequired: false,
        message: 'Gmail verified and signed in to Supabase.',
        session: { expires_at: result.session.expires_at },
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

// Resend the signup OTP through Supabase Auth. Supabase enforces provider-side
// OTP expiry, verification-attempt limits, and SMS rate limits.
router.post('/resend-phone', async (req, res, next) => {
  try {
    const { phone } = req.body || {};
    if (!/^\+[1-9]\d{7,14}$/.test(String(phone || ''))) {
      return res.status(400).json({ ok: false, error: 'Enter a valid phone number in international format.' });
    }
    await supabaseAuth('resend', { type: 'sms', phone });
    res.json({ ok: true, message: 'A new verification code has been sent if the account is eligible.' });
  } catch (error) { next(error); }
});

router.post('/verify-phone', async (req, res, next) => {
  try {
    const { phone, code } = req.body || {};
    if (!/^\+[1-9]\d{7,14}$/.test(String(phone || '')) || !/^\d{4,8}$/.test(String(code || ''))) return res.status(400).json({ ok: false, error: 'Valid phone number and SMS code are required.' });
    const result = await supabaseAuth('verify', { phone, token: code, type: 'sms' });
    if (!result.session?.access_token || !result.session?.refresh_token || !result.user?.id) {
      return res.status(401).json({ ok: false, error: 'The code was not accepted. Request a new code and try again.' });
    }
    setAuthCookies(res,result.session);
    res.json({ ok: true, verified: true, nextStep: 'account_setup', session: { expires_at: result.session.expires_at }, user: { id: result.user.id, phone: result.user.phone, name: result.user.user_metadata?.full_name || '' } });
  } catch (error) { next(error); }
});

router.post('/login', async (req, res, next) => {
  try {
    const { phone, password } = req.body || {};
    if (!isSupabaseConfigured()) {
      const e164Phone = formatE164(phone);
      if (!e164Phone || typeof password !== 'string' || password.length < 10) {
        return res.status(400).json({ ok: false, error: 'Enter your phone in +91XXXXXXXXXX format and a password of at least 10 characters.' });
      }
      const existing = fallbackUsers.get(e164Phone);
      let user;
      if (existing) {
        if (!verifyPassword(password, existing.passwordHash)) {
          return res.status(401).json({ ok: false, error: 'Invalid phone number or password.' });
        }
        user = { id: existing.id, name: existing.name, fullName: existing.fullName, phone: existing.phone };
      } else {
        user = { id: fallbackUserId(e164Phone), name: 'ResQnet User', fullName: 'ResQnet User', phone: e164Phone };
        fallbackUsers.set(e164Phone, { ...user, passwordHash: hashPassword(password) });
      }
      const session = buildFallbackSession(user);
      setAuthCookies(res, session);
      return res.json({
        ok: true,
        verificationRequired: false,
        user: session.user,
        session: { access_token: session.access_token, expires_at: session.expires_at, user: session.user }
      });
    }
    if (!/^\+[1-9]\d{7,14}$/.test(String(phone || '')) || typeof password !== 'string' || !password) return res.status(400).json({ ok: false, error: 'Enter your phone in +91XXXXXXXXXX format and password.' });
    const result = await supabaseAuth('token?grant_type=password', { phone, password });
    if (!result.session?.access_token || !result.session?.refresh_token || !result.user?.id) {
      return res.status(401).json({ ok: false, error: 'The code was not accepted. Request a new code and try again.' });
    }
    setAuthCookies(res,result.session);
    res.json({ ok: true, session: { expires_at: result.session.expires_at }, user: { id: result.user.id, phone: result.user.phone, name: result.user.user_metadata?.full_name || '' } });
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
    const { data, error } = await getSupabaseAdmin().from('profiles').select('full_name, phone').eq('id', req.user.id).maybeSingle();
    if (error) throw error;
    res.json({ ok: true, user: { id: req.user.id, phone: req.user.phone, name: data?.full_name || req.user.user_metadata?.full_name || '' } });
  } catch (error) { next(error); }
});
export { requireAuth };
export default router;
