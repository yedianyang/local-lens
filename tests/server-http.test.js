import test from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from '../server/errors.js';
import { localHost, localOrigin, extensionOrigin, exportOpenGuard, extensionOriginGuard } from '../server/http/security.js';
import { errorBody, renderCallbackPage } from '../server/http/respond.js';
import { isLocalUrl, normalizeBaseUrl } from '../server/llm/index.js';

test('localHost accepts loopback addresses with optional ports', () => {
  for (const host of ['localhost', '127.0.0.1:47821', '[::1]:47821']) {
    assert.equal(localHost(host), true, host);
  }
  for (const host of [undefined, 'localhost.example.com', '0.0.0.0:47821']) {
    assert.equal(localHost(host), false, host);
  }
});

test('localOrigin requires an exact HTTP origin for the request host', () => {
  const host = 'localhost:47821';
  assert.equal(localOrigin('http://localhost:47821', host), true);
  assert.equal(localOrigin('https://localhost:47821', host), false);
  assert.equal(localOrigin('http://localhost:47822', host), false);
});

test('errorBody maps service and malformed request errors without leaking internal errors', () => {
  assert.deepEqual(errorBody(new ServiceError(409, '服务不可用。')), { status: 409, error: '服务不可用。' });
  assert.deepEqual(errorBody(Object.assign(new SyntaxError(), { status: 413 })), { status: 413, error: '请求过大。' });
  assert.deepEqual(errorBody(new SyntaxError()), { status: 400, error: '请求 JSON 无效。' });
  assert.deepEqual(errorBody(new Error('private text')), { status: 500, error: '本地服务处理失败，请重试。' });
});

test('renderCallbackPage escapes the title and detail', () => {
  const html = renderCallbackPage('<script>', `"&'`);
  assert.match(html, /<h1>&lt;script&gt;<\/h1>/);
  assert.match(html, /<p>&quot;&amp;&#39;<\/p>/);
  assert.match(html, /<a href="\/">回到管理页<\/a>/);
});

test('the LLM facade exposes URL normalization and loopback detection', () => {
  assert.equal(normalizeBaseUrl('http://localhost:1234/v1/'), 'http://localhost:1234/v1');
  assert.equal(isLocalUrl(new URL('http://localhost:1234/v1')), true);
  assert.equal(isLocalUrl(new URL('https://example.com/v1')), false);
});

const EXT_ID = 'a'.repeat(32);
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const LOCAL_HOST = '127.0.0.1:47821';
const LOCAL_ORIGIN = `http://${LOCAL_HOST}`;

function runGuard(guard, headers) {
  const res = {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let nextCalls = 0;
  guard({ headers }, res, () => { nextCalls += 1; });
  return { res, nextCalls };
}

function assertAllowed(guard, headers) {
  const { res, nextCalls } = runGuard(guard, headers);
  assert.equal(nextCalls, 1, JSON.stringify(headers));
  assert.equal(res.statusCode, 200, JSON.stringify(headers));
  assert.equal(res.body, undefined, JSON.stringify(headers));
}

function assertRejected(guard, headers, error) {
  const { res, nextCalls } = runGuard(guard, headers);
  assert.equal(nextCalls, 0, JSON.stringify(headers));
  assert.equal(res.statusCode, 403, JSON.stringify(headers));
  assert.deepEqual(res.body, { error }, JSON.stringify(headers));
}

test('extensionOrigin matches only 32-char a-p chrome-extension origins', () => {
  assert.equal(extensionOrigin(EXT_ORIGIN), true);
  assert.equal(extensionOrigin(`chrome-extension://${'abcdefghijklmnop'.repeat(2)}`), true);
  for (const origin of [
    `chrome-extension://${'A'.repeat(32)}`,
    `CHROME-EXTENSION://${EXT_ID}`,
    `Chrome-Extension://${EXT_ID}`,
    `chrome-extension://${'a'.repeat(31)}`,
    `chrome-extension://${'a'.repeat(33)}`,
    `chrome-extension://${'a'.repeat(31)}q`,
    `chrome-extension://${'a'.repeat(31)}1`,
    `${EXT_ORIGIN}/`,
    `${EXT_ORIGIN}/options.html`,
    `${EXT_ORIGIN}\n`,
    ` ${EXT_ORIGIN}`,
    `${EXT_ORIGIN} `,
    `x${EXT_ORIGIN}`,
    `${EXT_ORIGIN}.evil.com`,
    `chrome-extension://${EXT_ID}:443`,
    `moz-extension://${EXT_ID}`,
    `https://${EXT_ID}`,
    LOCAL_ORIGIN,
    'null',
    '',
    undefined,
    null,
  ]) {
    assert.equal(extensionOrigin(origin), false, String(origin));
  }
});

test('exportOpenGuard requires same-origin local Origin and rejects missing Origin or non-same-origin Sec-Fetch-Site', () => {
  const error = '只允许从本地管理页开启迁移。';
  assertAllowed(exportOpenGuard, { host: LOCAL_HOST, origin: LOCAL_ORIGIN });
  assertAllowed(exportOpenGuard, { host: LOCAL_HOST, origin: LOCAL_ORIGIN, 'sec-fetch-site': 'same-origin' });
  assertAllowed(exportOpenGuard, { host: 'localhost:47821', origin: 'http://localhost:47821', 'sec-fetch-site': 'same-origin' });

  for (const headers of [
    { host: LOCAL_HOST },
    { host: LOCAL_HOST, 'sec-fetch-site': 'same-origin' },
    { host: LOCAL_HOST, origin: '' },
    { host: LOCAL_HOST, origin: 'null' },
    { host: LOCAL_HOST, origin: 'null', 'sec-fetch-site': 'same-origin' },
    { host: LOCAL_HOST, origin: EXT_ORIGIN },
    { host: LOCAL_HOST, origin: EXT_ORIGIN, 'sec-fetch-site': 'same-origin' },
    { host: LOCAL_HOST, origin: 'https://example.com' },
    { host: LOCAL_HOST, origin: 'https://example.com', 'sec-fetch-site': 'cross-site' },
    { host: LOCAL_HOST, origin: 'http://127.0.0.1:47822' },
    { host: LOCAL_HOST, origin: 'http://localhost:47821' },
    { host: LOCAL_HOST, origin: 'https://127.0.0.1:47821' },
    { host: LOCAL_HOST, origin: 'HTTP://127.0.0.1:47821' },
    { host: LOCAL_HOST, origin: `${LOCAL_ORIGIN}/` },
    { host: LOCAL_HOST, origin: `${LOCAL_ORIGIN}.evil.com` },
    { host: LOCAL_HOST, origin: `${LOCAL_ORIGIN} ` },
    { host: LOCAL_HOST, origin: LOCAL_ORIGIN, 'sec-fetch-site': 'none' },
    { host: LOCAL_HOST, origin: LOCAL_ORIGIN, 'sec-fetch-site': 'cross-site' },
    { host: LOCAL_HOST, origin: LOCAL_ORIGIN, 'sec-fetch-site': 'same-site' },
    { host: LOCAL_HOST, origin: LOCAL_ORIGIN, 'sec-fetch-site': 'Same-Origin' },
    { host: LOCAL_HOST, origin: LOCAL_ORIGIN, 'sec-fetch-site': '' },
    { origin: 'http://undefined' },
    { host: 'evil.com', origin: 'http://evil.com' },
    { host: 'evil.com', origin: 'http://evil.com', 'sec-fetch-site': 'same-origin' },
  ]) {
    assertRejected(exportOpenGuard, headers, error);
  }
});

test('extensionOriginGuard allows only Chrome extension origins', () => {
  const error = '只允许扩展来源调用导出接口。';
  assertAllowed(extensionOriginGuard, { host: LOCAL_HOST, origin: EXT_ORIGIN });
  for (const headers of [
    { host: LOCAL_HOST },
    { host: LOCAL_HOST, origin: '' },
    { host: LOCAL_HOST, origin: 'null' },
    { host: LOCAL_HOST, origin: LOCAL_ORIGIN },
    { host: LOCAL_HOST, origin: LOCAL_ORIGIN, 'sec-fetch-site': 'same-origin' },
    { host: LOCAL_HOST, origin: 'https://example.com' },
    { host: LOCAL_HOST, origin: `chrome-extension://${'a'.repeat(31)}` },
    { host: LOCAL_HOST, origin: `chrome-extension://${'z'.repeat(32)}` },
    { host: LOCAL_HOST, origin: `chrome-extension://${'A'.repeat(32)}` },
    { host: LOCAL_HOST, origin: `CHROME-EXTENSION://${EXT_ID}` },
    { host: LOCAL_HOST, origin: `${EXT_ORIGIN}/` },
    { host: LOCAL_HOST, origin: `${EXT_ORIGIN}/manifest.json` },
    { host: LOCAL_HOST, origin: `https://evil.com/${EXT_ORIGIN}` },
  ]) {
    assertRejected(extensionOriginGuard, headers, error);
  }
});
