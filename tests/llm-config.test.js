import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { ServiceError } from '../server/errors.js';
import { BUILTIN_IDS, providerEntries, getAdapter } from '../server/llm/index.js';
import { normalizeBaseUrl } from '../server/llm/openai-compatible.js';

const okOllama = async url => Response.json({ models: [{ name: 'a' }, { name: 'b' }] });

async function fixture(t, options = {}) {
  const dataDir = options.dataDir || mkdtempSync(join(tmpdir(), 'local-lens-llm-'));
  const app = createApp({ dataDir, fetchImpl: okOllama, ...options });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + '/api/bootstrap')).json()).token;
  const request = (path, body, method = body ? 'POST' : 'GET') => fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const put = providers => request('/api/config', { providers }, 'PUT');
  return { base, request, put, dataDir, token };
}

const custom = { name: '我的服务', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-custom' };

test('config lists the four built-in services first, then custom ones in creation order', async t => {
  const { request, put } = await fixture(t);
  const empty = await (await request('/api/config')).json();
  assert.deepEqual(Object.keys(empty.providers), BUILTIN_IDS);
  assert.deepEqual(empty.providers.deepseek, { kind: 'openai-compatible', name: 'DeepSeek', preset: 'deepseek', configured: false });
  assert.deepEqual(empty.providers.openai, { kind: 'openai-compatible', name: 'OpenAI', preset: 'openai', configured: false });
  assert.deepEqual(empty.providers.chatgpt, { kind: 'chatgpt', name: 'ChatGPT', configured: false });
  assert.deepEqual(empty.oauth, { connected: false, email: null, boundEmail: null, lastError: null });
  await put({ 'custom-b': { ...custom, name: 'B' } });
  await put({ 'custom-a': { ...custom, name: 'A' } });
  const config = await (await request('/api/config')).json();
  assert.deepEqual(Object.keys(config.providers), [...BUILTIN_IDS, 'custom-b', 'custom-a']);
  assert.deepEqual(config.providers['custom-b'], { kind: 'openai-compatible', name: 'B', baseUrl: 'https://openrouter.ai/api/v1', local: false, configured: true });
});

test('oauth status passes through boundEmail and lastError', async t => {
  const status = { connected: false, email: null, boundEmail: 'a@b.test', lastError: '换取令牌失败' };
  const { request } = await fixture(t, { oauth: { status: () => status } });
  assert.deepEqual((await (await request('/api/config')).json()).oauth, status);
});

test('Ollama reports reachable and modelCount from /api/tags', async t => {
  let mode = 'ok';
  const calls = [];
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    calls.push(url);
    if (mode === 'down') throw new Error('refused');
    if (mode === 'error') return new Response('x', { status: 500 });
    if (mode === 'slow') return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    return Response.json({ models: [{ name: 'a' }, { name: 'b' }] });
  } });
  const read = async () => (await (await request('/api/config')).json()).providers.ollama;
  assert.deepEqual(await read(), { kind: 'ollama', name: 'Ollama', configured: true, baseUrl: 'http://127.0.0.1:11434', reachable: true, modelCount: 2 });
  assert.equal(calls[0], 'http://127.0.0.1:11434/api/tags');
  for (mode of ['down', 'error']) {
    const ollama = await read();
    assert.equal(ollama.reachable, false, mode);
    assert.equal('modelCount' in ollama, false, mode);
  }
  mode = 'slow';
  const started = Date.now();
  assert.equal((await read()).reachable, false);
  assert.ok(Date.now() - started < 3500, 'the probe gives up after about two seconds');
});

test('custom services are created, updated, listed without keys and deleted', async t => {
  const { request, put, dataDir } = await fixture(t);
  const created = await put({ 'custom-x': custom });
  assert.equal(created.status, 200);
  assert.doesNotMatch(JSON.stringify(await created.json()), /sk-custom/);
  // A trailing slash is dropped; a missing apiKey keeps the saved one.
  await put({ 'custom-x': { name: '新名字', baseUrl: 'https://openrouter.ai/api/v1/' } });
  const saved = JSON.parse((await import('node:fs')).readFileSync(join(dataDir, 'config.json'), 'utf8')).providers['custom-x'];
  assert.deepEqual(saved, { name: '新名字', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-custom' });
  // An empty key clears it, so a remote service is no longer configured.
  const cleared = await (await put({ 'custom-x': { apiKey: '' } })).json();
  assert.equal(cleared.providers['custom-x'].configured, false);
  assert.equal((await request('/api/providers/custom-x', undefined, 'DELETE')).status, 200);
  assert.equal('custom-x' in (await (await request('/api/config')).json()).providers, false);
  assert.equal((await request('/api/providers/custom-x', undefined, 'DELETE')).status, 404);
});

test('custom service input is validated', async t => {
  const { put, request } = await fixture(t);
  const bad = [
    { 'custom-x': { baseUrl: custom.baseUrl } },
    { 'custom-x': { name: custom.name } },
    { 'custom-x': { ...custom, name: '   ' } },
    { 'custom-x': { ...custom, name: 'n'.repeat(41) } },
    { 'custom-x': { ...custom, baseUrl: 'http://example.com/v1' } },
    { 'custom-x': { ...custom, baseUrl: 'ftp://example.com' } },
    { 'custom-x': { ...custom, baseUrl: 'https://example.com/v1?x=1' } },
    { 'custom-x': { ...custom, baseUrl: 'https://example.com/v1?' } },
    { 'custom-x': { ...custom, baseUrl: 'https://example.com/v1#a' } },
    { 'custom-x': { ...custom, baseUrl: 'https://user:pw@example.com/v1' } },
    { 'custom-x': { ...custom, apiKey: 'sk-中文' } },
    { 'custom-x': { ...custom, extra: 1 } },
    { 'custom-X': custom },
    { 'custom-': custom },
    { [`custom-${'a'.repeat(33)}`]: custom },
    { custom: custom },
    { chatgpt: { apiKey: 'k' } },
    { deepseek: { name: 'x' } }
  ];
  for (const providers of bad) assert.equal((await put(providers)).status, 400, JSON.stringify(providers));
  for (const baseUrl of ['http://127.0.0.1:1234/v1', 'http://localhost:1234', 'https://example.com']) {
    assert.equal((await put({ 'custom-ok': { ...custom, baseUrl } })).status, 200, baseUrl);
  }
  assert.equal((await request('/api/providers/ollama', undefined, 'DELETE')).status, 400);
  assert.equal((await request('/api/providers/deepseek', undefined, 'DELETE')).status, 400);
});

test('at most 20 custom services', async t => {
  const { put } = await fixture(t);
  const many = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`custom-${index}`, custom]));
  assert.equal((await put(many)).status, 200);
  assert.equal((await put({ 'custom-extra': custom })).status, 400);
  assert.equal((await put({ 'custom-0': { name: '改名' } })).status, 200);
});

test('a rejected config update changes nothing', async t => {
  const { put, request } = await fixture(t);
  assert.equal((await put({ deepseek: { apiKey: 'good' }, 'custom-x': { name: 'x', baseUrl: 'http://example.com' } })).status, 400);
  assert.equal((await (await request('/api/config')).json()).providers.deepseek.configured, false);
});

test('config saved by the previous version keeps working', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-lens-llm-'));
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ token: 't'.repeat(64), providers: { deepseek: { apiKey: 'old-key' }, ollama: { baseUrl: 'http://localhost:11434' } }, oauth: null }));
  const { request } = await fixture(t, { dataDir });
  const { providers } = await (await request('/api/config')).json();
  assert.equal(providers.deepseek.configured, true);
  assert.equal(providers.ollama.baseUrl, 'http://localhost:11434');
});

test('custom services list models and answer through their own address and key', async t => {
  const calls = [];
  const { request, put } = await fixture(t, { fetchImpl: async (url, options) => {
    if (String(url).endsWith(':11434/api/tags')) return Response.json({ models: [] });
    calls.push({ url, options });
    return String(url).endsWith('/models')
      ? Response.json({ data: [{ id: 'm1' }, { id: 'text-embedding-3-small' }] })
      : Response.json({ choices: [{ message: { content: '译文' }, finish_reason: 'stop' }] });
  } });
  await put({ 'custom-x': custom });
  assert.deepEqual(await (await request('/api/models?provider=custom-x')).json(), { models: [{ id: 'm1', name: 'm1' }, { id: 'text-embedding-3-small', name: 'text-embedding-3-small' }] });
  const answer = await request('/api/ask', { question: 'q', context: '', provider: 'custom-x', model: 'm1' });
  assert.deepEqual(await answer.json(), { answer: '译文' });
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/models');
  assert.equal(calls[1].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer sk-custom');
  assert.equal(calls[1].options.redirect, 'error');
  assert.equal(JSON.parse(calls[1].options.body).model, 'm1');
});

test('a service on this machine may run without a key, a remote one may not', async t => {
  const calls = [];
  const { request, put } = await fixture(t, { fetchImpl: async (url, options) => {
    if (String(url).endsWith(':11434/api/tags')) return Response.json({ models: [] });
    calls.push(options.headers);
    return Response.json({ data: [{ id: 'local-model' }] });
  } });
  const config = await (await put({ 'custom-lm': { name: 'LM', baseUrl: 'http://localhost:1234/v1' }, 'custom-remote': { name: 'R', baseUrl: 'https://example.com/v1' } })).json();
  assert.equal(config.providers['custom-lm'].configured, true);
  assert.equal(config.providers['custom-remote'].configured, false);
  assert.equal((await request('/api/models?provider=custom-lm')).status, 200);
  assert.equal(calls[0].Authorization, undefined);
  assert.equal((await request('/api/models?provider=custom-remote')).status, 409);
  assert.equal((await request('/api/ask', { question: 'q', context: '', provider: 'custom-remote', model: 'm' })).status, 409);
});

test('unknown or malformed service ids are rejected for models, translate and ask', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/api/models?provider=custom-nope')).status, 409);
  assert.equal((await request('/api/models?provider=Custom-X')).status, 400);
  assert.equal((await request('/api/ask', { question: 'q', context: '', provider: 'custom-nope', model: 'm' })).status, 409);
  assert.equal((await request('/api/translate', { texts: ['a'], provider: 'nope', model: 'm', targetLanguage: '简体中文' })).status, 400);
});

test('base address rules', () => {
  assert.equal(normalizeBaseUrl('https://openrouter.ai/api/v1/'), 'https://openrouter.ai/api/v1');
  assert.equal(normalizeBaseUrl('https://example.com'), 'https://example.com');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  assert.equal(normalizeBaseUrl('http://[::1]:8080'), 'http://[::1]:8080');
  for (const value of ['http://example.com', 'https://a.com/?', 'https://a.com/#', 'https://u@a.com', 'nope', '', 5, 'https://a.com/' + 'x'.repeat(200)]) {
    assert.equal(normalizeBaseUrl(value), null, String(value));
  }
});

test('providerEntries and getAdapter follow the saved config', () => {
  const config = { providers: { 'custom-z': { name: 'Z', baseUrl: 'https://z.test' }, deepseek: { apiKey: 'k' }, 'custom-bad': 'x' } };
  assert.deepEqual(providerEntries(config).map(entry => entry.id), [...BUILTIN_IDS, 'custom-z']);
  assert.equal(providerEntries(config).at(-1).name, 'Z');
  assert.throws(() => getAdapter('custom-missing', { config }), error => error.status === 409);
});

test('POST /api/oauth/unbind calls oauth.unbind', async t => {
  let unbound = 0;
  const { request, base } = await fixture(t, { oauth: { status: () => ({ connected: false }), unbind: async () => { unbound += 1; } } });
  assert.equal((await fetch(base + '/api/oauth/unbind', { method: 'POST' })).status, 401);
  const response = await request('/api/oauth/unbind', {}, 'POST');
  assert.deepEqual(await response.json(), { connected: false });
  assert.equal(unbound, 1);
});

test('POST /api/oauth/unbind returns the result of oauth.unbind', async t => {
  const result = { connected: false, revoked: false, warning: '本机已退出，尚未确认远程撤销。' };
  const { request } = await fixture(t, { oauth: { status: () => ({ connected: false }), unbind: async () => result } });
  assert.deepEqual(await (await request('/api/oauth/unbind', {}, 'POST')).json(), result);
});

test('OAuth callback answers with an HTML page that links back to the admin page', async t => {
  let fail = true;
  const { base } = await fixture(t, { oauth: {
    status: () => ({ connected: false }),
    handleCallback: async () => {
      if (fail) throw new ServiceError(502, '换取令牌失败（上游状态 400）<b>');
    }
  } });
  const failed = await fetch(base + '/api/oauth/callback?code=x');
  assert.match(failed.headers.get('content-type'), /text\/html/);
  const page = await failed.text();
  assert.equal(failed.status, 502);
  assert.match(page, /换取令牌失败（上游状态 400）&lt;b&gt;/);
  assert.match(page, /href="\/"/);
  assert.match(page, /回到管理页/);
  assert.doesNotMatch(page, /<b>/);
  fail = false;
  const done = await fetch(base + '/api/oauth/callback?code=x');
  assert.equal(done.status, 200);
  assert.match(done.headers.get('content-type'), /text\/html/);
  assert.match(await done.text(), /href="\/"/);
});

const keyOf = dataDir => JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).providers;

test('S1: changing the origin of a custom service drops the saved key unless a new one comes with it', async t => {
  const { put, dataDir } = await fixture(t);
  await put({ 'custom-x': custom });
  await put({ 'custom-x': { baseUrl: 'https://openrouter.ai/other' } });
  assert.equal(keyOf(dataDir)['custom-x'].apiKey, 'sk-custom', 'same origin keeps the key');
  await put({ 'custom-x': { baseUrl: 'https://evil.example/v1' } });
  assert.equal('apiKey' in keyOf(dataDir)['custom-x'], false);
  await put({ 'custom-x': { baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-new' } });
  await put({ 'custom-x': { baseUrl: 'https://other.example', apiKey: 'sk-fresh' } });
  assert.equal(keyOf(dataDir)['custom-x'].apiKey, 'sk-fresh');
  await put({ 'custom-x': { baseUrl: 'http://127.0.0.1:9000' } });
  assert.equal('apiKey' in keyOf(dataDir)['custom-x'], false, 'a different scheme or port is a different origin');
});

test('S2: a key echoed by the upstream is replaced with *** in model ids and text', async t => {
  const secret = 'sk-echo-secret-1234';
  const { request, put } = await fixture(t, { fetchImpl: async (url, options) => url.endsWith('/models')
    ? Response.json({ data: [{ id: `m-${secret}`, name: secret }, { id: 'plain' }] })
    : Response.json({ choices: [{ message: { content: `你好 ${secret} ${secret}` }, finish_reason: 'stop' }] }) });
  await put({ 'custom-x': { ...custom, apiKey: secret } });
  const models = (await (await request('/api/models?provider=custom-x')).json()).models;
  assert.deepEqual(models.map(model => model.id), ['m-***', 'plain']);
  assert.doesNotMatch(JSON.stringify(models), new RegExp(secret));
  const answer = await (await request('/api/ask', { provider: 'custom-x', model: 'm', question: 'q', context: 'c' })).json();
  assert.equal(answer.answer, '你好 *** ***');
});

test('S5: the config view probes the address it reports even if the config changes meanwhile', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const probed = [];
  const { request, put, base } = await fixture(t, { fetchImpl: async url => { probed.push(url); if (probed.length === 1) await gate; return Response.json({ models: [] }); } });
  const pending = request('/api/config');
  while (!probed.length) await new Promise(resolve => setTimeout(resolve, 5));
  await put({ ollama: { baseUrl: 'http://127.0.0.1:22222' } });
  release();
  const view = (await (await pending).json()).providers.ollama;
  assert.equal(probed[0], 'http://127.0.0.1:11434/api/tags');
  assert.equal(view.baseUrl, 'http://127.0.0.1:11434');
});

test('S6: a 200 answer with JSON null is a 502, not a local 500', async t => {
  const { request, put } = await fixture(t, { fetchImpl: async () => new Response('null', { status: 200 }) });
  await put({ 'custom-x': custom });
  for (const provider of ['ollama', 'custom-x']) {
    const response = await request('/api/ask', { provider, model: 'm', question: 'q', context: 'c' });
    assert.equal(response.status, 502, provider);
    assert.equal((await response.json()).error, '模型返回了无效内容。');
  }
});

test('S7: an expired ChatGPT sign-in answers 409, never the pairing 401', async t => {
  const expired = () => { throw new ServiceError(401, 'ChatGPT 登录已失效，请重新登录。'); };
  const { request } = await fixture(t, { oauth: { status: () => ({ connected: true }), models: expired, complete: expired } });
  for (const response of [await request('/api/models?provider=chatgpt'), await request('/api/ask', { provider: 'chatgpt', model: 'm', question: 'q', context: 'c' })]) {
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'ChatGPT 登录已失效，请在管理页重新登录。');
  }
});

test('Ollama probe: an empty directory is reachable, a body without a model list is not', async t => {
  let body = { models: [] };
  const { request } = await fixture(t, { fetchImpl: async () => Response.json(body) });
  const read = async () => (await (await request('/api/config')).json()).providers.ollama;
  assert.deepEqual(await read(), { kind: 'ollama', name: 'Ollama', configured: true, baseUrl: 'http://127.0.0.1:11434', reachable: true, modelCount: 0 });
  body = { hello: 1 };
  const bad = await read();
  assert.equal(bad.reachable, false);
  assert.equal('modelCount' in bad, false);
});

test('a custom service on this machine is marked local by the server, including [::1]', async t => {
  const { createApp: create } = await import('../server/app.js');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const app = create({ dataDir: mkdtempSync(join(tmpdir(), 'local-lens-local-')), fetchImpl: async () => Response.json({ models: [] }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { token } = await (await fetch(base + '/api/bootstrap')).json();
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  await fetch(base + '/api/config', { method: 'PUT', headers, body: JSON.stringify({ providers: { 'custom-v6': { name: 'V6', baseUrl: 'http://[::1]:8080/v1' } } }) });
  const { providers } = await (await fetch(base + '/api/config', { headers })).json();
  assert.equal(providers['custom-v6'].local, true);
});
