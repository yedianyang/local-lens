import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { inspect } from 'node:util';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

const EXT_A = 'chrome-extension://' + 'a'.repeat(32);
const EXT_B = 'chrome-extension://' + 'abcdefghijklmnop'.repeat(2);
const START = Date.UTC(2026, 11, 16, 8, 0, 0);
const WINDOW_MS = 10 * 60 * 1000;
const CLOSED = '请先在旧管理页点「迁移到新扩展」';
const SERVER_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const DATA_PATHS = ['/api/export/settings', '/api/export/notes', '/api/export/articles', '/api/export/translations', '/api/export/complete'];
const EXPORT_PATHS = ['/api/export/manifest', ...DATA_PATHS];
const DATA_FILES = ['config.json', 'notes.json', 'articles.db', 'articles.db-wal', 'translations.json'];

// Only status() may be called. Any other call (start, logout, unbind, model use) is recorded and
// fails the test, so an export that reached OpenAI refresh or revoke would be caught.
function fakeOAuth(unexpected) {
  const forbidden = name => (...args) => { unexpected.push(`oauth.${name}`); throw new Error(`oauth.${name} must not be called`); };
  return {
    status: () => ({ connected: false }),
    start: forbidden('start'),
    logout: forbidden('logout'),
    unbind: forbidden('unbind'),
    models: forbidden('models'),
    complete: forbidden('complete')
  };
}

// By default every upstream call is recorded and fails the test. A test that needs Ollama for its
// setup (translations, the probe behind PUT /api/config) passes allowOllama; even then only loopback
// /api/chat and /api/tags answer, and the call helper fails any export request that reaches upstream.
function fakeFetch(calls, unexpected, allowOllama) {
  return async (url, options = {}) => {
    const target = new URL(String(url));
    if (!allowOllama || target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || !['/api/chat', '/api/tags'].includes(target.pathname)) {
      unexpected.push(String(url));
      throw new Error(`unexpected upstream call: ${url}`);
    }
    calls.upstream = (calls.upstream || 0) + 1;
    if (target.pathname === '/api/chat') {
      const body = JSON.parse(options.body);
      const { texts } = JSON.parse(body.messages.at(-1).content);
      calls.push(texts);
      return Response.json({ message: { content: JSON.stringify({ translations: texts.map(text => `译:${text}`) }) }, done_reason: 'stop' });
    }
    return Response.json({ models: [], version: '0.0.0' });
  };
}

function writeJson(dataDir, name, value) {
  writeFileSync(join(dataDir, name), JSON.stringify(value), { mode: 0o600 });
}

async function fixture(t, { seed, translationCacheOptions = {}, exportOptions = {}, dataDir: sharedDir, allowOllama = false } = {}) {
  const dataDir = sharedDir ?? mkdtempSync(join(tmpdir(), 'local-lens-export-'));
  seed?.(dataDir);
  let clock = START;
  // Called on every read of the export clock; test 18 uses it to learn that a request was admitted.
  let onNow = null;
  let store;
  const translateCalls = [];
  const unexpected = [];
  const app = createApp({
    dataDir,
    fetchImpl: fakeFetch(translateCalls, unexpected, allowOllama),
    translationCacheOptions: { flushMs: 0, ...translationCacheOptions },
    oauthFactory: options => { store = options.store; return fakeOAuth(unexpected); },
    exportOptions: { now: () => { onNow?.(); return clock; }, ...exportOptions }
  });
  const server = app.listen(0, '127.0.0.1');
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.close();
  }
  t.after(async () => {
    await stop();
    if (!sharedDir) {
      chmodSync(dataDir, 0o700);
      rmSync(dataDir, { recursive: true, force: true });
    }
    assert.deepEqual(unexpected, [], 'unexpected upstream or OAuth calls');
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const { token } = await (await fetch(base + '/api/bootstrap')).json();
  // The migrate code of the latest opening, and every code handed out so far.
  let code;
  const codes = [];

  // Every /api/export response must carry Cache-Control: no-store, whatever its status.
  async function call(path, { origin, body, raw, auth = `Bearer ${token}`, headers = {}, method = 'POST' } = {}) {
    const upstreamBefore = translateCalls.upstream || 0;
    const unexpectedBefore = unexpected.length;
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(auth ? { authorization: auth } : {}),
        ...(origin ? { origin } : {}),
        ...(body === undefined && raw === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers
      },
      ...(raw !== undefined ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    if (path.startsWith('/api/export/')) {
      assert.equal(response.headers.get('cache-control'), 'no-store', `${path} ${response.status}`);
      assert.equal(translateCalls.upstream || 0, upstreamBefore, `${path} called an upstream`);
      assert.equal(unexpected.length, unexpectedBefore, `${path} called an upstream or OAuth`);
      // Only a successful settings answer may carry keys, and only open may carry the pairing token.
      const mayCarry = response.status === 200 && (path === '/api/export/settings' || path === '/api/export/open');
      if (!mayCarry) assertNoSecretValues(text, [token, ...codes], `${path} ${response.status}`);
      if (path === '/api/export/open' && response.status === 200) {
        code = JSON.parse(text).code;
        codes.push(code);
      }
    }
    return { status: response.status, text, body: text ? JSON.parse(text) : undefined };
  }
  const open = (headers = { 'sec-fetch-site': 'same-origin' }) => call('/api/export/open', { origin: base, headers });
  const ext = (path, body, origin = EXT_A, headers = {}) => call(path, { origin, body, headers, auth: `Bearer ${code}` });
  const api = (method, path, body) => call(path, { method, body });

  async function manifest(origin = EXT_A, headers = {}) {
    const response = await ext('/api/export/manifest', undefined, origin, headers);
    assert.equal(response.status, 200, response.text);
    return response.body;
  }

  // Runs a full export from one extension origin and returns everything it read.
  async function fullExport(origin = EXT_A, headers = {}) {
    const { exportId, ...rest } = await manifest(origin, headers);
    const read = async (path, body) => {
      const response = await ext(path, { exportId, ...body }, origin, headers);
      assert.equal(response.status, 200, `${path} ${response.text}`);
      return response.body;
    };
    const settings = await read('/api/export/settings');
    const pages = async path => {
      const items = [];
      let after = null;
      for (let guard = 0; guard < 1000; guard++) {
        const page = await read(path, { after });
        assert.equal(page.version, 1);
        items.push(...page.items);
        if (page.next === null) return items;
        after = page.next;
      }
      assert.fail(`${path} did not finish`);
    };
    const notes = await pages('/api/export/notes');
    const articles = await pages('/api/export/articles');
    const translations = await pages('/api/export/translations');
    assert.deepEqual(await read('/api/export/complete'), { ok: true });
    return { exportId, manifest: rest, settings, notes, articles, translations };
  }

  return {
    base, token, get code() { return code; }, codes, dataDir, app, call, open, ext, api, manifest, fullExport, translateCalls, stop,
    advance: ms => { clock += ms; },
    // Resolves at the next read of the export clock.
    nextClockRead: () => new Promise(resolve => { onNow = () => { onNow = null; resolve(); }; }),
    get store() { return store; }
  };
}

const translate = (f, texts) => f.api('POST', '/api/translate', { provider: 'ollama', model: 'm1', targetLanguage: '简体中文', texts });

async function assertClosed(f, origin = EXT_A) {
  const response = await f.ext('/api/export/manifest', undefined, origin);
  assert.equal(response.status, 409);
  assert.match(response.body.error, new RegExp(CLOSED));
  assert.equal('changed' in response.body, false);
}

test('1. open needs the pairing token, export reads need the migrate code, and only the local admin page can open the window (A13, A22)', async t => {
  const f = await fixture(t);
  for (const auth of [null, 'Bearer wrong-token', `Bearer ${f.token}x`]) {
    const response = await f.call('/api/export/open', { origin: f.base, auth, body: {}, headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal(response.status, 401, `open ${auth}`);
  }
  await assertClosed(f);

  // With the window open, the export reads refuse the pairing token and anything but this opening's code.
  await f.open();
  const opened = f.code;
  for (const auth of [null, 'Bearer wrong-token', `Bearer ${f.token}`, `Bearer ${opened}x`, `bearer ${opened}`, 'Bearer null', 'Bearer undefined']) {
    for (const path of EXPORT_PATHS) {
      const response = await f.call(path, { origin: EXT_A, auth, body: {} });
      assert.equal(response.status, 401, `${path} ${auth}`);
    }
  }
  // A refused read binds nothing: the window still serves the code holder from any extension.
  assert.equal((await f.ext('/api/export/manifest', undefined, EXT_B)).status, 200);
  await f.open();
  assert.notEqual(f.code, opened);
  assert.equal((await f.call('/api/export/manifest', { origin: EXT_A, auth: `Bearer ${opened}` })).status, 401, 'old code after a new click');
  const { exportId: current } = await f.manifest();
  assert.deepEqual((await f.ext('/api/export/complete', { exportId: current })).body, { ok: true });
  await assertClosed(f);

  // These carry the valid token, so a 403 comes from the origin checks and not from the token check.
  const rejected = [
    { origin: undefined, headers: {} },
    { origin: undefined, headers: { 'sec-fetch-site': 'same-origin' } },
    { origin: EXT_A, headers: {} },
    { origin: EXT_B, headers: { 'sec-fetch-site': 'cross-site' } },
    { origin: 'https://evil.example', headers: {} },
    { origin: f.base.replace('127.0.0.1', 'localhost'), headers: {} },
    { origin: f.base, headers: { 'sec-fetch-site': 'cross-site' } },
    { origin: f.base, headers: { 'sec-fetch-site': 'same-site' } },
    { origin: f.base, headers: { 'sec-fetch-site': 'none' } }
  ];
  for (const { origin, headers } of rejected) {
    const response = await f.call('/api/export/open', { origin, headers });
    assert.equal(response.status, 403, JSON.stringify({ origin, headers }));
    await assertClosed(f);
  }

  assert.equal((await f.call('/api/export/open', { origin: f.base, body: { extra: 1 } })).status, 400);
  await assertClosed(f);

  // No body and no Content-Type: open and manifest both work.
  const fresh = await f.open();
  assert.equal(fresh.status, 200);
  assert.deepEqual(Object.keys(fresh.body), ['ok', 'code', 'expiresAt']);
  assert.equal(fresh.body.ok, true);
  assert.match(fresh.body.code, /^[0-9a-f]{64}$/);
  assert.notEqual(fresh.body.code, f.token);
  assert.equal(fresh.body.expiresAt, new Date(START + WINDOW_MS).toISOString());
  assert.equal((await f.ext('/api/export/manifest')).status, 200);
  // The same-origin page may also send a JSON body of {} and omit Sec-Fetch-Site.
  assert.equal((await f.call('/api/export/open', { origin: f.base, body: {} })).status, 200);
  assert.equal((await f.ext('/api/export/manifest', {})).status, 200);
  assert.equal((await f.ext('/api/export/manifest', { exportId: 'x' })).status, 400);
});

test('2. the window is closed by default, closes after 10 minutes and after complete, and reopens on a new click', async t => {
  const f = await fixture(t);
  for (const path of EXPORT_PATHS) {
    const response = await f.ext(path, { exportId: 'unknown' });
    assert.equal(response.status, 409, path);
    assert.match(response.body.error, new RegExp(CLOSED));
    assert.equal('changed' in response.body, false);
  }

  // A second click restarts the 10 minutes.
  await f.open();
  f.advance(5 * 60 * 1000);
  const reopened = await f.open();
  assert.equal(reopened.body.expiresAt, new Date(START + 5 * 60 * 1000 + WINDOW_MS).toISOString());
  f.advance(6 * 60 * 1000);
  const { exportId } = await f.manifest();
  f.advance(4 * 60 * 1000 - 1);
  assert.equal((await f.ext('/api/export/settings', { exportId })).status, 200);
  f.advance(1);
  for (const path of DATA_PATHS) {
    const response = await f.ext(path, { exportId });
    assert.equal(response.status, 409, path);
    assert.match(response.body.error, new RegExp(CLOSED));
  }
  await assertClosed(f);
  await assertClosed(f, EXT_B);

  // complete closes the window at once.
  await f.open();
  const second = await f.manifest();
  assert.deepEqual((await f.ext('/api/export/complete', { exportId: second.exportId })).body, { ok: true });
  await assertClosed(f);
  const stale = await f.ext('/api/export/settings', { exportId: second.exportId });
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, new RegExp(CLOSED));

  // A new click clears the bound origin and the old exportId.
  await f.open();
  const fromA = await f.manifest(EXT_A);
  await f.open();
  const old = await f.ext('/api/export/settings', { exportId: fromA.exportId }, EXT_A);
  assert.equal(old.status, 409);
  assert.equal('changed' in old.body, false);
  const fromB = await f.manifest(EXT_B);
  assert.notEqual(fromB.exportId, fromA.exportId);
  assert.equal((await f.ext('/api/export/settings', { exportId: fromB.exportId }, EXT_B)).status, 200);
  assert.equal((await f.ext('/api/export/settings', { exportId: fromB.exportId }, EXT_A)).status, 403);
});

test('3. the first manifest binds the window to its extension; other origins get 403 and change nothing', async t => {
  const f = await fixture(t, { seed: dir => writeJson(dir, 'notes.json', [{ id: 'n1', createdAt: '2026-01-01T00:00:00.000Z', text: 'a', url: '', title: '', selection: '' }]) });
  await f.open();
  // Not an extension origin, with the valid token.
  for (const path of EXPORT_PATHS) {
    for (const origin of [undefined, f.base]) {
      const response = await f.call(path, { origin, body: {} });
      assert.equal(response.status, 403, `${path} ${origin}`);
    }
  }

  const { exportId } = await f.manifest(EXT_A);
  const attempts = [
    ['/api/export/manifest', undefined],
    ['/api/export/settings', { exportId }],
    ['/api/export/notes', { exportId }],
    ['/api/export/articles', { exportId }],
    ['/api/export/translations', { exportId }],
    ['/api/export/complete', { exportId }],
    ['/api/export/complete', { exportId: 'other' }]
  ];
  for (const [path, body] of attempts) {
    const response = await f.ext(path, body, EXT_B, { 'sec-fetch-site': 'cross-site' });
    assert.equal(response.status, 403, path);
    assert.equal(response.text.includes(exportId), false);
  }
  // The binding, the exportId and the window are all unchanged: A finishes with its first exportId.
  assert.equal((await f.ext('/api/export/settings', { exportId })).status, 200);
  assert.equal((await f.ext('/api/export/notes', { exportId })).body.items.length, 1);
  assert.deepEqual((await f.ext('/api/export/complete', { exportId })).body, { ok: true });
  await assertClosed(f, EXT_B);
});

test('3b. two different extension ids can each run a full export in their own window', async t => {
  const f = await fixture(t);
  await f.open();
  const first = await f.fullExport(EXT_A);
  assert.equal(first.manifest.version, 1);
  await assertClosed(f);
  await f.open();
  const second = await f.fullExport(EXT_B, { 'sec-fetch-site': 'cross-site' });
  assert.notEqual(second.exportId, first.exportId);
  await assertClosed(f, EXT_B);
});

test('4. only the exportId from the latest manifest is valid, and malformed requests are 400', async t => {
  const f = await fixture(t, { seed: dir => writeJson(dir, 'notes.json', [{ id: 'n1', createdAt: '2026-01-01T00:00:00.000Z', text: 'a', url: '', title: '', selection: '' }]) });
  await f.open();
  const early = await f.ext('/api/export/settings', { exportId: 'not-issued' });
  assert.equal(early.status, 409);
  assert.equal('changed' in early.body, false);

  const one = await f.manifest();
  const two = await f.manifest();
  assert.notEqual(one.exportId, two.exportId);
  for (const path of DATA_PATHS) {
    const stale = await f.ext(path, { exportId: one.exportId });
    assert.equal(stale.status, 409, path);
    assert.equal('changed' in stale.body, false);
  }
  assert.equal((await f.ext('/api/export/settings', { exportId: two.exportId })).status, 200);

  const id = two.exportId;
  const bad = [
    ['/api/export/settings', undefined],
    ['/api/export/settings', {}],
    ['/api/export/settings', { exportId: '' }],
    ['/api/export/settings', { exportId: 5 }],
    ['/api/export/settings', { exportId: null }],
    ['/api/export/settings', { exportId: id, extra: true }],
    ['/api/export/complete', { exportId: ['x'] }],
    ['/api/export/notes', { exportId: id, after: 5 }],
    ['/api/export/notes', { exportId: id, after: 'missing-note' }],
    ['/api/export/notes', { exportId: id, limit: 0 }],
    ['/api/export/notes', { exportId: id, limit: -1 }],
    ['/api/export/notes', { exportId: id, limit: 1.5 }],
    ['/api/export/notes', { exportId: id, limit: '10' }],
    ['/api/export/articles', { exportId: id, after: 0 }],
    ['/api/export/articles', { exportId: id, after: -1 }],
    ['/api/export/articles', { exportId: id, after: 1.5 }],
    ['/api/export/articles', { exportId: id, after: '1' }],
    ['/api/export/articles', { exportId: id, limit: 10 }],
    ['/api/export/translations', { exportId: id, after: 5 }],
    ['/api/export/translations', { exportId: id, limit: 0 }],
    ['/api/export/translations', { exportId: id, limit: -3 }],
    ['/api/export/translations', { exportId: id, limit: null }],
    ['/api/export/translations', { exportId: id, limit: 2.5 }]
  ];
  for (const [path, body] of bad) {
    const response = await f.ext(path, body);
    assert.equal(response.status, 400, `${path} ${JSON.stringify(body)}`);
  }
  // A bad request does not close the window or replace the exportId.
  assert.deepEqual((await f.ext('/api/export/complete', { exportId: id })).body, { ok: true });
});

const SECRETS = {
  deepseek: 'sk-deepseek-secret-111',
  local: 'sk-local-secret-222',
  cloud: 'sk-cloud-secret-333',
  access: 'oauth-access-secret-444',
  refresh: 'oauth-refresh-secret-555',
  id: 'oauth-id-secret-666'
};
const PAIR_TOKEN = 'f'.repeat(64);
// Keys used only by the later manifest tests; responses other than settings must never carry them.
const EXTRA_SECRETS = ['sk-pathsecret-777', 'sk-namesecret-888', 'sk-hostsecret-999', 'sk-mixedcase-1234567'];
const FULL_PROVIDERS = {
  ollama: { baseUrl: 'http://127.0.0.1:11500' },
  deepseek: { apiKey: SECRETS.deepseek },
  openai: {},
  'custom-local': { name: '本机', baseUrl: 'http://localhost:1234/v1', apiKey: SECRETS.local },
  'custom-cloud': { name: '云端', baseUrl: 'https://llm.example.com/v1', apiKey: SECRETS.cloud },
  'custom-nokey': { name: '无 Key', baseUrl: 'https://other.example.org/api' }
};
const FULL_OAUTH = {
  access_token: SECRETS.access,
  refresh_token: SECRETS.refresh,
  id_token: SECRETS.id,
  expires_at: 1900000000000,
  email: 'user@example.com',
  ext_agent_host_id: 'host-1'
};
const seedFullConfig = dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers: FULL_PROVIDERS, oauth: FULL_OAUTH });

function assertNoSecretValues(text, extra = [], label = '') {
  for (const secret of [...Object.values(SECRETS), PAIR_TOKEN, ...EXTRA_SECRETS, ...extra]) {
    assert.equal(text.includes(secret), false, `${label}: a secret is in the response`);
  }
}

function assertNoSecrets(text, { allowKeys = false } = {}) {
  assert.equal(text.includes(PAIR_TOKEN), false, 'pairing token leaked');
  if (allowKeys) return;
  assert.equal(text.includes('apiKey'), false, 'apiKey field leaked');
  for (const name of ['access_token', 'refresh_token', 'id_token']) assert.equal(text.includes(name), false, `${name} field leaked`);
  for (const secret of Object.values(SECRETS)) assert.equal(text.includes(secret), false, `${secret} leaked`);
}

test('5. manifest lists services without secrets; settings returns the stored config without the pairing token', async t => {
  const f = await fixture(t, { allowOllama: true, seed: seedFullConfig });
  assert.equal(f.token, PAIR_TOKEN);
  // A custom service added through the API keeps its creation order after the seeded ones.
  assert.equal((await f.api('PUT', '/api/config', { providers: { 'custom-added': { name: '新加', baseUrl: 'https://added.example.net/v1' } } })).status, 200);

  await f.open();
  const response = await f.ext('/api/export/manifest');
  assert.equal(response.status, 200);
  assertNoSecrets(response.text);
  const manifest = response.body;
  assert.deepEqual(Object.keys(manifest).sort(), ['counts', 'exportId', 'exportedAt', 'hasOAuth', 'providers', 'serverVersion', 'version']);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.serverVersion, SERVER_VERSION);
  assert.equal(typeof manifest.exportId, 'string');
  assert.equal(manifest.exportedAt, new Date(START).toISOString());
  assert.deepEqual(manifest.counts, { notes: 0, articles: 0, translations: 0 });
  assert.equal(manifest.hasOAuth, true);
  assert.deepEqual(manifest.providers, [
    { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11500', hasKey: false, host: null },
    { id: 'deepseek', name: 'DeepSeek', hasKey: true, host: 'https://api.deepseek.com' },
    { id: 'openai', name: 'OpenAI', hasKey: false, host: null },
    { id: 'custom-local', name: '本机', hasKey: true, host: null },
    { id: 'custom-cloud', name: '云端', hasKey: true, host: 'https://llm.example.com' },
    { id: 'custom-nokey', name: '无 Key', hasKey: false, host: 'https://other.example.org' },
    { id: 'custom-added', name: '新加', hasKey: false, host: 'https://added.example.net' }
  ]);

  const settings = await f.ext('/api/export/settings', { exportId: manifest.exportId });
  assert.equal(settings.status, 200);
  assertNoSecrets(settings.text, { allowKeys: true });
  assert.deepEqual(settings.body, {
    version: 1,
    providers: { ...FULL_PROVIDERS, 'custom-added': { name: '新加', baseUrl: 'https://added.example.net/v1' } },
    order: ['custom-local', 'custom-cloud', 'custom-nokey', 'custom-added'],
    oauth: FULL_OAUTH
  });
});

test('5b. hasOAuth needs a refresh token; empty config gives default services', async t => {
  const leftover = { ext_agent_host_id: 'host-only' };
  const signedOut = await fixture(t, { seed: dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers: {}, oauth: leftover }) });
  await signedOut.open();
  const manifest = await signedOut.manifest();
  assert.equal(manifest.hasOAuth, false);
  assert.deepEqual(manifest.providers, [
    { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false, host: null },
    { id: 'deepseek', name: 'DeepSeek', hasKey: false, host: null },
    { id: 'openai', name: 'OpenAI', hasKey: false, host: null }
  ]);
  const settings = await signedOut.ext('/api/export/settings', { exportId: manifest.exportId });
  assert.deepEqual(settings.body, { version: 1, providers: {}, order: [], oauth: leftover });

  const fresh = await fixture(t);
  await fresh.open();
  const empty = await fresh.manifest();
  assert.equal(empty.hasOAuth, false);
  assert.deepEqual((await fresh.ext('/api/export/settings', { exportId: empty.exportId })).body, { version: 1, providers: {}, order: [], oauth: null });
  for (const refresh_token of ['', 5]) {
    const odd = await fixture(t, { seed: dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers: {}, oauth: { refresh_token } }) });
    await odd.open();
    assert.equal((await odd.manifest()).hasOAuth, false);
  }
});

test('6. any data write after manifest makes every later request 409 changed, and complete keeps the window open', async t => {
  const f = await fixture(t, { allowOllama: true });
  const note = async () => (await f.api('POST', '/api/notes', { text: '笔记' })).body.note.id;
  const article = async n => (await f.api('POST', '/api/articles', { url: `https://example.com/${n}`, content: '正文' })).body.article.id;
  let counter = 0;
  const cases = [
    ['add note', async () => note(), async () => f.api('POST', '/api/notes', { text: '新笔记' })],
    ['delete note', async () => note(), async id => f.api('DELETE', `/api/notes/${id}`)],
    ['save article', async () => null, async () => f.api('POST', '/api/articles', { url: `https://example.com/new-${counter++}`, content: '新' })],
    ['update article', async () => article(`same-${counter}`), async () => f.api('POST', '/api/articles', { url: `https://example.com/same-${counter++}`, content: '改' })],
    ['delete article', async () => article(`gone-${counter++}`), async id => f.api('DELETE', `/api/articles/${id}`)],
    ['update config', async () => null, async () => f.api('PUT', '/api/config', { providers: { deepseek: { apiKey: `sk-${counter++}` } } })],
    ['delete custom service', async () => {
      const id = `custom-x${counter++}`;
      assert.equal((await f.api('PUT', '/api/config', { providers: { [id]: { name: 'X', baseUrl: 'https://x.example.com' } } })).status, 200);
      return id;
    }, async id => f.api('DELETE', `/api/providers/${id}`)],
    ['oauth refresh', async () => null, async () => f.store.setOAuth({ access_token: 'new', refresh_token: `r-${counter++}` })]
  ];
  for (const [name, prepare, mutate] of cases) {
    const prepared = await prepare();
    await f.open();
    const { exportId } = await f.manifest();
    const result = await mutate(prepared);
    if (result?.status !== undefined) assert.ok(result.status < 300, `${name}: ${result.text}`);
    for (const path of DATA_PATHS) {
      const response = await f.ext(path, { exportId });
      assert.equal(response.status, 409, `${name} ${path}`);
      assert.equal(response.body.changed, true, `${name} ${path}`);
      assert.equal(typeof response.body.error, 'string');
    }
    // complete failed with changed, so the window is still open for the same extension.
    const again = await f.manifest();
    assert.deepEqual((await f.ext('/api/export/complete', { exportId: again.exportId })).body, { ok: true }, name);
  }
});

test('6b. a failed config write does not count as a change', async t => {
  const f = await fixture(t, { allowOllama: true });
  await f.open();
  const { exportId } = await f.manifest();
  chmodSync(f.dataDir, 0o500);
  let failed;
  try {
    failed = await f.api('PUT', '/api/config', { providers: { openai: { apiKey: 'sk-never-saved' } } });
  } finally {
    chmodSync(f.dataDir, 0o700);
  }
  assert.equal(failed.status, 500);
  assert.equal((await f.ext('/api/export/settings', { exportId })).status, 200);
  assert.deepEqual((await f.ext('/api/export/complete', { exportId })).body, { ok: true });
});

test('7. translation cache inserts, hits, evictions and clears never report changed', async t => {
  const f = await fixture(t, { allowOllama: true, translationCacheOptions: { maxEntries: 3 } });
  assert.equal((await translate(f, ['a', 'b'])).status, 200);
  await f.open();
  const { exportId } = await f.manifest();
  assert.equal((await translate(f, ['c'])).status, 200);
  const before = f.translateCalls.length;
  assert.deepEqual((await translate(f, ['a'])).body.translations, ['译:a']);
  assert.equal(f.translateCalls.length, before, 'the second request for a should be a cache hit');
  assert.equal((await translate(f, ['d', 'e'])).status, 200);
  for (const path of DATA_PATHS.slice(0, -1)) {
    const response = await f.ext(path, { exportId });
    assert.equal(response.status, 200, path);
  }
  assert.equal((await f.api('DELETE', '/api/translations')).status, 200);
  for (const path of DATA_PATHS) {
    const response = await f.ext(path, { exportId });
    assert.equal(response.status, 200, `${path} ${response.text}`);
  }
  await assertClosed(f);
});

const seedNotes = count => Array.from({ length: count }, (_, i) => ({
  id: `note-${String(i).padStart(5, '0')}`, createdAt: '2026-01-01T00:00:00.000Z', text: `笔记 ${i}`, url: '', title: '', selection: ''
}));

test('8a. notes page by id with a 500 cap', async t => {
  const notes = seedNotes(1203);
  const f = await fixture(t, { seed: dir => writeJson(dir, 'notes.json', notes) });
  await f.open();
  const { exportId, counts } = await f.manifest();
  assert.equal(counts.notes, 1203);
  const read = body => f.ext('/api/export/notes', { exportId, ...body }).then(response => response.body);

  const sizes = [];
  const ids = [];
  let after = null;
  do {
    const page = await read({ after, limit: 1000 });
    sizes.push(page.items.length);
    ids.push(...page.items.map(note => note.id));
    after = page.next;
    if (after !== null) assert.equal(after, page.items.at(-1).id);
  } while (after !== null);
  assert.deepEqual(sizes, [500, 500, 203]);
  assert.deepEqual(ids, notes.map(note => note.id));

  const small = await read({ limit: 7 });
  assert.deepEqual(small.items, notes.slice(0, 7));
  assert.equal(small.next, 'note-00006');
  const nextSmall = await read({ after: small.next, limit: 7 });
  assert.equal(nextSmall.items[0].id, 'note-00007');
  assert.equal((await read({})).items.length, 500);
  const last = await read({ after: 'note-01199', limit: 3 });
  assert.deepEqual(last.items.map(note => note.id), ['note-01200', 'note-01201', 'note-01202']);
  assert.equal(last.next, null);
});

test('8b. articles page by size; an article over the budget is returned alone', async t => {
  const f = await fixture(t, { exportOptions: { articlePageBytes: 3000 } });
  const contents = ['短文一', '长'.repeat(2000), '短文二', '大'.repeat(2000)];
  const saved = [];
  for (const [i, content] of contents.entries()) {
    const response = await f.api('POST', '/api/articles', { url: `https://example.com/a${i}`, title: `T${i}`, content });
    saved.push(response.body.article);
  }
  await f.open();
  const { exportId, counts } = await f.manifest();
  assert.equal(counts.articles, 4);
  const pages = [];
  let after = null;
  do {
    const page = (await f.ext('/api/export/articles', { exportId, after })).body;
    pages.push(page);
    after = page.next;
  } while (after !== null && pages.length < 10);
  assert.deepEqual(pages.map(page => page.items.map(item => item.id)), saved.map(article => [article.id]));
  assert.deepEqual(pages.map(page => page.next), [1, 2, 3, null]);
  assert.deepEqual(pages.map(page => page.items[0]), saved);
  assert.equal(pages[1].items[0].content.length, 2000);

  // Omitting after starts at the beginning too.
  assert.deepEqual((await f.ext('/api/export/articles', { exportId })).body, pages[0]);
});

test('8c. translations page in key order with a 2000 cap and survive hits and inserts between pages', async t => {
  const keys = Array.from({ length: 2105 }, (_, i) => (i * 7919 % 2105).toString(16).padStart(4, '0') + 'k');
  const data = Object.fromEntries(keys.map((key, i) => [key, { text: `t${key}`, lastUsed: 1000 + i }]));
  const f = await fixture(t, { allowOllama: true, seed: dir => writeJson(dir, 'translations.json', data) });
  await f.open();
  const { exportId, counts } = await f.manifest();
  assert.equal(counts.translations, 2105);
  const read = body => f.ext('/api/export/translations', { exportId, ...body }).then(response => response.body);

  const first = await read({ limit: 5000 });
  assert.equal(first.items.length, 2000);
  assert.equal(first.next, first.items.at(-1).key);
  const second = await read({ after: first.next, limit: 5000 });
  assert.equal(second.items.length, 105);
  assert.equal(second.next, null);
  const sorted = [...keys].sort();
  assert.deepEqual([...first.items, ...second.items].map(item => item.key), sorted);
  assert.deepEqual(first.items[0], { key: sorted[0], text: `t${sorted[0]}`, lastUsed: data[sorted[0]].lastUsed });
  assert.equal((await read({})).items.length, 2000);

  // Hits and inserts between pages: keys keep rising, nothing at or below the cursor comes back.
  const seen = [];
  let after = null;
  let finished = false;
  for (let round = 0; round < 1000; round++) {
    const page = await read({ after, limit: 300 });
    for (const item of page.items) {
      if (after !== null) assert.ok(item.key > after, `${item.key} <= ${after}`);
      if (seen.length) assert.ok(item.key > seen.at(-1));
      seen.push(item.key);
    }
    if (page.next === null) { finished = true; break; }
    after = page.next;
    assert.equal((await translate(f, [`new-${round}`])).status, 200);
    assert.equal((await translate(f, [`new-${round}`])).status, 200);
  }
  assert.equal(finished, true, 'paging must end with next: null');
  assert.ok(seen.length >= 2105);
  assert.equal(new Set(seen).size, seen.length);
  assert.deepEqual((await f.ext('/api/export/complete', { exportId })).body, { ok: true });
});

test('8d. an empty data directory exports empty pages', async t => {
  const f = await fixture(t);
  await f.open();
  const result = await f.fullExport();
  assert.deepEqual(result.manifest.counts, { notes: 0, articles: 0, translations: 0 });
  assert.deepEqual([result.notes, result.articles, result.translations], [[], [], []]);
  await f.open();
  const { exportId } = await f.manifest();
  for (const path of ['/api/export/notes', '/api/export/articles', '/api/export/translations']) {
    assert.deepEqual((await f.ext(path, { exportId, after: null })).body, { version: 1, items: [], next: null }, path);
  }
});

function snapshot(dataDir) {
  return Object.fromEntries(DATA_FILES.map(name => {
    const path = join(dataDir, name);
    if (!existsSync(path)) return [name, null];
    const { mtimeMs, size } = statSync(path);
    return [name, { mtimeMs, size, content: readFileSync(path).toString('base64') }];
  }));
}

test('9. a full export writes nothing to the data directory and logs no secrets', async t => {
  const f = await fixture(t, {
    seed: dir => {
      seedFullConfig(dir);
      writeJson(dir, 'notes.json', seedNotes(3));
      writeJson(dir, 'translations.json', { k1: { text: 'x', lastUsed: 1 }, k2: { text: 'y', lastUsed: 2 } });
    }
  });
  assert.equal((await f.api('POST', '/api/articles', { url: 'https://example.com/one', content: '一' })).status, 201);
  f.app.locals.flushTranslations();
  const before = snapshot(f.dataDir);
  for (const name of ['config.json', 'notes.json', 'articles.db', 'translations.json']) assert.ok(before[name], name);

  const logged = [];
  const originals = {};
  for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
    originals[name] = console[name];
    console[name] = (...args) => { logged.push(args.map(arg => (typeof arg === 'string' ? arg : inspect(arg, { depth: null }))).join(' ')); };
  }
  const writes = { stdout: process.stdout.write, stderr: process.stderr.write };
  for (const stream of ['stdout', 'stderr']) {
    process[stream].write = function (chunk, ...rest) {
      logged.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return writes[stream].call(this, chunk, ...rest);
    };
  }
  let result;
  try {
    await f.open();
    result = await f.fullExport();
  } finally {
    Object.assign(console, originals);
    process.stdout.write = writes.stdout;
    process.stderr.write = writes.stderr;
  }

  assert.equal(result.notes.length, 3);
  assert.equal(result.articles.length, 1);
  assert.equal(result.translations.length, 2);
  assert.deepEqual(result.settings.oauth, FULL_OAUTH);
  assert.deepEqual(snapshot(f.dataDir), before);
  const output = logged.join('\n');
  for (const secret of [...Object.values(SECRETS), PAIR_TOKEN]) assert.equal(output.includes(secret), false, 'a secret reached the log');
});

test('10. malformed stored services do not break manifest and leak nothing from their addresses', async t => {
  const f = await fixture(t, {
    seed: dir => writeJson(dir, 'config.json', {
      token: PAIR_TOKEN,
      providers: {
        ollama: { baseUrl: 'not a url' },
        deepseek: { apiKey: 5 },
        'custom-nourl': { name: '缺地址', apiKey: SECRETS.cloud },
        'custom-badurl': { name: '坏地址', baseUrl: 'https://user:hunter2@evil.example/v1?key=zzz' },
        'custom-noname': { baseUrl: 'https://noname.example.com/v1' },
        'custom-null': null
      },
      oauth: null
    })
  });
  await f.open();
  const response = await f.ext('/api/export/manifest');
  assert.equal(response.status, 200, response.text);
  assert.equal(response.text.includes('hunter2'), false);
  assert.equal(response.text.includes('zzz'), false);
  assertNoSecrets(response.text);
  assert.deepEqual(response.body.providers, [
    { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434', hasKey: false, host: null },
    { id: 'deepseek', name: 'DeepSeek', hasKey: false, host: null },
    { id: 'openai', name: 'OpenAI', hasKey: false, host: null },
    { id: 'custom-nourl', name: '缺地址', hasKey: true, host: null },
    { id: 'custom-badurl', name: '坏地址', hasKey: false, host: null },
    { id: 'custom-noname', name: 'custom-noname', hasKey: false, host: 'https://noname.example.com' }
  ]);
  const settings = await f.ext('/api/export/settings', { exportId: response.body.exportId });
  assert.equal(settings.status, 200);
  assert.deepEqual(settings.body.order, ['custom-nourl', 'custom-badurl', 'custom-noname']);
});

test('11. manifest hides custom service paths and names that carry a saved key; settings stays complete', async t => {
  const pathSecret = 'sk-pathsecret-777';
  const nameKey = 'sk-namesecret-888';
  const providers = {
    'custom-path': { name: '路径带 Key', baseUrl: `https://proxy.example.com/v1/${pathSecret}/openai` },
    'custom-named': { name: `我的 ${nameKey} 服务`, baseUrl: 'https://named.example.com/v1', apiKey: nameKey },
    'custom-oauthname': { name: `x${SECRETS.refresh}`, baseUrl: 'https://o.example.com' }
  };
  const f = await fixture(t, { allowOllama: true, seed: dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers, oauth: FULL_OAUTH }) });
  // The path form passes the normal save validation.
  assert.equal((await f.api('PUT', '/api/config', { providers: { 'custom-saved': { name: 'S', baseUrl: `https://saved.example.com/${pathSecret}` } } })).status, 200);
  await f.open();
  const response = await f.ext('/api/export/manifest');
  assert.equal(response.status, 200);
  assert.equal(response.text.includes(pathSecret), false);
  assert.equal(response.text.includes(nameKey), false);
  assertNoSecrets(response.text);
  assert.deepEqual(response.body.providers.slice(3), [
    { id: 'custom-path', name: '路径带 Key', hasKey: false, host: 'https://proxy.example.com' },
    { id: 'custom-named', name: 'custom-named', hasKey: true, host: 'https://named.example.com' },
    { id: 'custom-oauthname', name: 'custom-oauthname', hasKey: false, host: 'https://o.example.com' },
    { id: 'custom-saved', name: 'S', hasKey: false, host: 'https://saved.example.com' }
  ]);
  const settings = await f.ext('/api/export/settings', { exportId: response.body.exportId });
  assert.deepEqual(settings.body.providers, { ...providers, 'custom-saved': { name: 'S', baseUrl: `https://saved.example.com/${pathSecret}` } });
});

test('12. ollama falls back to the default address unless the stored one passes the save rules', async t => {
  for (const [stored, expected] of [
    ['http://localhost:11500', 'http://localhost:11500'],
    ['http://127.0.0.1:11500/', 'http://127.0.0.1:11500'],
    ['http://127.0.0.1:11500/api', 'http://127.0.0.1:11434'],
    ['http://127.0.0.1:11500?x=1', 'http://127.0.0.1:11434'],
    ['http://u:p@127.0.0.1:11500', 'http://127.0.0.1:11434'],
    ['https://127.0.0.1:11500', 'http://127.0.0.1:11434'],
    ['http://ollama.example.com', 'http://127.0.0.1:11434'],
    [5, 'http://127.0.0.1:11434']
  ]) {
    const f = await fixture(t, { seed: dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers: { ollama: { baseUrl: stored } } }) });
    await f.open();
    assert.equal((await f.manifest()).providers[0].baseUrl, expected, String(stored));
  }
});

test('13. a config without an oauth field exports oauth: null', async t => {
  const f = await fixture(t, { seed: dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers: {} }) });
  await f.open();
  const manifest = await f.manifest();
  assert.equal(manifest.hasOAuth, false);
  const settings = await f.ext('/api/export/settings', { exportId: manifest.exportId });
  assert.deepEqual(settings.body, { version: 1, providers: {}, order: [], oauth: null });
});

test('14. long note ids and translation keys page through, and a long wrong exportId is 409', async t => {
  const longId = 'n'.repeat(5000);
  const longKey = 'k'.repeat(5000);
  const notes = [...seedNotes(2), { ...seedNotes(1)[0], id: longId }, { ...seedNotes(1)[0], id: 'after-long' }];
  const translations = { a: { text: 'A', lastUsed: 1 }, [longKey]: { text: 'K', lastUsed: 2 }, z: { text: 'Z', lastUsed: 3 } };
  const f = await fixture(t, { seed: dir => { writeJson(dir, 'notes.json', notes); writeJson(dir, 'translations.json', translations); } });
  await f.open();
  const { exportId } = await f.manifest();
  const notePage = (await f.ext('/api/export/notes', { exportId, limit: 3 })).body;
  assert.equal(notePage.next, longId);
  const noteRest = await f.ext('/api/export/notes', { exportId, after: notePage.next, limit: 3 });
  assert.equal(noteRest.status, 200);
  assert.deepEqual(noteRest.body.items.map(note => note.id), ['after-long']);
  assert.equal(noteRest.body.next, null);

  const keyPage = (await f.ext('/api/export/translations', { exportId, limit: 2 })).body;
  assert.equal(keyPage.next, longKey);
  const keyRest = await f.ext('/api/export/translations', { exportId, after: keyPage.next, limit: 2 });
  assert.equal(keyRest.status, 200);
  assert.deepEqual(keyRest.body.items.map(item => item.key), ['z']);
  assert.equal(keyRest.body.next, null);

  const wrong = await f.ext('/api/export/settings', { exportId: 'x'.repeat(5000) });
  assert.equal(wrong.status, 409);
  assert.equal('changed' in wrong.body, false);
});

test('15. window and bound-origin checks run before JSON parsing', async t => {
  const f = await fixture(t);
  const big = JSON.stringify({ exportId: 'x', pad: 'p'.repeat(300 * 1024) });
  for (const path of EXPORT_PATHS) {
    for (const raw of ['{not json', big]) {
      const response = await f.call(path, { origin: EXT_A, raw });
      assert.equal(response.status, 409, `${path} closed ${raw.length}`);
      assert.match(response.body.error, new RegExp(CLOSED));
    }
  }
  await f.open();
  const { exportId } = await f.manifest(EXT_A);
  for (const path of EXPORT_PATHS) {
    for (const raw of ['{not json', big]) {
      assert.equal((await f.call(path, { origin: EXT_B, raw })).status, 403, `${path} other ${raw.length}`);
    }
  }
  // The bound extension still gets the parser's answers.
  assert.equal((await f.call('/api/export/settings', { origin: EXT_A, raw: '{not json', auth: `Bearer ${f.code}` })).status, 400);
  assert.equal((await f.call('/api/export/settings', { origin: EXT_A, raw: big, auth: `Bearer ${f.code}` })).status, 413);
  assert.deepEqual((await f.ext('/api/export/complete', { exportId })).body, { ok: true });
});

test('16. body field types are checked before the exportId and the data revision', async t => {
  const f = await fixture(t);
  await f.open();
  const { exportId } = await f.manifest();
  const badBodies = [
    ['/api/export/notes', { limit: 0 }],
    ['/api/export/notes', { after: 5 }],
    ['/api/export/articles', { after: 0 }],
    ['/api/export/translations', { limit: 'x' }],
    ['/api/export/translations', { after: 5 }]
  ];
  for (const [path, body] of badBodies) {
    assert.equal((await f.ext(path, { exportId: 'stale', ...body })).status, 400, `${path} stale`);
  }
  assert.equal((await f.api('POST', '/api/notes', { text: '变化' })).status, 201);
  for (const [path, body] of badBodies) {
    assert.equal((await f.ext(path, { exportId, ...body })).status, 400, `${path} changed`);
  }
  assert.equal((await f.ext('/api/export/settings', { exportId })).body.changed, true);
});

test('17. an old translation cursor keeps working after eviction and after clear', async t => {
  const data = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`key-${i}`, { text: `t${i}`, lastUsed: 100 + i }]));
  const f = await fixture(t, { allowOllama: true, seed: dir => writeJson(dir, 'translations.json', data), translationCacheOptions: { maxEntries: 8 } });
  await f.open();
  const { exportId } = await f.manifest();
  const read = after => f.ext('/api/export/translations', { exportId, after, limit: 2 }).then(response => response.body);

  const first = await read(null);
  assert.deepEqual(first.items.map(item => item.key), ['key-0', 'key-1']);
  // Four new entries evict key-0 .. key-3, including the cursor itself.
  assert.equal((await translate(f, ['e1', 'e2', 'e3', 'e4'])).status, 200);
  const seen = [];
  let after = first.next;
  let finished = false;
  for (let round = 0; round < 50; round++) {
    const page = await read(after);
    for (const item of page.items) { assert.ok(item.key > after); seen.push(item.key); }
    if (page.next === null) { finished = true; break; }
    after = page.next;
  }
  assert.equal(finished, true);
  assert.ok(['key-4', 'key-5', 'key-6', 'key-7'].every(key => seen.includes(key)));
  assert.equal(new Set(seen).size, seen.length);

  const again = await read(null);
  assert.equal(typeof again.next, 'string');
  assert.ok(again.next.length > 0);
  assert.equal((await f.api('DELETE', '/api/translations')).status, 200);
  assert.deepEqual(await read(again.next), { version: 1, items: [], next: null });
  assert.deepEqual((await f.ext('/api/export/complete', { exportId })).body, { ok: true });
});

test('pairing page, admin page with migrate card and bootstrap are all served', async t => {
  const f = await fixture(t);
  // A first install pairs through this page, so it stays next to the migrate card.
  for (const path of ['/connect.html', '/connect.js']) {
    const response = await fetch(f.base + path);
    await response.body?.cancel();
    assert.equal(response.status, 200, path);
  }
  const page = await fetch(f.base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /id="migrate-card"/);
  const bootstrap = await fetch(f.base + '/api/bootstrap');
  assert.equal(bootstrap.status, 200);
  assert.equal(typeof (await bootstrap.json()).token, 'string');
});

test('export manifest reports serverVersion 0.3.3 while extension manifest stays 0.3.1', async t => {
  const f = await fixture(t);
  const readVersion = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')).version;
  await f.open();
  assert.equal((await f.manifest()).serverVersion, '0.3.3');
  assert.equal(readVersion('../package.json'), '0.3.3');
  assert.equal(readVersion('../extension/manifest.json'), '0.3.1');
});

// Sends the headers and the first part of a body now, and the rest when finish() is called.
// The rest must have restLength bytes, so the Content-Length is right before the rest is known.
function slowPost(base, path, headers, first, restLength) {
  const url = new URL(base + path);
  const req = httpRequest({
    hostname: url.hostname, port: url.port, path: url.pathname, method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(first) + restLength }
  });
  const answer = new Promise((resolve, reject) => {
    req.on('response', res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
  req.flushHeaders();
  req.write(first);
  return {
    async finish(rest) {
      assert.equal(Buffer.byteLength(rest), restLength);
      req.end(rest);
      const response = await answer;
      assert.equal(response.headers['cache-control'], 'no-store');
      return { ...response, body: JSON.parse(response.text) };
    }
  };
}

test('18. a request admitted before the window is reopened is answered as closed, and cannot bind or read', async t => {
  const f = await fixture(t, { seed: seedFullConfig });
  // The code of the opening the slow request starts in.
  const headers = () => ({ authorization: `Bearer ${f.code}`, origin: EXT_A });

  await f.open();
  // admit reads the export clock; once it has, the request is admitted and waits for its body.
  let admitted = f.nextClockRead();
  const slowManifest = slowPost(f.base, '/api/export/manifest', headers(), '{', 1);
  await admitted;
  await f.open();
  const lateManifest = await slowManifest.finish('}');
  assert.equal(lateManifest.status, 409, lateManifest.text);
  assert.match(lateManifest.body.error, new RegExp(CLOSED));
  // The new window is still unbound, so another extension can take it.
  const fromB = await f.manifest(EXT_B);
  assert.deepEqual((await f.ext('/api/export/complete', { exportId: fromB.exportId }, EXT_B)).body, { ok: true });

  // A data request admitted in the old window, finished with an exportId from the new window.
  await f.open();
  admitted = f.nextClockRead();
  const slowSettings = slowPost(f.base, '/api/export/settings', headers(), '{"exportId":"', 38);
  await admitted;
  await f.open();
  const { exportId } = await f.manifest(EXT_A);
  const lateSettings = await slowSettings.finish(`${exportId}"}`);
  assert.equal(lateSettings.status, 409, 'settings admitted in the old window must not read keys');
  assert.match(lateSettings.body.error, new RegExp(CLOSED));
  assertNoSecretValues(lateSettings.text);
  assert.equal((await f.ext('/api/export/settings', { exportId })).status, 200);
  assert.deepEqual((await f.ext('/api/export/complete', { exportId })).body, { ok: true });
});

test('19. a custom host or name that contains a saved key is not echoed by manifest', async t => {
  const providers = {
    'custom-hostkey': { name: '主机带 Key', baseUrl: 'https://sk-hostsecret-999.example.com/v1', apiKey: 'sk-hostsecret-999' },
    'custom-mixed': { name: 'M', baseUrl: 'https://sk-mixedcase-1234567.example.org', apiKey: 'Sk-MixedCase-1234567' },
    'custom-other': { name: 'O', baseUrl: 'https://plain.example.net/v1', apiKey: 'sk-plain-key-1111' }
  };
  const f = await fixture(t, { seed: dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers }) });
  await f.open();
  const response = await f.ext('/api/export/manifest');
  assert.equal(response.status, 200);
  assert.equal(response.text.toLowerCase().includes('sk-hostsecret-999'), false);
  assert.equal(response.text.toLowerCase().includes('sk-mixedcase-1234567'), false);
  assert.deepEqual(response.body.providers.slice(3), [
    { id: 'custom-hostkey', name: '主机带 Key', hasKey: true, host: null },
    { id: 'custom-mixed', name: 'M', hasKey: true, host: null },
    { id: 'custom-other', name: 'O', hasKey: true, host: 'https://plain.example.net' }
  ]);
  const settings = await f.ext('/api/export/settings', { exportId: response.body.exportId });
  assert.deepEqual(settings.body.providers, providers);
});

test('20. a stored address longer than the save limit still gives manifest its host', async t => {
  const f = await fixture(t, { allowOllama: true });
  const input = 'https://cn.example.com/' + '中文路径'.repeat(10);
  assert.ok(input.length <= 200);
  assert.equal((await f.api('PUT', '/api/config', { providers: { 'custom-cn': { name: '中文路径', baseUrl: input } } })).status, 200);
  await f.open();
  const manifest = await f.manifest();
  const settings = await f.ext('/api/export/settings', { exportId: manifest.exportId });
  assert.ok(settings.body.providers['custom-cn'].baseUrl.length > 200, 'the stored address is percent-encoded and longer than 200');
  assert.deepEqual(manifest.providers.at(-1), { id: 'custom-cn', name: '中文路径', hasKey: false, host: 'https://cn.example.com' });
});

test('21. after a restart the same pairing token with an old exportId gets 409', async t => {
  const first = await fixture(t, { seed: seedFullConfig });
  await first.open();
  const { exportId } = await first.manifest();
  await first.stop();

  const second = await fixture(t, { dataDir: first.dataDir });
  assert.equal(second.token, PAIR_TOKEN);
  for (const path of DATA_PATHS) {
    const closed = await second.ext(path, { exportId });
    assert.equal(closed.status, 409, path);
    assert.match(closed.body.error, new RegExp(CLOSED));
  }
  await second.open();
  for (const path of DATA_PATHS) {
    const stale = await second.ext(path, { exportId });
    assert.equal(stale.status, 409, path);
    assert.equal('changed' in stale.body, false);
  }
});

test('22. malformed JSON and error answers never echo a secret', async t => {
  const f = await fixture(t, { seed: seedFullConfig });
  const raws = Object.values(SECRETS).map(secret => `{"exportId":"${secret}"`);
  for (const path of EXPORT_PATHS) {
    for (const raw of raws) assert.equal((await f.call(path, { origin: EXT_A, raw })).status, 409, path);
  }
  await f.open();
  const { exportId } = await f.manifest();
  for (const path of EXPORT_PATHS) {
    for (const raw of raws) assert.equal((await f.call(path, { origin: EXT_A, raw, auth: `Bearer ${f.code}` })).status, 400, path);
    assert.equal((await f.call(path, { origin: EXT_B, raw: raws[0] })).status, 403, path);
    assert.equal((await f.ext(path, { exportId, after: SECRETS.refresh, limit: SECRETS.access })).status, 400, path);
  }
  assert.equal((await f.call('/api/export/open', { origin: f.base, raw: `{"x":"${SECRETS.id}"` })).status, 400);
  // The call helper has checked every answer above for keys, tokens and the pairing token.
});

test('23. a baseUrl that is not a string gives no host', async t => {
  const providers = { 'custom-array': { name: 'A', baseUrl: ['https://array.example.com/v1'] } };
  const f = await fixture(t, { seed: dir => writeJson(dir, 'config.json', { token: PAIR_TOKEN, providers }) });
  await f.open();
  const manifest = await f.manifest();
  assert.deepEqual(manifest.providers.at(-1), { id: 'custom-array', name: 'A', hasKey: false, host: null });
});
