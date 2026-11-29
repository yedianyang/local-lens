import test from 'node:test';
import assert from 'node:assert/strict';
import { ServiceError } from '../server/errors.js';
import { localHost, localOrigin } from '../server/http/security.js';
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
