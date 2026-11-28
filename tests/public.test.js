import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { JSDOM, VirtualConsole } from 'jsdom';

test('dashboard keeps failed remote revocation warning visible after logout', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:47821', runScripts: 'outside-only' });
  const warning = '本机已退出，尚未确认远程撤销。可在 ChatGPT 设置中断开此应用。';
  let connected = true;
  dom.window.fetch = async path => ({ ok: true, json: async () => {
    if (path === '/api/bootstrap') return { token: 'test' };
    if (path === '/api/config') return { providers: {}, oauth: { connected } };
    if (path === '/api/notes') return { notes: [] };
    if (path === '/api/oauth/logout') { connected = false; return { ok: true, revoked: false, warning }; }
    throw new Error('unexpected request');
  } });
  await new vm.Script(`(async()=>{${source}\n})()`).runInContext(dom.getInternalVMContext());
  dom.window.document.querySelector('#oauth-logout').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(dom.window.document.querySelector('#oauth-status').textContent, warning);
  dom.window.close();
});

const pageHtml = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const appSource = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
const sampleNotes = () => [
  { id: 'n1', text: '第一条笔记', createdAt: '2026-11-01T00:00:00Z', url: 'https://example.com/a' },
  { id: 'n2', text: '第二条笔记', createdAt: '2026-11-02T00:00:00Z', url: 'https://example.com/b' }
];

async function setupDashboard({ notes = sampleNotes(), config = { providers: {}, oauth: { connected: false } }, routes = {}, bootstrap, popup } = {}) {
  const virtualConsole = new VirtualConsole();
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
    if (method === 'DELETE' && path.startsWith('/api/notes/')) return reply({ ok: true });
    if (method === 'POST' && path === '/api/oauth/logout') {
      server.config = { ...server.config, oauth: { connected: false } };
      return reply({ ok: true, revoked: false, warning: server.logoutWarning });
    }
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
  const done = new vm.Script(`(async()=>{${appSource}\n})()`).runInContext(dom.getInternalVMContext());
  if (!bootstrap) await done;
  await settle();
  const $ = selector => w.document.querySelector(selector);
  const noteTexts = () => [...w.document.querySelectorAll('#notes-list article p')].map(p => p.textContent);
  const deleteButton = text => [...w.document.querySelectorAll('#notes-list article')]
    .find(article => article.querySelector('p').textContent === text)
    .querySelector('.note-meta button');
  const count = (method, path) => requests.filter(r => r.method === method && r.path === path).length;
  return { dom, w, $, server, requests, advance, opened, blobs, noteTexts, deleteButton, count };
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
  assert.doesNotMatch(appSource, /oauth\?\.pending/);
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

test('a refresh message does not hide the undo entry', async () => {
  const h = await setupDashboard();
  h.deleteButton('第一条笔记').click();
  await settle();
  h.$('#refresh').click();
  await settle();
  assert.ok(h.$('#toast-action'), 'undo still offered');
  assert.match(h.$('#toast').textContent, /已刷新/);
  h.$('#toast-action').click();
  await settle();
  assert.deepEqual(h.noteTexts(), ['第一条笔记', '第二条笔记']);
  assert.equal(h.count('DELETE', '/api/notes/n1'), 0);
  h.dom.window.close();
});
