// Real-extension gate for the reader. It loads extension/ unpacked into Chromium and points it at
// a stand-in for the local service, so injection, the background relay and page translation run
// as they do for a user. It checks that the panel opens while a slow page script still blocks
// parsing, that page translation requests only the screen and the two screens below it, that a
// change out of range starts no scan (counted in the content scripts' world), and how long opening
// takes from the background and from the toolbar popup.
// Run with: npm run test:browser
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const extensionDir = fileURLToPath(new URL('../../extension/', import.meta.url));
const TOKEN = 'a'.repeat(64);
const MODEL = 'stand-in-model';
const VIEWPORT = {width: 1280, height: 720};
// The page script that holds back DOMContentLoaded. Every check must finish well before it ends.
const SLOW_SCRIPT_MS = 10000;
const OPEN_LIMIT_MS = 1000;
const HEAD_SCRIPT_MS = 1500;

const sentence = (prefix, i) => `${prefix} paragraph ${i} explains one more idea about reading in another language.`;
const paragraphs = (prefix, count) => Array.from({length: count}, (_, i) => `<p>${sentence(prefix, i)}</p>`).join('');
const indexOf = (prefix, text) => {
  const match = new RegExp(`^${prefix} paragraph (\\d+) `).exec(text);
  return match ? Number(match[1]) : null;
};
const html = (title, style, body, head = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>${style}</style>${head}</head>${body}</html>`;

const PAGES = {
  // Text on screen, then a script that blocks the parser for 10 seconds.
  '/slow': tag => html('Slow script', 'body{margin:0;padding:0 24px;font:16px/24px system-ui,sans-serif}p{margin:0 0 16px}',
    `<body>${paragraphs('Early', 12)}<script src="/slow.js?tag=${tag}"></script><p>${sentence('Late', 0)}</p></body>`),
  // A shorter slow script sits in <head>, so the page has no <body> for a while.
  '/slow-head': tag => html('Slow head script', 'body{margin:0}', `<body>${paragraphs('Body', 3)}</body>`, `<script src="/slow.js?tag=${tag}&ms=${HEAD_SCRIPT_MS}"></script>`),
  // About ten screens of 80 px paragraphs.
  '/long': () => html('Long article', 'body{margin:0;padding:0 24px;font:16px/24px system-ui,sans-serif}p{margin:0;padding:0 0 56px}',
    `<body>${paragraphs('Long', 90)}</body>`),
  // A 200 px scroll box at the top of a page that does not scroll itself. It holds ten box heights.
  '/pane': () => html('Scroll box', 'body{margin:0;font:16px/24px system-ui,sans-serif}#pane{height:200px;overflow:auto;padding:0 16px}#pane p{margin:0;padding:0 0 26px}',
    `<body><div id="pane">${paragraphs('Pane', 40)}</div></body>`),
};

// Serves the test pages. /slow.js answers after ?ms= or SLOW_SCRIPT_MS; `released` lists the tags it answered.
function pageServer() {
  const released = new Set(), timers = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const tag = url.searchParams.get('tag') || '';
    if (url.pathname === '/slow.js') {
      const timer = setTimeout(() => {
        timers.delete(timer);
        released.add(tag);
        res.writeHead(200, {'Content-Type': 'text/javascript'});
        res.end('void 0;');
      }, Number(url.searchParams.get('ms')) || SLOW_SCRIPT_MS);
      timers.add(timer);
      res.on('close', () => { clearTimeout(timer); timers.delete(timer); });
      return;
    }
    const page = PAGES[url.pathname];
    if (!page) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(page(tag));
  });
  return {server, released, stop() { for (const timer of timers) clearTimeout(timer); timers.clear(); }};
}

// Stands in for the local service, with the protocol of server/routes/llm.js and the config route.
// Every translate batch is logged with its texts and the slow-script tags released when it arrived.
function apiServer(released) {
  const api = {log: [], inflight: 0, lastActivity: 0, reset() { this.log = []; }};
  const send = (res, status, body) => {
    res.writeHead(status, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(body));
  };
  api.server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, {error: 'unauthorized'});
    if (req.method === 'GET' && url.pathname === '/api/config') {
      return send(res, 200, {providers: {ollama: {kind: 'ollama', name: 'Ollama', configured: true}}, oauth: {connected: false}});
    }
    if (req.method === 'GET' && url.pathname === '/api/models') return send(res, 200, {models: [{id: MODEL, name: MODEL}]});
    if (req.method === 'POST' && url.pathname === '/api/translate') {
      api.inflight++;
      api.lastActivity = Date.now();
      try {
        let body = '';
        for await (const chunk of req) body += chunk;
        const {texts} = JSON.parse(body);
        api.log.push({texts, at: Date.now(), released: new Set(released)});
        await new Promise(resolve => setTimeout(resolve, 20));
        return send(res, 200, {translations: texts.map(text => '译 ' + text)});
      } finally {
        api.inflight--;
        api.lastActivity = Date.now();
      }
    }
    return send(res, 404, {error: 'not found'});
  });
  return api;
}

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

async function waitFor(check, {timeout = 5000, message = 'condition'} = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw Error(`Timed out after ${timeout} ms waiting for ${message}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

let context, pages, api, pageBase, extensionId;

// The worker can be stopped while idle; ask for the current one every time.
async function background() {
  return context.serviceWorkers()[0] || context.waitForEvent('serviceworker');
}

async function tabIdOf(url) {
  const worker = await background();
  return waitFor(() => worker.evaluate(href => chrome.tabs.query({}).then(tabs => tabs.find(tab => tab.url === href)?.id), url), {message: 'the test tab'});
}

// Opens the reader for page translation from the background, the way the context menu does.
// Returns how long LocalLensEntry.open took inside the worker.
async function openReader(url) {
  const tabId = await tabIdOf(url);
  const worker = await background();
  return worker.evaluate(async id => {
    const started = performance.now();
    await LocalLensEntry.open(chrome, {tabId: id, command: 'translatePage'});
    return performance.now() - started;
  }, tabId);
}

// Runs func(...args) in the extension's isolated world of the tab, where the content scripts run,
// and returns its result.
async function inExtensionWorld(url, func, ...args) {
  const tabId = await tabIdOf(url);
  const worker = await background();
  return worker.evaluate(async ([id, source, args]) => {
    const [{result}] = await chrome.scripting.executeScript({target: {tabId: id, frameIds: [0]}, func: new Function('return ' + source)(), args});
    return result;
  }, [tabId, func.toString(), args]);
}

// Counts the source reads of the page translator in the tab. Every scan reads each block it checks
// with dom-extract sourceOf(), which starts with el.closest(SKIP); SKIP starts with 'pre,code,kbd,samp,'.
// sourceOf() itself cannot be wrapped: page-translator.js keeps the function it got when it loaded.
function countSourceReads() {
  if (globalThis.__lensSourceReads !== undefined) return;
  globalThis.__lensSourceReads = 0;
  const closest = Element.prototype.closest;
  Element.prototype.closest = function(selector) {
    if (typeof selector === 'string' && selector.startsWith('pre,code,kbd,samp,')) globalThis.__lensSourceReads++;
    return closest.call(this, selector);
  };
}
const sourceReads = () => globalThis.__lensSourceReads;

// Waits until the stand-in has no request in flight and none arrived or ended for `ms`.
const settled = (ms = 1500) => waitFor(() => api.inflight === 0 && api.log.length > 0 && Date.now() - api.lastActivity >= ms, {timeout: 15000, message: 'requests to settle'});

const requested = prefix => api.log.flatMap(entry => entry.texts).map(text => indexOf(prefix, text)).filter(index => index !== null);

// Tops of the matching paragraphs, measured from the top of `box` content (the page when omitted).
const tops = (page, selector, box) => page.evaluate(([selector, box]) => {
  const scroller = box ? document.querySelector(box) : null;
  const origin = scroller ? scroller.getBoundingClientRect().top - scroller.scrollTop : -scrollY;
  return [...document.querySelectorAll(selector)].map(p => p.getBoundingClientRect().top - origin);
}, [selector, box]);

async function freshPage(path, tag, waitUntil = 'load') {
  const page = await context.newPage();
  const url = `${pageBase}${path}${tag ? '?tag=' + tag : ''}`;
  await page.goto(url, {waitUntil});
  return {page, url};
}

test.before(async () => {
  pages = pageServer();
  pageBase = await listen(pages.server);
  api = apiServer(pages.released);
  const apiBase = await listen(api.server);
  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: VIEWPORT,
    args: [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`],
  });
  const worker = await background();
  extensionId = new URL(worker.url()).host;
  // A paired service on another port than the test pages, with a model picked by hand.
  await worker.evaluate(settings => chrome.storage.local.set(settings), {
    serverUrl: apiBase, serverToken: TOKEN, provider: 'ollama', model: MODEL, modelPicked: true, targetLanguage: '简体中文',
  });
});

test.after(async () => {
  await context?.close();
  pages?.stop();
  for (const server of [pages?.server, api?.server]) {
    server?.closeAllConnections();
    server?.close();
  }
});

test('the panel opens and translation starts while a slow script still blocks parsing', async () => {
  api.reset();
  const {page, url} = await freshPage('/slow', 'body', 'commit');
  try {
    await page.waitForFunction(() => document.querySelectorAll('p').length >= 12);
    assert.equal(await page.evaluate(() => document.readyState), 'loading');
    assert.equal(await page.$('#local-lens'), null);

    const elapsed = await openReader(url);
    console.log(`LocalLensEntry.open on a page held by a slow script: ${Math.round(elapsed)} ms`);
    assert.ok(elapsed < OPEN_LIMIT_MS, `LocalLensEntry.open took ${Math.round(elapsed)} ms`);
    assert.equal(await page.evaluate(() => document.getElementById('local-lens')?.parentNode === document.documentElement), true);

    const [first] = await waitFor(() => api.log.length && api.log, {message: 'the first translate request'});
    assert.equal(first.released.has('body'), false, 'the first batch arrived after the slow script was released');
    assert.equal(await page.evaluate(() => document.readyState), 'loading');
    assert.ok(first.texts.every(text => indexOf('Early', text) !== null), 'the first batch holds text shown before the slow script');
    await page.waitForFunction(() => document.querySelector('p [data-local-lens-translation]'), null, {timeout: 5000});
    assert.equal(await page.evaluate(() => document.readyState), 'loading', 'a translation shows before DOMContentLoaded');
  } finally {
    await page.close();
  }
});

test('the panel mounts on the root element of a page that has no body yet and translates the body once it arrives', async () => {
  api.reset();
  const {page, url} = await freshPage('/slow-head', 'head', 'commit');
  try {
    await page.waitForFunction(() => document.documentElement !== null);
    assert.equal(await page.evaluate(() => document.body), null);

    const elapsed = await openReader(url);
    assert.ok(elapsed < OPEN_LIMIT_MS, `LocalLensEntry.open took ${Math.round(elapsed)} ms`);
    assert.deepEqual(await page.evaluate(() => ({
      mounted: document.getElementById('local-lens')?.parentNode === document.documentElement,
      body: document.body,
      readyState: document.readyState,
    })), {mounted: true, body: null, readyState: 'loading'});

    await waitFor(() => requested('Body').length === 3, {message: 'the body paragraphs to be requested'});
    assert.ok(api.log[0].released.has('head'), 'the body paragraphs were requested only after the head script let the parser go on');
  } finally {
    await page.close();
  }
});

test('a long page requests only the screen and two screens below until it scrolls', async () => {
  api.reset();
  const {page, url} = await freshPage('/long');
  try {
    const screen = VIEWPORT.height;
    const initial = await tops(page, 'p');
    assert.ok(initial.at(-1) > 5 * screen, 'the page is longer than five screens');

    await inExtensionWorld(url, countSourceReads);
    await openReader(url);
    await settled();
    const first = requested('Long');
    const firstSet = new Set(first);
    // Translations push later paragraphs down while the round runs, and blocks that leave the
    // range are dropped before their batch. Everything that started within two screens stays in.
    for (const [i, top] of initial.entries()) {
      if (top < 2 * screen) assert.ok(firstSet.has(i), `paragraph ${i} at ${Math.round(top)} px was not requested`);
      if (top >= 3 * screen) assert.ok(!firstSet.has(i), `paragraph ${i} at ${Math.round(top)} px is beyond the range but was requested`);
    }
    assert.deepEqual(first, [...first].sort((a, b) => a - b), 'paragraphs are requested in document order');

    // Changes out of range lead to no scan, so to no source read and no request. The cache could
    // hide a scan from the request count, not from the read count.
    const far = initial.length - 1;
    const reads = await inExtensionWorld(url, sourceReads);
    assert.ok(reads > 0, 'the source reads of the first round are counted');
    await page.evaluate(last => {
      const blocks = document.querySelectorAll('p');
      blocks[last].textContent = `Changed paragraph ${last} now tells a different story about reading.`;
      blocks[last - 5].style.color = 'rgb(40, 40, 40)';
    }, far);
    const count = api.log.length;
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.equal(await inExtensionWorld(url, sourceReads), reads, 'a change out of range started a scan');
    assert.equal(api.log.length, count, 'a change out of range sent a request');
    // The same kind of change in range does start a scan, and the count sees it.
    await page.evaluate(() => { document.querySelector('p').style.color = 'rgb(40, 40, 40)'; });
    await new Promise(resolve => setTimeout(resolve, 1300));
    assert.ok(await inExtensionWorld(url, sourceReads) > reads, 'a change in range started no scan');
    assert.equal(api.log.length, count, 'the scan in range sends nothing new');

    // After a scroll to the end, the changed paragraph and its neighbours are requested and shown.
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await waitFor(() => api.log.some(entry => entry.texts.some(text => text.startsWith(`Changed paragraph ${far} `))), {message: 'the changed paragraph to be requested'});
    await page.waitForFunction(last => document.querySelectorAll('p')[last].querySelector('[data-local-lens-translation]'), far, {timeout: 5000});
    const later = requested('Long');
    assert.ok(later.some(i => initial[i] >= 3 * screen), 'blocks near the end were requested after the scroll');
  } finally {
    await page.close();
  }
});

test('a scroll box translates its two box heights below in advance where scrollMargin exists', async t => {
  api.reset();
  const {page, url} = await freshPage('/pane');
  try {
    if (!await page.evaluate(() => 'scrollMargin' in IntersectionObserver.prototype)) {
      t.skip('this Chromium has no IntersectionObserver scrollMargin; scroll boxes only translate what shows');
      return;
    }
    const box = await page.evaluate(() => document.querySelector('#pane').clientHeight);
    const initial = await tops(page, '#pane p', '#pane');
    assert.ok(initial.at(-1) > 4 * box, 'the box holds more than four box heights');

    await openReader(url);
    await settled();
    const first = new Set(requested('Pane'));
    for (const [i, top] of initial.entries()) {
      if (top < 2 * box) assert.ok(first.has(i), `box paragraph ${i} at ${Math.round(top)} px was not requested`);
      if (top >= 3 * box) assert.ok(!first.has(i), `box paragraph ${i} at ${Math.round(top)} px is beyond the range but was requested`);
    }
    assert.ok([...first].some(i => initial[i] >= box), 'no paragraph below the visible part of the box was requested');

    // A scroll inside the box reaches the translator too.
    await page.evaluate(() => { const pane = document.querySelector('#pane'); pane.scrollTop = pane.scrollHeight; });
    const last = initial.length - 1;
    await waitFor(() => requested('Pane').includes(last), {message: 'the last box paragraph to be requested'});
  } finally {
    await page.close();
  }
});

test('the toolbar popup opens the panel on a page held by a slow script', async () => {
  api.reset();
  const {page, url} = await freshPage('/slow', 'popup', 'commit');
  const popup = await context.newPage();
  try {
    await page.waitForFunction(() => document.querySelectorAll('p').length >= 12);
    const tabId = await tabIdOf(url);
    // The popup opens in a tab here, so the active tab would be the popup itself.
    await popup.addInitScript(id => {
      const query = chrome.tabs.query.bind(chrome.tabs);
      chrome.tabs.query = info => info?.active && info?.currentWindow ? chrome.tabs.get(id).then(tab => [tab]) : query(info);
    }, tabId);
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    assert.equal(await popup.evaluate(() => chrome.tabs.query({active: true, currentWindow: true}).then(([tab]) => tab?.id)), tabId);
    await popup.waitForSelector('#connection-status[data-state=connected]');
    assert.equal(await page.$('#local-lens'), null);

    const started = Date.now();
    // On success the popup closes itself, which may end the click early.
    const clicked = popup.click('#open-reader').catch(error => { if (!popup.isClosed()) throw error; });
    await page.waitForSelector('#local-lens', {state: 'attached', timeout: 5000});
    const total = Date.now() - started;
    await clicked;
    console.log(`Toolbar popup click to panel on a page held by a slow script: ${total} ms`);
    assert.ok(total < OPEN_LIMIT_MS, `the panel took ${total} ms after the click`);

    const [first] = await waitFor(() => api.log.length && api.log, {message: 'the first translate request'});
    assert.equal(first.released.has('popup'), false, 'the first batch arrived after the slow script was released');
  } finally {
    if (!popup.isClosed()) await popup.close();
    await page.close();
  }
});
