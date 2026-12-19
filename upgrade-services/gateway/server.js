const express = require('express');
const http = require('node:http');
const path = require('node:path');
const { admin, guard, identity } = require('../shared/security');

const app = express();
const PORT = Number(process.env.PORT) || 8080;
const auth = process.env.AUTH_SERVICE_HOST || 'http://auth-service:4000';
const main = process.env.MAIN_SERVICE_HOST || 'http://main-service:4001';

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(guard);
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('Cache-Control', 'no-store');
  next();
});

app.get('/api/health', admin, async (req, res) => {
  const paths = [
    ['Auth + PostgreSQL', auth, '/api/auth/health'],
    ['Main + MongoDB', main, '/api/canteen/health'],
    ['Session / JWT', auth, '/api/auth/me'],
    ['Daftar akun', auth, '/api/auth/accounts'],
    ['Menu', main, '/api/canteen/menu'],
    ['Antrean FIFO', main, '/api/canteen/orders/fifo'],
    ['Transaksi selesai', main, '/api/canteen/orders/completed'],
    ['Rekonsiliasi DB', main, '/api/canteen/admin/reconcile'],
    ['Database viewer', main, '/api/canteen/admin/database'],
  ];

  const checks = await Promise.all(
    paths.map(async ([name, host, route]) => {
      const start = Date.now();
      try {
        const r = await fetch(host + route, {
          headers: {
            cookie: req.headers.cookie || '',
            authorization: req.headers.authorization || '',
          },
          signal: AbortSignal.timeout(3500),
        });
        await r.body?.cancel();
        return { name, route, status: r.status, ok: r.ok, ms: Date.now() - start };
      } catch {
        return { name, route, status: 0, ok: false, ms: Date.now() - start };
      }
    })
  );

  res.json({
    checks: [{ name: 'Gateway', route: '/api/health', status: 200, ok: true, ms: 0 }, ...checks],
    at: new Date().toISOString(),
  });
});

function proxy(host) {
  return (req, res) => {
    const url = new URL(req.originalUrl, host);
    const headers = { ...req.headers };
    delete headers.connection;
    delete headers['proxy-connection'];

    const remote = req.socket?.remoteAddress || '';
    const priorXff = req.headers['x-forwarded-for'];
    headers['x-forwarded-for'] = priorXff ? `${priorXff}, ${remote}` : remote;
    if (!headers['x-forwarded-host'] && req.headers.host) {
      headers['x-forwarded-host'] = req.headers.host;
    }

    const upstream = http.request(url, { method: req.method, headers, timeout: 10000 }, r => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });

    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => {
      if (!res.headersSent) res.status(502).json({ error: 'Service belum siap' });
      else res.end();
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  };
}

app.use('/api/auth', proxy(auth));
app.use('/api/canteen', proxy(main));
app.use('/api', (req, res) => res.status(404).json({ error: 'API tidak ditemukan' }));

app.get('/qris.png', (req, res) =>
  res.sendFile('/merchant/qris.png', e => {
    if (e && !res.headersSent) res.status(404).end();
  })
);

app.get(['/payment-confirmed.html', '/order-completed.html'], (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'payment.html'))
);

app.get(['/login.html', '/register.html', '/login', '/register'], (req, res) =>
  res.redirect(302, '/')
);

app.get(['/cook.html', '/jwt.html'], (req, res, next) =>
  identity(req)?.role === 'admin' ? next() : res.redirect(302, '/admin-login.html')
);

app.get(['/admin-login.html', '/admin-register.html'], (req, res, next) =>
  identity(req)?.role === 'admin' ? res.redirect(302, '/cook.html') : next()
);

app.use(express.static(path.join(__dirname, 'public'), { etag: false, maxAge: 0 }));

app.listen(PORT, '0.0.0.0', () => console.log(`Gateway ready on ${PORT}`));
