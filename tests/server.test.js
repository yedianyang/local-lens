import test from 'node:test';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

async function fixture(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-lens-test-'));
  const app = createApp({ dataDir, ...options });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + '/api/bootstrap')).json()).token;
  const request = (path, body, method = body ? 'POST' : 'GET', headers = {}) => fetch(base + path, {
    method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { app, base, token, request, dataDir };
}
test('authorization, origins, Host and bootstrap token boundary', async t => {
  const { base, request } = await fixture(t);
  assert.equal((await fetch(base + '/api/health')).status, 200);
  assert.equal((await fetch(base + '/api/notes')).status, 401);
  assert.equal((await request('/api/notes', null, 'GET', { origin: 'https://evil.test' })).status, 403);
  assert.equal((await fetch(base + '/api/bootstrap', { headers: { origin: 'chrome-extension://' + 'a'.repeat(32) } })).status, 403);
  assert.equal((await fetch(base + '/api/bootstrap', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  const hostStatus = await new Promise(resolve => {
    const req = httpRequest(base + '/api/bootstrap', { headers: { host: 'evil.test' } }, response => { response.resume(); resolve(response.statusCode); });
    req.end();
  });
  assert.equal(hostStatus, 403);
});
test('notes persist, private files, and keys never appear in config', async t => {
  const { request, dataDir } = await fixture(t);
  assert.equal((await request('/api/config', { providers: { openai: { apiKey: 'test-secret' } } }, 'PUT')).status, 200);
  assert.ok(!(await (await request('/api/config')).text()).includes('test-secret'));
  const { note } = await (await request('/api/notes', { text: 'Hello', url: 'https://example.com', title: 'Test', selection: '' })).json();
  assert.equal(note.text, 'Hello');
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'notes.json')))[0].id, note.id);
  assert.equal(statSync(join(dataDir, 'config.json')).mode & 0o777, 0o600);
  assert.equal((await request('/api/notes/' + note.id, null, 'DELETE')).status, 200);
  assert.deepEqual((await (await request('/api/notes')).json()).notes, []);
});
test('strict translation boundaries and exact ordered JSON mapping', async t => {
  const calls = [];
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ message: { content: '{"translations":["甲","乙"]}' } }));
  }});
  const body = { texts: ['a', 'b'], provider: 'ollama', model: 'qwen3:4b', targetLanguage: '简体中文' };
  assert.deepEqual(await (await request('/api/translate', body)).json(), { translations: ['甲', '乙'] });
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.think, false);
  assert.equal(calls[0].body.format.properties.translations.minItems, 2);
  assert.equal(calls[0].body.format.properties.translations.maxItems, 2);
  assert.deepEqual(calls[0].body.format.required, ['translations']);
  assert.equal(calls[0].body.tools, undefined);
  for (const texts of [[], Array(21).fill('x'), ['x'.repeat(24001)], [1]]) {
    assert.equal((await request('/api/translate', { ...body, texts })).status, 400);
  }
  assert.equal((await request('/api/translate', { ...body, provider: 'bogus' })).status, 400);
});
test('invalid model mapping and upstream errors are safely rejected', async t => {
  let fail = false;
  const { request } = await fixture(t, { fetchImpl: async () => {
    if (fail) throw new Error('SECRET upstream body');
    return new Response(JSON.stringify({ message: { content: '{"translations":["one"]}' } }));
  }});
  const body = { texts: ['a', 'b'], provider: 'ollama', model: 'qwen3:4b', targetLanguage: 'Chinese' };
  assert.equal((await request('/api/translate', body)).status, 502);
  fail = true;
  const response = await request('/api/translate', body);
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes('SECRET'));
});

test('missing keys, malformed config and ask inputs fail with actionable errors', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/api/ask', { question: 'hello', context: '', provider: 'openai', model: 'gpt-4.1-mini' })).status, 409);
  assert.equal((await request('/api/ask', { question: '', context: '', provider: 'ollama', model: 'qwen3:4b' })).status, 400);
  for (const baseUrl of ['https://example.com', 'http://localhost:11434/private', 'http://user@localhost:11434']) {
    assert.equal((await request('/api/config', { providers: { ollama: { baseUrl } } }, 'PUT')).status, 400);
  }
  assert.equal((await request('/api/config', { providers: { openai: { apiKey: 'a\r\nb' } } }, 'PUT')).status, 400);
});
test('provider timeout aborts and does not disclose upstream data', async t => {
  const { request } = await fixture(t, { timeoutMs: 10, fetchImpl: (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('private timeout detail')), { once: true });
  }) });
  const response = await request('/api/ask', { question: 'hello', context: '', provider: 'ollama', model: 'qwen3:4b' });
  assert.equal(response.status, 504);
  assert.ok(!(await response.text()).includes('private'));
});
test('thinking-template questions return only final content and reject thinking-only output', async t => {
  let onlyThinking = false;
  const calls = [];
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ message: { thinking: 'private reasoning', content: onlyThinking ? '' : '直接答案' } });
  } });
  const body = { question: '解释选文', context: 'Further.', provider: 'ollama', model: 'qwen3:4b' };
  assert.deepEqual(await (await request('/api/ask', body)).json(), { answer: '直接答案' });
  assert.equal(calls[0].think, true);
  onlyThinking = true;
  const response = await request('/api/ask', body);
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /private reasoning/);
});
test('remote providers send credentials only to fixed endpoints without tools', async t => {
  const calls = [];
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    calls.push({ url, ...options });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'answer' } }] }));
  }});
  await request('/api/config', { providers: { openai: { apiKey: 'openai-test' }, deepseek: { apiKey: 'deepseek-test' } } }, 'PUT');
  // The config answer probes Ollama; that is the only call so far and it carries no credentials.
  assert.equal(calls.shift().url, 'http://127.0.0.1:11434/api/tags');
  for (const provider of ['openai', 'deepseek']) {
    assert.deepEqual(await (await request('/api/ask', { question: 'hello', context: 'page', provider, model: 'test-model' })).json(), { answer: 'answer' });
  }
  assert.equal(calls[0].url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(calls[1].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(calls[1].headers.Authorization, 'Bearer deepseek-test');
  assert.ok(calls.every(call => JSON.parse(call.body).tools === undefined && call.redirect === 'error'));
});
test('oversized upstream bodies are rejected before model JSON is parsed', async t => {
  let cancelled = false;
  let chunks = 0;
  const { request } = await fixture(t, { fetchImpl: async () => new Response(new ReadableStream({
    pull(controller) { if (chunks++ < 4) controller.enqueue(new Uint8Array(600000)); else controller.close(); },
    cancel() { cancelled = true; }
  })) });
  assert.equal((await request('/api/ask', { question: 'hello', context: '', provider: 'ollama', model: 'qwen3:4b' })).status, 502);
  assert.equal(cancelled, true);
});
test('token and notes survive app recreation', async t => {
  const { request, dataDir, token } = await fixture(t);
  await request('/api/notes', { text: 'persisted' });
  const second = createApp({ dataDir }).listen(0, '127.0.0.1');
  await new Promise(resolve => second.once('listening', resolve));
  t.after(() => new Promise(resolve => { second.close(resolve); second.closeAllConnections(); }));
  const base = `http://127.0.0.1:${second.address().port}`;
  assert.equal((await (await fetch(base + '/api/bootstrap')).json()).token, token);
  assert.equal((await (await fetch(base + '/api/notes', { headers: { authorization: `Bearer ${token}` } })).json()).notes[0].text, 'persisted');
});
test('non-JSON and rejected upstream responses never reveal body or credentials', async t => {
  let rejected = false;
  const secret = 'private-api-key-test';
  const { request } = await fixture(t, { fetchImpl: async () => new Response(rejected ? secret : '<html>private model error</html>', { status: rejected ? 401 : 200 }) });
  await request('/api/config', { providers: { openai: { apiKey: secret } } }, 'PUT');
  const body = { question: 'hello', context: '', provider: 'openai', model: 'test-model' };
  const invalid = await request('/api/ask', body);
  assert.equal(invalid.status, 502);
  assert.ok(!(await invalid.text()).includes('private'));
  rejected = true;
  const denied = await request('/api/ask', body);
  assert.equal(denied.status, 409);
  assert.ok(!(await denied.text()).includes(secret));
});
test('models endpoint is authorized, validates provider and maps real catalogs', async t => {
  const calls=[];
  const {request,base}=await fixture(t,{oauth:{status:()=>({connected:true}),models:async()=>[{id:'chat-model',name:'Chat Model'}]},fetchImpl:async(url,options)=>{
    calls.push({url,options});return Response.json(url.endsWith('/api/tags')?{models:[{name:'qwen3:4b'}]}:{data:[{id:'upstream-model'}]});
  }});
  assert.equal((await fetch(base+'/api/models?provider=ollama')).status,401);
  assert.equal((await request('/api/models?provider=invalid')).status,400);
  assert.equal((await request('/api/models?provider=ollama&provider=openai')).status,400);
  assert.deepEqual(await(await request('/api/models?provider=ollama')).json(),{models:[{id:'qwen3:4b',name:'qwen3:4b'}]});
  assert.deepEqual(await(await request('/api/models?provider=chatgpt')).json(),{models:[{id:'chat-model',name:'Chat Model'}]});
  assert.equal((await request('/api/models?provider=openai')).status,409);
  await request('/api/config',{providers:{openai:{apiKey:'secret-openai'},deepseek:{apiKey:'secret-deepseek'}}},'PUT');
  assert.equal(calls[1].url,'http://127.0.0.1:11434/api/tags');
  calls.splice(1,1);
  for(const provider of ['openai','deepseek'])assert.deepEqual(await(await request('/api/models?provider='+provider)).json(),{models:[{id:'upstream-model',name:'upstream-model'}]});
  assert.equal(calls[0].url,'http://127.0.0.1:11434/api/tags');
  assert.equal(calls[1].url,'https://api.openai.com/v1/models');
  assert.equal(calls[2].url,'https://api.deepseek.com/models');
  assert.equal(calls[2].options.headers.Authorization,'Bearer secret-deepseek');
  assert.ok(calls.every(call=>call.options.redirect==='error' && !call.options.body));
});
test('model catalog errors, limits and timeouts are safe',async t=>{
  let mode='bad';
  const {request}=await fixture(t,{timeoutMs:10,fetchImpl:async(url,{signal})=>{
    if(mode==='timeout')return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('secret')),{once:true}));
    if(mode==='large')return new Response('x'.repeat(1100000));
    if(mode==='denied')return new Response('secret',{status:401});
    return Response.json({models:[{name:123}]});
  }});
  for(mode of ['bad','large','denied','timeout']){
    const response=await request('/api/models?provider=ollama');assert.equal(response.status,mode==='timeout'?504:mode==='denied'?409:502);assert.doesNotMatch(await response.text(),/secret/);
  }
});
