import { timingSafeEqual } from 'node:crypto';

export function localHost(host) { return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host || ''); }
export function localOrigin(origin, host) { return origin === `http://${host}`; }

export function securityMiddleware() {
  return (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    if (!localHost(req.headers.host)) return res.status(403).json({ error: '不允许的主机。' });
    const origin = req.headers.origin;
    const isLocal = localOrigin(origin, req.headers.host);
    const isExtension = /^chrome-extension:\/\/[a-p]{32}$/.test(origin || '');
    if (origin && !isLocal && !isExtension) return res.status(403).json({ error: '不允许的来源。' });
    if (origin && (isLocal || isExtension)) {
      res.set('Access-Control-Allow-Origin', origin).vary('Origin');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  };
}

export function bootstrapGuard(req, res, next) {
  if ((req.headers.origin && !localOrigin(req.headers.origin, req.headers.host)) ||
      (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
    return res.status(403).json({ error: '请从本地管理界面配对。' });
  }
  next();
}

export function bearerAuth(getToken) {
  return (req, res, next) => {
    const actual = Buffer.from(req.headers.authorization || '');
    const expected = Buffer.from(`Bearer ${getToken()}`);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return res.status(401).json({ error: '请先在管理界面获取配对 token。' });
    next();
  };
}
