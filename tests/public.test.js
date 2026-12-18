import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { inspect } from 'node:util';
import { JSDOM, VirtualConsole } from 'jsdom';

const pageHtml = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const providersSource = await readFile(new URL('../public/lib/providers-view.js', import.meta.url), 'utf8');
function startDashboard(dom) {
  const context = dom.getInternalVMContext();
  for (const script of dom.window.document.querySelectorAll('script[src]')) {
    assert.equal(script.hasAttribute('type'), false);
    const filename = script.getAttribute('src');
    const source = readFileSync(new URL('../public' + filename, import.meta.url), 'utf8');
    new vm.Script(source, { filename }).runInContext(context);
  }
  return dom.window.__localLensAdminReady;
}

test('dashboard keeps failed remote revocation warning visible after logout', async () => {
  const dom = new JSDOM(pageHtml, { url: 'http://127.0.0.1:47821', runScripts: 'outside-only' });
  const warning = '本机已退出，尚未确认远程撤销。可在 ChatGPT 设置中断开此应用。';
  let connected = true;
  dom.window.fetch = async path => ({ ok: true, json: async () => {
    if (path === '/api/bootstrap') return { token: 'test' };
    if (path === '/api/config') return { providers: {}, oauth: { connected } };
    if (path === '/api/notes') return { notes: [] };
    if (path === '/api/articles') return { articles: [], total: 0, allCount: 0 };
    if (path === '/api/oauth/logout') { connected = false; return { ok: true, revoked: false, warning }; }
    throw new Error('unexpected request');
  } });
  await startDashboard(dom);
  dom.window.document.querySelector('#oauth-logout').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(dom.window.document.querySelector('#oauth-status').textContent, warning);
  dom.window.close();
});

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const sampleNotes = () => [
  { id: 'n1', text: '第一条笔记', createdAt: '2026-11-01T00:00:00Z', url: 'https://example.com/a' },
  { id: 'n2', text: '第二条笔记', createdAt: '2026-11-02T00:00:00Z', url: 'https://example.com/b' }
];

async function setupDashboard({ notes = sampleNotes(), config = { providers: {}, oauth: { connected: false } }, routes = {}, bootstrap, popup, clockBase } = {}) {
  const virtualConsole = new VirtualConsole();
  const logs = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'jsdomError']) virtualConsole.on(method, (...args) => logs.push(args));
  const dom = new JSDOM(pageHtml, { url: 'http://127.0.0.1:47821/', runScripts: 'outside-only', virtualConsole });
  const w = dom.window;
  const server = { notes, config };
  const requests = [];
  // Manual clock for the page's own timers.
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  w.setTimeout = (fn, ms = 0) => { const id = nextId++; timers.set(id, { fn, due: now + ms }); return id; };
  w.clearTimeout = id => { timers.delete(id); };
  // Optional: Date.now() inside the page follows the same manual clock as its timers.
  if (clockBase !== undefined) w.Date.now = () => clockBase + now;
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].due;
      next[1].fn();
      await settle();
    }
    now = end;
    await settle();
  }
  const reply = (data, ok = true) => ({ ok, json: async () => data });
  w.fetch = async (path, options = {}) => {
    const method = options.method || 'GET';
    requests.push({ path, method, body: options.body, keepalive: options.keepalive });
    const custom = routes[`${method} ${path}`];
    if (custom) return custom(options);
    if (path === '/api/bootstrap') return bootstrap ? bootstrap() : reply({ token: 'test' });
    if (method === 'GET' && path === '/api/config') return reply(server.config);
    if (method === 'PUT' && path === '/api/config') return reply(server.config);
    if (method === 'GET' && path === '/api/notes') return reply({ notes: server.notes });
    if (method === 'GET' && path === '/api/articles') return reply({ articles: [], total: 0, allCount: 0 });
    if (method === 'DELETE' && path.startsWith('/api/notes/')) return reply({ ok: true });
    if (method === 'POST' && path === '/api/oauth/logout') {
      server.config = { ...server.config, oauth: { connected: false } };
      return reply({ ok: true, revoked: false, warning: server.logoutWarning });
    }
    if (method === 'POST' && path === '/api/oauth/unbind') {
      server.config = { ...server.config, oauth: { connected: false, email: null, boundEmail: null, lastError: null } };
      return reply({ ok: true, connected: false, revoked: !server.unbindWarning, warning: server.unbindWarning });
    }
    if (method === 'DELETE' && path === '/api/translations') {
      server.config = { ...server.config, translationCache: { entries: 0 } };
      return reply({ ok: true });
    }
    if (method === 'DELETE' && path.startsWith('/api/providers/')) return reply({ ok: true });
    if (method === 'POST' && path === '/api/oauth/start') return reply({ url: 'https://auth.openai.com/oauth/authorize?x=1' });
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const opened = [];
  w.open = (...args) => {
    opened.push(args);
    if (popup === null) return null;
    const win = { opener: w, closed: false, location: { href: 'about:blank' }, close() { this.closed = true; } };
    opened.win = win;
    return win;
  };
  const blobs = [];
  w.Blob = class { constructor(parts) { blobs.push(parts.join('')); } };
  w.URL.createObjectURL = () => 'blob:local-lens';
  w.URL.revokeObjectURL = () => {};
  const baseGlobals = new Set(Object.getOwnPropertyNames(w));
  const done = startDashboard(dom);
  if (!bootstrap) await done;
  await settle();
  const $ = selector => w.document.querySelector(selector);
  const noteTexts = () => [...w.document.querySelectorAll('#notes-list article p')].map(p => p.textContent);
  const deleteButton = text => [...w.document.querySelectorAll('#notes-list article')]
    .find(article => article.querySelector('p').textContent === text)
    .querySelector('.note-meta button');
  const count = (method, path) => requests.filter(r => r.method === method && r.path === path).length;
  return { dom, w, $, server, requests, advance, opened, blobs, noteTexts, deleteButton, count, logs, baseGlobals, clock: () => clockBase + now };
}

test('deleting a note hides it at once and sends DELETE only after the 5 second undo window', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第二条笔记']);
  assert.equal(h.$('#note-count').textContent, '1');
  assert.equal(h.count('DELETE', '/api/notes/n1'), 0);
  assert.equal(h.$('#toast').hidden, false);
  assert.ok(h.$('#toast-action'), 'toast offers undo');
  await h.advance(4999);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 0);
  await h.advance(1);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 1);
  // The undo entry must be gone once the request is sent.
  assert.ok(h.$('#toast').hidden || !h.$('#toast-action'));
  h.dom.window.close();
});

test('undo within 5 seconds restores the note and never sends DELETE', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  await h.advance(3000);
  h.$('#toast-action').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第一条笔记', '第二条笔记']);
  await h.advance(10000);
  assert.equal(h.requests.filter(r => r.method === 'DELETE').length, 0);
  // A page restored from the back-forward cache shows the kept note again, without an undo toast.
  assert.ok(h.$('#notes-list').textContent.includes('第一条笔记'));
  assert.equal(h.$('#toast').hidden, true);
  h.dom.window.close();
});

test('each delete has its own undo window and one toast undoes all pending deletes', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  await h.advance(2000);
  h.deleteButton('第二条笔记').click();
  await settle();
  assert.match(h.$('#toast').textContent, /已删除 2 条/);
  // The first note's window ends 5 seconds after its own delete, not after the second one.
  await h.advance(3000);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 1);
  assert.equal(h.count('DELETE', '/api/notes/n2'), 0);
  assert.deepEqual(h.noteTexts(), []);
  await h.advance(1999);
  assert.equal(h.count('DELETE', '/api/notes/n2'), 0);
  await h.advance(1);
  assert.equal(h.count('DELETE', '/api/notes/n2'), 1);
  h.dom.window.close();
});

test('undo restores every note still inside its window', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  h.deleteButton('第二条笔记').click();
  await settle();
  assert.match(h.$('#toast').textContent, /已删除 2 条/);
  h.$('#toast-action').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第一条笔记', '第二条笔记']);
  await h.advance(10000);
  assert.equal(h.requests.filter(r => r.method === 'DELETE').length, 0);
  h.dom.window.close();
});

test('a list response sent before a delete does not bring the deleted note back', async () => {
  const gate = {};
  let hold = false;
  const h = await setupDashboard({ routes: {} });
  const original = h.w.fetch;
  h.w.fetch = async (path, options = {}) => {
    if (hold && path === '/api/notes' && !options.method) {
      const snapshot = sampleNotes();
      await new Promise(resolve => { gate.release = resolve; });
      return { ok: true, json: async () => ({ notes: snapshot }) };
    }
    return original(path, options);
  };
  hold = true;
  h.$('nav button[data-tab="notes"]').click();
  await settle();
  hold = false;
  h.deleteButton('第一条笔记').click();
  await settle();
  await h.advance(5000);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 1);
  h.server.notes = sampleNotes().filter(note => note.id !== 'n1');
  gate.release();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第二条笔记']);
  assert.equal(h.$('#note-count').textContent, '1');
  h.dom.window.close();
});

test('failed DELETE brings the note back and shows the error', async () => {
  const h = await setupDashboard({ routes: { 'DELETE /api/notes/n1': async () => ({ ok: false, json: async () => ({ error: '删除失败了' }) }) } });
  h.deleteButton('第一条笔记').click();
  await settle();
  await h.advance(5000);
  assert.deepEqual(h.noteTexts(), ['第一条笔记', '第二条笔记']);
  assert.match(h.$('#toast').textContent, /删除失败了/);
  h.dom.window.close();
});

test('pending deletes stay hidden when notes are reloaded', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  h.$('nav button[data-tab="notes"]').click();
  await settle();
  assert.ok(h.count('GET', '/api/notes') >= 2);
  assert.deepEqual(h.noteTexts(), ['第二条笔记']);
  assert.equal(h.$('#note-count').textContent, '1');
  h.dom.window.close();
});

test('leaving the page abandons pending deletes and keeps the notes', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  h.w.dispatchEvent(new h.w.Event('pagehide'));
  await settle();
  await h.advance(10000);
  assert.equal(h.requests.filter(r => r.method === 'DELETE').length, 0);
  h.dom.window.close();
});

test('export reads notes again before building the file', async () => {
  const h = await setupDashboard();
  h.server.notes = [...sampleNotes(), { id: 'n3', text: '后来加的笔记', createdAt: '2026-11-03T00:00:00Z', url: 'https://example.com/c' }];
  const before = h.count('GET', '/api/notes');
  h.$('#export-notes').click();
  await settle();
  assert.equal(h.count('GET', '/api/notes'), before + 1);
  assert.equal(h.blobs.length, 1);
  const exported = JSON.parse(h.blobs[0]);
  assert.deepEqual(exported.notes.map(note => note.id), ['n1', 'n2', 'n3']);
  h.dom.window.close();
});

test('export leaves out pending deletes and does not export stale data when reload fails', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  h.$('#export-notes').click();
  await settle();
  assert.deepEqual(JSON.parse(h.blobs[0]).notes.map(note => note.id), ['n2']);
  const failing = await setupDashboard({ routes: {} });
  failing.server.notes = undefined;
  const original = failing.w.fetch;
  failing.w.fetch = async (path, options = {}) => path === '/api/notes'
    ? { ok: false, json: async () => ({ error: '读取笔记失败' }) }
    : original(path, options);
  failing.$('#export-notes').click();
  await settle();
  assert.equal(failing.blobs.length, 0);
  assert.match(failing.$('#toast').textContent, /读取笔记失败/);
  h.dom.window.close();
  failing.dom.window.close();
});

test('ChatGPT login opens a new tab and keeps the dashboard in place', async () => {
  const h = await setupDashboard();
  h.$('#oauth-login').click();
  await settle();
  assert.equal(h.opened.length, 1);
  assert.equal(h.opened.win.opener, null);
  assert.equal(h.opened.win.location.href, 'https://auth.openai.com/oauth/authorize?x=1');
  assert.equal(h.w.location.href, 'http://127.0.0.1:47821/');
  h.dom.window.close();
});

test('ChatGPT login reports a blocked tab and closes the tab on a bad URL', async () => {
  const blocked = await setupDashboard({ popup: null });
  blocked.$('#oauth-login').click();
  await settle();
  assert.equal(blocked.count('POST', '/api/oauth/start'), 0);
  assert.equal(blocked.$('#toast').hidden, false);
  assert.ok(blocked.$('#toast').textContent.length > 0);
  blocked.dom.window.close();
  const bad = await setupDashboard({ routes: { 'POST /api/oauth/start': async () => ({ ok: true, json: async () => ({ url: 'http://evil.example/' }) }) } });
  bad.$('#oauth-login').click();
  await settle();
  assert.equal(bad.opened.win.closed, true);
  assert.equal(bad.opened.win.location.href, 'about:blank');
  assert.match(bad.$('#toast').textContent, /授权地址无效/);
  bad.dom.window.close();
});

test('regaining focus refreshes login status without touching forms or notes', async () => {
  const h = await setupDashboard();
  assert.match(h.$('#oauth-status').textContent, /尚未登录/);
  h.$('#ollama-form [name=baseUrl]').value = 'http://127.0.0.1:9999';
  h.server.config = { providers: { ollama: { baseUrl: 'http://127.0.0.1:11434' } }, oauth: { connected: true } };
  const configs = h.count('GET', '/api/config');
  const notes = h.count('GET', '/api/notes');
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.equal(h.count('GET', '/api/config'), configs + 1);
  assert.equal(h.count('GET', '/api/notes'), notes);
  assert.match(h.$('#oauth-status').textContent, /已授权/);
  assert.equal(h.$('#oauth-logout').hidden, false);
  assert.equal(h.$('#ollama-form [name=baseUrl]').value, 'http://127.0.0.1:9999');
  h.dom.window.close();
});

test('focus before the pairing token arrives sends no request', async () => {
  let release;
  const h = await setupDashboard({ bootstrap: () => new Promise(resolve => { release = resolve; }) });
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.equal(h.count('GET', '/api/config'), 0);
  release({ ok: true, json: async () => ({ token: 'test' }) });
  await settle();
  h.dom.window.close();
});

test('API key is trimmed before saving and blank input is rejected', async () => {
  const h = await setupDashboard();
  const form = h.$('#deepseek-form');
  form.querySelector('[name=apiKey]').value = '  sk-test  ';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  const put = h.requests.filter(r => r.method === 'PUT' && r.path === '/api/config');
  assert.equal(put.length, 1);
  assert.deepEqual(JSON.parse(put[0].body), { providers: { deepseek: { apiKey: 'sk-test' } } });
  form.querySelector('[name=apiKey]').value = '   ';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(h.count('PUT', '/api/config'), 1);
  assert.equal(h.$('#toast').hidden, false);
  h.dom.window.close();
});

test('saved API keys can be cleared', async () => {
  const h = await setupDashboard({ config: { providers: { deepseek: { configured: true }, openai: { configured: false } }, oauth: { connected: false } } });
  assert.equal(h.$('#deepseek-clear').hidden, false);
  assert.equal(h.$('#openai-clear').hidden, true);
  h.$('#deepseek-clear').click();
  await settle();
  const put = h.requests.filter(r => r.method === 'PUT' && r.path === '/api/config');
  assert.equal(put.length, 1);
  assert.deepEqual(JSON.parse(put[0].body), { providers: { deepseek: { apiKey: '' } } });
  h.dom.window.close();
});

test('oauth pending dead code is gone', () => {
  assert.doesNotMatch(providersSource, /oauth\?\.pending/);
});

test('logout warning survives a focus refresh', async () => {
  const warning = '本机已退出，尚未确认远程撤销。可在 ChatGPT 设置中断开此应用。';
  const h = await setupDashboard({ config: { providers: {}, oauth: { connected: true } } });
  h.server.logoutWarning = warning;
  h.$('#oauth-logout').click();
  await settle();
  assert.equal(h.$('#oauth-status').textContent, warning);
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.equal(h.$('#oauth-status').textContent, warning);
  h.server.config = { providers: {}, oauth: { connected: true } };
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.match(h.$('#oauth-status').textContent, /已授权/);
  h.server.config = { providers: {}, oauth: { connected: false } };
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.match(h.$('#oauth-status').textContent, /尚未登录/);
  h.dom.window.close();
});

test('a note stays hidden while its DELETE is in flight', async () => {
  let finish;
  const h = await setupDashboard({ routes: { 'DELETE /api/notes/n1': () => new Promise(resolve => { finish = resolve; }) } });
  h.deleteButton('第一条笔记').click();
  await settle();
  await h.advance(5000);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 1);
  h.$('nav button[data-tab="notes"]').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第二条笔记']);
  h.server.notes = sampleNotes().slice(1);
  finish({ ok: true, json: async () => ({ ok: true }) });
  await settle();
  h.$('nav button[data-tab="notes"]').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第二条笔记']);
  h.dom.window.close();
});

test('a failed DELETE does not hide the undo entry of another pending delete, and the failed note comes back', async () => {
  const h = await setupDashboard({ routes: { 'DELETE /api/notes/n1': () => ({ ok: false, json: async () => ({ error: '删除失败了' }) }) } });
  h.deleteButton('第一条笔记').click();
  await settle();
  await h.advance(2000);
  h.deleteButton('第二条笔记').click();
  await settle();
  await h.advance(3000);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 1);
  assert.deepEqual(h.noteTexts(), ['第一条笔记']);
  assert.ok(h.$('#toast-action'), 'undo for n2 still offered');
  assert.match(h.$('#toast').textContent, /删除失败了/);
  h.$('#toast-action').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第一条笔记', '第二条笔记']);
  await h.advance(10000);
  assert.equal(h.count('DELETE', '/api/notes/n2'), 0);
  h.dom.window.close();
});

test('another message does not hide the undo entry', async () => {
  const h = await setupDashboard({ config: { providers: {}, oauth: { connected: true } } });
  h.deleteButton('第一条笔记').click();
  await settle();
  h.$('#oauth-logout').click();
  await settle();
  assert.ok(h.$('#toast-action'), 'undo still offered');
  assert.match(h.$('#toast').textContent, /已退出/);
  h.$('#toast-action').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第一条笔记', '第二条笔记']);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 0);
  h.dom.window.close();
});

const richConfig = () => ({
  providers: {
    ollama: { kind: 'ollama', name: 'Ollama', configured: true, baseUrl: 'http://127.0.0.1:11434', reachable: true, modelCount: 3 },
    chatgpt: { kind: 'chatgpt', name: 'ChatGPT', configured: false },
    deepseek: { kind: 'openai-compatible', name: 'DeepSeek', configured: true, preset: 'deepseek' },
    openai: { kind: 'openai-compatible', name: 'OpenAI', configured: false, preset: 'openai' },
    'custom-router': { kind: 'openai-compatible', name: 'Router', configured: true, baseUrl: 'https://openrouter.ai/api/v1' }
  },
  oauth: { connected: false, email: null, boundEmail: null, lastError: null }
});
const cardIds = h => [...h.w.document.querySelectorAll('.provider')].map(card => card.id);
const putBodies = h => h.requests.filter(r => r.method === 'PUT' && r.path === '/api/config').map(r => JSON.parse(r.body));

test('the page has no connection code area, refresh button or manual pairing fields', async () => {
  const h = await setupDashboard();
  for (const selector of ['#pair-token', '#server-address', '#copy-token', '#toggle-token', '.pairing', '#refresh']) {
    assert.equal(h.$(selector), null, selector);
  }
  assert.equal(h.$('nav button[data-tab="connect"]').textContent.trim(), '服务');
  assert.equal(h.$('#connect h1').textContent, '服务');
  h.dom.window.close();
});

test('provider cards follow the order of /api/config, custom services included', async () => {
  const h = await setupDashboard({ config: richConfig() });
  assert.deepEqual(cardIds(h), ['provider-ollama', 'provider-chatgpt', 'provider-deepseek', 'provider-openai', 'provider-custom-router']);
  assert.equal(h.$('#provider-custom-router h2').textContent, 'Router');
  assert.equal(h.$('#provider-custom-router [name=name]').value, 'Router');
  assert.equal(h.$('#provider-custom-router [name=baseUrl]').value, 'https://openrouter.ai/api/v1');
  assert.deepEqual([...h.w.document.querySelectorAll('#deepseek-form input')].map(i => i.name), ['apiKey']);
  assert.equal(h.$('#ollama-status').textContent, '3 个模型');
  assert.equal(h.$('#deepseek-status').textContent, '已保存');
  assert.equal(h.$('#openai-status').textContent, '未配置');
  h.dom.window.close();
});

test('Ollama that cannot be reached says so', async () => {
  const config = richConfig();
  config.providers.ollama = { ...config.providers.ollama, reachable: false, modelCount: undefined };
  const h = await setupDashboard({ config });
  assert.equal(h.$('#ollama-status').textContent, '无法连接');
  h.dom.window.close();
});

test('only the four built-in cards show when the config lists no custom service', async () => {
  const h = await setupDashboard();
  assert.deepEqual(cardIds(h), ['provider-ollama', 'provider-chatgpt', 'provider-deepseek', 'provider-openai']);
  h.dom.window.close();
});

test('adding a service sends name, address and key under a new custom id', async () => {
  const h = await setupDashboard();
  const form = h.$('#add-form');
  form.querySelector('[name=name]').value = ' My Router ';
  form.querySelector('[name=baseUrl]').value = ' https://openrouter.ai/api/v1 ';
  form.querySelector('[name=apiKey]').value = ' sk-x ';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  const [body] = putBodies(h);
  const [id] = Object.keys(body.providers);
  assert.match(id, /^custom-[a-z0-9-]{1,25}$/);
  assert.deepEqual(body.providers[id], { name: 'My Router', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-x' });
  assert.equal(form.querySelector('[name=name]').value, '');
  assert.equal(form.querySelector('[name=apiKey]').value, '');
  h.dom.window.close();
});

test('adding a service needs a name and an address and picks an id that is not taken', async () => {
  const h = await setupDashboard({ config: richConfig() });
  const form = h.$('#add-form');
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(h.count('PUT', '/api/config'), 0);
  assert.equal(h.$('#toast').hidden, false);
  form.querySelector('[name=name]').value = 'Router';
  form.querySelector('[name=baseUrl]').value = 'http://localhost:1234/v1';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  const [body] = putBodies(h);
  const [id] = Object.keys(body.providers);
  assert.notEqual(id, 'custom-router');
  assert.match(id, /^custom-router-[a-z0-9]{4,}$/);
  assert.deepEqual(body.providers[id], { name: 'Router', baseUrl: 'http://localhost:1234/v1' });
  h.dom.window.close();
});

test('a custom service can be edited; a blank key is left out so the saved key stays', async () => {
  const h = await setupDashboard({ config: richConfig() });
  const form = h.$('#custom-router-form');
  form.querySelector('[name=name]').value = 'Router 2';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(putBodies(h)[0], { providers: { 'custom-router': { name: 'Router 2', baseUrl: 'https://openrouter.ai/api/v1' } } });
  form.querySelector('[name=apiKey]').value = ' sk-new ';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(putBodies(h)[1].providers['custom-router'].apiKey, 'sk-new');
  h.dom.window.close();
});

test('deleting a custom service hides its card, can be undone and sends DELETE after 5 seconds', async () => {
  const h = await setupDashboard({ config: richConfig() });
  const remove = () => h.$('#provider-custom-router .danger-text');
  remove().click();
  await settle();
  assert.equal(h.$('#provider-custom-router').hidden, true);
  assert.ok(h.$('#toast-action'));
  assert.equal(h.count('DELETE', '/api/providers/custom-router'), 0);
  h.$('#toast-action').click();
  await settle();
  assert.equal(h.$('#provider-custom-router').hidden, false);
  await h.advance(10000);
  assert.equal(h.count('DELETE', '/api/providers/custom-router'), 0);
  remove().click();
  await settle();
  await h.advance(4999);
  assert.equal(h.count('DELETE', '/api/providers/custom-router'), 0);
  h.server.config = { ...richConfig(), providers: Object.fromEntries(Object.entries(richConfig().providers).filter(([id]) => id !== 'custom-router')) };
  await h.advance(1);
  assert.equal(h.count('DELETE', '/api/providers/custom-router'), 1);
  assert.equal(h.$('#provider-custom-router'), null);
  h.dom.window.close();
});

test('a config response sent before deletion does not bring back the deleted service', async () => {
  const config = richConfig();
  const h = await setupDashboard({ config });
  try {
    const original = h.w.fetch;
    let finishRefresh;
    h.w.fetch = (path, options = {}) => {
      if (path === '/api/config' && !options.method && !finishRefresh) {
        return new Promise(resolve => { finishRefresh = resolve; });
      }
      return original(path, options);
    };
    h.w.dispatchEvent(new h.w.Event('focus'));
    h.$('#provider-custom-router .danger-text').click();
    const providers = { ...config.providers };
    delete providers['custom-router'];
    h.server.config = { ...config, providers };
    await h.advance(5000);
    assert.equal(h.$('#provider-custom-router'), null);

    finishRefresh({ ok: true, json: async () => config });
    await settle();
    assert.equal(h.$('#provider-custom-router'), null);
  } finally {
    h.dom.window.close();
  }
});

test('a failed service delete brings the card back with the error', async () => {
  const h = await setupDashboard({ config: richConfig(), routes: { 'DELETE /api/providers/custom-router': async () => ({ ok: false, json: async () => ({ error: '删除失败了' }) }) } });
  h.$('#provider-custom-router .danger-text').click();
  await settle();
  await h.advance(5000);
  assert.equal(h.$('#provider-custom-router').hidden, false);
  assert.match(h.$('#toast').textContent, /删除失败了/);
  h.dom.window.close();
});

test('leaving the page abandons a pending service delete', async () => {
  const h = await setupDashboard({ config: richConfig() });
  h.$('#provider-custom-router .danger-text').click();
  await settle();
  h.w.dispatchEvent(new h.w.Event('pagehide'));
  await settle();
  await h.advance(10000);
  assert.equal(h.count('DELETE', '/api/providers/custom-router'), 0);
  assert.equal(h.$('#provider-custom-router').hidden, false);
  h.dom.window.close();
});

test('two adds of the same name use different ids even when the list was not refreshed', async () => {
  const h = await setupDashboard();
  const form = h.$('#add-form');
  for (let n = 0; n < 2; n++) {
    form.querySelector('[name=name]').value = 'Router';
    form.querySelector('[name=baseUrl]').value = 'http://localhost:1234/v1';
    form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
    await settle();
  }
  const ids = putBodies(h).map(body => Object.keys(body.providers)[0]);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  h.dom.window.close();
});

test('unbinding shows the revoke warning the server returns', async () => {
  const config = richConfig();
  config.oauth = { connected: true, email: 'me@example.com', boundEmail: 'me@example.com', lastError: null };
  const h = await setupDashboard({ config });
  h.server.unbindWarning = '令牌未能撤销';
  h.$('#oauth-unbind').click();
  await settle();
  h.$('#oauth-unbind').click();
  await settle();
  assert.equal(h.$('#toast').textContent, '令牌未能撤销');
  assert.equal(h.$('#oauth-status').textContent, '令牌未能撤销');
  h.dom.window.close();
});

test('the bound email and the last sign-in failure show on the ChatGPT card', async () => {
  const config = richConfig();
  config.oauth = { connected: false, email: null, boundEmail: 'me@example.com', lastError: '授权码已过期' };
  const h = await setupDashboard({ config });
  assert.match(h.$('#oauth-status').textContent, /me@example\.com/);
  assert.equal(h.$('#oauth-error').textContent, '授权码已过期');
  assert.equal(h.$('#oauth-unbind').hidden, false);
  h.server.config = { ...config, oauth: { connected: false, boundEmail: null, lastError: null } };
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.equal(h.$('#oauth-error').textContent, '');
  assert.equal(h.$('#oauth-error').hidden, true);
  assert.match(h.$('#oauth-status').textContent, /尚未登录/);
  assert.equal(h.$('#oauth-unbind').hidden, true);
  h.dom.window.close();
});

test('unbinding needs a second click within 3 seconds', async () => {
  const config = richConfig();
  config.oauth = { connected: true, email: 'me@example.com', boundEmail: 'me@example.com', lastError: null };
  const h = await setupDashboard({ config });
  const button = h.$('#oauth-unbind');
  assert.equal(button.textContent, '解除绑定');
  button.click();
  await settle();
  assert.equal(button.textContent, '确认解除');
  assert.equal(h.count('POST', '/api/oauth/unbind'), 0);
  await h.advance(3000);
  assert.equal(button.textContent, '解除绑定');
  button.click();
  await settle();
  await h.advance(2999);
  assert.equal(button.textContent, '确认解除');
  button.click();
  await settle();
  assert.equal(h.count('POST', '/api/oauth/unbind'), 1);
  assert.match(h.$('#oauth-status').textContent, /尚未登录/);
  assert.equal(h.$('#oauth-unbind').hidden, true);
  h.dom.window.close();
});

test('clearing translations shows the count and needs a second click within 3 seconds', async () => {
  const config = { ...richConfig(), translationCache: { entries: 42 } };
  const h = await setupDashboard({ config });
  const button = h.$('#cache-clear');
  assert.equal(h.$('#cache-count').textContent, '42');
  assert.equal(button.textContent, '清空译文');
  button.click();
  await settle();
  assert.equal(button.textContent, '确认清空');
  assert.equal(h.count('DELETE', '/api/translations'), 0);
  await h.advance(3000);
  assert.equal(button.textContent, '清空译文');
  button.click();
  await settle();
  await h.advance(2999);
  assert.equal(button.textContent, '确认清空');
  button.click();
  await settle();
  assert.equal(h.count('DELETE', '/api/translations'), 1);
  assert.equal(h.$('#cache-count').textContent, '0');
  assert.equal(button.textContent, '清空译文');
  h.dom.window.close();
});

test('opening with #provider-<id> scrolls to and focuses that card', async () => {
  const scrolled = [];
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(pageHtml, { url: 'http://127.0.0.1:47821/#provider-custom-router', runScripts: 'outside-only', virtualConsole });
  const w = dom.window;
  w.Element.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.id); };
  w.fetch = async path => ({ ok: true, json: async () => {
    if (path === '/api/bootstrap') return { token: 'test' };
    if (path === '/api/config') return richConfig();
    if (path === '/api/notes') return { notes: [] };
    if (path === '/api/articles') return { articles: [], total: 0, allCount: 0 };
    throw new Error('unexpected request');
  } });
  await startDashboard(dom);
  await settle();
  assert.deepEqual(scrolled, ['provider-custom-router']);
  assert.equal(w.document.activeElement.id, 'provider-custom-router');
  dom.window.close();
});

test('the top bar names the local service and retries when it is down', async () => {
  let up = false;
  const h = await setupDashboard({ bootstrap: async () => (up ? { ok: true, json: async () => ({ token: 'test' }) } : { ok: false, json: async () => ({}) }) });
  await settle();
  const bar = h.$('#connection');
  assert.equal(bar.dataset.state, 'error');
  assert.match(bar.textContent, /本地服务/);
  assert.equal(bar.disabled, false);
  up = true;
  bar.click();
  await settle();
  assert.equal(bar.dataset.state, 'connected');
  assert.match(bar.textContent, /本地服务/);
  assert.equal(bar.disabled, true);
  assert.ok(h.$('#provider-ollama'));
  h.dom.window.close();
});

test('a 401 fetches a new connection code and retries the request once', async () => {
  const h = await setupDashboard();
  const tokens = [];
  const original = h.w.fetch;
  let first = true;
  h.w.fetch = async (path, options = {}) => {
    if (path === '/api/config' && !options.method) {
      tokens.push(options.headers?.Authorization);
      if (first) { first = false; return { ok: false, status: 401, json: async () => ({ error: '连接码无效' }) }; }
    }
    if (path === '/api/bootstrap') return { ok: true, json: async () => ({ token: 'fresh' }) };
    return original(path, options);
  };
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.deepEqual(tokens, ['Bearer test', 'Bearer fresh']);
  assert.equal(h.$('#connection').dataset.state, 'connected');
  h.dom.window.close();
});

test('a 401 that persists is reported, not retried forever', async () => {
  const h = await setupDashboard();
  let configCalls = 0;
  const original = h.w.fetch;
  h.w.fetch = async (path, options = {}) => {
    if (path === '/api/config' && !options.method) { configCalls++; return { ok: false, status: 401, json: async () => ({ error: '连接码无效' }) }; }
    return original(path, options);
  };
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.equal(configCalls, 2);
  assert.equal(h.$('#connection').dataset.state, 'error');
  h.dom.window.close();
});

test('the Ollama address is filled once and is not overwritten by later refreshes', async () => {
  const h = await setupDashboard({ config: richConfig() });
  const input = h.$('#ollama-form [name=baseUrl]');
  assert.equal(input.value, 'http://127.0.0.1:11434');
  input.value = 'http://127.0.0.1:9999';
  const form = h.$('#deepseek-form');
  form.querySelector('[name=apiKey]').value = 'sk-1';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(input.value, 'http://127.0.0.1:9999');
  h.dom.window.close();
});

test('saving reports success even when reading notes fails afterwards', async () => {
  const h = await setupDashboard({ config: richConfig() });
  const original = h.w.fetch;
  h.w.fetch = async (path, options = {}) => path === '/api/notes' && !options.method
    ? { ok: false, json: async () => ({ error: '读取笔记失败' }) }
    : original(path, options);
  const form = h.$('#deepseek-form');
  form.querySelector('[name=apiKey]').value = 'sk-1';
  form.dispatchEvent(new h.w.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(h.$('#toast').textContent, '已保存');
  h.dom.window.close();
});

test('coming back reads notes again only while the notes tab is open', async () => {
  const h = await setupDashboard();
  const before = h.count('GET', '/api/notes');
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.equal(h.count('GET', '/api/notes'), before);
  h.$('nav button[data-tab="notes"]').click();
  await settle();
  const opened = h.count('GET', '/api/notes');
  h.server.notes = [...sampleNotes(), { id: 'n3', text: '扩展新存的', createdAt: '2026-11-03T00:00:00Z', url: 'https://example.com/c' }];
  h.w.dispatchEvent(new h.w.Event('focus'));
  await settle();
  assert.equal(h.count('GET', '/api/notes'), opened + 1);
  assert.deepEqual(h.noteTexts(), ['第一条笔记', '第二条笔记', '扩展新存的']);
  h.dom.window.close();
});

const MIGRATION_CODE = 'f'.repeat(64);
const MIGRATION_START = Date.UTC(2026, 11, 16, 8, 0, 0);
const migrateCardSource = await readFile(new URL('../public/lib/migrate-card.js', import.meta.url), 'utf8').catch(() => '');
const reply = (data, ok = true) => ({ ok, json: async () => data });
// The bootstrap token and the migration code are the same value, as on the real server.
// open(h) answers POST /api/export/open; by default the window ends 10 minutes after the page clock.
async function setupMigration(open = h => reply({ ok: true, code: MIGRATION_CODE, expiresAt: new Date(h.clock() + 600000).toISOString() })) {
  const ref = {};
  const h = await setupDashboard({
    clockBase: MIGRATION_START,
    bootstrap: () => reply({ token: MIGRATION_CODE }),
    routes: { 'POST /api/export/open': options => open(ref.h, options) }
  });
  ref.h = h;
  await h.w.__localLensAdminReady;
  await settle();
  return h;
}
function setClipboard(w, clipboard) {
  Object.defineProperty(w.navigator, 'clipboard', { value: clipboard, configurable: true });
}
function closedState(h) {
  return { result: h.$('#migrate-result').hidden, code: h.$('#migrate-code').value, copy: h.$('#migrate-copy').disabled };
}
// Every place in the page where the code could show up without being drawn on screen.
function codeLeaks(h) {
  const found = [];
  const doc = h.w.document;
  if (doc.documentElement.outerHTML.includes(MIGRATION_CODE)) found.push('html');
  for (const input of doc.querySelectorAll('input, textarea, select')) {
    if (String(input.value).includes(MIGRATION_CODE)) found.push(`value of #${input.id || input.name}`);
  }
  for (const el of doc.querySelectorAll('*')) {
    for (const attr of el.attributes) if (attr.value.includes(MIGRATION_CODE)) found.push(`${el.tagName}[${attr.name}]`);
  }
  if (doc.body.textContent.includes(MIGRATION_CODE)) found.push('text');
  if (h.logs.some(args => args.some(arg => (typeof arg === 'string' ? arg : inspect(arg, { depth: null })).includes(MIGRATION_CODE)))) found.push('console');
  const seen = new Set();
  const walk = (value, path, depth) => {
    if (typeof value === 'string') { if (value.includes(MIGRATION_CODE)) found.push(path); return; }
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value) || depth > 4) return;
    seen.add(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      let child;
      try { child = value[key]; } catch { continue; }
      walk(child, `${path}.${key}`, depth + 1);
    }
  };
  for (const key of Object.getOwnPropertyNames(h.w)) if (!h.baseGlobals.has(key)) walk(h.w[key], `window.${key}`, 0);
  return found;
}

test('migration card stays closed until clicked and reveals code after POST /api/export/open', async () => {
  const h = await setupMigration();
  assert.equal(h.$('#migrate-card').classList.contains('provider'), false);
  assert.equal(h.$('#migrate-title').textContent, '迁移到新扩展');
  assert.equal(h.$('#migrate-open').textContent, '迁移到新扩展');
  assert.equal(h.count('POST', '/api/export/open'), 0);
  assert.equal(h.$('#migrate-result').hidden, true);
  assert.ok(h.baseGlobals.size > 0 && Object.getOwnPropertyNames(h.w).some(key => !h.baseGlobals.has(key)), 'the page adds globals to check');
  assert.deepEqual(codeLeaks(h), []);
  h.$('#migrate-open').click();
  await settle();
  const sent = h.requests.filter(r => r.method === 'POST' && r.path === '/api/export/open');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body, '{}');
  assert.equal(h.$('#migrate-result').hidden, false);
  assert.equal(h.$('#migrate-code').value, MIGRATION_CODE);
  assert.equal(h.$('#migrate-code').readOnly, true);
  assert.match(h.$('#migrate-status').textContent, /10 分钟/);
  assert.match(h.$('#migrate-status').textContent, /完成一次导出后/);
  // The same scan sees the code once it is meant to be there.
  assert.deepEqual(codeLeaks(h), ['value of #migrate-code']);
  h.dom.window.close();
});

test('migration card never writes HTML from a string', () => {
  assert.ok(migrateCardSource, 'public/lib/migrate-card.js exists');
  assert.doesNotMatch(migrateCardSource, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('migration card copies the code and falls back to selection if clipboard fails', async () => {
  const h = await setupMigration();
  const written = [];
  setClipboard(h.w, { writeText: async text => { written.push(text); } });
  h.$('#migrate-open').click();
  await settle();
  h.$('#migrate-copy').click();
  await settle();
  assert.deepEqual(written, [MIGRATION_CODE]);
  assert.match(h.$('#toast').textContent, /已复制/);
  const code = h.$('#migrate-code');
  for (const clipboard of [{ writeText: async () => { throw new Error('denied'); } }, undefined]) {
    setClipboard(h.w, clipboard);
    h.w.document.body.focus();
    code.setSelectionRange(0, 0);
    h.$('#migrate-copy').click();
    await settle();
    assert.equal(h.w.document.activeElement, code);
    assert.equal(code.selectionStart, 0);
    assert.equal(code.selectionEnd, MIGRATION_CODE.length);
    assert.match(h.$('#toast').textContent, /手动复制/);
  }
  h.dom.window.close();
});

test('migration card clears the code exactly when expiresAt from the server is reached', async () => {
  const h = await setupMigration(h => reply({ ok: true, code: MIGRATION_CODE, expiresAt: new Date(h.clock() + 90000).toISOString() }));
  h.$('#migrate-open').click();
  await settle();
  await h.advance(89999);
  assert.equal(h.$('#migrate-code').value, MIGRATION_CODE);
  await h.advance(1);
  assert.deepEqual(closedState(h), { result: false, code: '', copy: true });
  assert.match(h.$('#migrate-status').textContent, /迁移窗口已关闭/);
  const written = [];
  setClipboard(h.w, { writeText: async text => { written.push(text); } });
  h.$('#migrate-copy').click();
  await settle();
  assert.deepEqual(written, []);
  h.dom.window.close();
});

test('migration card falls back to 10 minutes when expiresAt is not a date', async () => {
  const h = await setupMigration(() => reply({ ok: true, code: MIGRATION_CODE, expiresAt: 'not a date' }));
  h.$('#migrate-open').click();
  await settle();
  await h.advance(599999);
  assert.equal(h.$('#migrate-code').value, MIGRATION_CODE);
  await h.advance(1);
  assert.equal(h.$('#migrate-code').value, '');
  assert.match(h.$('#migrate-status').textContent, /迁移窗口已关闭/);
  h.dom.window.close();
});

test('migration card does not show a code whose window has already ended', async () => {
  const h = await setupMigration(h => reply({ ok: true, code: MIGRATION_CODE, expiresAt: new Date(h.clock() - 1000).toISOString() }));
  h.$('#migrate-open').click();
  await settle();
  assert.deepEqual(closedState(h), { result: false, code: '', copy: true });
  assert.match(h.$('#migrate-status').textContent, /迁移窗口已关闭/);
  assert.deepEqual(codeLeaks(h), []);
  h.dom.window.close();
});

test('migration card restarts the 10 minutes on another click', async () => {
  const h = await setupMigration();
  h.$('#migrate-open').click();
  await settle();
  await h.advance(5 * 60000);
  h.$('#migrate-open').click();
  await settle();
  assert.equal(h.count('POST', '/api/export/open'), 2);
  await h.advance(6 * 60000);
  assert.equal(h.$('#migrate-code').value, MIGRATION_CODE, 'the first timer was cancelled');
  assert.doesNotMatch(h.$('#migrate-status').textContent, /已关闭/);
  await h.advance(4 * 60000 - 1);
  assert.equal(h.$('#migrate-code').value, MIGRATION_CODE);
  await h.advance(1);
  assert.equal(h.$('#migrate-code').value, '');
  h.dom.window.close();
});

test('migration card surfaces server errors via toast without revealing the code area', async () => {
  const h = await setupMigration(() => reply({ error: '只有旧管理页可以开启迁移' }, false));
  h.$('#migrate-open').click();
  await settle();
  assert.equal(h.count('POST', '/api/export/open'), 1);
  assert.deepEqual(closedState(h), { result: true, code: '', copy: true });
  assert.equal(h.$('#toast').hidden, false);
  assert.equal(h.$('#toast').textContent, '只有旧管理页可以开启迁移');
  assert.equal(h.$('#migrate-open').disabled, false);
  h.dom.window.close();
});

test('a failed second open removes the code from the first one', async () => {
  let fail = false;
  const h = await setupMigration(h => fail
    ? reply({ error: '只有旧管理页可以开启迁移' }, false)
    : reply({ ok: true, code: MIGRATION_CODE, expiresAt: new Date(h.clock() + 600000).toISOString() }));
  h.$('#migrate-open').click();
  await settle();
  assert.equal(h.$('#migrate-code').value, MIGRATION_CODE);
  fail = true;
  h.$('#migrate-open').click();
  await settle();
  assert.deepEqual(closedState(h), { result: true, code: '', copy: true });
  assert.equal(h.$('#toast').textContent, '只有旧管理页可以开启迁移');
  assert.deepEqual(codeLeaks(h).filter(where => where !== 'console'), []);
  // The first window's timer must not fire later on a hidden card.
  await h.advance(600000);
  assert.equal(h.$('#migrate-result').hidden, true);
  h.dom.window.close();
});

test('migration card explains in Chinese when the server cannot be reached or answers with no JSON', async () => {
  const cases = [
    { open: () => { throw new TypeError('Failed to fetch'); }, message: /无法连接本地服务/ },
    { open: () => ({ ok: true, json: async () => { throw new SyntaxError('Unexpected token < in JSON at position 0: <html>secret</html>'); } }), message: /本地服务返回了无效的回答/ }
  ];
  for (const { open, message } of cases) {
    const h = await setupMigration(open);
    h.$('#migrate-open').click();
    await settle();
    const text = h.$('#toast').textContent;
    assert.match(text, message);
    assert.doesNotMatch(text, /Failed to fetch|Unexpected token|JSON|secret|[A-Za-z]{4,}/);
    assert.deepEqual(closedState(h), { result: true, code: '', copy: true });
    h.dom.window.close();
  }
});
