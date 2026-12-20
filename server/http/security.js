import { timingSafeEqual } from 'node:crypto';

export function localHost(host) { return /^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host || ''); }
export function localOrigin(origin, host) { return origin === `http://${host}`; }
export function extensionOrigin(origin) { return typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin); }

export function securityMiddleware() {
  return (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    if (!localHost(req.headers.host)) return res.status(403).json({ error: '不允许的主机。' });
    const origin = req.headers.origin;
    const isLocal = localOrigin(origin, req.headers.host);
    const isExtension = extensionOrigin(origin);
    if (origin && !isLocal && !isExtension) return res.status(403).json({ error: '不允许的来源。' });
    if (origin) {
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

export function exportOpenGuard(req, res, next) {
  const { host, origin } = req.headers;
  const fetchSite = req.headers['sec-fetch-site'];
  if (!origin || !localHost(host) || !localOrigin(origin, host) || (fetchSite !== undefined && fetchSite !== 'same-origin')) {
    return res.status(403).json({ error: '只允许从本地管理页开启迁移。' });
  }
  next();
}

export function extensionOriginGuard(req, res, next) {
  if (!extensionOrigin(req.headers.origin)) return res.status(403).json({ error: '只允许扩展来源调用导出接口。' });
  next();
}

// A missing or empty secret never matches, so "Bearer null" cannot pass for a closed window.
export function bearerMatches(header, secret) {
  if (typeof secret !== 'string' || !secret) return false;
  const actual = Buffer.from(header || '');
  const expected = Buffer.from(`Bearer ${secret}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function bearerAuth(getSecret, message = '请先在管理界面获取配对 token。') {
  return (req, res, next) => {
    if (!bearerMatches(req.headers.authorization, getSecret())) return res.status(401).json({ error: message });
    next();
  };
}
