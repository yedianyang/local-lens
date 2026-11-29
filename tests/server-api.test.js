import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

async function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-lens-api-'));
  const app = createApp({ dataDir, ...options });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + '/api/bootstrap')).json()).token;
  const request = (path, body, method = body ? 'POST' : 'GET') => fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { base, request, dataDir };
}

const translateBody = { texts: ['a'], provider: 'ollama', model: 'qwen3:4b', targetLanguage: '简体中文' };
const askBody = { question: 'hello', context: '', provider: 'ollama', model: 'qwen3:4b' };

test('health identifies the service', async t => {
  const { base } = await fixture(t);
  assert.deepEqual(await (await fetch(base + '/api/health')).json(), { ok: true, service: 'local-lens' });
});

test('model requests default to a 180 second timeout', async t => {
  let received;
  await fixture(t, {
    oauthFactory: ({ timeoutMs }) => {
      received = timeoutMs;
      return { status: () => ({ connected: false }) };
    }
  });
  assert.equal(received, 180000);
});

test('config is written before memory changes', async t => {
  const { request, dataDir } = await fixture(t);
  assert.equal((await request('/api/config', { providers: { openai: { apiKey: 'first' } } }, 'PUT')).status, 200);
  chmodSync(dataDir, 0o500);
  t.after(() => chmodSync(dataDir, 0o700));
  assert.equal((await request('/api/config', { providers: { openai: { apiKey: '' } } }, 'PUT')).status, 500);
  const config = await (await request('/api/config')).json();
  assert.equal(config.providers.openai.configured, true);
});

test('API keys are trimmed, validated and can be cleared', async t => {
  const calls = [];
  const { request } = await fixture(t, {
    fetchImpl: async (url, options) => {
      calls.push(options.headers.Authorization);
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    }
  });
  assert.equal((await request('/api/config', { providers: { openai: { apiKey: '  sk-test \n' } } }, 'PUT')).status, 200);
  await request('/api/ask', { ...askBody, provider: 'openai', model: 'gpt-4.1-mini' });
  // calls[0] is the Ollama probe the config answer makes; it has no credentials.
  assert.equal(calls[0], undefined);
  assert.equal(calls[1], 'Bearer sk-test');

  for (const apiKey of ['sk-中文', 'sk-a\tb', 'sk-é']) {
    const response = await request('/api/config', { providers: { openai: { apiKey } } }, 'PUT');
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /API Key/);
  }

  const cleared = await request('/api/config', { providers: { openai: { apiKey: '' } } }, 'PUT');
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).providers.openai.configured, false);
  const blank = await request('/api/config', { providers: { openai: { apiKey: '   ' } } }, 'PUT');
  assert.equal(blank.status, 200);
  assert.equal((await blank.json()).providers.openai.configured, false);
});

test('chatgpt configured follows the login status', async t => {
  let connected = false;
  const { request } = await fixture(t, { oauth: { status: () => ({ connected, email: null }) } });
  assert.equal((await (await request('/api/config')).json()).providers.chatgpt.configured, false);
  connected = true;
  assert.equal((await (await request('/api/config')).json()).providers.chatgpt.configured, true);
});

test('missing Ollama models and upstream failures give actionable errors', async t => {
  let status = 404;
  let installed = ['other:1b'];
  const { request } = await fixture(t, {
    fetchImpl: async url => String(url).endsWith('/api/tags')
      ? Response.json({ models: installed.map(name => ({ name })) })
      : new Response('{"error":"secret upstream detail"}', { status })
  });
  const missing = await request('/api/ask', askBody);
  const missingError = (await missing.json()).error;
  assert.match(missingError, /模型 qwen3:4b 未安装/);
  assert.match(missingError, /ollama pull qwen3:4b/);
  assert.match(missingError, /选择已安装的模型/);
  assert.doesNotMatch(missingError, /secret/);

  for (status of [500, 503, 401]) {
    const response = await request('/api/ask', askBody);
    const error = (await response.json()).error;
    assert.ok(error.includes(String(status)), error);
    assert.doesNotMatch(error, /secret/);
  }
});

test('Ollama 404 only means "not installed" when the model is absent from /api/tags', async t => {
  let tags = () => Response.json({ models: [{ name: 'qwen3:4b' }] });
  let chatBody = '{"error":"404 page not found"}';
  const { request } = await fixture(t, {
    fetchImpl: async url => String(url).endsWith('/api/tags') ? tags() : new Response(chatBody, { status: 404 })
  });
  const installed = (await (await request('/api/ask', askBody)).json()).error;
  assert.doesNotMatch(installed, /未安装|ollama pull/);
  assert.match(installed, /地址或版本/);
  assert.match(installed, /404/);

  tags = () => new Response('nope', { status: 404 });
  const unknown = (await (await request('/api/ask', askBody)).json()).error;
  assert.doesNotMatch(unknown, /未安装|ollama pull/);
  assert.match(unknown, /地址或版本/);

  tags = () => Response.json({ models: [{ name: 'other:1b' }] });
  assert.match((await (await request('/api/ask', askBody)).json()).error, /模型 qwen3:4b 未安装/);

  tags = () => new Response('nope', { status: 404 });
  chatBody = '{"error":"model \'qwen3:4b\' not found"}';
  assert.match((await (await request('/api/ask', askBody)).json()).error, /模型 qwen3:4b 未安装/);
});

test('truncated model output fails translation and is marked in answers', async t => {
  let reply;
  const { request } = await fixture(t, { fetchImpl: async () => Response.json(reply) });
  await request('/api/config', { providers: { openai: { apiKey: 'k' }, deepseek: { apiKey: 'k' } } }, 'PUT');

  reply = { message: { content: '{"translations":["甲"]}' }, done_reason: 'length' };
  const translation = await request('/api/translate', translateBody);
  assert.equal(translation.status, 502);
  assert.match((await translation.json()).error, /截断/);

  reply = { message: { content: '部分回答' }, done_reason: 'length' };
  assert.deepEqual(await (await request('/api/ask', askBody)).json(), { answer: '部分回答（回答被截断）' });

  for (const provider of ['openai', 'deepseek']) {
    reply = { choices: [{ message: { content: '{"translations":["甲"]}' }, finish_reason: 'length' }] };
    assert.equal((await request('/api/translate', { ...translateBody, provider, model: 'm' })).status, 502);
    reply = { choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] };
    const answer = await (await request('/api/ask', { ...askBody, provider, model: 'm' })).json();
    assert.equal(answer.answer, 'partial（回答被截断）');
  }

  reply = { message: { content: '完整' }, done_reason: 'stop' };
  assert.deepEqual(await (await request('/api/ask', askBody)).json(), { answer: '完整' });
});

test('long answers are capped so they can be saved as notes', async t => {
  let content = 'x'.repeat(60000);
  let doneReason = 'stop';
  const { request } = await fixture(t, {
    fetchImpl: async () => Response.json({ message: { content }, done_reason: doneReason })
  });
  for (doneReason of ['stop', 'length']) {
    const { answer } = await (await request('/api/ask', askBody)).json();
    assert.ok(answer.length <= 48000);
    assert.ok(answer.endsWith('（回答被截断）'));
    assert.equal(answer.split('（回答被截断）').length, 2);
    assert.equal((await request('/api/notes', { text: answer })).status, 201);
  }
  content = 'y'.repeat(48000);
  doneReason = 'stop';
  assert.equal((await (await request('/api/ask', askBody)).json()).answer, content);
});

test('translation prompt preserves line breaks, code, URLs and placeholders', async t => {
  const calls = [];
  const { request } = await fixture(t, {
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      return Response.json({ message: { content: '{"translations":["第一行\\n第二行"]}' } });
    }
  });
  const response = await request('/api/translate', { ...translateBody, texts: ['line one\nline two'] });
  assert.deepEqual(await response.json(), { translations: ['第一行\n第二行'] });
  const system = calls[0].messages[0].content;
  assert.match(system, /line breaks/i);
  assert.match(system, /code/i);
  assert.match(system, /URL/);
  assert.match(system, /placeholder/i);
});

test('over-long answers are truncated instead of failing, and always fit in a note', async t => {
  let content = 'x'.repeat(150001);
  const { request } = await fixture(t, {
    fetchImpl: async () => Response.json({ message: { content }, done_reason: 'stop' })
  });
  const long = await request('/api/ask', askBody);
  assert.equal(long.status, 200);
  assert.ok((await long.json()).answer.endsWith('（回答被截断）'));

  content = '\u0001'.repeat(60000);
  const { answer } = await (await request('/api/ask', askBody)).json();
  assert.ok(answer.length <= 48000);
  const note = await request('/api/notes', { text: answer, url: 'https://example.com/' + 'a'.repeat(3900), title: '\u0001'.repeat(1000), selection: '\u0001'.repeat(24000) });
  assert.equal(note.status, 201);
});

test('Ollama 404 does not claim "not installed" from vague bodies or malformed tags', async t => {
  let tags = () => Response.json({ models: [{ name: 'other:1b' }] });
  let chatBody = '{"error":"model registry route not found"}';
  const { request } = await fixture(t, {
    fetchImpl: async url => String(url).endsWith('/api/tags') ? tags() : new Response(chatBody, { status: 404 })
  });
  const message = async () => (await (await request('/api/ask', askBody)).json()).error;
  // Body mentions "not found" without naming the model, and the tags list is well formed but lacks it.
  assert.match(await message(), /模型 qwen3:4b 未安装/);
  tags = () => Response.json({ models: [{ digest: 'x' }, { name: 'other:1b' }] });
  const entryWithoutName = await message();
  assert.doesNotMatch(entryWithoutName, /未安装|ollama pull/);
  assert.match(entryWithoutName, /地址或版本/);
  tags = () => Response.json({ models: ['qwen3:4b'] });
  assert.doesNotMatch(await message(), /未安装/);
  tags = () => Response.json({ models: [null, { name: 'other:1b' }] });
  assert.doesNotMatch(await message(), /未安装/);
  tags = () => Response.json({});
  assert.doesNotMatch(await message(), /未安装/);
  // Another model named in the body does not count.
  tags = () => Response.json({ models: [{ digest: 'x' }] });
  chatBody = '{"error":"model \\"other:1b\\" not found, try pulling it first"}';
  assert.doesNotMatch(await message(), /未安装/);
  chatBody = '{"error":"model \\"qwen3:4b\\" not found, try pulling it first"}';
  assert.match(await message(), /模型 qwen3:4b 未安装/);
});

test('Ollama 404 error body is read only up to a small limit', async t => {
  let cancelled = false;
  let pulled = 0;
  const body = new ReadableStream({
    pull(controller) { pulled += 1024; controller.enqueue(new Uint8Array(1024).fill(97)); },
    cancel() { cancelled = true; }
  });
  const { request } = await fixture(t, {
    fetchImpl: async url => String(url).endsWith('/api/tags') ? new Response('x', { status: 500 }) : new Response(body, { status: 404 })
  });
  const response = await request('/api/ask', askBody);
  assert.match((await response.json()).error, /地址或版本/);
  assert.equal(cancelled, true);
  assert.ok(pulled <= 4096 + 8192, `pulled ${pulled}`);
});

test('only POST /api/notes accepts request bodies above 256 KiB', async t => {
  const { request } = await fixture(t);
  const heavy = '\u0001'.repeat(48000);
  assert.ok(JSON.stringify({ text: heavy }).length > 262144);
  assert.equal((await request('/api/notes', { text: heavy })).status, 201);
  assert.equal((await request('/api/notes/', { text: heavy })).status, 201);
  assert.equal((await request('/api/NOTES', { text: heavy })).status, 413);
  assert.equal((await request('/api/notes', { text: heavy, selection: heavy })).status, 413);
  assert.equal((await request('/api/notes/unknown', { text: heavy }, 'DELETE')).status, 413);
  assert.equal((await request('/api/config', { providers: { openai: { apiKey: heavy } } }, 'PUT')).status, 413);
  assert.equal((await request('/api/oauth/start', { text: heavy })).status, 413);
  assert.equal((await request('/api/missing', { text: heavy })).status, 413);
  const ask = await request('/api/ask', { ...askBody, context: heavy });
  assert.equal(ask.status, 413);
  assert.equal((await request('/api/translate', { ...translateBody, texts: [heavy] })).status, 413);
});

test('Ollama 404: only the JSON error field names a missing model, blank tag names cannot confirm, and the body read stops at 4 KiB', async () => {
  const { createServer } = await import('node:http');
  const { create } = await import('../server/llm/ollama.js');
  const ask = baseUrl => create({ baseUrl }, { fetchImpl: fetch, timeoutMs: 5000 }).complete({ model: 'qwen3:4b', messages: [{ role: 'user', content: 'hi' }] })
    .then(() => null, error => error.message);
  const serve = handler => new Promise(resolve => { const server = createServer(handler).listen(0, '127.0.0.1', () => resolve(server)); });
  const misleading = JSON.stringify({ error: 'model registry route not found', example: 'model "qwen3:4b" not found' });
  for (const models of [[{ name: 'qwen3:4b' }], [{ name: ' ' }]]) {
    const server = await serve((req, res) => {
      if (req.url === '/api/tags') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ models })); return; }
      req.resume(); res.writeHead(404, { 'content-type': 'application/json' }); res.end(misleading);
    });
    const message = await ask(`http://127.0.0.1:${server.address().port}`);
    server.close();
    assert.match(message, /地址或版本/, `tags ${JSON.stringify(models)} must not be read as "not installed"`);
  }
  let written = 0;
  const big = await serve((req, res) => {
    if (req.url === '/api/tags') { res.writeHead(503); res.end(); return; }
    req.resume(); res.writeHead(404, { 'content-type': 'text/plain' });
    const chunk = Buffer.alloc(256 * 1024, 97);
    res.write(chunk, () => { written += chunk.length; });
  });
  const started = Date.now();
  const message = await ask(`http://127.0.0.1:${big.address().port}`);
  big.closeAllConnections(); big.close();
  assert.match(message, /地址或版本/);
  assert.ok(Date.now() - started < 4000, 'the large body must not be read to the end');
});
