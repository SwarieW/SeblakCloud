const express = require('express');
const { Pool } = require('pg');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { issue, identity, token, admin, guard, equal, SESSION_TTL_SEC } = require('../shared/security');

const app = express();
const PORT = Number(process.env.PORT) || 4000;
const RATE_LIMIT_MAX = Number(process.env.AUTH_RATE_LIMIT_MAX) || 20;
const RATE_LIMIT_WINDOW_MS = Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 60000;
const DUMMY_SALT = crypto.randomBytes(16).toString('hex');

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT) || 5432,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  connectionTimeoutMillis: 3000,
});

const scrypt = promisify(crypto.scrypt);
const api = '/api/auth';

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }), guard);
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const attempts = new Map();

function clientIp(req) {
  const cf = req.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const xff = req.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return req.ip || 'unknown';
}

function throttle(req, res, next) {
  const key = clientIp(req);
  const now = Date.now();
  for (const [k, v] of attempts) {
    if (v.until < now) attempts.delete(k);
  }
  const r = attempts.get(key) || { count: 0, until: now + RATE_LIMIT_WINDOW_MS };
  if (++r.count > RATE_LIMIT_MAX) {
    return res.status(429).json({ error: 'Terlalu banyak percobaan. Coba lagi nanti.' });
  }
  attempts.set(key, r);
  next();
}

async function passwordHash(p) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + (await scrypt(p, salt, 64)).toString('hex');
}

async function matches(p, h) {
  const [salt, expected] = String(h || '').split(':');
  if (!salt || !expected) return false;
  return equal((await scrypt(p, salt, 64)).toString('hex'), expected);
}

function session(res, u) {
  const t = issue(u);
  res.cookie('kantin_session', t, {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.COOKIE_SECURE === 'true',
    maxAge: SESSION_TTL_SEC * 1000,
    path: '/',
  });
  return { id: u.id, name: u.name, email: u.email, role: u.role };
}

app.get(api + '/health', wrap(async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok', database: 'PostgreSQL' });
}));

app.post(api + '/register', throttle, wrap(async (req, res) => {
  const { name, email, password, role = 'admin', adminKey } = req.body || {};
  if (role !== 'admin') {
    return res.status(403).json({ error: 'Pelanggan tidak perlu daftar akun' });
  }
  if (
    typeof name !== 'string' || !name.trim() || name.length > 80 ||
    typeof email !== 'string' || email.length > 150 || !/^\S+@\S+\.\S+$/.test(email) ||
    typeof password !== 'string' || password.length < 10 || password.length > 128
  ) {
    return res.status(400).json({ error: 'Nama, email, dan password 10-128 karakter wajib valid' });
  }
  if (!process.env.ADMIN_REGISTER_KEY || !equal(adminKey, process.env.ADMIN_REGISTER_KEY)) {
    return res.status(403).json({ error: 'Kode pendaftaran admin salah' });
  }
  try {
    const { rows } = await pool.query(
      'INSERT INTO canteen_accounts_v3(name,email,password_hash,role) VALUES($1,$2,$3,$4) RETURNING id,name,email,role',
      [name.trim(), email.trim().toLowerCase(), await passwordHash(password), 'admin']
    );
    res.status(201).json({ user: session(res, rows[0]) });
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Email sudah digunakan' });
    throw e;
  }
}));

app.post(api + '/login', throttle, wrap(async (req, res) => {
  const { email, password, role = 'admin' } = req.body || {};
  if (role !== 'admin') {
    return res.status(403).json({ error: 'Login hanya untuk admin' });
  }
  if (
    typeof email !== 'string' || email.length > 150 ||
    typeof password !== 'string' || password.length > 128
  ) {
    return res.status(400).json({ error: 'Email dan password wajib diisi' });
  }
  const { rows } = await pool.query(
    'SELECT * FROM canteen_accounts_v3 WHERE email=$1',
    [email.trim().toLowerCase()]
  );
  const u = rows[0];
  const ok = u
    ? await matches(password, u.password_hash)
    : await scrypt(password, DUMMY_SALT, 64).then(() => false);
  if (!ok || u.role !== 'admin') {
    return res.status(401).json({ error: 'Email, password, atau jenis akun tidak sesuai' });
  }
  res.json({ user: session(res, u) });
}));

app.post(api + '/logout', (req, res) => {
  res
    .clearCookie('kantin_session', {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.COOKIE_SECURE === 'true',
    })
    .json({ ok: true });
});

app.get(api + '/me', (req, res) => {
  const u = identity(req);
  if (!u) return res.status(401).json({ error: 'Belum login' });
  res.json({ id: u.sub, name: u.name, role: u.role, expiresAt: u.exp });
});

app.get(api + '/jwt', admin, (req, res) => {
  res.type('text/plain').attachment('kantin-admin.jwt').send(token(req));
});

app.get(api + '/accounts', admin, wrap(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id,name,email,role,created_at FROM canteen_accounts_v3 ORDER BY id DESC LIMIT 200'
  );
  res.json(rows);
}));

app.use((err, req, res, next) => {
  console.error(err.message);
  res.status(err.status || 503).json({ error: 'Auth Service tidak dapat memproses permintaan' });
});

(async () => {
  for (let i = 0; ; i++) {
    try {
      await pool.query(
        `CREATE TABLE IF NOT EXISTS canteen_accounts_v3(
          id BIGSERIAL PRIMARY KEY,
          name TEXT NOT NULL,
          email TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('admin','user')),
          created_at TIMESTAMPTZ DEFAULT NOW()
        )`
      );
      break;
    } catch (e) {
      if (i >= 29) throw e;
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  app.listen(PORT, '0.0.0.0', () => console.log(`Auth ready on ${PORT}`));
})().catch(e => {
  console.error(e.message);
  process.exit(1);
});
