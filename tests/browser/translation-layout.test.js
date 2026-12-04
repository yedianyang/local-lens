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
const STUB = `(() => {
  const lens = window.__lens = {sent: [], inflight: 0, shadow: null, shadows: []};
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(options) { const shadow = attach.call(this, options); if (!lens.shadow) lens.shadow = shadow; lens.shadows.push(shadow); return shadow; };
  const fake = text => { const unit = '这是用于检查排版的中文译文，'; let out = ''; while (out.length < Math.max(6, Math.round(text.length * 0.55))) out += unit; return out.slice(0, -1) + '。'; };
  window.chrome = {storage: {local: {async get() { return {targetLanguage: '简体中文'}; }}}, runtime: {id: 'layout-test', onMessage: {addListener() {}}, connect() { throw new Error('ports are not stubbed'); }, async sendMessage(message) {
    lens.sent.push(JSON.parse(JSON.stringify(message))); lens.inflight++;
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

async function openFixture(html, {width = 1280, height = 900} = {}) {
  const page = await browser.newPage({viewport: {width, height}});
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

async function translatePage(page) {
  await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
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

test('paragraphs on screen are translated before paragraphs far away', async () => {
  const paragraphs = Array.from({length: 80}, (_, i) => `<p id="n${i}">Paragraph number ${i} of a long article that keeps going.</p>`).join('');
  const page = await openFixture(`<!doctype html><html lang="en"><head><meta charset="utf-8"><style>body{margin:0;padding:24px;font:16px/1.6 system-ui}p{margin:0 0 40px}</style></head><body>${paragraphs}</body></html>`, {width: 1000, height: 600});
  try {
    await page.evaluate(() => document.getElementById('n60').scrollIntoView());
    await page.evaluate(() => window.__lens.shadow.getElementById('translate').click());
    await page.waitForFunction(() => window.__lens.sent.some(m => m.action === 'translate'));
    const first = (await page.evaluate(() => window.__lens.sent)).find(m => m.action === 'translate');
    assert.ok(first.texts.some(text => text.includes('number 60 ')), 'the first request includes the paragraph on screen');
    assert.ok(!first.texts.some(text => text.includes('number 0 ')), 'the first request does not start at the top of the page');
    await settle(page);
  } finally { await page.close(); }
});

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
