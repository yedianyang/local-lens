// Real-browser checks for the YouTube caption layer.
// The fixture copies the parts of YouTube's player that captions.js relies on: #movie_player,
// the caption window with .ytp-caption-segment spans, and a <video>. It is a stand-in, not
// the live site, so it only proves the layer follows whatever geometry the page gives it.
// Run with: node --test tests/browser/captions-layout.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {chromium} from 'playwright';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

const WATCH = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Video - YouTube</title><style>
body{margin:0;background:#0f0f0f;font:14px Roboto,Arial,sans-serif}
#movie_player{position:relative;width:854px;height:480px;margin:24px;overflow:hidden;background:#000}
#movie_player video{width:100%;height:100%;display:block}
.ytp-caption-window-container{position:absolute;inset:0;pointer-events:none;z-index:40}
.caption-window{position:absolute;left:50%;transform:translateX(-50%);bottom:30%;text-align:center;width:max-content;max-width:80%}
.ytp-caption-segment{font-family:"YouTube Noto",Roboto,"Arial Unicode Ms",Arial,sans-serif;font-size:22px;line-height:1.3;color:#fff;background:rgba(8,8,8,.75);padding:0 4px}
#movie_player:fullscreen{width:100%;height:100%;margin:0}
#movie_player:fullscreen .ytp-caption-segment{font-size:40px}
</style></head><body>
<button id="full" onclick="document.getElementById('movie_player').requestFullscreen()">full</button>
<div id="movie_player" class="html5-video-player"><video></video>
<div class="ytp-caption-window-container" id="ytp-caption-window-container"></div></div>
<script>
window.setCue = text => {
  const box = document.getElementById('ytp-caption-window-container');
  box.replaceChildren();
  if (!text) return;
  box.innerHTML = '<div class="caption-window ytp-caption-window-bottom"><span class="captions-text"><span class="caption-visual-line"><span class="ytp-caption-segment"></span></span></span></div>';
  box.querySelector('.ytp-caption-segment').textContent = text;
};
window.moveCue = bottom => { document.querySelector('.caption-window').style.bottom = bottom; };
</script></body></html>`;

const HOME = `<!doctype html><html><head><meta charset="utf-8"><title>YouTube</title></head><body><p>Home</p></body></html>`;

// Records translate calls; each call waits until the test resolves or rejects it.
const HARNESS = `(() => {
  let changed = [];
  window.chrome = {storage: {local: {async get() { return {targetLanguage: '简体中文'}; }}, onChanged: {addListener(listener) { changed.push(listener); }}}};
  window.__setLanguage = value => changed.forEach(listener => listener({targetLanguage: {newValue: value}}, 'local'));
  const cap = window.__cap = {requests: [], states: []};
  cap.controller = LocalLensCaptions.create({
    translate: text => new Promise((resolve, reject) => cap.requests.push({text, resolve, reject})),
    onState: state => cap.states.push(state),
  });
  cap.answer = (index, text) => cap.requests[index].resolve(text);
  cap.fail = (index, message) => cap.requests[index].reject(new Error(message));
})();`;

let browser;
test.before(async () => {
  try { browser = await chromium.launch(); }
  catch { browser = await chromium.launch({channel: 'chrome'}); }
});
test.after(async () => { await browser?.close(); });

async function openWatch(url = 'https://www.youtube.com/watch?v=abc123xyz00') {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  await page.route('https://www.youtube.com/**', route => {
    const path = new URL(route.request().url()).pathname;
    route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: path === '/watch' ? WATCH : HOME});
  });
  await page.goto(url);
  await page.evaluate(read('extension/core.js'));
  await page.evaluate(read('extension/captions.js'));
  await page.evaluate(HARNESS);
  return page;
}

const requestCount = page => page.evaluate(() => window.__cap.requests.length);
const waitForRequests = (page, count) => page.waitForFunction(n => window.__cap.requests.length >= n, count);
const lastState = page => page.evaluate(() => window.__cap.states.at(-1));
const layerText = page => page.evaluate(() => document.querySelector('[data-local-lens-captions]')?.textContent ?? null);
const waitForLayerText = (page, text) => page.waitForFunction(value => {
  const layer = document.querySelector('[data-local-lens-captions]');
  return layer && layer.textContent === value && getComputedStyle(layer).display !== 'none';
}, text);

function geometry(page) {
  return page.evaluate(() => {
    const box = element => { const r = element.getBoundingClientRect(); return {top: r.top, bottom: r.bottom, left: r.left, right: r.right, center: (r.left + r.right) / 2}; };
    const player = document.getElementById('movie_player');
    const layer = document.querySelector('[data-local-lens-captions]');
    const segment = document.querySelector('.ytp-caption-segment');
    const style = getComputedStyle(layer), source = segment && getComputedStyle(segment);
    return {
      inPlayer: player.contains(layer),
      layers: document.querySelectorAll('[data-local-lens-captions]').length,
      player: box(player), layer: box(layer), caption: segment && box(segment),
      font: {family: style.fontFamily, size: style.fontSize},
      sourceFont: source && {family: source.fontFamily, size: source.fontSize},
      pointerEvents: style.pointerEvents,
    };
  });
}

function assertInside(g) {
  assert.ok(g.layer.top >= g.player.top - 0.5 && g.layer.bottom <= g.player.bottom + 0.5, 'layer stays inside the player vertically');
  assert.ok(g.layer.left >= g.player.left - 0.5 && g.layer.right <= g.player.right + 0.5, 'layer stays inside the player horizontally');
}

test('the translation sits directly below the original caption inside the player and uses its font', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Hello and welcome to the channel'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  assert.equal((await page.evaluate(() => window.__cap.requests[0].text)), 'Hello and welcome to the channel');
  await page.evaluate(() => window.__cap.answer(0, '你好，欢迎来到这个频道'));
  await waitForLayerText(page, '你好，欢迎来到这个频道');
  const g = await geometry(page);
  assert.equal(g.inPlayer, true);
  assert.equal(g.layers, 1);
  assert.ok(g.layer.top >= g.caption.bottom - 0.5, `layer top ${g.layer.top} is below caption bottom ${g.caption.bottom}`);
  assert.ok(g.layer.top - g.caption.bottom <= 12, 'layer is close to the caption');
  assert.ok(Math.abs(g.layer.center - g.caption.center) <= 2, 'layer is centered under the caption');
  assertInside(g);
  assert.deepEqual(g.font, g.sourceFont);
  assert.equal(g.pointerEvents, 'none');
  assert.deepEqual(await lastState(page), {enabled: true, available: true, error: '', noCaptions: false});
  await page.close();
});

test('a caption at the bottom edge moves up so the translation stays directly below it', async () => {
  const page = await openWatch();
  await page.evaluate(() => { window.setCue('Bottom line'); window.moveCue('0px'); });
  const before = await page.evaluate(() => {
    const r = document.querySelector('.ytp-caption-segment').getBoundingClientRect();
    return {top: r.top, bottom: r.bottom};
  });
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '底部的一行'));
  await waitForLayerText(page, '底部的一行');
  const g = await geometry(page);
  assertInside(g);
  assert.ok(g.layer.top >= g.caption.bottom - 0.5, `layer top ${g.layer.top} is below caption bottom ${g.caption.bottom}`);
  assert.ok(g.layer.top - g.caption.bottom <= 12, 'layer is close to the caption');
  assert.ok(Math.abs(g.layer.center - g.caption.center) <= 2, 'layer is centered under the caption');
  assert.ok(g.caption.bottom < before.bottom - 1, 'the original caption moved up to make room');
  assert.ok(g.caption.center > 0 && Math.abs(g.caption.center - g.player.left - (g.player.right - g.player.left) / 2) <= 2, 'the original caption stays centered');
  // The caption window's own centering transform is kept, and a second poll does not move it further.
  await page.waitForTimeout(1100);
  const later = await geometry(page);
  assert.ok(Math.abs(later.caption.top - g.caption.top) <= 0.5, 'the shift is stable across polls');
  await page.evaluate(() => window.__cap.controller.stop());
  const restored = await page.evaluate(() => {
    const r = document.querySelector('.ytp-caption-segment').getBoundingClientRect();
    return {top: r.top, bottom: r.bottom, translate: document.querySelector('.caption-window').style.translate};
  });
  assert.ok(Math.abs(restored.bottom - before.bottom) <= 0.5, 'stop puts the original caption back');
  assert.equal(restored.translate, '');
  await page.close();
});

test('a caption with room below is not moved', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Plenty of room'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '空间充足'));
  await waitForLayerText(page, '空间充足');
  assert.equal(await page.evaluate(() => document.querySelector('.caption-window').style.translate), '');
  await page.close();
});

test('stop abandons the in-flight request and starting again requests at once', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Same line'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => { window.__cap.controller.stop(); window.__cap.controller.start(); });
  await waitForRequests(page, 2);
  assert.equal(await page.evaluate(() => window.__cap.requests[1].text), 'Same line');
  await page.evaluate(() => window.__cap.answer(0, '旧结果'));
  await page.waitForTimeout(700);
  assert.equal(await layerText(page), null, 'the abandoned result is not shown');
  await page.evaluate(() => window.__cap.answer(1, '新结果'));
  await waitForLayerText(page, '新结果');
  await page.close();
});

test('an anchor change keeps captions running and keeps the cache', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Anchored'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '锚点'));
  await waitForLayerText(page, '锚点');
  await page.evaluate(() => {
    location.hash = '#chapter';
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.waitForTimeout(1200);
  assert.equal((await lastState(page)).enabled, true);
  assert.equal(await requestCount(page), 1, 'no second request');
  assert.equal(await layerText(page), '锚点');
  await page.close();
});

test('moving to another video keeps captions on and translates the new video', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Video one'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '视频一'));
  await waitForLayerText(page, '视频一');
  await page.evaluate(() => {
    history.pushState({}, '', '/watch?v=other0000000');
    document.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await page.waitForFunction(() => document.querySelector('[data-local-lens-captions]')?.style.display === 'none');
  assert.equal((await lastState(page)).enabled, true);
  assert.equal((await lastState(page)).available, true);
  assert.equal(await page.evaluate(() => window.__cap.states.slice(window.__cap.states.findIndex(state => state.enabled)).some(state => state.enabled === false)), false, 'never reported off');
  // The same cue text on the new video is requested again: the old cache was cleared.
  await page.evaluate(() => window.setCue('Video one'));
  await waitForRequests(page, 2);
  await page.evaluate(() => window.__cap.answer(1, '新视频'));
  await waitForLayerText(page, '新视频');
  await page.close();
});

test('changing the target language translates the same caption again and keeps both languages cached', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Hello'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '你好'));
  await waitForLayerText(page, '你好');
  await page.evaluate(() => window.__setLanguage('日本語'));
  await waitForRequests(page, 2);
  await page.evaluate(() => window.__cap.answer(1, 'こんにちは'));
  await waitForLayerText(page, 'こんにちは');
  await page.evaluate(() => window.__setLanguage('简体中文'));
  await waitForLayerText(page, '你好');
  assert.equal(await requestCount(page), 2, 'the first language came from the cache');
  await page.close();
});

test('a slow model shows its latest finished translation and later ones replace it', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('First line'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.setCue('Second line'));
  await page.waitForTimeout(700);
  assert.equal(await requestCount(page), 1, 'only one request runs at a time');
  await page.evaluate(() => window.__cap.answer(0, '第一行'));
  await waitForLayerText(page, '第一行');
  await waitForRequests(page, 2);
  assert.equal(await page.evaluate(() => window.__cap.requests[1].text), 'Second line');
  await page.evaluate(() => window.__cap.answer(1, '第二行'));
  await waitForLayerText(page, '第二行');
  await page.close();
});

test('the layer hides with the caption, survives host removal and is removed on stop', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Line one'));
  await page.evaluate(() => { window.__cap.controller.start(); window.__cap.controller.start(); });
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '第一句'));
  await waitForLayerText(page, '第一句');
  assert.equal((await geometry(page)).layers, 1, 'starting twice keeps one layer');

  await page.evaluate(() => window.setCue(''));
  await page.waitForFunction(() => {
    const layer = document.querySelector('[data-local-lens-captions]');
    return !layer || getComputedStyle(layer).display === 'none' || layer.textContent === '';
  });

  await page.evaluate(() => document.querySelector('[data-local-lens-captions]')?.remove());
  await page.evaluate(() => window.setCue('Line two'));
  await waitForRequests(page, 2);
  await page.evaluate(() => window.__cap.answer(1, '第二句'));
  await waitForLayerText(page, '第二句');
  assert.equal((await geometry(page)).inPlayer, true, 'removed layer is attached again');

  await page.evaluate(() => window.setCue('Line three'));
  await waitForRequests(page, 3);
  await page.evaluate(() => window.__cap.controller.stop());
  assert.equal(await layerText(page), null, 'stop removes the layer');
  await page.evaluate(() => window.__cap.answer(2, '第三句'));
  await page.waitForTimeout(700);
  assert.equal(await layerText(page), null, 'a late result after stop does not bring the layer back');
  assert.equal((await lastState(page)).enabled, false);
  await page.close();
});

test('text tracks without caption elements still get a translation inside the player', async () => {
  const page = await openWatch();
  await page.evaluate(() => {
    Object.defineProperty(document.querySelector('video'), 'textTracks', {value: [{mode: 'showing', activeCues: [{text: 'Track cue'}]}]});
  });
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  assert.equal(await page.evaluate(() => window.__cap.requests[0].text), 'Track cue');
  await page.evaluate(() => window.__cap.answer(0, '轨道字幕'));
  await waitForLayerText(page, '轨道字幕');
  const g = await geometry(page);
  assertInside(g);
  assert.ok(g.layer.top > (g.player.top + g.player.bottom) / 2, 'default position is in the lower half');
  await page.close();
});

test('a failed translation is reported and not retried every half second', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Network trouble'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.fail(0, '本地服务没有响应'));
  await page.waitForFunction(() => window.__cap.states.at(-1)?.error === '本地服务没有响应');
  await page.waitForTimeout(2000);
  assert.equal(await requestCount(page), 1, 'no retry inside the first 3 seconds');
  await waitForRequests(page, 2);
  await page.evaluate(() => window.__cap.answer(1, '网络问题'));
  await waitForLayerText(page, '网络问题');
  assert.equal((await lastState(page)).error, '');
  await page.close();
});

test('a failure is reported even when the caption already moved on', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Old line'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.setCue('New line'));
  await page.waitForTimeout(700);
  await page.evaluate(() => window.__cap.fail(0, '模型服务出错'));
  await page.waitForFunction(() => window.__cap.states.at(-1)?.error === '模型服务出错', null, {timeout: 2000});
  await page.close();
});

test('missing captions are reported after a few seconds', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.__cap.controller.start());
  await page.waitForFunction(() => window.__cap.states.at(-1)?.noCaptions === true, null, {timeout: 6000});
  await page.evaluate(() => window.setCue('Now there are captions'));
  await page.waitForFunction(() => window.__cap.states.at(-1)?.noCaptions === false);
  await page.close();
});

test('availability follows the address: off on other YouTube pages, on after moving to a video', async () => {
  const page = await openWatch('https://www.youtube.com/');
  await page.waitForFunction(() => window.__cap.states.length > 0);
  assert.deepEqual(await lastState(page), {enabled: false, available: false, error: '', noCaptions: false});
  await page.evaluate(() => window.__cap.controller.start());
  assert.equal((await lastState(page)).enabled, false, 'start does nothing outside a video page');
  await page.evaluate(() => {
    history.pushState({}, '', '/watch?v=abc123xyz00');
    document.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await page.waitForFunction(() => window.__cap.states.at(-1)?.available === true);
  await page.close();
});

test('leaving the video page while running stops and removes the layer', async () => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Leaving soon'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '马上离开'));
  await waitForLayerText(page, '马上离开');
  await page.evaluate(() => {
    history.pushState({}, '', '/feed/subscriptions');
    document.dispatchEvent(new Event('yt-navigate-finish'));
  });
  await page.waitForFunction(() => window.__cap.states.at(-1)?.available === false);
  assert.equal((await lastState(page)).enabled, false);
  assert.equal(await layerText(page), null);
  await page.close();
});

test('in fullscreen the layer stays in the player and follows the larger caption font', async t => {
  const page = await openWatch();
  await page.evaluate(() => window.setCue('Fullscreen line'));
  await page.evaluate(() => window.__cap.controller.start());
  await waitForRequests(page, 1);
  await page.evaluate(() => window.__cap.answer(0, '全屏字幕'));
  await waitForLayerText(page, '全屏字幕');
  await page.click('#full');
  const entered = await page.waitForFunction(() => document.fullscreenElement?.id === 'movie_player', null, {timeout: 3000}).then(() => true, () => false);
  if (!entered) {
    t.skip('this browser refused fullscreen');
    await page.close();
    return;
  }
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-local-lens-captions]')).fontSize === '40px', null, {timeout: 3000});
  const g = await geometry(page);
  assert.equal(g.inPlayer, true);
  assertInside(g);
  assert.ok(g.layer.top >= g.caption.bottom - 0.5);
  await page.close();
});

// The content script and the real caption module run together, in the order reader-entry.js injects them.
const CHROME_STUB = `(() => { const attach = Element.prototype.attachShadow; window.__shadows = []; Element.prototype.attachShadow = function(options) { const shadow = attach.call(this, options); window.__shadows.push(shadow); return shadow; }; })();
window.chrome = {storage: {local: {async get() { return {targetLanguage: '简体中文'}; }}}, runtime: {id: 'captions-test', onMessage: {addListener() {}}, connect() { throw new Error('ports are not stubbed'); }, async sendMessage(message) {
  if (message.action === 'translate') return {ok: true, data: {translations: message.texts.map(() => '译文')}};
  return {ok: true, data: {notes: []}};
}}};`;

test('after a video change the switch stays on and the content script does not turn it off', async () => {
  const page = await openWatch('https://www.youtube.com/watch?v=aaaaaaaaaaa');
  await page.evaluate(CHROME_STUB);
  for (const file of ['core.js', 'dom-extract.js', 'captions.js', 'page-translator.js', 'content-rpc.js', 'selection-card.js', 'content-notes.js', 'content.js']) await page.evaluate(read('extension/' + file));
  const pressed = () => page.evaluate(() => window.__localLens && document.querySelector('[data-local-lens-captions]') !== null);
  const toggle = () => page.evaluate(() => {
    const button = window.__shadows.map(root => root.getElementById('youtube')).find(Boolean);
    button.click();
    return button.getAttribute('aria-pressed');
  });
  const switchState = () => page.evaluate(() => window.__shadows.map(root => root.getElementById('youtube')).find(Boolean).getAttribute('aria-pressed'));
  await page.evaluate(() => window.setCue('First video line'));
  await page.waitForFunction(() => window.__shadows.some(root => root.getElementById('youtube') && !root.getElementById('youtube').hidden));
  assert.equal(await toggle(), 'true');
  await waitForLayerText(page, '译文');
  assert.equal(await pressed(), true);

  // Another video: the switch stays on and the next video's captions are translated.
  await page.evaluate(() => {
    history.pushState({}, '', '/watch?v=bbbbbbbbbbb');
    document.dispatchEvent(new Event('yt-navigate-finish'));
  });
  assert.equal(await switchState(), 'true');
  await page.evaluate(() => window.setCue('Second video line'));
  // Longer than the content script's address poll, which must leave the new session alone.
  await page.waitForTimeout(2000);
  assert.equal(await switchState(), 'true');
  await waitForLayerText(page, '译文');
  await page.close();
});
