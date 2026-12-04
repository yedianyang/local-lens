// Real-browser layout gate for the toolbar popup.
// It opens extension/popup.html directly with a stand-in for the chrome.* APIs the popup uses.
// Run with: npm run test:browser   (screenshots go to the system temp folder or $LENS_SHOTS_DIR)
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {chromium} from 'playwright';

const popupUrl = new URL('../../extension/popup.html', import.meta.url).href;
const shotDir = process.env.LENS_SHOTS_DIR || join(tmpdir(), 'local-lens-popup-shots');
mkdirSync(shotDir, {recursive: true});

const PROVIDERS = {
  ollama: {kind: 'ollama', name: 'Ollama', configured: true},
  chatgpt: {kind: 'chatgpt', name: 'ChatGPT', configured: false},
  deepseek: {kind: 'openai-compatible', name: 'DeepSeek', configured: true},
  openai: {kind: 'openai-compatible', name: 'OpenAI', configured: false},
  'custom-x': {kind: 'openai-compatible', name: 'X', configured: true},
};

// Stands in for chrome.*. Storage writes go to Node through __lensWrite, so they stay
// visible after the page is closed. A catalog for a provider listed in `hold` never answers.
function stub({stored, providers, hold = []}) {
  window.__lensMessages = [];
  window.chrome = {
    runtime: {
      id: 'popup-layout-test',
      async sendMessage(message) {
        window.__lensMessages.push(message.action);
        if (message.action === 'config') return {ok: true, data: {providers, oauth: {connected: false}}};
        if (hold.includes(message.provider)) return new Promise(() => {});
        return {ok: true, data: {models: [{id: message.provider + '-model', name: message.provider + '-model'}]}};
      },
    },
    storage: {local: {
      async get() { return {...stored}; },
      async set(changes) { await window.__lensWrite(changes); },
    }, onChanged: {addListener() {}}},
    tabs: {async create() {}, async query() { return []; }},
  };
}

let browser;
test.before(async () => {
  try { browser = await chromium.launch(); }
  catch { browser = await chromium.launch({channel: 'chrome'}); }
});
test.after(async () => { await browser?.close(); });

async function openPopup({stored = {}, providers = PROVIDERS, hold = [], colorScheme = 'light'} = {}) {
  const context = await browser.newContext({viewport: {width: 375, height: 640}, colorScheme});
  const page = await context.newPage();
  const writes = [];
  await page.exposeFunction('__lensWrite', changes => { writes.push(changes); });
  await page.addInitScript(stub, {stored: {serverToken: 'paired', ...stored}, providers, hold});
  await page.goto(popupUrl);
  await page.waitForFunction(() => document.querySelector('#connection-status')?.dataset.state === 'connected');
  return {context, page, writes};
}

const shellBox = page => page.evaluate(() => {
  const shell = document.querySelector('.popup-shell').getBoundingClientRect();
  return {height: shell.height, width: shell.width, right: shell.right, scrollWidth: document.documentElement.scrollWidth};
});

// Every control sits inside the popup, and no two of them cover each other.
const overlaps = page => page.evaluate(() => {
  const items = [...document.querySelectorAll('#open-reader, [name=provider], [name=targetLanguage], #settings-drawer > summary, #manage')]
    .filter(element => element.getClientRects().length)
    .map(element => [element.id || element.name || element.tagName, element.getBoundingClientRect()]);
  const hits = [];
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const [a, ra] = items[i], [b, rb] = items[j];
    if (ra.left < rb.right - 1 && rb.left < ra.right - 1 && ra.top < rb.bottom - 1 && rb.top < ra.bottom - 1) hits.push(a + '/' + b);
  }
  return hits;
});

test('a connected popup without errors is at most 320 px wide and 164 px tall, in light and dark', async () => {
  for (const colorScheme of ['light', 'dark']) {
    const {context, page} = await openPopup({stored: {provider: 'deepseek', model: 'deepseek-chat', modelPicked: true}, colorScheme});
    try {
      const box = await shellBox(page);
      assert.ok(box.height <= 164, `${colorScheme}: popup is ${box.height}px tall`);
      assert.ok(box.width <= 320, `${colorScheme}: popup is ${box.width}px wide`);
      assert.ok(box.scrollWidth <= 375, `${colorScheme}: page scrolls sideways (${box.scrollWidth}px)`);
      assert.deepEqual(await overlaps(page), [], colorScheme);
      assert.equal(await page.locator('[name=model]').isVisible(), false);
      assert.equal(await page.locator('#provider-cloud').isVisible(), true);
      // The service name shows in full next to the cloud tag.
      assert.equal(await page.evaluate(() => { const select = document.querySelector('[name=provider]'), probe = document.createElement('span'); probe.style.font = getComputedStyle(select).font; probe.textContent = select.selectedOptions[0].textContent; document.body.append(probe); const fits = probe.getBoundingClientRect().width <= select.clientWidth - parseFloat(getComputedStyle(select).paddingLeft) - parseFloat(getComputedStyle(select).paddingRight); probe.remove(); return fits; }), true, colorScheme + ': the service name is cut off');
      // Every control is at least 40 x 40 px to hit.
      const small = await page.evaluate(() => [...document.querySelectorAll('#open-reader, [name=provider], [name=targetLanguage], #settings-drawer > summary, #manage')]
        .map(element => [element.id || element.name || element.tagName, element.getBoundingClientRect()])
        .filter(([, box]) => box.width < 40 || box.height < 40).map(([name, box]) => `${name} ${box.width}x${box.height}`));
      assert.deepEqual(small, [], colorScheme);
      await page.screenshot({path: join(shotDir, `popup-connected-${colorScheme}.png`)});
      await page.locator('#settings-drawer > summary').click();
      assert.equal(await page.locator('[name=model]').isVisible(), true);
      assert.deepEqual(await overlaps(page), [], colorScheme + ' with the settings open');
      const gaps = await page.evaluate(() => ['.drawer-body', '.field-group'].map(selector => parseFloat(getComputedStyle(document.querySelector(selector)).rowGap)));
      assert.ok(gaps[0] >= 2 * gaps[1], `${colorScheme}: settings gap ${gaps[0]} vs field gap ${gaps[1]}`);
      await page.screenshot({path: join(shotDir, `popup-settings-${colorScheme}.png`), animations: 'disabled'});
    } finally {
      await context.close();
    }
  }
});

test('the catalog is not read while the settings stay closed', async () => {
  const {context, page} = await openPopup({stored: {provider: 'ollama', model: 'qwen3:4b'}});
  try {
    await page.waitForTimeout(100);
    assert.deepEqual(await page.evaluate(() => window.__lensMessages), ['config']);
    await page.locator('#settings-drawer > summary').click();
    await page.waitForFunction(() => window.__lensMessages.includes('models'));
  } finally {
    await context.close();
  }
});

test('provider and language menus work from the keyboard and keep an old custom language', async () => {
  const {context, page, writes} = await openPopup({stored: {provider: 'ollama', model: 'qwen3:4b', modelPicked: true, targetLanguage: 'Tiếng Việt'}});
  try {
    const language = page.locator('[name=targetLanguage]');
    assert.equal(await language.inputValue(), 'Tiếng Việt');
    await page.locator('#open-reader').focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.name), 'provider');
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement.name), 'targetLanguage');
    // Arrow keys open the native menu on macOS, so the value changes through type-ahead, which works everywhere.
    await language.selectOption('English');
    await page.waitForFunction(() => document.querySelector('[name=targetLanguage]').value === 'English');
    await language.focus();
    await page.keyboard.press('t');
    await page.waitForFunction(() => document.querySelector('[name=targetLanguage]').value === 'Tiếng Việt');
    await page.locator('[name=provider]').focus();
    await page.keyboard.press('d');
    await page.waitForFunction(() => document.querySelector('[name=provider]').value === 'deepseek');
    await page.waitForTimeout(100);
    const languageWrites = writes.filter(write => 'targetLanguage' in write).map(write => write.targetLanguage);
    assert.deepEqual(languageWrites, ['English', 'Tiếng Việt']);
    assert.ok(writes.some(write => write.provider === 'deepseek' && write.model === 'deepseek-model'), JSON.stringify(writes));
    await page.locator('#settings-drawer > summary').click();
    await page.locator('[name=customLanguage]').fill('Bahasa Indonesia');
    await page.locator('[name=customLanguage]').press('Enter');
    await page.waitForFunction(() => document.querySelector('[name=targetLanguage]').value === 'Bahasa Indonesia');
    await page.waitForTimeout(50);
    assert.ok(writes.some(write => write.targetLanguage === 'Bahasa Indonesia'), JSON.stringify(writes));
  } finally {
    await context.close();
  }
});

test('long service names do not widen the popup', async () => {
  const providers = {...PROVIDERS, 'custom-long': {kind: 'openai-compatible', name: '一个名字非常非常长的自定义模型服务（公司内网路由）', configured: true}};
  const {context, page} = await openPopup({providers, stored: {provider: 'custom-long', model: 'm', modelPicked: true, targetLanguage: 'A very long custom target language name'}});
  try {
    const box = await shellBox(page);
    assert.ok(box.scrollWidth <= 375, `page scrolls sideways (${box.scrollWidth}px)`);
    assert.ok(box.right <= 375, `popup ends at ${box.right}px`);
    assert.deepEqual(await overlaps(page), []);
    await page.screenshot({path: join(shotDir, 'popup-long-names.png')});
  } finally {
    await context.close();
  }
});

test('closing the popup before a first-used service answers saves nothing for that service', async () => {
  const {context, page, writes} = await openPopup({stored: {provider: 'deepseek', model: 'deepseek-chat', modelPicked: true}, hold: ['custom-x']});
  try {
    await page.locator('[name=provider]').selectOption('custom-x');
    await page.waitForFunction(() => window.__lensMessages.includes('models'));
    // While the catalog is read the controls are locked and look it.
    await page.waitForFunction(() => ['[name=provider]', '[name=targetLanguage]', '#open-reader']
      .every(selector => { const element = document.querySelector(selector); return element.disabled && Number(getComputedStyle(element).opacity) < 1; }));
    await page.screenshot({path: join(shotDir, 'popup-locked.png'), animations: 'disabled'});
    await page.close();
    assert.equal(writes.some(write => 'provider' in write || 'model' in write), false, JSON.stringify(writes));
  } finally {
    await context.close();
  }
});
