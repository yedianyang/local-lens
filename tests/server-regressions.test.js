// Regression checks from the second-round server review: key redaction, stale OAuth callbacks,
// translation cache isolation by endpoint and clears racing with in-flight requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const loadModule = file => import(pathToFileURL(join(root, 'server', file)).href);
const { createApp } = await loadModule('app.js');
const { createOAuth } = await loadModule('oauth.js');
const { createTranslationCache } = await loadModule('translation-cache.js');
const dir = () => mkdtempSync(join(tmpdir(), 'local-lens-regression-'));
const deferred = () => Promise.withResolvers();
const ndjson = 'application/x-ndjson';
const modelBody = (opts) => JSON.parse(opts.body);
const textsOf = (body) => JSON.parse(body.messages.at(-1).content).texts;
const ollama = (translations) => Response.json({ message: { content: JSON.stringify({ translations }) }, done_reason: 'stop' });
const compatible = (translations) => Response.json({ choices: [{ message: { content: JSON.stringify({ translations }) }, finish_reason: 'stop' }] });

async function fixture(t, fetchImpl) {
  const dataDir = dir();
  const app = createApp({ dataDir, fetchImpl, translationCacheOptions: { flushMs: 0 } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const { token } = await (await fetch(base + '/api/bootstrap')).json();
  const request = (path, method = 'GET', body, accept) => fetch(base + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(accept ? { Accept: accept } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const translate = (texts, fields = {}, accept) => request('/api/translate', 'POST', { provider: 'ollama', model: 'test-model', targetLanguage: 'zh', texts, ...fields }, accept);
  return { request, translate, app, dataDir };
}

test('S1 origin update never transmits old key; explicitly supplied key goes to new origin', async t => {
  const calls = [];
  const { request } = await fixture(t, async (url, opts) => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [] });
    calls.push({ url, auth: opts.headers.Authorization });
    return Response.json({ data: [{ id: 'm' }] });
  });
  const id = 'custom-route';
  await request('/api/config', 'PUT', { providers: { [id]: { name: 'Test', baseUrl: 'https://first.example.test/v1', apiKey: 'fake-first' } } });
  await request('/api/config', 'PUT', { providers: { [id]: { baseUrl: 'http://127.0.0.1:40000/v1' } } });
  assert.equal((await request('/api/models?provider=' + id)).status, 200);
  await request('/api/config', 'PUT', { providers: { [id]: { baseUrl: 'https://second.example.test/v1', apiKey: 'fake-second' } } });
  assert.equal((await request('/api/models?provider=' + id)).status, 200);
  assert.deepEqual(calls, [{ url: 'http://127.0.0.1:40000/v1/models', auth: undefined }, { url: 'https://second.example.test/v1/models', auth: 'Bearer fake-second' }]);
});

for (const key of ['fixture-plain-key', 'fixture-"quoted"-key']) {
  test('S2: structured translation redacts configured ' + (key.includes('"') ? 'quoted' : 'plain') + ' key before returning and writing it', async t => {
    const { dataDir, request, translate, app } = await fixture(t, async url => {
      if (url.endsWith('/api/tags')) return Response.json({ models: [] });
      return compatible(['译文 ' + key]);
    });
    const id = 'custom-fixture';
    assert.equal((await request('/api/config', 'PUT', { providers: { [id]: { name: 'Test', baseUrl: 'http://127.0.0.1:40000/v1', apiKey: key } } })).status, 200);
    const response = await translate(['Example text.'], { provider: id }, ndjson);
    const lines = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.equal(lines.at(-1).type, 'result');
    app.locals.flushTranslations();
    const file = JSON.parse(readFileSync(join(dataDir, 'translations.json'), 'utf8'));
    const returnedKey = lines.at(-1).data.translations[0].includes(key);
    const storedKey = Object.values(file).some(entry => entry.text.includes(key));
    assert.deepEqual({ returnedKey, storedKey }, { returnedKey: false, storedKey: false });
  });
}

test('S3 expired callback with the original state leaves status unchanged', async () => {
  let clock = Date.now();
  let saved = null;
  const store = { getOAuth: () => saved, setOAuth: record => { saved = record; } };
  const oauth = createOAuth({ store, now: () => clock, fetchImpl: async () => assert.fail('upstream must not be called') });
  const { url } = await oauth.start();
  const { searchParams } = new URL(url);
  clock += 600001;
  await assert.rejects(oauth.handleCallback({ state: searchParams.get('state'), code: 'fixture', client_id: 'fixture-client' }), /登录已过期/);
  assert.equal(oauth.status().lastError, null);
});

test('cache isolates different configured endpoints even if ID and model stayed the same', async t => {
  const calls = [];
  const { request, translate } = await fixture(t, async (url, opts) => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [] });
    calls.push(url);
    const label = new URL(url).port === '40101' ? '旧服务' : '新服务';
    return compatible(textsOf(modelBody(opts)).map(text => label + text));
  });
  const id = 'custom-route';
  const send = () => translate(['text'], { provider: id }).then(res => res.json());
  await request('/api/config', 'PUT', { providers: { [id]: { name: 'Test', baseUrl: 'http://127.0.0.1:40101/v1' } } });
  assert.deepEqual((await send()).translations, ['旧服务text']);
  await request('/api/config', 'PUT', { providers: { [id]: { baseUrl: 'http://127.0.0.1:40102/v1' } } });
  assert.deepEqual({ translations: (await send()).translations, calls: calls.length }, { translations: ['新服务text'], calls: 2 });
});

test('cache does not reuse an old translation after deleting and recreating a service with the same ID', async t => {
  const calls = [];
  const { request, translate } = await fixture(t, async (url, opts) => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [] });
    calls.push(url);
    const label = new URL(url).port === '40101' ? '旧服务' : '新服务';
    return compatible(textsOf(modelBody(opts)).map(text => label + text));
  });
  const id = 'custom-route';
  const send = () => translate(['text'], { provider: id }).then(res => res.json());
  await request('/api/config', 'PUT', { providers: { [id]: { name: 'Test', baseUrl: 'http://127.0.0.1:40101/v1' } } });
  assert.deepEqual((await send()).translations, ['旧服务text']);
  assert.equal((await request('/api/providers/' + id, 'DELETE')).status, 200);
  assert.equal((await request('/api/config', 'PUT', { providers: { [id]: { name: 'New fixture', baseUrl: 'http://127.0.0.1:40102/v1' } } })).status, 200);
  assert.deepEqual({ translations: (await send()).translations, calls: calls.length }, { translations: ['新服务text'], calls: 2 });
});

test('clear is durable when a translation already started before clearing completes afterward', async t => {
  const started = deferred(), release = deferred();
  const { request, translate, app, dataDir } = await fixture(t, async (url, opts) => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [] });
    const texts = textsOf(modelBody(opts));
    if (texts[0] === 'Pending') { started.resolve(); await release.promise; }
    return ollama(texts.map(text => '译文 ' + text));
  });
  await translate(['Existing']);
  const pending = translate(['Pending']);
  await started.promise;
  const cleared = await request('/api/translations', 'DELETE');
  assert.equal(cleared.status, 200);
  const path = join(dataDir, 'translations.json');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
  release.resolve();
  assert.deepEqual(await (await pending).json(), { translations: ['译文 Pending'] });
  app.locals.flushTranslations();
  const { translationCache } = await (await request('/api/config')).json();
  assert.deepEqual({ entries: translationCache.entries, diskEntries: Object.keys(JSON.parse(readFileSync(path, 'utf8'))).length }, { entries: 0, diskEntries: 0 });
});

test('concurrent JSON and NDJSON misses persist with source order, fields, partial hits and identical text handled', async t => {
  const started = deferred(), release = deferred();
  let held = 0;
  const seen = [];
  const { request, translate, app, dataDir } = await fixture(t, async (url, opts) => {
    if (url.endsWith('/api/tags')) return Response.json({ models: [] });
    const body = modelBody(opts);
    const { texts, targetLanguage } = JSON.parse(body.messages.at(-1).content);
    seen.push(texts);
    if (texts.some(text => /^miss/.test(text))) {
      if (++held === 2) started.resolve();
      await release.promise;
    }
    const translations = texts.map(text => text === 'same' ? text : new URL(url).port + '/' + body.model + '/' + targetLanguage + '/' + text);
    return url.endsWith('/api/chat') ? ollama(translations) : compatible(translations);
  });
  const data = response => response.json().then(body => body.translations);
  const cachePath = join(dataDir, 'translations.json');
  await request('/api/config', 'PUT', { providers: { 'custom-diff': { name: 'Test', baseUrl: 'http://127.0.0.1:40103/v1' } } });
  assert.deepEqual(await data(await translate(['cached', 'same'])), ['11434/test-model/zh/cached', 'same']);
  const streaming = translate(['miss1', 'cached', 'cached', 'miss2'], {}, ndjson);
  const json = translate(['cached', 'miss3'], { model: 'different' });
  await started.promise;
  release.resolve();
  const frames = (await (await streaming).text()).trim().split('\n').map(JSON.parse);
  assert.deepEqual(frames.at(-1), { type: 'result', data: { translations: ['11434/test-model/zh/miss1', '11434/test-model/zh/cached', '11434/test-model/zh/cached', '11434/test-model/zh/miss2'] } });
  assert.deepEqual(await data(await json), ['11434/different/zh/cached', '11434/different/zh/miss3']);
  assert.ok(seen.some(texts => JSON.stringify(texts) === '["miss1","miss2"]'));
  assert.deepEqual(await data(await translate(['cached'], { targetLanguage: 'ja' })), ['11434/test-model/ja/cached']);
  assert.deepEqual(await data(await translate(['cached'], { provider: 'custom-diff' })), ['40103/test-model/zh/cached']);
  await translate(['same']);
  assert.deepEqual(seen.at(-1), ['same']);
  app.locals.flushTranslations();
  const fromDisk = createTranslationCache(dataDir, { flushMs: 0 });
  assert.equal(fromDisk.size, 7);
  assert.equal(statSync(cachePath).mode & 0o777, 0o600);
  assert.equal(readdirSync(dataDir).filter(name => name.endsWith('.tmp')).length, 0);
});

test('malformed cache is isolated; default cap is 20000 in memory and across reload', () => {
  const dataDir = dir();
  const path = join(dataDir, 'translations.json');
  writeFileSync(path, '{broken', { mode: 0o600 });
  const cache = createTranslationCache(dataDir, { flushMs: 0 });
  assert.equal(cache.size, 0);
  assert.ok(readdirSync(dataDir).some(name => name.startsWith('translations.json.corrupt-')));
  for (let i = 0; i < 20001; i++) {
    cache.set({ provider: 'ollama', model: 'm', language: 'zh', text: String(i) }, '译文' + i);
  }
  assert.equal(cache.size, 20000);
  cache.flush();
  const reloaded = createTranslationCache(dataDir, { flushMs: 0 });
  assert.equal(reloaded.size, 20000);
  assert.equal(reloaded.get({ provider: 'ollama', model: 'm', language: 'zh', text: '0' }), undefined);
  assert.equal(reloaded.get({ provider: 'ollama', model: 'm', language: 'zh', text: '20000' }), '译文20000');
});

