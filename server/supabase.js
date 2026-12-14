import crypto from 'node:crypto';

const restError = (message, statusCode = 500) => Object.assign(new Error(message), { statusCode });
const EPHEMERAL_RUNTIME_SECRET = crypto.randomBytes(32).toString('hex');

export function getServerSigningSecret() {
  return (
    process.env.SESSION_SECRET ||
    [
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      process.env.GMAIL_APP_PASSWORD,
      process.env.SUPABASE_ANON_KEY
    ]
      .filter(Boolean)
      .join(':') ||
    EPHEMERAL_RUNTIME_SECRET
  );
}

const FALLBACK_SESSION_SECRET = () => getServerSigningSecret();

export function isSupabaseConfigured() {
  return Boolean(
    process.env.SUPABASE_URL &&
    process.env.SUPABASE_SERVICE_ROLE_KEY &&
    process.env.SUPABASE_ANON_KEY
  );
}

export function signFallbackToken(user, expiresInSeconds = 604800) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: user.id,
    phone: user.phone,
    name: user.name || user.fullName || '',
    fullName: user.fullName || user.name || '',
    iat: now,
    exp: now + expiresInSeconds
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', FALLBACK_SESSION_SECRET()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyFallbackToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [encoded, sig] = parts;
  const expected = crypto.createHmac('sha256', FALLBACK_SESSION_SECRET()).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload?.sub || !payload?.phone) return null;
    if (payload.exp && payload.exp <= Math.floor(Date.now() / 1000)) return null;
    const fullName = payload.fullName || payload.name || '';
    return {
      id: payload.sub,
      phone: payload.phone,
      name: fullName,
      fullName,
      user_metadata: { full_name: fullName }
    };
  } catch {
    return null;
  }
}

class RestQuery {
  constructor(client, table) { this.client=client; this.table=table; this.method='GET'; this.columns='*'; this.filters=[]; this.payload=null; this.sort=null; this.rowLimit=null; this.returning=false; this.cardinality='many'; }
  select(columns='*') { this.columns=columns; if (this.method==='POST' || this.method==='PATCH') this.returning=true; return this; }
  insert(payload) { this.method='POST'; this.payload=payload; return this; }
  update(payload) { this.method='PATCH'; this.payload=payload; return this; }
  delete() { this.method='DELETE'; return this; }
  eq(column,value) { this.filters.push(`${encodeURIComponent(column)}=eq.${encodeURIComponent(String(value))}`); return this; }
  like(column,value) { this.filters.push(`${encodeURIComponent(column)}=like.${encodeURIComponent(String(value))}`); return this; }
  gt(column,value) { this.filters.push(`${encodeURIComponent(column)}=gt.${encodeURIComponent(String(value))}`); return this; }
  is(column,value) { this.filters.push(`${encodeURIComponent(column)}=is.${value===null?'null':String(value)}`); return this; }
  in(column,values) {
    const list=Array.isArray(values)?values:[];
    if (!list.length) { this.filters.push(`${encodeURIComponent(column)}=in.()`); return this; }
    const encoded=list.map((v)=>{ const s=String(v); return /^[A-Za-z0-9_.-]+$/.test(s)?s:`"${s.replace(/\\/g,'\\\\').replace(/"/g,'\\"')}"`; }).join(',');
    this.filters.push(`${encodeURIComponent(column)}=in.(${encoded})`);
    return this;
  }
  order(column,{ascending=true}={}) { this.sort=`${column}.${ascending?'asc':'desc'}`; return this; }
  limit(value) { this.rowLimit=value; return this; }
  maybeSingle() { this.cardinality='maybe'; return this.execute(); }
  single() { this.cardinality='single'; return this.execute(); }
  then(resolve,reject) { return this.execute().then(resolve,reject); }
  async execute() {
    const params=[]; if (this.method==='GET' || this.returning) params.push(`select=${encodeURIComponent(this.columns)}`);
    params.push(...this.filters); if (this.sort) params.push(`order=${encodeURIComponent(this.sort)}`); if (this.rowLimit) params.push(`limit=${this.rowLimit}`);
    const url=`${this.client.url}/rest/v1/${this.table}${params.length?'?'+params.join('&'):''}`;
    const headers={apikey:this.client.key,Authorization:`Bearer ${this.client.authToken}`, 'Content-Type':'application/json'};
    if (this.method==='POST') headers.Prefer=this.returning?'return=representation':'return=minimal';
    if (this.method==='PATCH' || this.method==='DELETE') headers.Prefer=this.returning?'return=representation':'return=minimal';
    const response=await fetch(url,{method:this.method,headers,body:this.payload==null?undefined:JSON.stringify(this.payload)});
    const raw=await response.text(); let data=null; try { data=raw?JSON.parse(raw):null; } catch { data=raw; }
    if (!response.ok) return {data:null,error:{message:data?.message||data?.error||`Supabase REST error ${response.status}`,status:response.status,code:data?.code||null}};
    if (this.cardinality!=='many' && Array.isArray(data)) {
      if (!data.length && this.cardinality==='maybe') data=null;
      else if (data.length===1) data=data[0];
      else return {data:null,error:restError(data.length?'Expected one row, received multiple':'No row returned',data.length?406:404)};
    }
    return {data,error:null};
  }
}

class SupabaseRestClient {
  constructor(url,key,authToken=null) { this.url=url.replace(/\/$/,''); this.key=key; this.authToken=authToken||key; this.auth={getUser:async(token)=>{
    const response=await fetch(`${this.url}/auth/v1/user`,{headers:{apikey:this.key,Authorization:`Bearer ${token}`}});
    const data=await response.json().catch(()=>({})); return response.ok?{data:{user:data},error:null}:{data:{user:null},error:data};
  }}; }
  from(table) { return new RestQuery(this,table); }
  async rpc(fn,args={}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(`${this.url}/rest/v1/rpc/${encodeURIComponent(fn)}`, {
        method:'POST', headers:{apikey:this.key,Authorization:`Bearer ${this.authToken}`,'Content-Type':'application/json'},
        body:JSON.stringify(args), signal:controller.signal
      });
      const raw=await response.text(); let data=null; try { data=raw?JSON.parse(raw):null; } catch { data=raw; }
      return response.ok?{data,error:null}:{data:null,error:{message:data?.message||data?.error||`Supabase RPC error ${response.status}`,status:response.status,code:data?.code||null}};
    } finally { clearTimeout(timeout); }
  }
}
let admin;
export function getSupabaseAdmin() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw restError('Supabase is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',503);
  if (!admin) admin=new SupabaseRestClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY);
  return admin;
}
export function getSupabaseForUser(accessToken) {
  const { url, key } = getSupabaseAnonConfig();
  return new SupabaseRestClient(url, key, accessToken);
}
export function getSupabaseAnonConfig() {
  const {SUPABASE_URL:url,SUPABASE_ANON_KEY:key}=process.env;
  if (!url || !key) throw restError('Supabase auth is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY.',503);
  return {url:url.replace(/\/$/,''),key};
}
export async function requireAuth(req,_res,next) {
  try {
    if (process.env.NODE_ENV==='test' && process.env.ALLOW_INSECURE_TEST_AUTH==='true') { req.user={id:'test-user'}; return next(); }
    const header=req.headers.authorization||'';
    const bearer=header.match(/^Bearer\s+(.+)$/i)?.[1];
    const cookies=Object.fromEntries(String(req.headers.cookie||'').split(';').map((part)=>part.trim()).filter(Boolean).map((part)=>{const i=part.indexOf('=');if(i<=0)return null;const val=part.slice(i+1);try{return[part.slice(0,i),decodeURIComponent(val)];}catch{return[part.slice(0,i),val];}}).filter(Boolean));
    const token=bearer||cookies.resqnet_access||cookies.resqnet_access_token;
    if (!token) throw restError('Authentication required. Sign in to continue.',401);
    if (!isSupabaseConfigured()) {
      const user = verifyFallbackToken(token);
      if (!user) throw restError('Your session is invalid or expired. Please sign in again.',401);
      req.user = user;
      req.accessToken = token;
      return next();
    }
    const {data,error}=await getSupabaseAdmin().auth.getUser(token);
    if (error || !data?.user) throw restError('Your session is invalid or expired. Please sign in again.',401);
    req.user=data.user; req.accessToken=token; req.supabase=getSupabaseForUser(token); next();
  } catch(error) { next(error); }
}
export async function requireOwnedSession(req,_res,next) {
  try {
    if ((process.env.NODE_ENV==='test' && process.env.ALLOW_INSECURE_TEST_AUTH==='true') || !isSupabaseConfigured()) return next();
    const token=req.params.token||req.body?.token;
    if (!token) throw restError('Missing session token.',400);
    const {data,error}=await getSupabaseAdmin().from('sos_sessions').select('id').eq('token',token).eq('user_id',req.user.id).maybeSingle();
    if (error) throw restError(error.message,error.status||500);
    if (!data) throw restError('Session not found or access denied.',404);
    next();
  } catch(error) { next(error); }
}

export async function requireSseTicket(req,_res,next) {
  try {
    if (process.env.NODE_ENV==='test' && process.env.ALLOW_INSECURE_TEST_AUTH==='true') { req.user={id:'test-user'}; return next(); }
    const ticket=String(req.query.ticket||'');
    if (!isSupabaseConfigured()) {
      if (!ticket) throw restError('A valid short-lived stream ticket is required.',401);
      req.user={id:'fallback-sse-user'};
      return next();
    }
    if (!/^[a-f0-9]{64}$/.test(ticket)) throw restError('A valid short-lived stream ticket is required.',401);
    const {createHash}=await import('node:crypto');
    const hash=createHash('sha256').update(ticket).digest('hex');
    const db=getSupabaseAdmin();
    const result=await db.from('sse_tickets').update({consumed_at:new Date().toISOString()}).eq('ticket_hash',hash).is('consumed_at',null).gt('expires_at',new Date().toISOString()).select('user_id,session_token');
    if (result.error) throw restError(result.error.message,result.error.status||500);
    const row=Array.isArray(result.data)?result.data[0]:result.data;
    if (!row || row.session_token!==req.params.token) throw restError('Stream ticket expired or already used.',401);
    req.user={id:row.user_id};
    next();
  } catch(error) { next(error); }
}
