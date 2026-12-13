// Real-browser layout gate for in-page translations.
// jsdom has no layout engine, so these checks run the injected content scripts in Chrome
// and measure where each translation lands relative to its original text.
// Run with: npm run test:browser   (screenshots go to artifacts/browser/ or $LENS_SHOTS_DIR)
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdirSync, existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {chromium} from 'playwright';

const root = new URL('../../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const shotDir = process.env.LENS_SHOTS_DIR || fileURLToPath(new URL('artifacts/browser/', root));
mkdirSync(shotDir, {recursive: true});

// Inject the files the extension injects, in the same order (fix plan, convention 1).
// captions.js belongs to another work package; it is skipped only while it does not exist yet.
const INJECTED_FILES = ['core.js', 'dom-extract.js', 'captions.js', 'page-translator.js', 'content-rpc.js', 'selection-card.js', 'content-notes.js', 'content.js'];
const injectedFiles = INJECTED_FILES.filter(file => file !== 'captions.js' || existsSync(new URL('extension/' + file, root)));

// Stands in for chrome.runtime: records model requests and returns Chinese text of a similar length.
// A test may set __lens.reply(text) for other translations, and __lens.atSend(message), which runs
// when the message is sent, before anything else can change the page.
const STUB = `(() => {
  const lens = window.__lens = {sent: [], inflight: 0, shadow: null, shadows: [], reply: null, atSend: null};
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(options) { const shadow = attach.call(this, options); if (!lens.shadow) lens.shadow = shadow; lens.shadows.push(shadow); return shadow; };
  const fake = text => { if (lens.reply) return lens.reply(text); const unit = '这是用于检查排版的中文译文，'; let out = ''; while (out.length < Math.max(6, Math.round(text.length * 0.55))) out += unit; return out.slice(0, -1) + '。'; };
  window.chrome = {storage: {local: {async get() { return {targetLanguage: '简体中文'}; }}}, runtime: {id: 'layout-test', onMessage: {addListener() {}}, connect() { throw new Error('ports are not stubbed'); }, async sendMessage(message) {
    lens.sent.push(JSON.parse(JSON.stringify(message))); lens.atSend?.(message); lens.inflight++;
    try {
      await new Promise(resolve => setTimeout(resolve, 30));
      if (message.action === 'translate') return {ok: true, data: {translations: message.texts.map(fake)}};
      if (message.action === 'notes') return {ok: true, data: {notes: []}};
      return {ok: true, data: {}};
    } finally { lens.inflight--; }
  }}};
})();`;

const ARTICLE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Layout fixture</title>
<style>
body{margin:0;padding:24px;font:18px/1.7 Georgia,serif;color:#222;background:#fff}
article{max-width:680px;margin:0 auto}
h1{font:700 34px/1.2 system-ui,sans-serif;text-align:center;margin:0 0 24px}
p{margin:0 0 18px}
.lead{text-align:justify}
.indent{text-indent:2em}
blockquote{margin:24px 0;padding-left:16px;border-left:4px solid #ccc;font-style:italic}
ul{padding-left:24px;margin:0 0 18px}li{margin:0}
figure{margin:24px 0}figcaption{text-align:center;font-size:14px;line-height:1.4;color:#666}
.flexh{display:flex;align-items:center;gap:8px;font:600 24px/1.3 system-ui,sans-serif;margin:24px 0 12px}
.comment{color:#555;margin:0 0 18px}
pre{background:#f4f4f4;padding:12px;font-size:14px}
</style></head><body><article>
<h1 id="title">Read slowly. Understand more.</h1>
<p id="lead" class="lead">Reading in another language is an invitation to see the world from a different perspective. A good translation helps us cross the first bridge, but curiosity takes us further than any dictionary can.</p>
<p id="indent" class="indent">When a sentence feels difficult, pause and ask a specific question. Connect the new idea with something you already know, then write the connection down before moving on.</p>
<blockquote id="quote">Notes are most useful when they capture your own thinking instead of copying an entire page.</blockquote>
<ul><li id="li1">Save one passage and explain why it matters to you.</li><li id="li2">Return to it a week later.</li><li id="li3">Compare what you understood each time.</li></ul>
<figure><div style="height:80px;background:#eee"></div><figcaption id="caption">A centered caption under a figure.</figcaption></figure>
<h2 id="flexh" class="flexh"><a href="#flexh" aria-hidden="true">#</a><span>Heading laid out with flexbox</span></h2>
<p id="codep">Call <code>fetch()</code> to load the next chapter, then keep reading while it arrives.</p>
<pre id="pre">const chapter = await fetch(url);</pre>
<p id="lines">First line of a postal address<br>Second line of a postal address</p>
<p id="hidden">Visible words <span style="display:none">SECRETHIDDEN</span>stay visible in this sentence.</p>
<div id="divprose" class="comment">A reader comment written directly inside a div element, with a <a href="#">link</a> in the middle of the sentence.</div>
<p id="last">Final paragraph after everything else on the page.</p>
</article></body></html>`;

const SPA = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SPA fixture</title><style>
html,body,#root{height:100%;margin:0}body{font:16px/1.6 system-ui,sans-serif}main{padding:24px;max-width:640px}p{margin:0 0 16px}
</style></head><body><div id="root"><main><p id="spa1">Single page applications often give their root element a full height.</p><p id="spa2">Paragraphs inside that root should still receive a translation below them.</p></main></div></body></html>`;

const WRAPPED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Overflow fixture</title><style>
body{margin:0;padding:24px;font:16px/1.6 system-ui,sans-serif}.wrap{overflow:hidden}.wrap p{margin:0 0 16px}
</style></head><body><div class="wrap"><p id="wrapped1">Older layouts clear floats with overflow hidden on a wrapper of automatic height.</p><p id="wrapped2">Translations inside such a wrapper are never clipped because the wrapper grows.</p></div></body></html>`;

const SHELL = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>App shell fixture</title><style>
body{margin:0;font:16px/1.6 system-ui,sans-serif}.app{position:fixed;inset:0;overflow:auto;padding:24px}.app p{margin:0 0 16px;max-width:600px}
</style></head><body><div class="app"><p id="shell1">Web apps often scroll their content inside a fixed full-screen container.</p><p id="shell2">Text in that scrolling container is ordinary reading content.</p></div></body></html>`;

const CLIPPED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Clipped fixture</title><style>
body{margin:0;padding:24px;font:16px/1.6 system-ui,sans-serif}.clamp{max-height:3.2em;overflow:hidden;width:320px}.ellipsis{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:220px}
</style></head><body><div class="clamp"><p id="clamped">This card shows two lines of a long description and hides the rest, so a translation added below the text would be cut off and invisible to the reader.</p></div><p id="ellipsis" class="ellipsis">A single line that ends with an ellipsis when it is too long.</p><p id="free">An ordinary paragraph on the same page.</p></body></html>`;

let browser;
test.before(async () => {
  try { browser = await chromium.launch(); }
  catch { browser = await chromium.launch({channel: 'chrome'}); }
});
test.after(async () => { await browser?.close(); });

async function openFixture(html, {width = 1280, height = 900, using = browser} = {}) {
  const page = await using.newPage({viewport: {width, height}});
  await page.route('https://lens.test/**', route => route.fulfill({status: 200, contentType: 'text/html; charset=utf-8', body: html}));
  await page.goto('https://lens.test/article');
  await page.evaluate(STUB);
  for (const file of injectedFiles) await page.evaluate(read('extension/' + file));
  return page;
}

async function settle(page) {
  let previous = -1;
  for (let round = 0; round < 30; round++) {
    await page.waitForFunction(() => window.__lens.inflight === 0, null, {timeout: 15000});
    await page.waitForTimeout(650);
    const {count, inflight} = await page.evaluate(() => ({count: window.__lens.sent.length, inflight: window.__lens.inflight}));
    if (count === previous && inflight === 0) return;
    previous = count;
  }
  throw new Error('translation requests never settled');
}

// The numbers in the texts of every translate message sent so far, in the order they were sent.
// pattern finds the number in a text; its first group is the number.
async function requestedNumbers(page, pattern = / (\d+) /) {
  return (await page.evaluate(() => window.__lens.sent)).filter(m => m.action === 'translate')
    .flatMap(m => m.texts).map(text => Number(text.match(pattern)[1]));
}

// Waits for the next frame and 50 ms after it.
async function nextFrame(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 50))));
}

// The translator works on the screen and the two screens below it. Scrolls down one screen at a
// time and waits at every stop until the requests are answered, so every block gets its
// translation. The page grows while translations arrive, so the loop ends only at the bottom.
// Then it returns to the top.
async function translatePage(page) {
  await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
  await settle(page);
  let scrolled = false;
  while (await page.evaluate(() => { const before = scrollY; scrollBy(0, innerHeight); return scrollY > before; })) {
    scrolled = true;
    await settle(page);
  }
  if (!scrolled) return;
  await page.evaluate(() => scrollTo(0, 0));
  await settle(page);
}

// Runs in the page. Returns geometry and computed style for each source block and its translation.
function measure(ids) {
  const SEL = '[data-local-lens-translation]';
  const textRects = (el, skipTranslations) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {acceptNode: node => skipTranslations && node.parentElement?.closest(SEL) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT});
    const rects = [];
    for (let node; (node = walker.nextNode());) {
      if (!node.nodeValue.trim()) continue;
      const range = document.createRange(); range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0 && rect.height > 0) rects.push(rect);
    }
    return rects;
  };
  const translationOf = el => el.querySelector(SEL) || (el.nextElementSibling?.matches(SEL) ? el.nextElementSibling : null);
  const pick = s => ({fontFamily: s.fontFamily, fontSize: parseFloat(s.fontSize), fontWeight: s.fontWeight, lineHeight: s.lineHeight, textAlign: s.textAlign, writingMode: s.writingMode, letterSpacing: s.letterSpacing, opacity: parseFloat(s.opacity), visibility: s.visibility});
  const out = {};
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el) { out[id] = {missing: true}; continue; }
    const style = getComputedStyle(el), box = el.getBoundingClientRect(), source = textRects(el, true);
    const entry = {
      content: {left: box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight)},
      style: pick(style),
      sourceBottom: source.length ? Math.max(...source.map(r => r.bottom)) : null,
      translation: null, nextGlyphTop: null
    };
    const t = translationOf(el);
    if (t) {
      const tStyle = getComputedStyle(t), tBox = t.getBoundingClientRect(), glyphs = textRects(t, false);
      // Area still visible after ancestors that clip (overflow hidden/clip). Scroll containers do not count.
      let visible = {top: tBox.top, bottom: tBox.bottom, left: tBox.left, right: tBox.right};
      for (let a = t.parentElement; a && a !== document.documentElement; a = a.parentElement) {
        const s = getComputedStyle(a), r = a.getBoundingClientRect();
        if (['hidden', 'clip'].includes(s.overflowY)) visible = {...visible, top: Math.max(visible.top, r.top), bottom: Math.min(visible.bottom, r.bottom)};
        if (['hidden', 'clip'].includes(s.overflowX)) visible = {...visible, left: Math.max(visible.left, r.left), right: Math.min(visible.right, r.right)};
      }
      const area = tBox.width * tBox.height;
      entry.translation = {
        box: {top: tBox.top, bottom: tBox.bottom, left: tBox.left, right: tBox.right},
        style: pick(tStyle),
        glyphTop: glyphs.length ? Math.min(...glyphs.map(r => r.top)) : null,
        glyphBottom: glyphs.length ? Math.max(...glyphs.map(r => r.bottom)) : null,
        visibleFraction: area > 0 ? Math.max(0, visible.bottom - visible.top) * Math.max(0, visible.right - visible.left) / area : 0
      };
    }
    let next = t && !el.contains(t) ? t.nextElementSibling : el.nextElementSibling;
    while (next && !textRects(next, true).length) next = next.nextElementSibling;
    if (next) entry.nextGlyphTop = Math.min(...textRects(next, true).map(r => r.top));
    out[id] = entry;
  }
  return out;
}

// A translation is "natural" when it sits under the original text, inside the same column,
// with the same typography, and stays closer to its own source than to the next block.
function layoutProblems(id, entry, {optional = false} = {}) {
  if (!entry || entry.missing) return [`${id}: fixture element missing`];
  const t = entry.translation;
  if (!t) return optional ? [] : [`${id}: no translation rendered below this block`];
  const s = entry.style, ts = t.style, problems = [];
  if (t.visibleFraction < 0.99) problems.push(`clipped, ${(t.visibleFraction * 100).toFixed(0)}% visible`);
  if (t.glyphTop === null) problems.push('translation has no visible text');
  if (entry.sourceBottom !== null && t.box.top < entry.sourceBottom - 2) problems.push(`not below the original: translation top ${t.box.top.toFixed(1)} < original bottom ${entry.sourceBottom.toFixed(1)}`);
  if (t.box.left < entry.content.left - 1 || t.box.right > entry.content.right + 1) problems.push(`outside the original column: [${t.box.left.toFixed(1)}, ${t.box.right.toFixed(1)}] vs [${entry.content.left.toFixed(1)}, ${entry.content.right.toFixed(1)}]`);
  for (const key of ['textAlign', 'fontFamily', 'fontWeight', 'writingMode', 'letterSpacing']) {
    if (ts[key] !== s[key]) problems.push(`${key} ${JSON.stringify(ts[key])} differs from original ${JSON.stringify(s[key])}`);
  }
  // Translations are 2px larger than the original text.
  const sizeGap = ts.fontSize - s.fontSize;
  if (Math.abs(sizeGap - 2) > 0.5) problems.push(`font-size ${ts.fontSize}px should be the original ${s.fontSize}px + 2px`);
  if (s.lineHeight !== 'normal' && ts.lineHeight !== 'normal') {
    const mine = parseFloat(ts.lineHeight) / ts.fontSize, theirs = parseFloat(s.lineHeight) / s.fontSize;
    if (Math.abs(mine - theirs) > 0.1) problems.push(`line-height ratio ${mine.toFixed(2)} differs from original ${theirs.toFixed(2)}`);
  }
  if (ts.opacity < 0.6 || ts.visibility !== 'visible') problems.push('translation too faint or invisible');
  if (entry.nextGlyphTop !== null && t.glyphTop !== null && t.glyphBottom !== null && entry.sourceBottom !== null) {
    const inner = t.glyphTop - entry.sourceBottom, outer = entry.nextGlyphTop - t.glyphBottom;
    if (outer + 2 < 2 * inner) problems.push(`grouping: gap to next block ${outer.toFixed(1)}px is less than 2 x gap to its original ${inner.toFixed(1)}px`);
  }
  return problems.map(problem => `${id}: ${problem}`);
}

const ARTICLE_IDS = ['title', 'lead', 'indent', 'quote', 'li1', 'li2', 'li3', 'caption', 'codep', 'lines', 'hidden', 'divprose', 'last'];

for (const [label, viewport] of [['1280px', {width: 1280, height: 900}], ['375px', {width: 375, height: 812}]]) {
  test(`article blocks get a natural translation directly below the original at ${label}`, async () => {
    const page = await openFixture(ARTICLE, viewport);
    try {
      await translatePage(page);
      await page.screenshot({path: join(shotDir, `article-${label}.png`), fullPage: true});
      const m = await page.evaluate(measure, [...ARTICLE_IDS, 'flexh', 'pre']);
      const problems = ARTICLE_IDS.flatMap(id => layoutProblems(id, m[id]));
      problems.push(...layoutProblems('flexh', m.flexh, {optional: true}));
      if (m.pre.translation) problems.push('pre: code block must never be translated');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      if (overflow > 0) problems.push(`page: translations add ${overflow}px of horizontal overflow`);
      assert.deepEqual(problems, []);
    } finally { await page.close(); }
  });
}

test('text sent for translation keeps line breaks and leaves out hidden text', async () => {
  const page = await openFixture(ARTICLE);
  try {
    await translatePage(page);
    const texts = (await page.evaluate(() => window.__lens.sent)).filter(m => m.action === 'translate').flatMap(m => m.texts);
    const lines = texts.find(text => text.includes('First line of a postal address'));
    assert.ok(lines, 'the <br> paragraph was not sent');
    assert.match(lines, /address\s+Second/, '<br> must become a line break, not glue two words together');
    assert.ok(!texts.some(text => text.includes('SECRETHIDDEN')), 'display:none text must not be sent to the model');
  } finally { await page.close(); }
});

test('identical paragraphs are sent once, hidden <br> adds no break and inline code keeps its spaces', async () => {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Dedupe fixture</title></head><body><main>
    ${Array.from({length: 21}, (_, i) => `<p id="d${i}">This repeated sentence appears many times on the page.</p>`).join('\n')}
    <p id="hb">Hidden break stays <br style="display:none">in one line of text here.</p>
    <p id="cs">Type <code>a  b</code> exactly as shown in this sentence.</p>
    <p id="cn">Run <code><span>c  d</span></code> and keep \uE000 as written in this sentence.</p>
  </main></body></html>`;
  const page = await openFixture(html);
  try {
    await translatePage(page);
    const texts = (await page.evaluate(() => window.__lens.sent)).filter(m => m.action === 'translate').flatMap(m => m.texts);
    assert.equal(texts.filter(text => text.startsWith('This repeated sentence')).length, 1, 'one source text must be requested once');
    assert.ok(texts.includes('Hidden break stays in one line of text here.'), 'display:none <br> must not become a line break');
    assert.ok(texts.includes('Type a  b exactly as shown in this sentence.'), 'spaces inside <code> must stay as written');
    assert.ok(texts.includes('Run c  d and keep \uE000 as written in this sentence.'), 'nested markup in <code> keeps spaces and private-use characters');
    const shown = await page.evaluate(() => document.querySelectorAll('#d0 [data-local-lens-translation], #d20 [data-local-lens-translation]').length);
    assert.equal(shown, 2, 'every identical paragraph still shows its translation');
  } finally { await page.close(); }
});

for (const [name, html, ids] of [
  ['a full-height SPA root', SPA, ['spa1', 'spa2']],
  ['an overflow:hidden wrapper of automatic height', WRAPPED, ['wrapped1', 'wrapped2']],
  ['a fixed full-screen scrolling app shell', SHELL, ['shell1', 'shell2']]
]) {
  test(`paragraphs inside ${name} are translated naturally`, async () => {
    const page = await openFixture(html);
    try {
      await translatePage(page);
      await page.screenshot({path: join(shotDir, `layout-${ids[0]}.png`)});
      const m = await page.evaluate(measure, ids);
      assert.deepEqual(ids.flatMap(id => layoutProblems(id, m[id])), []);
    } finally { await page.close(); }
  });
}

test('blocks that would clip a translation are skipped instead of hiding it', async () => {
  const page = await openFixture(CLIPPED);
  try {
    await translatePage(page);
    const m = await page.evaluate(measure, ['clamped', 'ellipsis', 'free']);
    const problems = layoutProblems('free', m.free);
    for (const id of ['clamped', 'ellipsis']) if (m[id].translation && m[id].translation.visibleFraction < 0.99) problems.push(`${id}: a clipped translation was inserted`);
    assert.deepEqual(problems, []);
  } finally { await page.close(); }
});

test('restore returns every block to its original geometry', async () => {
  const page = await openFixture(ARTICLE);
  try {
    const boxes = () => page.evaluate(ids => ids.map(id => { const r = document.getElementById(id).getBoundingClientRect(); return [id, Math.round(r.top), Math.round(r.height)]; }), ARTICLE_IDS);
    const before = await boxes();
    await translatePage(page);
    // Contract: #translate is a toggle. The second click turns bilingual reading off and restores the page.
    await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-local-lens-translation]').length), 0);
    assert.deepEqual(await boxes(), before);
  } finally { await page.close(); }
});

test('a translation removed by the host page comes back without another model request', async () => {
  const page = await openFixture(ARTICLE);
  try {
    await translatePage(page);
    const sentBefore = await page.evaluate(() => window.__lens.sent.length);
    await page.evaluate(() => document.querySelector('#last [data-local-lens-translation], #last + [data-local-lens-translation]').remove());
    await page.waitForTimeout(1500);
    await settle(page);
    const m = await page.evaluate(measure, ['last']);
    assert.deepEqual(layoutProblems('last', m.last), [], 'translation must be re-inserted after a host re-render');
    assert.equal(await page.evaluate(() => window.__lens.sent.length), sentBefore, 're-inserting a known translation must reuse the cached text');
  } finally { await page.close(); }
});

test('translations carry the target language and sit inside their own block', async () => {
  const page = await openFixture(ARTICLE);
  try {
    await translatePage(page);
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll('[data-local-lens-translation]')).map(node => ({lang: node.lang, parent: node.parentElement.id})));
    assert.ok(rows.length >= 13);
    for (const row of rows) assert.equal(row.lang, 'zh-CN', row.parent);
    assert.ok(rows.some(row => row.parent === 'codep'));
    const codeText = (await page.evaluate(() => window.__lens.sent)).flatMap(m => m.texts || []).find(text => text.startsWith('Call'));
    assert.match(codeText, /fetch\(\)/, 'inline code stays in the source text');
  } finally { await page.close(); }
});

test('only the screen and the two screens below it are translated; the rest waits until the reader scrolls near it', async () => {
  const paragraphs = Array.from({length: 150}, (_, i) => `<p id="n${i}">Paragraph number ${i} of a long article that keeps going.</p>`).join('');
  const page = await openFixture(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;padding:24px;font:16px/1.6 system-ui}p{margin:0 0 40px}</style></head><body>${paragraphs}</body></html>`, {width: 1000, height: 600});
  try {
    await page.evaluate(() => document.getElementById('n60').scrollIntoView());
    // Where each paragraph sits before any translation is inserted.
    const places = await page.evaluate(() => Array.from(document.querySelectorAll('p'), p => {
      const {top, bottom} = p.getBoundingClientRect();
      return bottom <= 0 ? 'above' : top < innerHeight ? 'screen' : top < 3 * innerHeight ? 'below' : 'far';
    }));
    for (const place of ['above', 'screen', 'below', 'far']) assert.ok(places.includes(place), `the fixture has paragraphs ${place}`);
    await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
    await page.waitForFunction(() => window.__lens.sent.some(m => m.action === 'translate'));
    const first = (await page.evaluate(() => window.__lens.sent)).find(m => m.action === 'translate');
    assert.ok(first.texts.some(text => text.includes('number 60 ')), 'the first request includes the paragraph on screen');
    await settle(page);
    const sent = await requestedNumbers(page, /number (\d+) /);
    assert.ok(places.every((place, i) => place !== 'screen' || sent.includes(i)), 'every paragraph on the screen is requested');
    assert.ok(sent.some(i => places[i] === 'below'), 'paragraphs in the two screens below are requested too');
    assert.deepEqual(sent.filter(i => !['screen', 'below'].includes(places[i])), [], 'nothing above the screen or past the two screens below is requested');
    // The reader scrolls down to the far end. Its paragraphs are requested once the scroll stops.
    const far = places.lastIndexOf('far');
    await page.evaluate(id => document.getElementById(id).scrollIntoView(), 'n' + far);
    await settle(page);
    const later = await requestedNumbers(page, /number (\d+) /);
    assert.ok(later.includes(far), `n${far} is requested after the scroll`);
    assert.equal(later.filter(i => places[i] === 'above').length, 0, 'the paragraphs above the first screen are still not requested');
  } finally { await page.close(); }
});

// Places of the requested blocks, taken when each translate message is sent. A block is found by
// the number in its text; ids are prefix + number. With box, onScreen tells if the block shows
// inside that scrolling box. Runs in the page.
function recordPlaces([prefix, box]) {
  const lens = window.__lens;
  lens.places = [];
  lens.atSend = message => {
    if (message.action !== 'translate') return;
    const clip = box ? document.querySelector(box).getBoundingClientRect() : null;
    lens.places.push(message.texts.map(text => {
      const i = Number(text.match(/ (\d+) /)[1]);
      const {top, bottom} = document.getElementById(prefix + i).getBoundingClientRect();
      return {i, top, bottom, onScreen: clip ? Math.min(bottom, clip.bottom) > Math.max(top, clip.top) : null};
    }));
  };
}

test('every batch sent holds only blocks in range at that moment, also when long translations push the rest down', async () => {
  const paragraphs = Array.from({length: 150}, (_, i) => `<p id="n${i}">Paragraph number ${i} of a long article that keeps going.</p>`).join('');
  const page = await openFixture(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;padding:24px;font:16px/1.6 system-ui}p{margin:0 0 40px}</style></head><body>${paragraphs}</body></html>`, {width: 1000, height: 720});
  try {
    // Every translation runs over several lines, so each batch pushes the blocks after it far down.
    await page.evaluate(() => { window.__lens.reply = () => '这是一段很长的译文，用来把后面的段落推到很远的地方。'.repeat(12); });
    await page.evaluate(recordPlaces, ['n']);
    await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
    await settle(page);
    const {places, height} = await page.evaluate(() => ({places: window.__lens.places, height: innerHeight}));
    assert.ok(places.length >= 2, 'more than one batch was sent');
    assert.equal(places[0].length, 3, 'the first batch is small');
    for (const [n, batch] of places.entries()) {
      for (const {i, top, bottom} of batch) {
        assert.ok(top < 3 * height && bottom > 0, `batch ${n + 1} sent paragraph ${i} at ${Math.round(top)} px, outside the range that ends at ${3 * height} px`);
      }
    }
  } finally { await page.close(); }
});

test('a block with text but no width at the edge of the range is not requested; an empty block is translated once its text arrives', async () => {
  const page = await openFixture(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;font:16px/24px system-ui}p{margin:0}</style></head><body><p id="empty"></p><p id="top">Paragraph at the top of the page that is translated.</p><div style="height:2136px"></div><p id="flat" style="width:0;white-space:nowrap">Paragraph with text and no width at the end of the range.</p><div style="height:2000px"></div></body></html>`, {width: 1000, height: 720});
  try {
    const texts = async () => (await page.evaluate(() => window.__lens.sent)).filter(m => m.action === 'translate').flatMap(m => m.texts);
    // The range ends 2160 px down in a 720 px window. The block with no width starts right there.
    assert.equal(await page.evaluate(() => document.getElementById('flat').getBoundingClientRect().top), 2160);
    await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
    await settle(page);
    assert.deepEqual(await texts(), ['Paragraph at the top of the page that is translated.'], 'a block with no area in the range is not requested');
    // The empty block gets its text and with it a box in the range. The browser reports nothing by
    // itself; the translator asks for a new report.
    await page.evaluate(() => { document.getElementById('empty').textContent = 'Text that arrived later at the top.'; });
    await page.waitForFunction(() => document.querySelector('#empty [data-local-lens-translation]'), null, {timeout: 5000});
    assert.deepEqual((await texts()).slice(1), ['Text that arrived later at the top.']);
  } finally { await page.close(); }
});

const PANE_ITEMS = Array.from({length: 60}, (_, i) => `<p id="b${i}">Box paragraph ${i} explains one more idea about reading.</p>`).join('');
// A 200 px scrolling box in a 720 px window. The box shows four blocks; the range holds the box and
// two box heights below it.
const PANE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;font:16px/24px system-ui}#pane{height:200px;overflow:auto;padding:0 16px}#pane p{margin:0;padding:0 0 26px}</style></head><body><div id="pane">${PANE_ITEMS}</div></body></html>`;

for (const start of ['top', 'scrolled']) {
  test(`inside a scrolling box smaller than the window, a scroll up requests only the blocks that show in the box (box ${start === 'top' ? 'at its top' : 'scrolled before the start'})`, async () => {
    const shown = () => { const box = document.querySelector('#pane').getBoundingClientRect(); return Array.from(document.querySelectorAll('#pane p'), p => { const {top, bottom} = p.getBoundingClientRect(); return Math.min(bottom, box.bottom) > Math.max(top, box.top); }); };
    const page = await openFixture(PANE, {width: 1000, height: 720});
    try {
      if (start === 'scrolled') {
        // The box has its own scroll position before the translator starts.
        await page.evaluate(() => { document.querySelector('#pane').scrollTop = 1500; });
        await nextFrame(page);
      }
      await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
      await settle(page);
      if (start === 'top') {
        // Far down first, then back up.
        await page.evaluate(() => { document.querySelector('#pane').scrollTop = 2400; });
        await settle(page);
      }
      const before = new Set(await requestedNumbers(page));
      // A jump up to untranslated blocks, so that the box and the two box heights below hold only
      // blocks that were never requested.
      const target = await page.evaluate(sent => {
        const pane = document.querySelector('#pane');
        const blocks = [...pane.querySelectorAll('p')];
        // Top of the box content on the screen; a block's place in the content is measured from it.
        const origin = pane.getBoundingClientRect().top - pane.scrollTop;
        const place = p => p.getBoundingClientRect().top - origin;
        const free = blocks.findIndex((p, i) => i > 0 && place(p) < pane.scrollTop
          && blocks.slice(i, i + 14).every((_, j) => !sent.includes(i + j)));
        if (free > 0) pane.scrollTop = place(blocks[free]);
        return free;
      }, [...before]);
      assert.ok(target > 0, `${start}: the box has untranslated blocks above`);
      const visible = await page.evaluate(shown);
      await page.evaluate(recordPlaces, ['b', '#pane']);
      await settle(page);
      const places = (await page.evaluate(() => window.__lens.places)).flat();
      const later = places.map(place => place.i);
      assert.ok(later.length > 0, `${start}: the blocks that show in the box are requested`);
      assert.deepEqual(later.filter(i => !visible[i]), [], `${start}: after the scroll up only blocks that show in the 200 px box are requested`);
    } finally { await page.close(); }
  });
}

// Lines for a scrolling box at the top of a 720 px window. Every block is one 30 px line, so a
// 120 px box shows four blocks.
const BORDERED_ITEMS = Array.from({length: 80}, (_, i) => `<p id="c${i}">Bordered box line ${i} about reading.</p>`).join('');

// A jump up in boxes whose content shows in only a part of their outer box: a 120 px box with a
// 50 px bottom border, which covers the place of the two blocks after the four it shows, the same
// box scaled from its top left corner to half or twice its size, with the border scaled too, the
// same box inside a page scaled to half its size, and a box with a 30 px horizontal scrollbar under
// its content. tops are the screen tops of c33-c35 after the jump; the box shows its content down
// to the screen y "shows". Headless Chrome hides scrollbars unless it starts without
// --hide-scrollbars.
const CLIPPED_BOXES = [
  {name: 'with a bottom border', css: '#pane{height:120px;overflow:auto;border-bottom:50px solid #ccc}',
    outer: 170, clientHeight: 120, shows: 120, tops: [90, 120, 150], expected: [30, 31, 32, 33]},
  {name: 'scaled to half its size', css: '#pane{height:120px;overflow:auto;border-bottom:50px solid #ccc;transform:scale(0.5);transform-origin:0 0}',
    outer: 85, clientHeight: 120, shows: 60, tops: [45, 60, 75], expected: [30, 31, 32, 33]},
  {name: 'scaled to twice its size', css: '#pane{height:120px;overflow:auto;border-bottom:50px solid #ccc;transform:scale(2);transform-origin:0 0}',
    outer: 340, clientHeight: 120, shows: 240, tops: [180, 240, 300], expected: [30, 31, 32, 33]},
  {name: 'inside a page scaled to half its size', css: 'body{transform:scale(0.5);transform-origin:0 0}#pane{height:120px;overflow:auto;border-bottom:50px solid #ccc}',
    outer: 85, clientHeight: 120, shows: 60, tops: [45, 60, 75], expected: [30, 31, 32, 33]},
  {name: 'with a horizontal scrollbar', css: '#pane{height:110px;overflow:auto}#pane::-webkit-scrollbar{height:30px;width:30px;background:#ccc}#pane p{width:1500px}',
    outer: 110, clientHeight: 80, shows: 80, tops: [90, 120, 150], expected: [30, 31, 32], scrollbars: true},
];

for (const {name, css, outer, clientHeight, shows, tops, expected, scrollbars} of CLIPPED_BOXES) {
  test(`after a scroll up, only blocks inside the scrolling area of a box ${name} are requested`, async () => {
    const using = scrollbars ? await chromium.launch({ignoreDefaultArgs: ['--hide-scrollbars']}) : browser;
    const page = await openFixture(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;font:16px/30px system-ui}#pane p{margin:0;white-space:nowrap}${css}</style></head><body><div id="pane">${BORDERED_ITEMS}</div></body></html>`, {width: 1000, height: 720, using});
    try {
      // The box is scrolled down before the start, so no translation lands above c30 and every
      // block up to there keeps its 30 px.
      await page.evaluate(() => { document.querySelector('#pane').scrollTop = 2000; });
      await nextFrame(page);
      await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
      await settle(page);
      const before = await requestedNumbers(page);
      // A jump up that puts c30 at the top of the box.
      const geometry = await page.evaluate(() => {
        const pane = document.querySelector('#pane');
        pane.scrollTop = 900;
        const top = id => document.getElementById(id).getBoundingClientRect().top;
        const rect = pane.getBoundingClientRect();
        // The bottom of the scrolling area on the screen. The box may be scaled, so the layout
        // size is scaled by the size on the screen.
        const shows = rect.top + (pane.clientTop + pane.clientHeight) * rect.height / pane.offsetHeight;
        return {outer: rect.bottom, clientHeight: pane.clientHeight, shows, tops: [top('c33'), top('c34'), top('c35')]};
      });
      assert.deepEqual(geometry, {outer, clientHeight, shows, tops}, `the box ends at ${outer} px and shows its content down to ${shows} px`);
      for (let i = 30; i < 46; i++) assert.ok(!before.includes(i), `c${i} was not requested before the scroll up`);
      await settle(page);
      const later = (await requestedNumbers(page)).slice(before.length);
      assert.deepEqual(later, expected,'only the blocks that show in the scrolling area of the box are requested');
    } finally {
      await page.close();
      if (using !== browser) await using.close();
    }
  });
}

test('a #fragment change keeps translations and a new path clears them', async () => {
  const page = await openFixture(ARTICLE);
  try {
    await translatePage(page);
    const count = () => page.evaluate(() => document.querySelectorAll('[data-local-lens-translation]').length);
    const before = await count();
    await page.evaluate(() => { location.hash = 'lead'; });
    await page.waitForTimeout(900);
    assert.equal(await count(), before);
    await page.evaluate(() => history.pushState({}, '', '/next-article'));
    await page.waitForTimeout(900);
    assert.equal(await count(), 0);
    await page.evaluate(() => document.body.append(document.createElement('div')));
    await page.waitForTimeout(900);
    assert.equal(await count(), 0, 'cached text is not written onto the new path');
  } finally { await page.close(); }
});

test('the selection card sits under the last selected line, does not move page content and scrolls with it', async () => {
  const page = await openFixture(ARTICLE, {width: 1280, height: 600});
  try {
    const boxes = () => page.evaluate(() => ['lead', 'indent', 'quote'].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return [Math.round(r.top + scrollY), Math.round(r.height)]; }));
    const before = await boxes();
    const line = await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('lead'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      const rects = Array.from(range.getClientRects()).filter(r => r.width);
      const last = rects.at(-1);
      return {bottom: last.bottom + scrollY, left: last.left};
    });
    await page.waitForFunction(() => !window.__lens.shadow.getElementById('selectionActions').hidden);
    await page.evaluate(() => window.__lens.shadow.getElementById('selection').click());
    await page.waitForFunction(() => window.__lens.shadows[1]?.getElementById('cardSave') && !window.__lens.shadows[1].getElementById('cardSave').hidden);
    const card = () => page.evaluate(() => { const r = window.__lens.shadows[1].querySelector('.card').getBoundingClientRect(); return {top: r.top + scrollY, left: r.left, right: r.right}; });
    const placed = await card();
    assert.ok(placed.top >= line.bottom - 1 && placed.top <= line.bottom + 16, `card top ${placed.top} should be just below the line bottom ${line.bottom}`);
    assert.ok(placed.right <= 1280, 'card stays inside the viewport');
    assert.deepEqual(await boxes(), before, 'the card must not move page content');
    await page.evaluate(() => scrollBy(0, 120));
    assert.ok(Math.abs((await card()).top - placed.top) < 1, 'card keeps its document position while scrolling');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.__lens.shadows[1].querySelector('.card').hidden), true);
  } finally { await page.close(); }
});

test('real mouse clicks on the panel keep the page selection and its actions', async () => {
  const page = await openFixture(ARTICLE, {width: 1280, height: 700});
  try {
    await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById('indent'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await page.waitForFunction(() => !window.__lens.shadow.getElementById('selectionActions').hidden);
    const header = await page.evaluate(() => { const r = window.__lens.shadow.querySelector('header strong').getBoundingClientRect(); return {x: r.left + 10, y: r.top + r.height / 2}; });
    await page.mouse.click(header.x, header.y);
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => window.__lens.shadow.getElementById('selectionActions').hidden), false, 'clicking the panel header keeps the selection actions');
    const button = await page.evaluate(() => { const r = window.__lens.shadow.getElementById('selection').getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; });
    await page.mouse.click(button.x, button.y);
    await page.waitForFunction(() => window.__lens.sent.some(m => m.action === 'translate'));
    const sent = (await page.evaluate(() => window.__lens.sent)).find(m => m.action === 'translate');
    assert.match(sent.texts[0], /^When a sentence feels difficult/);
  } finally { await page.close(); }
});

test('a failed batch keeps the translations already shown and the switch stays on', async () => {
  const paragraphs = Array.from({length: 30}, (_, i) => `<p id="f${i}">Paragraph number ${i} of an article that keeps going.</p>`).join('');
  const page = await openFixture(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;padding:24px;font:16px/1.6 system-ui}p{margin:0 0 16px}</style></head><body>${paragraphs}</body></html>`);
  try {
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage;
      let translateCalls = 0;
      chrome.runtime.sendMessage = async message => {
        if (message.action === 'translate' && ++translateCalls === 2) throw new Error('模型不可用');
        return send(message);
      };
    });
    await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
    await page.waitForFunction(() => window.__lens.sent.filter(m => m.action === 'translate').length >= 1);
    await settle(page);
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-local-lens-translation]').length), 3, 'the first batch stays on the page');
    assert.equal(await page.evaluate(() => window.__lens.shadow.getElementById('translate').getAttribute('aria-pressed')), 'true', 'the switch stays on');
  } finally { await page.close(); }
});

test('retry after a failed batch drops the translation of a block that the page hid in the meantime', async () => {
  const paragraphs = Array.from({length: 30}, (_, i) => `<p id="f${i}">Paragraph number ${i} of an article that keeps going.</p>`).join('');
  const page = await openFixture(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;padding:24px;font:16px/1.6 system-ui}p{margin:0 0 16px}</style></head><body>${paragraphs}</body></html>`);
  try {
    await page.evaluate(() => {
      const send = chrome.runtime.sendMessage;
      let translateCalls = 0;
      chrome.runtime.sendMessage = async message => {
        if (message.action === 'translate' && ++translateCalls === 2) throw new Error('模型不可用');
        return send(message);
      };
    });
    const progress = () => page.evaluate(() => window.__lens.shadow.getElementById('progress').textContent);
    await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
    await page.waitForFunction(() => window.__lens.sent.filter(m => m.action === 'translate').length >= 1);
    await settle(page);
    assert.ok(await page.evaluate(() => document.querySelector('#f0 [data-local-lens-translation]')), 'f0 shows its translation before the failure');
    // The page hides a translated block while the translator waits in the error state.
    await page.evaluate(() => { document.getElementById('f0').hidden = true; });
    await page.evaluate(() => window.__lens.shadow.getElementById('retry').click());
    await settle(page);
    assert.equal(await page.evaluate(() => document.querySelector('#f0 [data-local-lens-translation]')), null, 'the hidden block shows no translation');
    assert.equal(await progress(), '29/29', 'the hidden block is not counted');
  } finally { await page.close(); }
});

test('resume after a pause drops the translation of the only block when the page hid it during the pause', async () => {
  const page = await openFixture('<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><p id="only">The only paragraph of the page.</p></body></html>');
  try {
    // The panel has no pause control, so the test drives a translator of its own.
    const result = await page.evaluate(async () => {
      const states = [];
      const translator = LocalLensPageTranslator.create({translate: async texts => texts.map(text => '译 ' + text), onState: state => states.push(state)});
      const shown = () => Boolean(document.querySelector('#only [data-local-lens-translation]'));
      const counts = () => [states.at(-1).done, states.at(-1).total];
      translator.start();
      for (let i = 0; i < 100 && !shown(); i++) await new Promise(resolve => setTimeout(resolve, 20));
      const before = {shown: shown(), counts: counts()};
      translator.pause();
      document.getElementById('only').hidden = true;
      translator.start();
      await new Promise(resolve => setTimeout(resolve, 500));
      const after = {shown: shown(), counts: counts()};
      translator.stop();
      return {before, after};
    });
    assert.deepEqual(result.before, {shown: true, counts: [1, 1]});
    assert.deepEqual(result.after, {shown: false, counts: [0, 0]}, 'the hidden block shows no translation and is not counted');
  } finally { await page.close(); }
});

test('the reader panel is compact: one-line title, no divider, at most 300 px wide and its controls at most 160 px tall while translating', async () => {
  for (const colorScheme of ['light', 'dark']) {
    const page = await openFixture(ARTICLE);
    try {
      await page.emulateMedia({colorScheme});
      await translatePage(page);
      await page.evaluate(() => { window.__lens.shadow.getElementById('meta').textContent = 'deepseek-flash · 简体中文'; });
      const box = await page.evaluate(() => {
        const shadow = window.__lens.shadow, rect = element => element.getBoundingClientRect();
        const title = shadow.querySelector('header strong');
        const buttons = [...shadow.querySelectorAll('button')].filter(element => element.getClientRects().length && !element.closest('#selectionActions'))
          .map(element => [element.id || element.dataset.tab || element.textContent.trim(), rect(element)])
          .filter(([, r]) => r.width < 40 || r.height < 40).map(([name, r]) => `${name} ${r.width}x${r.height}`);
        const nav = shadow.querySelector('nav');
        // The notice under the controls (for example skipped paragraphs) is measured apart.
        return {panel: rect(shadow.querySelector('.panel')), controlsHeight: rect(shadow.querySelector('main')).bottom - rect(shadow.querySelector('.panel')).top, title: rect(title), lineHeight: parseFloat(getComputedStyle(title).lineHeight),
          divider: getComputedStyle(nav).borderTopWidth, small: buttons};
      });
      assert.ok(box.panel.width <= 300, `${colorScheme}: panel is ${box.panel.width}px wide`);
      assert.ok(box.controlsHeight <= 160, `${colorScheme}: panel controls are ${box.controlsHeight}px tall`);
      assert.ok(box.title.height <= box.lineHeight + 1, `${colorScheme}: the title wraps (${box.title.height}px)`);
      assert.equal(box.divider, '0px', colorScheme);
      assert.deepEqual(box.small, [], colorScheme);
      await page.screenshot({animations: 'disabled', path: join(shotDir, `reader-panel-${colorScheme}.png`), clip: {x: box.panel.x - 8, y: box.panel.y - 8, width: box.panel.width + 16, height: box.panel.height + 16}});
      // Folded with a long model name, the panel is never wider than when it is open.
      const folded = await page.evaluate(async () => {
        const shadow = window.__lens.shadow;
        shadow.getElementById('meta').textContent = 'gpt-4.1-mini-2025-04-14 · Bahasa Indonesia';
        shadow.getElementById('fold').click();
        await new Promise(resolve => requestAnimationFrame(resolve));
        const rect = shadow.querySelector('.panel').getBoundingClientRect();
        shadow.getElementById('fold').click();
        return {width: rect.width, right: rect.right, left: rect.left};
      });
      assert.ok(folded.width <= 296 && folded.left >= 0 && folded.right <= 1280, `${colorScheme}: folded panel is ${folded.width}px wide`);
      // Inside a group, items sit at most half as far apart as the groups themselves.
      const gaps = await page.evaluate(() => {
        const shadow = window.__lens.shadow, gap = selector => parseFloat(getComputedStyle(shadow.querySelector(selector)).rowGap) || 0;
        return {main: gap('main'), controls: gap('.controls'), tab: gap('[role=tabpanel]'), notes: gap('#noteList')};
      });
      for (const inner of ['controls', 'tab', 'notes']) assert.ok(gaps.main >= 2 * gaps[inner], `${colorScheme}: ${inner} gap ${gaps[inner]} vs panel gap ${gaps.main}`);
    } finally { await page.close(); }
  }
});
