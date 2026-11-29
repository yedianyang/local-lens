// Screenshots of every interface state at 375px and 1440px, light and dark.
// Run with: node scripts/ui-screens.mjs   (writes artifacts/ui/screens/*.png)
// Each shot also checks the layout: no horizontal overflow, no clipped text boxes,
// and every visible button, tab and summary at least 40x40. Any failure exits non-zero.
import {readFileSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {createApp} from '../server/app.js';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const outDir = fileURLToPath(new URL('artifacts/ui/screens/', root));
mkdirSync(outDir, {recursive: true});

const INJECTED_FILES = ['core.js', 'dom-extract.js', 'captions.js', 'page-translator.js', 'content-rpc.js', 'selection-card.js', 'content-notes.js', 'content.js'];
const VIEWPORTS = [{name: '375', width: 375, height: 812}, {name: '1440', width: 1440, height: 900}];
const SCHEMES = ['light', 'dark'];
const EXTENSION_ID = 'a'.repeat(32);
const failures = [];

// Stands in for chrome.runtime in the article page. window.__lens.mode picks the model behaviour:
// 'normal' answers after 30 ms, 'hold' answers the first `allow` translate calls and then never,
// 'error' fails every translate call, 'hold-ask' never answers a question.
const STUB = `(() => {
  const lens = window.__lens = {sent: [], inflight: 0, shadow: null, shadows: [], mode: 'normal', allow: 0};
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(options) { const shadow = attach.call(this, options); if (!lens.shadow) lens.shadow = shadow; lens.shadows.push(shadow); return shadow; };
  const fake = text => { const unit = '这是用于检查排版的中文译文，'; let out = ''; while (out.length < Math.max(6, Math.round(text.length * 0.55))) out += unit; return out.slice(0, -1) + '。'; };
  const notes = [
    {text: '好的翻译帮我们跨过第一座桥，好奇心带我们走得更远。', url: 'https://lens.test/article', title: 'Read slowly'},
    {text: 'Connect the new idea with something you already know.', url: 'https://lens.test/article', title: 'Read slowly'},
  ];
  window.chrome = {storage: {local: {async get() { return {targetLanguage: '简体中文'}; }}}, runtime: {id: 'ui-screens', onMessage: {addListener() {}}, async sendMessage(message) {
    lens.sent.push(JSON.parse(JSON.stringify(message)));
    if (message.action === 'cancel') return {ok: true};
    if (message.action === 'translate' && lens.mode === 'hold' && lens.allow-- <= 0) return new Promise(() => {});
    if (message.action === 'ask' && lens.mode === 'hold-ask') return new Promise(() => {});
    lens.inflight++;
    try {
      await new Promise(resolve => setTimeout(resolve, 30));
      if (message.action === 'translate') {
        if (lens.mode === 'error') return {ok: false, error: '模型 qwen3:4b 未安装。运行 ollama pull qwen3:4b，或在扩展里选择已安装的模型'};
        return {ok: true, data: {translations: message.texts.map(fake)}};
      }
      if (message.action === 'ask') return {ok: true, data: {answer: '「Serendipity」指意外发现美好事物的运气。常用于描述偶然却令人愉快的发现。'}};
      if (message.action === 'notes') return {ok: true, data: {notes}};
      return {ok: true, data: {}};
    } finally { lens.inflight--; }
  }}};
})();`;

const PARAGRAPHS = [
  'Reading in another language is an invitation to see the world from a different perspective. A good translation helps us cross the first bridge, but curiosity takes us further than any dictionary can.',
  'When a sentence feels difficult, pause and ask a specific question. Connect the new idea with something you already know, then write the connection down before moving on.',
  'Notes are most useful when they capture your own thinking instead of copying an entire page. A short sentence in your own words often lasts longer than a highlighted paragraph.',
  'Serendipity is the faculty of making fortunate discoveries by accident. Many readers find their best ideas this way, in a margin or a footnote they almost skipped.',
  'Return to a saved passage a week later and compare what you understood each time. The difference is a quiet measure of how much you have learned.',
];
const ARTICLE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Read slowly</title>
<style>
:root{color-scheme:light dark}
body{margin:0;padding:32px 20px;font:18px/1.7 Georgia,serif;color:#222;background:#fff}
@media (prefers-color-scheme:dark){body{color:#ddd;background:#121212}}
article{max-width:680px;margin:0 auto}
h1{font:700 34px/1.2 system-ui,sans-serif;margin:0 0 24px}
p{margin:0 0 18px}
</style></head><body><article>
<h1 id="title">Read slowly. Understand more.</h1>
${PARAGRAPHS.map((text, i) => `<p id="p${i}">${text}</p>`).join('\n')}
${Array.from({length: 24}, (_, i) => `<p>Additional paragraph ${i + 1}. ${PARAGRAPHS[i % PARAGRAPHS.length]}</p>`).join('\n')}
</article></body></html>`;

async function launch() {
  try {
    return await chromium.launch();
  } catch {
    return chromium.launch({channel: 'chrome'});
  }
}

// Runs in the page. Checks one document or shadow root and returns readable problems.
function inspect({rootKind, minTarget}) {
  const problems = [];
  const docEl = document.documentElement;
  if (docEl.scrollWidth > innerWidth + 1) problems.push(`page scrolls sideways (${docEl.scrollWidth} > ${innerWidth})`);
  const roots = rootKind === 'lens' ? window.__lens.shadows : [document];
  const visible = el => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
  };
  const label = el => (el.id ? '#' + el.id : el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ')[0] : '')) + ` "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 20)}"`;
  for (const scope of roots) {
    for (const el of scope.querySelectorAll('*')) {
      // Screen-reader-only headings and native text fields scroll their own content by design.
      if (!visible(el) || el.matches('.sr-only, input, textarea, select')) continue;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (el.matches('button, summary, [role=tab], .connect-panel > a')) {
        if (rect.width < minTarget - 0.5 || rect.height < minTarget - 0.5) problems.push(`small target ${label(el)} ${Math.round(rect.width)}x${Math.round(rect.height)}`);
      }
      if (style.display !== 'inline' && !['auto', 'scroll'].includes(style.overflowX) && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
        problems.push(`content wider than its box ${label(el)} (${el.scrollWidth} > ${el.clientWidth})`);
      }
      if (rect.right > innerWidth + 1 || rect.left < -1) {
        if (!el.closest?.('article') || rootKind === 'lens') problems.push(`outside the viewport ${label(el)} (${Math.round(rect.left)}..${Math.round(rect.right)})`);
      }
    }
  }
  return problems;
}

async function shoot(page, name, rootKind) {
  await page.waitForTimeout(80);
  const file = join(outDir, name + '.png');
  await page.screenshot({path: file});
  const problems = await page.evaluate(inspect, {rootKind, minTarget: 40});
  for (const problem of problems) failures.push(`${name}: ${problem}`);
  console.log(`${problems.length ? 'FAIL' : 'ok  '} ${name}${problems.length ? '\n      ' + problems.join('\n      ') : ''}`);
}

// ---- Floating panel and selection card on an English article ----
async function articlePage(context, mode = 'normal', allow = 0, url = 'https://lens.test/article') {
  const page = await context.newPage();
  await page.route(new URL(url).origin + '/**', route => route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: ARTICLE}));
  await page.goto(url);
  await page.evaluate(STUB);
  await page.evaluate(([m, a]) => { window.__lens.mode = m; window.__lens.allow = a; }, [mode, allow]);
  for (const file of INJECTED_FILES) await page.evaluate(read('extension/' + file));
  return page;
}
const lensClick = (page, id) => page.evaluate(id => window.__lens.shadow.getElementById(id).click(), id);
async function selectParagraph(page, id) {
  await page.evaluate(id => {
    const element = document.getElementById(id);
    const range = document.createRange();
    range.setStart(element.firstChild, 0);
    range.setEnd(element.firstChild, element.firstChild.textContent.indexOf('.') + 1);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }, id);
  await page.waitForFunction(() => !window.__lens.shadow.getElementById('selectionActions').hidden);
}
async function settle(page) {
  for (let round = 0; round < 20; round++) {
    await page.waitForFunction(() => window.__lens.inflight === 0, null, {timeout: 15000});
    await page.waitForTimeout(400);
    if (await page.evaluate(() => window.__lens.inflight === 0)) return;
  }
}

const PANEL_STATES = {
  async 'panel-expanded'(page) {},
  async 'panel-collapsed'(page) { await lensClick(page, 'fold'); },
  async 'panel-translating'(page) {
    await lensClick(page, 'translate');
    await page.waitForFunction(() => !window.__lens.shadow.getElementById('progress').hidden);
    await page.waitForTimeout(300);
  },
  async 'panel-on'(page) {
    await lensClick(page, 'translate');
    await settle(page);
  },
  async 'panel-error'(page) {
    await lensClick(page, 'translate');
    await page.waitForFunction(() => window.__lens.shadow.getElementById('status').textContent.length > 0);
  },
  async 'panel-selection'(page) { await selectParagraph(page, 'p0'); },
  async 'selection-card'(page) {
    await selectParagraph(page, 'p3');
    await lensClick(page, 'selection');
    await page.waitForFunction(() => window.__lens.shadows[1] && !window.__lens.shadows[1].getElementById('cardSave').hidden);
    // The card hangs below the selected line in document coordinates; bring both into view.
    await page.evaluate(() => scrollTo(0, document.getElementById('p3').getBoundingClientRect().top + scrollY - 340));
  },
  async 'panel-ask'(page) {
    await selectParagraph(page, 'p3');
    await lensClick(page, 'explain');
    await page.waitForFunction(() => window.__lens.shadow.getElementById('answer').textContent.length > 0);
  },
  async 'panel-captions'(page) {
    await page.waitForFunction(() => !window.__lens.shadow.getElementById('youtube').hidden);
  },
  async 'selection-card-loading'(page) {
    await selectParagraph(page, 'p3');
    await lensClick(page, 'selection');
    await page.waitForFunction(() => window.__lens.shadows[1]?.querySelector('.card[data-state=loading]'));
    await page.evaluate(() => scrollTo(0, document.getElementById('p3').getBoundingClientRect().top + scrollY - 340));
  },
  async 'selection-card-error'(page) {
    await selectParagraph(page, 'p3');
    await lensClick(page, 'selection');
    await page.waitForFunction(() => window.__lens.shadows[1]?.querySelector('.card[data-state=error]'));
    await page.evaluate(() => scrollTo(0, document.getElementById('p3').getBoundingClientRect().top + scrollY - 340));
  },
  async 'panel-ask-loading'(page) {
    await selectParagraph(page, 'p3');
    await lensClick(page, 'explain');
    await page.waitForFunction(() => window.__lens.shadow.getElementById('answer').dataset.state === 'loading');
  },
  async 'panel-notes'(page) {
    await page.evaluate(() => window.__lens.shadow.querySelector('[data-tab="notes"]').click());
    await page.waitForFunction(() => window.__lens.shadow.querySelectorAll('#noteList article').length > 0);
  },
};
const PANEL_MODES = {
  'panel-translating': ['hold', 1], 'panel-error': ['error', 0], 'panel-captions': ['normal', 0, 'https://www.youtube.com/watch?v=ui'],
  'selection-card-loading': ['hold', 0], 'selection-card-error': ['error', 0], 'panel-ask-loading': ['hold-ask', 0],
};

// ---- Popup with chrome.* stubbed before its scripts run ----
const POPUP_FILES = ['popup.html', 'popup.css', 'core.js', 'reader-entry.js', 'popup.js'];
const popupStub = (stored, configError) => `(() => {
  const stored = ${JSON.stringify(stored)};
  window.chrome = {
    runtime: {id: '${EXTENSION_ID}', async sendMessage(message) {
      if (${JSON.stringify(Boolean(configError))} && message.action === 'config') return {ok: false, error: ${JSON.stringify(configError || '')}};
      if (message.action === 'config') return {ok: true, data: {providers: {ollama: {configured: true}, deepseek: {configured: false}, openai: {configured: false}}, oauth: {connected: false}}};
      if (message.action === 'models') return {ok: true, data: {models: [{id: 'qwen3:4b', name: 'qwen3:4b'}, {id: 'gemma3:4b', name: 'gemma3:4b'}]}};
      return {ok: true, data: {}};
    }},
    storage: {local: {async get() { return stored; }, async set() {}}},
    tabs: {async query() { return [{url: 'https://lens.test/article'}]; }, async create() {}},
  };
})();`;
async function popupPage(context, stored, configError) {
  const page = await context.newPage();
  await page.addInitScript(popupStub(stored, configError));
  await page.route('https://popup.test/**', route => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!POPUP_FILES.includes(name)) return route.fulfill({status: 404, body: ''});
    const type = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8';
    return route.fulfill({status: 200, contentType: type, body: read('extension/' + name)});
  });
  await page.goto('https://popup.test/popup.html');
  await page.waitForTimeout(150);
  return page;
}
const POPUP_STATES = {
  'popup-connected': [{serverToken: 'paired', provider: 'ollama', model: 'qwen3:4b', targetLanguage: '简体中文'}],
  'popup-unconnected': [{}],
  'popup-service-error': [{serverToken: 'paired', provider: 'ollama', model: 'qwen3:4b', targetLanguage: '简体中文'}, null, '无法连接本机服务，请确认 Local Lens 已启动'],
  'popup-settings': [{serverToken: 'paired', provider: 'deepseek', model: 'deepseek-chat', targetLanguage: '简体中文'}, async page => {
    await page.evaluate(() => { document.querySelector('#settings-drawer').open = true; });
  }],
};

// ---- Management and pairing pages on a real server with a throwaway data folder ----
// A stand-in ChatGPT login: signed in until logout, which reports that remote revocation failed.
function fakeOAuth() {
  let connected = true;
  return {
    status: () => ({connected, email: connected ? 'reader@example.com' : null}),
    start: () => ({url: 'https://auth.openai.com/oauth/authorize?ui=1'}),
    logout: () => { connected = false; return {revoked: false, warning: '本机已退出，尚未确认远程撤销。可在 ChatGPT 设置中断开此应用。'}; },
    models: () => [],
    complete: () => { throw new Error('not used'); },
  };
}
async function startServer() {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-lens-ui-'));
  const fetchImpl = async () => new Response(JSON.stringify({models: []}), {status: 200, headers: {'Content-Type': 'application/json'}});
  const oauth = fakeOAuth();
  const app = createApp({dataDir, fetchImpl, oauth});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const {token} = await (await fetch(base + '/api/bootstrap')).json();
  const call = (path, method, body) => fetch(base + path, {method, headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`}, body: JSON.stringify(body)});
  await call('/api/config', 'PUT', {providers: {deepseek: {apiKey: 'sk-ui-screens'}}});
  for (const note of [
    {text: '好的翻译帮我们跨过第一座桥，好奇心带我们走得更远。', url: 'https://example.com/reading', title: 'Read slowly. Understand more.', selection: 'A good translation helps us cross the first bridge, but curiosity takes us further than any dictionary can.'},
    {text: '一周后回看保存的段落，比较两次的理解。', url: 'https://example.com/notes', title: 'How to keep notes', selection: ''},
    {text: 'Serendipity：意外发现美好事物的运气。', url: 'https://example.com/words', title: 'Words worth keeping', selection: 'Serendipity'},
  ]) await call('/api/notes', 'POST', note);
  return {base, close: () => new Promise(resolve => server.close(resolve)), dataDir, resetOAuth: () => Object.assign(oauth, fakeOAuth())};
}
const PAGE_STATES = {
  'manage-models': ['/', async () => {}],
  'manage-chatgpt-warning': ['/', async (page, server) => {
    await page.click('#oauth-logout');
    await page.waitForFunction(() => /远程撤销/.test(document.querySelector('#oauth-status').textContent));
  }],
  'manage-notes': ['/', async page => {
    await page.click('nav button[data-tab="notes"]');
    await page.waitForSelector('#notes-list article');
  }],
  'manage-notes-undo': ['/', async page => {
    await page.click('nav button[data-tab="notes"]');
    await page.waitForSelector('#notes-list article');
    await page.click('#notes-list article .note-meta button');
    await page.waitForSelector('#toast-action');
  }],
  'connect-idle': [`/connect.html#extension=${EXTENSION_ID}`, async () => {}],
  'connect-done': [`/connect.html#extension=${EXTENSION_ID}`, async page => {
    await page.click('#connect');
    await page.waitForFunction(() => /连接成功/.test(document.querySelector('#status').textContent));
  }],
};
const pairingStub = `window.chrome = {runtime: {sendMessage(extension, message, done) { setTimeout(() => done({ok: true}), 20); }}};`;

const browser = await launch();
const server = await startServer();
try {
  for (const scheme of SCHEMES) {
    for (const viewport of VIEWPORTS) {
      const context = await browser.newContext({viewport, colorScheme: scheme, reducedMotion: 'reduce', deviceScaleFactor: 1});
      const suffix = `${viewport.name}-${scheme}`;
      for (const [name, act] of Object.entries(PANEL_STATES)) {
        const [mode, allow, url] = PANEL_MODES[name] || ['normal', 0];
        const page = await articlePage(context, mode, allow, url);
        await act(page);
        await shoot(page, `${name}-${suffix}`, 'lens');
        await page.close();
      }
      for (const [name, [stored, act, configError]] of Object.entries(POPUP_STATES)) {
        const page = await popupPage(context, stored, configError);
        await act?.(page);
        await shoot(page, `${name}-${suffix}`, 'document');
        await page.close();
      }
      for (const [name, [path, act]] of Object.entries(PAGE_STATES)) {
        const page = await context.newPage();
        if (name.startsWith('connect')) await page.addInitScript(pairingStub);
        await page.goto(server.base + path);
        await page.waitForLoadState('networkidle');
        await act(page, server);
        await shoot(page, `${name}-${suffix}`, 'document');
        if (name === 'manage-chatgpt-warning') server.resetOAuth();
        // Undo, so closing the page does not delete the note for the next shots.
        if (name === 'manage-notes-undo') await page.click('#toast-action');
        await page.close();
      }
      await context.close();
    }
  }
} finally {
  await browser.close();
  await server.close();
  rmSync(server.dataDir, {recursive: true, force: true});
}

if (failures.length) {
  console.error(`\n${failures.length} layout problem(s).`);
  process.exitCode = 1;
} else {
  console.log(`\nAll screenshots written to ${outDir}`);
}
