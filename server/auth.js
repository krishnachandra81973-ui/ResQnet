import express from 'express';
import { getSupabaseAnonConfig, getSupabaseAdmin, requireAuth } from './supabase.js';

const router = express.Router();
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

router.post('/register', async (req, res, next) => {
  try {
    const { name, phone, password } = req.body || {};
    if (!name?.trim() || !/^\+[1-9]\d{7,14}$/.test(String(phone || '')) || typeof password !== 'string' || password.length < 10) {
      return res.status(400).json({ ok: false, error: 'Enter your name, phone in +91XXXXXXXXXX format, and a password of at least 10 characters.' });
    }
    const fullName = name.trim();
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
  try { const refresh_token=cookie(req,'resqnet_refresh'); if(!refresh_token) return res.status(401).json({ok:false,error:'Please sign in again.'}); const result=await supabaseAuth('token?grant_type=refresh_token',{refresh_token}); setAuthCookies(res,result); res.json({ok:true}); }
  catch(error){ clearAuthCookies(res); next(error); }
});
router.post('/logout', (_req,res) => { clearAuthCookies(res); res.json({ok:true}); });

router.get('/me', requireAuth, async (req, res, next) => {
  try {
    const { data, error } = await getSupabaseAdmin().from('profiles').select('full_name, phone').eq('id', req.user.id).maybeSingle();
    if (error) throw error;
    res.json({ ok: true, user: { id: req.user.id, phone: req.user.phone, name: data?.full_name || req.user.user_metadata?.full_name || '' } });
  } catch (error) { next(error); }
});
export default router;
