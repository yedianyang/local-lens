import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

const NDJSON = 'application/x-ndjson';

async function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-lens-stream-'));
  const app = createApp({ dataDir, ...options });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + '/api/bootstrap')).json()).token;
  const request = (path, body, { headers = {}, signal } = {}) => fetch(base + path, {
    method: 'POST',
    signal,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { base, request };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function readLines(response) {
  const text = await response.text();
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function waitFor(check, timeout = 2000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeout) return reject(new Error('condition not met in time'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

const translateBody = { texts: ['a'], provider: 'ollama', model: 'qwen3:4b', targetLanguage: '简体中文' };
const askBody = { question: 'hello', context: '', provider: 'ollama', model: 'qwen3:4b' };

test('NDJSON requests get headers at once, pings, then the result', async t => {
  const upstream = deferred();
  const { request } = await fixture(t, {
    pingIntervalMs: 20,
    fetchImpl: async () => {
      await upstream.promise;
      return Response.json({ message: { content: '{"translations":["甲"]}' } });
    }
  });
  const response = await request('/api/translate', translateBody, { headers: { accept: NDJSON } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  await new Promise(resolve => setTimeout(resolve, 70));
  upstream.resolve();
  const lines = await readLines(response);
  assert.ok(lines.length >= 2);
  assert.ok(lines.slice(0, -1).every(line => line.type === 'ping'));
  assert.deepEqual(lines.at(-1), { type: 'result', data: { translations: ['甲'] } });
});

test('NDJSON ask returns the answer as the result line', async t => {
  const { request } = await fixture(t, {
    fetchImpl: async () => Response.json({ message: { content: '答案' } })
  });
  const response = await request('/api/ask', askBody, { headers: { accept: NDJSON } });
  assert.deepEqual(await readLines(response), [{ type: 'result', data: { answer: '答案' } }]);
});

test('NDJSON errors after the 200 become an error line', async t => {
  const { request } = await fixture(t, {
    fetchImpl: async () => { throw new Error('secret network detail'); }
  });
  const response = await request('/api/ask', askBody, { headers: { accept: NDJSON } });
  assert.equal(response.status, 200);
  const lines = await readLines(response);
  assert.equal(lines.at(-1).type, 'error');
  assert.equal(lines.at(-1).status, 502);
  assert.equal(typeof lines.at(-1).error, 'string');
  assert.doesNotMatch(JSON.stringify(lines), /secret/);
});

test('NDJSON keeps plain JSON status codes for auth and validation errors', async t => {
  const { base, request } = await fixture(t);
  const unauthorized = await fetch(base + '/api/translate', {
    method: 'POST',
    headers: { accept: NDJSON, 'content-type': 'application/json' },
    body: JSON.stringify(translateBody)
  });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('content-type'), /application\/json/);
  for (const [path, body] of [
    ['/api/translate', { ...translateBody, texts: [] }],
    ['/api/ask', { ...askBody, question: '' }]
  ]) {
    const invalid = await request(path, body, { headers: { accept: NDJSON } });
    assert.equal(invalid.status, 400);
    assert.match(invalid.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await invalid.json(), { error: '请求参数无效。' });
  }
});

test('client disconnect aborts the upstream model request', async t => {
  for (const accept of [undefined, NDJSON]) {
    let upstreamSignal;
    const { request } = await fixture(t, {
      fetchImpl: (url, { signal }) => {
        upstreamSignal = signal;
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
    });
    const client = new AbortController();
    const pending = request('/api/ask', askBody, { signal: client.signal, headers: accept ? { accept } : {} });
    const settled = accept ? pending.then(response => response.text()) : pending;
    await waitFor(() => upstreamSignal);
    assert.equal(upstreamSignal.aborted, false);
    client.abort();
    await assert.rejects(settled);
    await waitFor(() => upstreamSignal.aborted);
  }
});

test('client disconnect passes an aborted signal to ChatGPT', async t => {
  let chatgptSignal;
  const { request } = await fixture(t, {
    oauth: {
      status: () => ({ connected: true }),
      complete: ({ signal }) => {
        chatgptSignal = signal;
        return new Promise(() => {});
      }
    }
  });
  const client = new AbortController();
  const pending = request('/api/ask', { ...askBody, provider: 'chatgpt', model: 'm' }, { signal: client.signal });
  await waitFor(() => chatgptSignal);
  assert.equal(chatgptSignal.aborted, false);
  client.abort();
  await assert.rejects(pending);
  await waitFor(() => chatgptSignal.aborted);
});

test('one signal covers the whole ChatGPT request and times out at timeoutMs', async t => {
  let chatgptSignal;
  const { request } = await fixture(t, {
    timeoutMs: 80,
    oauth: {
      status: () => ({ connected: true }),
      complete: ({ signal }) => { chatgptSignal = signal; return new Promise(() => {}); }
    }
  });
  const started = Date.now();
  const response = await request('/api/ask', { ...askBody, provider: 'chatgpt', model: 'm' });
  assert.equal(response.status, 504);
  assert.match((await response.json()).error, /超时/);
  assert.ok(Date.now() - started < 1500);
  assert.equal(chatgptSignal.aborted, true);

  const streamed = await request('/api/ask', { ...askBody, provider: 'chatgpt', model: 'm' }, { headers: { accept: NDJSON } });
  const lines = await readLines(streamed);
  assert.equal(lines.at(-1).type, 'error');
  assert.equal(lines.at(-1).status, 504);
});

test('heartbeat stops as soon as the client disconnects, even if the provider ignores the signal', async t => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const handles = new Set();
  globalThis.setInterval = (...args) => { const handle = realSetInterval(...args); if (args[1] === 20) handles.add(handle); return handle; };
  const cleared = new Set();
  globalThis.clearInterval = handle => { cleared.add(handle); return realClearInterval(handle); };
  t.after(() => { globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval; });
  let started = false;
  const { request } = await fixture(t, {
    pingIntervalMs: 20,
    oauth: { status: () => ({ connected: true }), complete: () => { started = true; return new Promise(() => {}); } }
  });
  const client = new AbortController();
  const pending = request('/api/ask', { ...askBody, provider: 'chatgpt', model: 'm' }, { signal: client.signal, headers: { accept: NDJSON } });
  const response = await pending;
  await waitFor(() => started && handles.size === 1);
  client.abort();
  await assert.rejects(response.text());
  await waitFor(() => [...handles].every(handle => cleared.has(handle)));
});
