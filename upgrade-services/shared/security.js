const crypto = require('node:crypto');

const secret = process.env.JWT_SECRET;
if (!secret || Buffer.byteLength(secret) < 32) {
  throw new Error('JWT_SECRET minimal 32 byte');
}

const SESSION_TTL_SEC = Number(process.env.SESSION_TTL_SEC) || 28800; // 8 jam

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const sign = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');
const equal = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function issue(user) {
  const now = Math.floor(Date.now() / 1000);
  const data = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({
    sub: String(user.id),
    name: user.name,
    role: user.role,
    iss: 'kantin-seblak',
    aud: 'kantin-api',
    iat: now,
    exp: now + SESSION_TTL_SEC
  });
  return data + '.' + sign(data);
}

function verify(tok) {
  try {
    const parts = String(tok || '').split('.');
    if (parts.length !== 3 || !equal(parts[2], sign(parts[0] + '.' + parts[1]))) return null;
    const h = JSON.parse(Buffer.from(parts[0], 'base64url'));
    const p = JSON.parse(Buffer.from(parts[1], 'base64url'));
    if (
      h.alg !== 'HS256' ||
      p.iss !== 'kantin-seblak' ||
      p.aud !== 'kantin-api' ||
      !Number.isInteger(p.exp) ||
      p.exp <= Date.now() / 1000 ||
      p.role !== 'admin' ||
      !p.sub
    ) {
      return null;
    }
    return p;
  } catch {
    return null;
  }
}

function token(req) {
  const a = req.headers.authorization;
  if (a?.startsWith('Bearer ')) return a.slice(7);
  return (req.headers.cookie || '')
    .split(';')
    .map(x => x.trim())
    .find(x => x.startsWith('kantin_session='))
    ?.slice(15) || '';
}

function identity(req) {
  return verify(token(req));
}

function admin(req, res, next) {
  const u = identity(req);
  if (!u) return res.status(401).json({ error: 'Silakan login' });
  if (u.role !== 'admin') return res.status(403).json({ error: 'Khusus admin' });
  req.user = u;
  next();
}

function guard(req, res, next) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const site = req.get('sec-fetch-site');
    const origin = req.get('origin');
    const host = req.get('x-forwarded-host') || req.get('host');
    if (
      site === 'cross-site' ||
      (origin && origin !== `http://${host}` && origin !== `https://${host}`)
    ) {
      return res.status(403).json({ error: 'Origin tidak diizinkan' });
    }
  }
  next();
}

const hash = s => crypto.createHash('sha256').update(s).digest('hex');

module.exports = { issue, verify, token, identity, admin, guard, equal, hash, SESSION_TTL_SEC };
