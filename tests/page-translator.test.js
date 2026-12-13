import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
import fakeIO from './helpers/fake-intersection-observer.cjs';
import windowClock from './helpers/window-clock.cjs';
import sourceReads from './helpers/source-reads.cjs';

const read = name => readFileSync(new URL('../extension/' + name, import.meta.url), 'utf8');
const core = read('core.js');
const extract = read('dom-extract.js');
const engine = read('page-translator.js');
const turn = () => new Promise(resolve => setTimeout(resolve, 0));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
// After our inserts the next batch waits for a frame, which the fake observer runs in the next task,
// and for the task after that one.
const nextBatch = async () => { for (let i = 0; i < 3; i++) await turn(); };
// Lets a round with a model that answers at once send and show all of its batches.
const settle = async () => { for (let i = 0; i < 30; i++) await turn(); };

function fixture(html, translate = async texts => texts.map(text => '译 ' + text), options = {}) {
  const dom = new JSDOM(html, {url: 'https://example.com/article', runScripts: 'outside-only', pretendToBeVisual: true});
  const w = dom.window;
  w.HTMLElement.prototype.getClientRects = () => [{}];
  const io = fakeIO.install(w);
  w.eval(core);
  w.eval(extract);
  // The number of sourceOf calls shows whether a change caused a scan.
  const reads = sourceReads.install(w);
  w.eval(engine);
  const requests = [];
  const states = [];
  const translator = w.LocalLensPageTranslator.create({
    translate: (texts, signal, language) => {
      requests.push({texts: Array.from(texts), signal, language});
      return translate(texts, signal, language);
    },
    onState: state => states.push(state),
    ...options,
  });
  return {
    w, io, translator, requests, states,
    reads: reads.total,
    readsOf: reads.of,
    sent: () => requests.flatMap(request => request.texts),
    translationOf: id => w.document.getElementById(id).querySelector('[data-local-lens-translation]'),
    close() {
      translator.stop();
      w.close();
    },
  };
}

test('langFor maps settings names to BCP 47 tags and leaves unclear names empty', () => {
  const f = fixture('');
  try {
    const {langFor} = f.w.LocalLensPageTranslator;
    assert.equal(langFor('简体中文'), 'zh-CN');
    assert.equal(langFor('繁體中文'), 'zh-TW');
    assert.equal(langFor('English'), 'en');
    assert.equal(langFor('日本語'), 'ja');
    assert.equal(langFor('pt-BR'), 'pt-br');
    assert.equal(langFor('Klingon'), '');
    assert.equal(langFor(''), '');
  } finally {
    f.close();
  }
});

test('source text keeps inline code, turns <br> into a line break and leaves out hidden and non-text content', async () => {
  const f = fixture(`
    <p id="code">Call <code>fetch()</code> and press <kbd>Enter</kbd> <svg><text>ICON</text></svg>now.</p>
    <p id="br">First line<br>Second line</p>
    <p id="hidden">Shown <span hidden>HIDDENATTR</span><span style="display:none">NONE</span><span style="visibility:hidden">INVISIBLE</span>words</p>
    <p id="script">Text <script>SCRIPT</script><style>.x{}</style><noscript>NOSCRIPT</noscript><template>TEMPLATE</template>here</p>
    <p id="onlycode"><code>secret code</code></p>
  `);
  try {
    f.translator.start();
    await settle();
    assert.deepEqual(f.sent(), [
      'Call fetch() and press Enter now.',
      'First line\nSecond line',
      'Shown words',
      'Text here',
    ]);
  } finally {
    f.close();
  }
});

test('reading blocks: generic containers need sentences; code blocks, navigation, menus and buttons are not translated', async () => {
  const f = fixture(`
    <div id="prose">A reader comment written directly inside a div element, with a <a href="#">link</a> inside.</div>
    <div id="label">Sign in</div>
    <table><tr><td id="cell">This table cell holds a complete sentence of text.</td><td id="num">42 items</td></tr></table>
    <dl><dt id="term">Term</dt><dd id="definition">The meaning of the term in a full sentence.</dd></dl>
    <pre id="pre">const value = compute(input);</pre>
    <nav><p id="nav">Navigation paragraph text</p></nav>
    <ul role="menu"><li id="menu">Menu entry text here</li></ul>
    <p id="button">Click <button>Copy</button> to copy the text.</p>
    <section id="outer"><p id="inner">Inner paragraph text.</p></section>
  `);
  try {
    f.translator.start();
    await settle();
    assert.deepEqual(f.sent(), [
      'A reader comment written directly inside a div element, with a link inside.',
      'This table cell holds a complete sentence of text.',
      'Term',
      'The meaning of the term in a full sentence.',
      'Inner paragraph text.',
    ]);
    for (const id of ['label', 'num', 'pre', 'nav', 'menu', 'button', 'outer']) {
      assert.equal(f.w.document.getElementById(id).querySelector(':scope > [data-local-lens-translation]'), null, id);
    }
  } finally {
    f.close();
  }
});

test('only blocks whose translation would be clipped or hidden are skipped', async () => {
  const f = fixture(`
    <div style="height:100%"><p id="percentRoot">Inside a full height root.</p></div>
    <div style="overflow:hidden"><p id="autoWrapper">Inside an automatic height wrapper.</p></div>
    <div style="position:fixed;top:0;bottom:0;overflow:auto"><p id="fixedScroller">Inside a fixed scrolling shell.</p></div>
    <div style="height:30px;overflow:hidden"><p id="cropped">Inside a cropped box.</p></div>
    <div style="max-height:3em;overflow:hidden"><p id="maxCropped">Inside a max-height box.</p></div>
    <p id="clamp" style="-webkit-line-clamp:2">Line clamped text.</p>
    <p id="ellipsis" style="white-space:nowrap;text-overflow:ellipsis;overflow:hidden">Single line with ellipsis.</p>
    <p id="flex" style="display:flex">Flex source text.</p>
    <p id="grid" style="display:grid">Grid source text.</p>
  `);
  try {
    f.translator.start();
    await turn();
    for (const id of ['percentRoot', 'autoWrapper', 'fixedScroller']) assert.ok(f.translationOf(id), id);
    for (const id of ['cropped', 'maxCropped', 'clamp', 'ellipsis', 'flex', 'grid']) assert.equal(f.translationOf(id), null, id);
    assert.equal(f.states.at(-1).skipped, 6);
  } finally {
    f.close();
  }
});

test('the translation inherits the block typography and uses the source line-height ratio', async () => {
  const f = fixture('<p id="p" style="font-size:20px;line-height:30px;text-align:center">Centered text</p>');
  try {
    f.translator.setLanguage('简体中文');
    f.translator.start();
    await turn();
    const node = f.translationOf('p');
    assert.equal(node.lang, 'zh-CN');
    assert.equal(node.style.getPropertyValue('line-height'), '1.5');
    for (const property of ['text-align', 'font-family', 'font-weight', 'letter-spacing', 'writing-mode']) {
      assert.equal(node.style.getPropertyValue(property), 'inherit', property);
      assert.equal(node.style.getPropertyPriority(property), 'important', property);
    }
    // Translations are 2px larger than the original text.
    assert.equal(node.style.getPropertyValue('font-size'), 'calc(1em + 2px)');
    assert.equal(node.parentElement.id, 'p');
  } finally {
    f.close();
  }
});

test('only blocks in range are requested: on screen first, then the two screens below, each in document order', async () => {
  const html = Array.from({length: 30}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html);
  try {
    f.w.innerHeight = 800;
    // p10-p14 are on screen, p15-p19 and p5 sit in the two screens below, the rest is far away.
    const topOf = i => i === 5 ? 1500 : i < 10 ? -5000 + i * 100 : i < 15 ? (i - 10) * 150 : i < 20 ? 900 + (i - 15) * 200 : 4000 + i * 100;
    const measured = new Set();
    f.w.HTMLElement.prototype.getBoundingClientRect = function() {
      measured.add(this.id);
      const top = topOf(Number(this.id.slice(1)));
      return {top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: top};
    };
    const inRange = [5, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
    f.io.setDefault(false);
    f.translator.start();
    await turn();
    assert.equal(f.requests.length, 0, 'nothing is in range yet');
    // Reported in reverse document order: the order of the reports must not decide the order of requests.
    f.io.enter(inRange.slice().reverse().map(i => f.w.document.getElementById('p' + i)));
    await settle();
    assert.deepEqual(f.requests[0].texts, ['Paragraph 10', 'Paragraph 11', 'Paragraph 12']);
    assert.deepEqual(f.sent(), [10, 11, 12, 13, 14, 5, 15, 16, 17, 18, 19].map(i => 'Paragraph ' + i));
    for (const i of inRange) assert.ok(f.translationOf('p' + i), 'p' + i);
    for (let i = 0; i < 30; i++) {
      if (inRange.includes(i)) continue;
      assert.equal(f.translationOf('p' + i), null, 'p' + i);
      assert.equal(measured.has('p' + i), false, 'p' + i + ' is out of range and is not measured');
    }
  } finally {
    f.close();
  }
});

test('translation starts before the page has a body or a root element, and a replaced body is translated', async () => {
  const noBody = fixture('');
  try {
    const doc = noBody.w.document;
    doc.body.remove();
    noBody.translator.start();
    await turn();
    assert.equal(noBody.translator.state, 'on');
    const body = doc.createElement('body');
    body.innerHTML = '<p id="late">Paragraph parsed after the start.</p>';
    doc.documentElement.append(body);
    await turn();
    assert.deepEqual(noBody.sent(), ['Paragraph parsed after the start.']);
    assert.equal(noBody.translationOf('late').textContent, '译 Paragraph parsed after the start.');
  } finally {
    noBody.close();
  }
  const f = fixture('');
  try {
    const doc = f.w.document;
    doc.documentElement.remove();
    assert.equal(doc.documentElement, null);
    f.translator.start();
    await turn();
    assert.equal(f.translator.state, 'on');
    assert.equal(f.requests.length, 0);
    // The parser creates the root element first and the body later.
    const root = doc.createElement('html');
    doc.append(root);
    await turn();
    root.append(doc.createElement('head'));
    const body = doc.createElement('body');
    body.innerHTML = '<p id="first">Paragraph in the first body.</p>';
    root.append(body);
    await turn();
    assert.deepEqual(f.sent(), ['Paragraph in the first body.']);
    assert.equal(f.translationOf('first').textContent, '译 Paragraph in the first body.');
    // A page script swaps the whole body.
    const first = doc.getElementById('first');
    const next = doc.createElement('body');
    next.innerHTML = '<p id="second">Paragraph in the new body.</p>';
    root.replaceChild(next, body);
    await turn();
    assert.deepEqual(f.sent(), ['Paragraph in the first body.', 'Paragraph in the new body.']);
    assert.equal(f.translationOf('second').textContent, '译 Paragraph in the new body.');
    assert.equal(f.io.observed().includes(first), false, 'blocks of the removed body are not observed any more');
    assert.equal(f.states.at(-1).done, 1);
  } finally {
    f.close();
  }
});

test('a block that only touches the range has no intersection area and is not in range', async () => {
  const f = fixture('<p id="inside">Paragraph inside the range.</p><p id="edge">Paragraph on the range edge.</p><p id="line">Paragraph with no width.</p>');
  try {
    const $ = id => f.w.document.getElementById(id);
    f.io.setDefault(false);
    f.translator.start();
    await turn();
    f.io.enter([$('edge')], {intersectionRatio: 0, intersectionRect: {height: 0, bottom: 0}});
    f.io.enter([$('line')], {intersectionRatio: 0, intersectionRect: {width: 0, right: 0}});
    await turn();
    assert.equal(f.requests.length, 0, 'blocks that only touch the range are not requested');
    f.io.enter([$('inside')], {intersectionRatio: 0.5});
    await turn();
    assert.deepEqual(f.sent(), ['Paragraph inside the range.']);
    assert.equal(f.translationOf('edge'), null);
    assert.equal(f.translationOf('line'), null);
  } finally {
    f.close();
  }
});

test('the range reaches two screens below: scrollMargin when the browser has it, rootMargin otherwise', async () => {
  const f = fixture('<p>Paragraph</p>');
  try {
    f.io.supportsScrollMargin(true);
    f.translator.start();
    let options = f.io.options();
    assert.equal(options.scrollMargin, '0px 0px 200% 0px');
    assert.equal('rootMargin' in options, false, 'both margins together widen the range far past three screens');
    assert.ok([].concat(options.threshold).every(value => value > 0 && value < 0.001), 'a small positive threshold');
    f.translator.stop();
    f.io.supportsScrollMargin(false);
    f.translator.start();
    options = f.io.options();
    assert.equal(options.rootMargin, '0px 0px 200% 0px');
    assert.equal('scrollMargin' in options, false);
  } finally {
    f.close();
  }
});

test('after the window height changes, the on-screen order uses the new height without a restart', async () => {
  const f = fixture('<p id="a1">Lower first block.</p><p id="b1">Upper first block.</p><p id="a2">Lower second block.</p><p id="b2">Upper second block.</p>');
  try {
    const $ = id => f.w.document.getElementById(id);
    f.w.innerHeight = 800;
    // a blocks sit 1000px down, b blocks 100px down.
    f.w.HTMLElement.prototype.getBoundingClientRect = function() {
      const top = this.id.startsWith('a') ? 1000 : 100;
      return {top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: top};
    };
    f.io.setDefault(false);
    f.translator.start();
    await turn();
    f.io.enter([$('a1'), $('b1')]);
    await turn();
    assert.deepEqual(f.requests[0].texts, ['Upper first block.', 'Lower first block.']);
    // The window grows. The lower blocks are on screen now, so document order decides.
    f.w.innerHeight = 1200;
    f.io.enter([$('a2'), $('b2')]);
    await turn();
    assert.deepEqual(f.requests[1].texts, ['Lower second block.', 'Upper second block.']);
  } finally {
    f.close();
  }
});

test('a single block taller than three screens is translated while it intersects the range', async () => {
  const f = fixture('<p id="tall">A very tall block of text.</p><p id="far">A block far below.</p>');
  try {
    f.w.innerHeight = 800;
    f.w.HTMLElement.prototype.getBoundingClientRect = function() {
      const [top, bottom] = this.id === 'tall' ? [-1500, 4000] : [9000, 9020];
      return {top, bottom, left: 0, right: 100, width: 100, height: bottom - top, x: 0, y: top};
    };
    f.io.setDefault(false);
    f.translator.start();
    await turn();
    f.io.enter([f.w.document.getElementById('tall')], {intersectionRatio: 0.44, intersectionRect: {top: 0, bottom: 2400, height: 2400}});
    await turn();
    assert.deepEqual(f.sent(), ['A very tall block of text.']);
    assert.equal(f.translationOf('tall').textContent, '译 A very tall block of text.');
    assert.equal(f.translationOf('far'), null);
  } finally {
    f.close();
  }
});

test('an empty block in range that gets its text later is translated', async () => {
  const f = fixture('<p id="empty"></p><p id="full">Paragraph with text.</p>');
  try {
    const empty = f.w.document.getElementById('empty');
    // An empty block has no area. The browser reports it once as intersecting with ratio 1 and
    // reports nothing more when text gives it a size.
    const flat = {height: 0, bottom: 0};
    f.io.enter([empty], {intersectionRatio: 1, intersectionRect: flat, boundingClientRect: flat});
    f.translator.start();
    await turn();
    assert.deepEqual(f.sent(), ['Paragraph with text.']);
    const clock = windowClock.install(f.w);
    empty.textContent = 'Text that arrived later.';
    // The text gives the block a box inside the range. The browser reports that only to a new observe().
    f.io.set([empty], true);
    await clock.advance(1000);
    assert.deepEqual(f.sent(), ['Paragraph with text.', 'Text that arrived later.']);
    assert.equal(f.translationOf('empty').textContent, '译 Text that arrived later.');
  } finally {
    f.close();
  }
});

test('a block with text but no width that only touches the range is not requested', async () => {
  const f = fixture('<p id="flat" style="width:0;white-space:nowrap">Paragraph with text and no width.</p><p id="next">Paragraph inside the range.</p>');
  try {
    const $ = id => f.w.document.getElementById(id);
    f.io.setDefault(false);
    f.translator.start();
    await turn();
    // At the bottom edge of the range the browser reports the block as intersecting, with ratio 1
    // because the block has no area, and an intersection with no area.
    const none = {width: 0, height: 0, right: 0, bottom: 0};
    f.io.enter([$('flat')], {intersectionRatio: 1, intersectionRect: none, boundingClientRect: {width: 0, right: 0}});
    await turn();
    assert.equal(f.requests.length, 0, 'a block with no area in the range is not requested');
    f.io.enter([$('next')]);
    await turn();
    assert.deepEqual(f.sent(), ['Paragraph inside the range.']);
    assert.equal(f.translationOf('flat'), null);
  } finally {
    f.close();
  }
});

test('a block with no area waits until a change on a box around it gives it one', async () => {
  const f = fixture('<div id="wrap" class="closed"><p id="inner">Paragraph that shows when its box opens.</p></div>');
  try {
    const $ = id => f.w.document.getElementById(id);
    const flat = {width: 0, height: 0, right: 0, bottom: 0};
    f.io.setDefault(false);
    f.io.enter([$('inner')], {intersectionRatio: 1, intersectionRect: flat, boundingClientRect: flat});
    f.translator.start();
    await turn();
    assert.equal(f.requests.length, 0);
    // The box opens and the paragraph gets a size inside the range. The browser reports that only
    // to a new observe().
    f.io.set([$('inner')], true);
    $('wrap').className = 'open';
    await settle();
    assert.deepEqual(f.sent(), ['Paragraph that shows when its box opens.']);
  } finally {
    f.close();
  }
});

test('stop disconnects both observers and drops callbacks that arrive late', async () => {
  const f = fixture('<p id="a">First paragraph</p><p id="b">Second paragraph</p>');
  // Mutation observers that observe something and were not disconnected since.
  const live = new Set();
  const proto = f.w.MutationObserver.prototype;
  const {observe, disconnect} = proto;
  proto.observe = function(...args) {
    live.add(this);
    return observe.apply(this, args);
  };
  proto.disconnect = function() {
    live.delete(this);
    return disconnect.call(this);
  };
  try {
    f.translator.start();
    assert.ok(live.size > 0);
    assert.ok(f.io.observed().length > 0);
    // The first report is still queued when stop() runs, and arrives afterwards.
    f.translator.stop();
    await turn();
    assert.equal(f.requests.length, 0, 'a report queued before stop is ignored');
    assert.deepEqual(f.io.observed(), []);
    assert.equal(live.size, 0);
    f.translator.start();
    await turn();
    assert.equal(f.requests.length, 1);
    const clock = windowClock.install(f.w);
    f.translator.stop();
    assert.deepEqual(f.io.observed(), []);
    assert.equal(live.size, 0);
    const added = f.w.document.createElement('p');
    added.textContent = 'Added after stop';
    f.w.document.body.append(added);
    f.io.enter(f.w.document.querySelectorAll('p'));
    await clock.advance(1000);
    assert.equal(f.requests.length, 1);
    assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length, 0);
  } finally {
    f.close();
  }
});

// Lays the blocks out one below the other, height px each, in the order of the number in their id,
// and moves them with window.scrollY. A block listed in fixed keeps that top on the screen.
function stack(f, height, fixed = {}) {
  f.w.HTMLElement.prototype.getBoundingClientRect = function() {
    const top = this.id in fixed ? fixed[this.id] : Number(this.id.replace(/\D/g, '')) * height - f.w.scrollY;
    return {top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top};
  };
}

// Scrolls the page to y and fires the scroll event that the browser fires at the document.
function scrollPage(f, y) {
  f.w.scrollY = y;
  f.w.document.dispatchEvent(new f.w.Event('scroll'));
}

// Scrolls a box to top. As in the browser, its scroll event does not bubble.
function scrollBox(f, box, top) {
  Object.defineProperty(box, 'scrollTop', {configurable: true, value: top});
  box.dispatchEvent(new f.w.Event('scroll'));
}

const blocks = (f, prefix, from, to) => Array.from({length: to - from}, (_, i) => f.w.document.getElementById(prefix + (from + i)));

test('a scroll scans once it has stopped for 300 ms, and measures the screen again although the range did not change', async () => {
  const f = fixture('<p id="a">First paragraph on screen.</p><p id="b">Second paragraph below the screen.</p>');
  try {
    const clock = windowClock.install(f.w);
    const $ = id => f.w.document.getElementById(id);
    f.w.innerHeight = 800;
    const tops = {a: 100, b: 1200};
    stack(f, 20, tops);
    f.w.scrollY = 3000;
    f.io.setDefault(false);
    f.translator.start();
    await clock.advance(0);
    // A scroll up brings both blocks into range: a on the screen, b below it.
    scrollPage(f, 2000);
    f.io.enter([$('a'), $('b')]);
    await clock.advance(299);
    assert.equal(f.reads(), 0, 'no scan before the scroll has stopped for 300 ms');
    assert.equal(f.requests.length, 0);
    await clock.advance(1);
    assert.deepEqual(f.sent(), ['First paragraph on screen.']);
    const read = f.reads();
    assert.ok(read > 0);
    // The range does not change, but the layout above b collapsed and b is on the screen now.
    tops.b = 500;
    scrollPage(f, 1990);
    await clock.advance(150);
    scrollPage(f, 1980);
    await clock.advance(299);
    assert.equal(f.reads(), read, 'every scroll event starts the 300 ms wait again');
    await clock.advance(1);
    assert.deepEqual(f.sent(), ['First paragraph on screen.', 'Second paragraph below the screen.']);
  } finally {
    f.close();
  }
});

test('after a jump up only blocks that came on the screen are requested, not the untranslated two screens below', async () => {
  const html = Array.from({length: 30}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html);
  try {
    const clock = windowClock.install(f.w);
    const names = (from, to) => Array.from({length: to - from}, (_, i) => 'Paragraph ' + (from + i));
    f.w.innerHeight = 800;
    // Blocks are 200px high: four fit on the screen, the range holds twelve.
    stack(f, 200);
    f.w.scrollY = 4000;
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'p', 20, 30));
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), names(20, 30));
    // Jump to the top. p0-p3 are on the screen, p4-p11 in the two screens below.
    scrollPage(f, 0);
    f.io.leave(blocks(f, 'p', 20, 30));
    f.io.enter(blocks(f, 'p', 0, 12));
    await clock.advance(300);
    assert.deepEqual(f.sent().slice(10), names(0, 4), 'only blocks on the screen are requested after a scroll up');
    // A scroll down requests the screen and the two screens below again.
    scrollPage(f, 200);
    f.io.leave(blocks(f, 'p', 0, 1));
    f.io.enter(blocks(f, 'p', 12, 13));
    await clock.advance(300);
    assert.deepEqual(f.sent().slice(14), names(4, 13));
  } finally {
    f.close();
  }
});

test('a scroll inside a scrolling box reaches the translator, each box keeps its own scroll position, and on screen means inside the box', async () => {
  const items = Array.from({length: 40}, (_, i) => `<p id="q${i}">Pane paragraph ${i}</p>`).join('');
  const f = fixture(`<div id="pane" style="position:fixed;height:400px;overflow:auto">${items}</div>`);
  try {
    const clock = windowClock.install(f.w);
    const pane = f.w.document.getElementById('pane');
    const names = list => list.map(i => 'Pane paragraph ' + i);
    const span = (from, to) => Array.from({length: to - from}, (_, i) => from + i);
    // The window is twice as high as the box. Only what shows inside the box is on the screen.
    f.w.innerHeight = 800;
    // Blocks are 100px high and move with the box, which holds four of them.
    f.w.HTMLElement.prototype.getBoundingClientRect = function() {
      const top = this === pane ? 0 : Number(this.id.slice(1)) * 100 - pane.scrollTop;
      const height = this === pane ? 400 : 100;
      return {top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top};
    };
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'q', 0, 12));
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), names(span(0, 12)));
    scrollBox(f, pane, 2000);
    f.io.leave(blocks(f, 'q', 0, 12));
    f.io.enter(blocks(f, 'q', 20, 32));
    await clock.advance(300);
    assert.deepEqual(f.sent().slice(12), names(span(20, 32)));
    // The page itself scrolls down in between. The box remembers its own position.
    scrollPage(f, 300);
    await clock.advance(300);
    // The box scrolls up: q10-q13 are on the screen, q12 and q13 have no translation yet.
    scrollBox(f, pane, 1000);
    f.io.leave(blocks(f, 'q', 22, 32));
    f.io.enter(blocks(f, 'q', 10, 20));
    await clock.advance(300);
    assert.deepEqual(f.sent().slice(24), names([12, 13]), 'a scroll up in the box requests only blocks on the screen');
    // The box scrolls down a little: the rest of its range is requested. q22 has its translation.
    scrollBox(f, pane, 1100);
    f.io.leave(blocks(f, 'q', 10, 11));
    f.io.enter(blocks(f, 'q', 22, 23));
    await clock.advance(300);
    assert.deepEqual(f.sent().slice(26), names(span(14, 20)));
  } finally {
    f.close();
  }
  // A box that has a scroll position before the start, and a box seen for the first time when it scrolls.
  const two = Array.from({length: 40}, (_, i) => `<p id="r${i}">Box paragraph ${i}</p>`).join('');
  const g = fixture(`<div id="early" style="height:400px;overflow:auto">${items}</div><div id="late" style="height:400px;overflow:auto">${two}</div>`);
  try {
    const clock = windowClock.install(g.w);
    const $ = id => g.w.document.getElementById(id);
    const early = $('early');
    const late = $('late');
    g.w.innerHeight = 800;
    // Both boxes sit at the top of the window, 400px high, with 100px blocks.
    g.w.HTMLElement.prototype.getBoundingClientRect = function() {
      const box = this.id === 'early' || this.id === 'late';
      const top = box ? 0 : Number(this.id.slice(1)) * 100 - (this.id[0] === 'q' ? early : late).scrollTop;
      const height = box ? 400 : 100;
      return {top, bottom: top + height, left: 0, right: 100, width: 100, height, x: 0, y: top};
    };
    Object.defineProperty(early, 'scrollTop', {configurable: true, value: 2000});
    g.io.setDefault(false);
    g.io.enter(blocks(g, 'q', 20, 32));
    g.translator.start();
    await clock.advance(0);
    assert.deepEqual(g.sent(), Array.from({length: 12}, (_, i) => 'Pane paragraph ' + (20 + i)));
    // A scroll up from the position the box had at the start: only q10-q13 show in the box.
    scrollBox(g, early, 1000);
    g.io.leave(blocks(g, 'q', 22, 32));
    g.io.enter(blocks(g, 'q', 10, 20));
    await clock.advance(300);
    assert.deepEqual(g.sent().slice(12), ['Pane paragraph 10', 'Pane paragraph 11', 'Pane paragraph 12', 'Pane paragraph 13']);
    // The other box was never in range, so its old position is unknown. Its first scroll counts as
    // a scroll up: only the blocks that show in it are requested.
    Object.defineProperty(late, 'scrollTop', {configurable: true, value: 500});
    late.dispatchEvent(new g.w.Event('scroll'));
    g.io.enter(blocks(g, 'r', 5, 17));
    await clock.advance(300);
    assert.deepEqual(g.sent().slice(16), ['Box paragraph 5', 'Box paragraph 6', 'Box paragraph 7', 'Box paragraph 8']);
  } finally {
    g.close();
  }
});

test('text and attribute changes out of range cause no scan; changes in range and on a wrapper of blocks in range do', async () => {
  const f = fixture('<main id="main"><p id="near">Paragraph in range.</p><p id="far">Paragraph <b id="bold">far</b> below the range.</p></main>');
  try {
    const $ = id => f.w.document.getElementById(id);
    f.io.setDefault(false);
    // The wrapper reaches into the range, as the wrapper of a page does.
    f.io.enter([$('main'), $('near')]);
    f.translator.start();
    await turn();
    assert.deepEqual(f.sent(), ['Paragraph in range.']);
    const clock = windowClock.install(f.w);
    await clock.advance(1500);
    let read = f.reads();
    $('far').firstChild.nodeValue = 'Changed paragraph ';
    $('bold').textContent = 'distant';
    $('far').append(' with more text.');
    $('far').style.color = 'red';
    $('bold').hidden = true;
    await clock.advance(1500);
    assert.equal(f.reads(), read, 'no scan for changes out of range');
    assert.equal(f.requests.length, 1);
    $('near').firstChild.nodeValue = 'Changed paragraph in range.';
    await clock.advance(1000);
    assert.ok(f.reads() > read, 'a text change in range scans');
    assert.deepEqual(f.sent(), ['Paragraph in range.', 'Changed paragraph in range.']);
    read = f.reads();
    f.w.document.body.style.fontSize = '20px';
    await clock.advance(1000);
    assert.ok(f.reads() > read, 'a style change on the body reaches the blocks in range');
  } finally {
    f.close();
  }
});

test('a page that keeps changing in range is scanned once a second, not more and not less', async () => {
  const f = fixture('<p id="live">Counter 0 of the live page.</p>');
  try {
    f.translator.start();
    await turn();
    const clock = windowClock.install(f.w);
    const live = f.w.document.getElementById('live');
    const perSecond = [];
    let count = 0;
    for (let second = 0; second < 3; second++) {
      let scans = 0;
      for (let step = 0; step < 10; step++) {
        live.firstChild.nodeValue = `Counter ${++count} of the live page.`;
        const read = f.reads();
        await clock.advance(100);
        if (f.reads() > read) scans++;
      }
      perSecond.push(scans);
    }
    assert.deepEqual(perSecond, [1, 1, 1]);
  } finally {
    f.close();
  }
});

test('a new block after our own node in one batch of changes is found, also when the records are taken after our writes', async () => {
  const f = fixture('<p id="a">First paragraph of the page.</p>');
  try {
    const doc = f.w.document;
    const own = () => {
      const node = doc.createElement('span');
      node.setAttribute('data-local-lens-translation', '');
      return node;
    };
    const paragraph = (id, text) => {
      const node = doc.createElement('p');
      node.id = id;
      node.textContent = text;
      return node;
    };
    const clock = windowClock.install(f.w);
    f.translator.start();
    await clock.advance(0);
    // Two records in one callback, and one record that adds both nodes.
    doc.body.append(own());
    doc.body.append(paragraph('b', 'Paragraph added after our own node.'));
    doc.body.append(own(), paragraph('c', 'Paragraph added with our own node.'));
    await clock.advance(0);
    assert.equal(f.translationOf('b')?.textContent, '译 Paragraph added after our own node.');
    assert.equal(f.translationOf('c')?.textContent, '译 Paragraph added with our own node.');
    // The page adds a block while a translation is written. takeRecords() returns that record.
    let once = true;
    f.w.HTMLElement.prototype.animate = function() {
      if (!once) return;
      once = false;
      doc.body.append(own(), paragraph('d', 'Paragraph added while a translation was written.'));
    };
    doc.getElementById('a').firstChild.nodeValue = 'Changed first paragraph of the page.';
    await clock.advance(1000);
    assert.equal(once, false);
    assert.equal(f.translationOf('d')?.textContent, '译 Paragraph added while a translation was written.');
  } finally {
    f.close();
  }
});

test('moving or hiding the panel, the selection card, the caption layer and our own translations cause no scan', async () => {
  const f = fixture('<p id="a">Paragraph on the page.</p>');
  try {
    const doc = f.w.document;
    const host = doc.createElement('div');
    host.id = 'local-lens';
    doc.documentElement.append(host);
    f.translator.start();
    await turn();
    const clock = windowClock.install(f.w);
    await clock.advance(1500);
    const read = f.reads();
    // Dragging and hiding the panel.
    host.style.left = '40px';
    host.style.top = '60px';
    host.style.display = 'none';
    // The selection card opens, moves and closes.
    const card = doc.createElement('div');
    card.id = 'local-lens-card';
    card.innerHTML = '<p>Text on the selection card.</p>';
    doc.body.append(card);
    card.style.top = '10px';
    card.remove();
    // The caption layer shows two lines.
    const captions = doc.createElement('div');
    captions.setAttribute('data-local-lens-captions', '');
    captions.innerHTML = '<p>First caption line.</p>';
    doc.body.append(captions);
    captions.querySelector('p').textContent = 'Second caption line.';
    // Our translation gets a new class and style.
    const translation = f.translationOf('a');
    translation.className = 'by-page';
    translation.style.color = 'blue';
    await clock.advance(1500);
    assert.equal(f.reads(), read);
    assert.equal(f.requests.length, 1);
  } finally {
    f.close();
  }
});

test('a fixed header stays in range while the page scrolls: no scan during the scroll and no repeated request after it', async () => {
  const html = '<p id="head" style="position:fixed;top:0">Header line of the site.</p>'
    + Array.from({length: 30}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html);
  try {
    const clock = windowClock.install(f.w);
    const head = f.w.document.getElementById('head');
    f.w.innerHeight = 800;
    stack(f, 200, {head: 0});
    // The range reaches 2400px down from the top of the screen.
    const report = () => {
      const inside = i => i * 200 + 200 > f.w.scrollY && i * 200 < f.w.scrollY + 2400;
      const all = blocks(f, 'p', 0, 30);
      f.io.enter([head, ...all.filter((_, i) => inside(i))]);
      f.io.leave(all.filter((_, i) => !inside(i)));
    };
    f.io.setDefault(false);
    report();
    f.translator.start();
    await clock.advance(1000);
    assert.deepEqual(f.sent(), ['Header line of the site.', ...Array.from({length: 12}, (_, i) => 'Paragraph ' + i)]);
    const read = f.reads();
    const sent = f.requests.length;
    // Twenty scroll events 50 ms apart. Blocks enter and leave the range, the header stays.
    for (let step = 1; step <= 20; step++) {
      scrollPage(f, step * 100);
      report();
      await clock.advance(50);
    }
    assert.equal(f.reads(), read, 'no scan while the page scrolls');
    assert.equal(f.requests.length, sent);
    await clock.advance(300);
    assert.ok(f.reads() > read, 'one scan after the scroll stopped');
    assert.deepEqual(f.sent().slice(13), Array.from({length: 10}, (_, i) => 'Paragraph ' + (12 + i)));
    assert.equal(f.sent().filter(text => text === 'Header line of the site.').length, 1);
    const after = f.reads();
    await clock.advance(1500);
    assert.equal(f.reads(), after, 'nothing more is scanned');
  } finally {
    f.close();
  }
});

test('a change scan that comes due while the page scrolls waits until the scroll has stopped for 300 ms', async () => {
  const f = fixture(Array.from({length: 40}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join(''));
  try {
    const clock = windowClock.install(f.w);
    const names = (from, to) => Array.from({length: to - from}, (_, i) => 'Paragraph ' + (from + i));
    f.w.innerHeight = 800;
    stack(f, 200);
    // The range reaches 2400px down from the top of the screen.
    const report = () => {
      const inside = i => i * 200 + 200 > f.w.scrollY && i * 200 < f.w.scrollY + 2400;
      const all = blocks(f, 'p', 0, 40);
      f.io.enter(all.filter((_, i) => inside(i)));
      f.io.leave(all.filter((_, i) => !inside(i)));
    };
    f.io.setDefault(false);
    report();
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), names(0, 12));
    // A change in range starts the one second interval. 700 ms later the page scrolls every 80 ms.
    f.w.document.getElementById('p0').style.color = 'red';
    await clock.advance(700);
    const sent = f.requests.length;
    for (let step = 1; step <= 10; step++) {
      scrollPage(f, step * 80);
      report();
      await clock.advance(80);
    }
    assert.equal(f.requests.length, sent, 'nothing is requested while the page scrolls');
    await clock.advance(219);
    assert.equal(f.requests.length, sent, 'nor before the scroll has stopped for 300 ms');
    await clock.advance(1);
    assert.deepEqual(f.sent().slice(12), names(12, 16));
    const read = f.reads();
    await clock.advance(1500);
    assert.equal(f.reads(), read, 'the scan after the scroll covers the change');
  } finally {
    f.close();
  }
});

test('a sideways scroll also waits 300 ms before blocks that entered the range are scanned, and keeps the direction', async () => {
  const f = fixture('<div id="row" style="overflow:auto"><p id="t">Paragraph in a row that scrolls sideways.</p></div><p id="a">Paragraph that enters the range.</p>');
  try {
    const clock = windowClock.install(f.w);
    const $ = id => f.w.document.getElementById(id);
    f.io.setDefault(false);
    f.io.enter([$('t')]);
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), ['Paragraph in a row that scrolls sideways.']);
    Object.defineProperty($('row'), 'scrollLeft', {configurable: true, value: 40});
    $('row').dispatchEvent(new f.w.Event('scroll'));
    f.io.enter([$('a')]);
    await clock.advance(299);
    assert.equal(f.requests.length, 1, 'no scan before the sideways scroll has stopped for 300 ms');
    // The row was in range at the start, so its position is known: a sideways scroll is no scroll up,
    // and a block that is not on the screen is requested too.
    await clock.advance(1);
    assert.deepEqual(f.sent().slice(1), ['Paragraph that enters the range.']);
  } finally {
    f.close();
  }
});

test('a box that keeps scrolling for more than two seconds without a 300 ms pause lets the waiting scans run, at most once a second', async () => {
  const f = fixture('<div id="row" style="overflow:auto"><p id="t">Paragraph in a ticker that never stops.</p></div><p id="a">First paragraph that enters the range.</p><p id="b">Second paragraph that enters the range.</p>');
  try {
    const clock = windowClock.install(f.w);
    const $ = id => f.w.document.getElementById(id);
    f.io.setDefault(false);
    f.io.enter([$('t')]);
    f.translator.start();
    await clock.advance(0);
    let x = 0;
    const tick = () => {
      Object.defineProperty($('row'), 'scrollLeft', {configurable: true, value: x += 10});
      $('row').dispatchEvent(new f.w.Event('scroll'));
    };
    const at = {};
    const scans = [];
    tick();
    f.io.enter([$('a')]);
    for (let ms = 50; ms <= 5000; ms += 50) {
      const read = f.reads();
      tick();
      if (ms === 2100) f.io.enter([$('b')]);
      await clock.advance(50);
      if (f.reads() > read) scans.push(ms);
      for (const id of ['a', 'b']) if (!at[id] && f.sent().some(text => text.startsWith(id === 'a' ? 'First' : 'Second'))) at[id] = ms;
    }
    assert.ok(at.a >= 2000 && at.a <= 2050, `a waits two seconds, then it is scanned: ${at.a}`);
    assert.ok(at.b >= 3000 && at.b <= 3200, `b waits for the next scan, a second later: ${at.b}`);
    for (let i = 1; i < scans.length; i++) assert.ok(scans[i] - scans[i - 1] >= 1000, `scans ${scans.join(', ')} are a second apart`);
  } finally {
    f.close();
  }
});

test('after stop, scroll events and page changes set no timer and start no scan', async () => {
  const f = fixture('<p id="a">Paragraph one.</p><p id="b">Paragraph two.</p>');
  try {
    const clock = windowClock.install(f.w);
    f.translator.start();
    await clock.advance(0);
    assert.equal(f.requests.length, 1);
    // A scroll and a change that have not been scanned yet when stop() runs.
    scrollPage(f, 100);
    f.w.document.getElementById('a').textContent = 'Changed paragraph one.';
    await clock.advance(0);
    assert.ok(clock.pending() > 0);
    f.translator.stop();
    assert.equal(clock.pending(), 0, 'stop clears the scroll and change timers');
    const read = f.reads();
    scrollPage(f, 200);
    f.w.document.getElementById('b').textContent = 'Changed paragraph two.';
    await clock.advance(0);
    assert.equal(clock.pending(), 0, 'no scroll listener is left to set a timer');
    await clock.advance(1500);
    assert.equal(f.reads(), read);
    assert.equal(f.requests.length, 1);
  } finally {
    f.close();
  }
});

// A model that answers a request only when the test releases it. An aborted request fails, as the
// page RPC does.
function heldModel() {
  const calls = [];
  return {
    calls,
    translate: (texts, signal) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Error('aborted')));
      calls.push({texts: [...texts], release: () => resolve(texts.map(text => '译 ' + text))});
    }),
    // Releases every waiting request, also the ones sent while releasing.
    async releaseAll(clock) {
      for (let i = 0; i < calls.length; i++) {
        calls[i].release();
        await clock.advance(0);
      }
    },
  };
}

const names = (from, to) => Array.from({length: to - from}, (_, i) => 'Paragraph ' + (from + i));
const paragraphs = count => Array.from({length: count}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
const counts = f => {
  const {done, total, skipped} = f.states.at(-1);
  return {done, total, skipped};
};

test('a scroll that stops during a round lets the requests in flight finish, sends no more of its batches and starts the new range with a small first batch', async () => {
  const model = heldModel();
  const f = fixture(paragraphs(40), model.translate, {concurrency: 1});
  try {
    const clock = windowClock.install(f.w);
    f.w.innerHeight = 800;
    stack(f, 200);
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'p', 0, 12));
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), names(0, 3));
    // The reader scrolls 1200px down while the first batch is in flight. p6-p11 of the old range
    // stay in range, and p6-p9 are on the screen now.
    scrollPage(f, 1200);
    f.io.leave(blocks(f, 'p', 0, 6));
    f.io.enter(blocks(f, 'p', 12, 18));
    // p1 now has a layout that would clip its translation. It is out of range, so nothing scans.
    f.w.document.getElementById('p1').style.display = 'flex';
    await clock.advance(300);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].signal.aborted, false, 'the request in flight is not aborted');
    model.calls[0].release();
    await clock.advance(0);
    assert.equal(f.translationOf('p0')?.textContent, '译 Paragraph 0', 'the reply is shown after the usual checks');
    assert.equal(f.translationOf('p1'), null, 'the layout check still applies');
    // The old round would go on with its second batch, p6-p11. The new round starts small, with the
    // blocks on the screen.
    assert.deepEqual(f.requests[1].texts, names(6, 9), 'the unsent batches of the old round are dropped and the new round begins');
    await model.releaseAll(clock);
    assert.deepEqual(f.sent().slice(3), names(6, 18));
    // Back at the top, p1 shows the cached reply of the first batch. After the scroll up only p3,
    // on the screen and never sent, is requested.
    f.w.document.getElementById('p1').style.display = '';
    scrollPage(f, 0);
    f.io.leave(blocks(f, 'p', 12, 18));
    f.io.enter(blocks(f, 'p', 0, 6));
    await clock.advance(300);
    assert.equal(f.translationOf('p1')?.textContent, '译 Paragraph 1');
    assert.deepEqual(f.sent().slice(15), ['Paragraph 3']);
  } finally {
    f.close();
  }
});

test('blocks that enter the range without a scroll do not stop the round in flight; a scan follows the round', async () => {
  const model = heldModel();
  const f = fixture(paragraphs(20), model.translate, {concurrency: 1});
  try {
    const clock = windowClock.install(f.w);
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'p', 0, 9));
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), names(0, 3));
    // The parser adds blocks to the range while the first batch is in flight.
    f.io.enter(blocks(f, 'p', 9, 12));
    await clock.advance(1000);
    assert.equal(f.requests.length, 1);
    model.calls[0].release();
    await clock.advance(0);
    assert.deepEqual(f.requests[1].texts, names(3, 9), 'the round goes on with its next batch');
    model.calls[1].release();
    await clock.advance(0);
    assert.deepEqual(f.requests[2].texts, names(9, 12), 'the new blocks follow the round');
    model.calls[2].release();
    await clock.advance(0);
    assert.equal(counts(f).done, 12);
  } finally {
    f.close();
  }
});

// Starts a round of one batch, p0-p2, that waits for release. Then p3 joins the range without a
// scroll, so its scan waits for the round.
async function queuedBehindRound() {
  const model = heldModel();
  const f = fixture(paragraphs(20), model.translate, {concurrency: 1});
  const clock = windowClock.install(f.w);
  f.w.innerHeight = 800;
  stack(f, 200);
  f.io.setDefault(false);
  f.io.enter(blocks(f, 'p', 0, 3));
  f.translator.start();
  await clock.advance(0);
  assert.deepEqual(f.sent(), names(0, 3));
  f.io.enter(blocks(f, 'p', 3, 4));
  await clock.advance(0);
  assert.equal(f.requests.length, 1, 'the new block waits for the round in flight');
  return {f, model, clock};
}

test('a scan that waits for the round in flight still waits for a scroll in progress to stop for 300 ms', async () => {
  const {f, model, clock} = await queuedBehindRound();
  try {
    // The reader scrolls down every 60 ms. The first batch returns during the scroll and ends the round.
    for (let step = 1; step <= 10; step++) {
      scrollPage(f, step * 10);
      if (step === 3) model.calls[0].release();
      await clock.advance(60);
    }
    assert.equal(f.translationOf('p0')?.textContent, '译 Paragraph 0');
    assert.equal(f.requests.length, 1, 'the scan that waited for the round sends nothing while the page scrolls');
    assert.equal(f.states.at(-1).busy, false, 'the round is over');
    await clock.advance(239);
    assert.equal(f.requests.length, 1, 'nor before the scroll has stopped for 300 ms');
    await clock.advance(1);
    assert.deepEqual(f.sent().slice(3), ['Paragraph 3']);
  } finally {
    f.close();
  }
});

test('a language change during a scroll still ends the round in flight and requests the range in the new language at once', async () => {
  const model = heldModel();
  const f = fixture(paragraphs(20), model.translate, {concurrency: 1});
  try {
    const clock = windowClock.install(f.w);
    f.w.innerHeight = 800;
    stack(f, 200);
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'p', 0, 3));
    f.translator.setLanguage('简体中文');
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), names(0, 3));
    for (let step = 1; step <= 5; step++) {
      scrollPage(f, step * 10);
      if (step === 3) f.translator.setLanguage('English');
      await clock.advance(60);
      if (step === 3) {
        assert.equal(f.requests[0].signal.aborted, true);
        assert.deepEqual(f.requests.slice(1).map(request => [request.language, ...request.texts]), [['English', ...names(0, 3)]], 'the new language does not wait for the scroll to stop');
      }
    }
  } finally {
    f.close();
  }
});

test('a scan that waits for the round in flight runs when a scroll goes on for two seconds without a pause', async () => {
  // The round ends before the two seconds are over, then after them.
  for (const releaseAt of [480, 2520]) {
    const {f, model, clock} = await queuedBehindRound();
    try {
      let sentAt = null;
      for (let ms = 0; ms < 4000 && sentAt === null; ms += 60) {
        scrollPage(f, ms / 6 + 10);
        if (ms === releaseAt) model.calls[0].release();
        await clock.advance(60);
        if (f.sent().includes('Paragraph 3')) sentAt = ms + 60;
      }
      if (releaseAt < 2000) assert.ok(sentAt >= 2000 && sentAt <= 2060, `the scan waits until the scroll has gone on for two seconds: ${sentAt}`);
      else assert.equal(sentAt, releaseAt + 60, 'after two seconds of scrolling the scan runs when the round ends');
    } finally {
      f.close();
    }
  }
});

test('blocks pushed out of the range during a round are dropped before the next batch, and the batches keep growing', async () => {
  const f = fixture(paragraphs(24), async texts => {
    // The first translations push p5 and the last four blocks out of the range. As in the browser,
    // that report comes with the next frame, after the translations are in the page.
    if (f.requests.length === 1) {
      f.w.requestAnimationFrame(() => f.io.leave([5, 20, 21, 22, 23].map(i => f.w.document.getElementById('p' + i))));
    }
    return texts.map(text => '译 ' + text);
  }, {concurrency: 1});
  try {
    const clock = windowClock.install(f.w);
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.requests.map(request => request.texts.length), [3, 6, 10]);
    assert.deepEqual(f.requests[1].texts, [3, 4, 6, 7, 8, 9].map(i => 'Paragraph ' + i));
    for (const i of [5, 20, 21, 22, 23]) assert.equal(f.sent().includes('Paragraph ' + i), false, 'p' + i);
    assert.deepEqual(counts(f), {done: 19, total: 24, skipped: 0}, 'blocks that left the range stay counted');
  } finally {
    f.close();
  }
});

test('with several requests at once, each batch after our inserts waits until the range shows them, also the batch of another worker', async () => {
  const items = Array.from({length: 10}, (_, i) => `<p id="n${i}">New paragraph ${i}.</p>`).join('');
  const f = fixture('<p id="first">Same sentence on the page.</p><p id="again">Same sentence on the page.</p>' + items, undefined, {concurrency: 2});
  try {
    const clock = windowClock.install(f.w);
    const $ = id => f.w.document.getElementById(id);
    const news = Array.from({length: 10}, (_, i) => $('n' + i));
    f.io.setDefault(false);
    f.io.enter([$('first')]);
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(f.sent(), ['Same sentence on the page.']);
    // The scan inserts the cached translation of the second block before any batch, and that pushes
    // n0-n5 out of the range. The browser reports it with the next frame.
    f.w.requestAnimationFrame(() => f.io.leave(news.slice(0, 6)));
    f.io.enter([$('again'), ...news]);
    await clock.advance(0);
    assert.equal(f.translationOf('again')?.textContent, '译 Same sentence on the page.');
    assert.deepEqual(f.sent().slice(1), ['New paragraph 6.', 'New paragraph 7.', 'New paragraph 8.', 'New paragraph 9.'], 'no worker sends blocks that the insert pushed out');
  } finally {
    f.close();
  }
});

test('a translated block in range that moves into navigation, gets aria-hidden or gets a block inside loses its translation; without that inner block it is translated again', async () => {
  const f = fixture('<nav id="nav"></nav><p id="moved">Paragraph that the page moves.</p><p id="aria">Paragraph that the page hides from readers.</p>'
    + '<div id="box">A reader comment written directly inside a div element, with enough words.</div>');
  try {
    const doc = f.w.document;
    const $ = id => doc.getElementById(id);
    f.translator.start();
    await turn();
    for (const id of ['moved', 'aria', 'box']) assert.ok(f.translationOf(id), id);
    const clock = windowClock.install(f.w);
    // The page moves a block into its navigation on the same screen. The block stays watched and the
    // browser reports nothing new.
    $('nav').append($('moved'));
    $('aria').setAttribute('aria-hidden', 'true');
    // A block placed out of range goes into the translated div.
    f.io.setDefault(false);
    const inner = doc.createElement('p');
    inner.textContent = 'Inner paragraph placed far below.';
    $('box').append(inner);
    await clock.advance(1000);
    assert.deepEqual(['moved', 'aria', 'box'].filter(id => f.translationOf(id)), [], 'blocks that still show a translation');
    assert.deepEqual(counts(f), {done: 0, total: 0, skipped: 0});
    // Without the inner block the div is a reading block again. Its cached translation comes back.
    inner.remove();
    await clock.advance(1000);
    assert.equal(f.translationOf('box')?.textContent, '译 A reader comment written directly inside a div element, with enough words.');
    assert.equal(f.requests.length, 1, 'the translation comes from the cache');
    assert.deepEqual(counts(f), {done: 1, total: 1, skipped: 0});
  } finally {
    f.close();
  }
});

test('a translated block that the page hides is not counted any more, also when it left the range before the scan', async () => {
  const f = fixture('<p id="only">The only paragraph of the page.</p>');
  try {
    f.translator.start();
    await turn();
    assert.deepEqual(counts(f), {done: 1, total: 1, skipped: 0});
    const clock = windowClock.install(f.w);
    const only = f.w.document.getElementById('only');
    // The change arrives while the block is in range. Then the browser reports that it left the range.
    only.hidden = true;
    await clock.advance(0);
    f.io.leave([only]);
    await clock.advance(1000);
    assert.equal(f.translationOf('only'), null);
    assert.deepEqual(counts(f), {done: 0, total: 0, skipped: 0});
  } finally {
    f.close();
  }
});

test('resume after a pause drops the records of blocks removed during the pause, also when no block is left to watch', async () => {
  const f = fixture('<p id="only">The only paragraph of the page.</p>');
  try {
    f.translator.start();
    await turn();
    f.translator.pause();
    f.w.document.getElementById('only').remove();
    f.translator.start();
    await turn();
    assert.deepEqual(f.io.observed(), []);
    assert.deepEqual(counts(f), {done: 0, total: 0, skipped: 0});
  } finally {
    f.close();
  }
});

test('resume after a pause checks the blocks that were in range before it, also one that a change during the pause took out of the range', async () => {
  const f = fixture('<p id="only">The only paragraph of the page.</p>');
  try {
    f.translator.start();
    await turn();
    assert.deepEqual(counts(f), {done: 1, total: 1, skipped: 0});
    f.translator.pause();
    const only = f.w.document.getElementById('only');
    only.hidden = true;
    // A hidden block has no box. The browser reports it out of range when it is watched again.
    f.io.set([only], false);
    f.translator.start();
    await settle();
    assert.equal(f.translationOf('only'), null, 'the block hidden during the pause shows no translation');
    assert.deepEqual(counts(f), {done: 0, total: 0, skipped: 0});
  } finally {
    f.close();
  }
});

test('retry after an error checks the blocks that were in range before it, also one that the page hid in between', async () => {
  let fail = false;
  const f = fixture(paragraphs(3), async texts => {
    if (fail) throw Error('模型不可用');
    return texts.map(text => '译 ' + text);
  });
  try {
    const $ = id => f.w.document.getElementById(id);
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'p', 0, 2));
    f.translator.start();
    await settle();
    assert.deepEqual(counts(f), {done: 2, total: 2, skipped: 0});
    fail = true;
    f.io.enter([$('p2')]);
    await settle();
    assert.equal(f.translator.state, 'error');
    // While the translator is in the error state the page hides p0, and the browser would report it
    // out of range.
    $('p0').hidden = true;
    f.io.set([$('p0')], false);
    fail = false;
    f.translator.retry();
    await settle();
    assert.equal(f.translationOf('p0'), null, 'the block hidden in the error state shows no translation');
    assert.equal(f.translationOf('p2')?.textContent, '译 Paragraph 2');
    assert.deepEqual(counts(f), {done: 2, total: 2, skipped: 0});
  } finally {
    f.close();
  }
});

for (const changed of [false, true]) {
  test(`a block never checked that joins the range just before a pause is not read after resume while it stays out of range${changed ? ', also when its text changed first' : ''}`, async () => {
    const model = heldModel();
    const f = fixture(paragraphs(2), model.translate, {concurrency: 1});
    try {
      const clock = windowClock.install(f.w);
      const $ = id => f.w.document.getElementById(id);
      f.io.setDefault(false);
      f.io.enter([$('p0')]);
      f.translator.start();
      await clock.advance(0);
      model.calls[0].release();
      await clock.advance(0);
      // p1 joins the range and its batch waits for the model.
      f.io.enter([$('p1')]);
      await clock.advance(0);
      assert.deepEqual(f.requests[1].texts, ['Paragraph 1']);
      assert.deepEqual(counts(f), {done: 1, total: 2, skipped: 0});
      // A new block joins the range; its scan waits for the round in flight. The pause comes first.
      const late = f.w.document.createElement('p');
      late.id = 'p2';
      late.textContent = 'Paragraph 2';
      f.w.document.body.append(late);
      await clock.advance(0);
      f.io.enter([late]);
      await clock.advance(0);
      if (changed) {
        late.textContent = 'Paragraph 2, changed';
        await clock.advance(0);
      }
      assert.equal(f.readsOf(late), 0, 'the new block was not read before the pause');
      f.translator.pause();
      await clock.advance(0);
      // The reader scrolls far away. Nothing is in range when the translator resumes.
      f.io.set([$('p0'), $('p1'), late], false);
      f.translator.start();
      await clock.advance(1000);
      assert.deepEqual(counts(f), {done: 1, total: 2, skipped: 0});
      assert.equal(f.readsOf(late), 0, 'a block out of range that was never checked is not read');
      // It is checked when it returns to the range.
      f.io.enter([late]);
      await clock.advance(0);
      assert.ok(f.readsOf(late) > 0);
      assert.equal(counts(f).total, 3);
    } finally {
      f.close();
    }
  });
}

test('translations out of range are not checked until their block returns; a removed block or a detached translation loses its record in or out of range', async () => {
  const f = fixture('<p id="a">Paragraph a.</p><p id="b">Paragraph b.</p><p id="c">Paragraph c.</p><p id="d">Paragraph d.</p>');
  try {
    const $ = id => f.w.document.getElementById(id);
    // sourceOf and layoutAllows both read the style of the block they check.
    const styled = new Set();
    const style = f.w.getComputedStyle.bind(f.w);
    f.w.getComputedStyle = (el, ...rest) => {
      styled.add(el);
      return style(el, ...rest);
    };
    f.translator.start();
    await settle();
    assert.equal(counts(f).done, 4);
    const clock = windowClock.install(f.w);
    f.io.leave([$('b'), $('c'), $('d')]);
    // Out of range, b gets new text and a layout that would clip its translation.
    $('b').style.display = 'flex';
    $('b').firstChild.nodeValue = 'Changed paragraph b.';
    await clock.advance(1500);
    styled.clear();
    const read = f.readsOf($('b'));
    $('a').firstChild.nodeValue = 'Changed paragraph a.';
    await clock.advance(1000);
    assert.equal(f.sent().at(-1), 'Changed paragraph a.');
    assert.equal(styled.has($('a')), true, 'the style reads of the scan reach the spy');
    assert.equal(f.readsOf($('b')), read, 'b is out of range: its source is not read');
    assert.equal(styled.has($('b')), false, 'and its layout is not checked');
    assert.ok(f.translationOf('b'), 'its translation stays until b returns');
    // b returns. The check runs and removes the translation, which would be clipped now.
    f.io.enter([$('b')]);
    await clock.advance(0);
    assert.ok(f.readsOf($('b')) > read);
    assert.equal(f.translationOf('b'), null);
    // Nothing is watched while paused. The page removes c and detaches the translation of d.
    f.translator.pause();
    $('c').remove();
    f.translationOf('d').remove();
    f.translator.start();
    await clock.advance(0);
    assert.equal(f.io.observed().includes($('d')), true);
    assert.deepEqual(counts(f), {done: 1, total: 2, skipped: 1}, 'only a keeps its record; d is still found');
  } finally {
    f.close();
  }
});

test('a translation the page removes out of range lowers done at once without a scan and comes back from the cache when its block returns', async () => {
  const f = fixture('<p id="a">Paragraph a.</p><p id="b">Paragraph b.</p>');
  try {
    const $ = id => f.w.document.getElementById(id);
    f.translator.start();
    await turn();
    const clock = windowClock.install(f.w);
    f.io.leave([$('b')]);
    await clock.advance(1500);
    const read = f.reads();
    const sent = f.requests.length;
    f.translationOf('b').remove();
    await clock.advance(0);
    assert.deepEqual(counts(f), {done: 1, total: 2, skipped: 0}, 'done drops at once');
    await clock.advance(1500);
    assert.equal(f.reads(), read, 'a removal out of range starts no scan');
    f.io.enter([$('b')]);
    await clock.advance(0);
    assert.equal(f.translationOf('b')?.textContent, '译 Paragraph b.');
    assert.equal(f.requests.length, sent, 'the translation comes from the cache');
    assert.equal(counts(f).done, 2);
    // In range the removal scans, and the cached text comes back too.
    f.translationOf('a').remove();
    await clock.advance(0);
    assert.equal(counts(f).done, 1);
    await clock.advance(1000);
    assert.equal(f.translationOf('a')?.textContent, '译 Paragraph a.');
    assert.equal(f.requests.length, sent);
  } finally {
    f.close();
  }
});

test('progress: total keeps blocks found before a scroll and drops when a block goes or cannot be translated; skipped counts apart; identical blocks count one by one', async () => {
  const f = fixture(paragraphs(8) + '<p id="s0">Same sentence</p><p id="s1">Same sentence</p>'
    + '<div style="height:10px;overflow:hidden"><p id="clip">Clipped paragraph.</p></div>');
  try {
    const clock = windowClock.install(f.w);
    const $ = id => f.w.document.getElementById(id);
    const first = [...blocks(f, 'p', 0, 4), $('s0'), $('s1'), $('clip')];
    f.io.setDefault(false);
    f.io.enter(first);
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(counts(f), {done: 6, total: 6, skipped: 1});
    assert.equal(f.sent().filter(text => text === 'Same sentence').length, 1, 'identical blocks are requested once');
    // A scroll down: the first blocks leave the range and four new ones enter.
    scrollPage(f, 1000);
    f.io.leave(first);
    f.io.enter(blocks(f, 'p', 4, 8));
    await clock.advance(300);
    assert.deepEqual(counts(f), {done: 10, total: 10, skipped: 1}, 'a scroll lowers neither total nor skipped');
    // The page removes a block out of range.
    $('p0').remove();
    await clock.advance(0);
    assert.deepEqual(counts(f), {done: 9, total: 9, skipped: 1});
    // In range, one block now holds only code and one gets a layout that would clip its translation.
    $('p4').innerHTML = '<code>only code here</code>';
    $('p5').style.display = 'flex';
    await clock.advance(1000);
    assert.deepEqual(counts(f), {done: 7, total: 7, skipped: 2});
  } finally {
    f.close();
  }
});

test('a language change removes every translation, keeps the blocks found and translates the range only; the rest follows when it returns', async () => {
  const f = fixture(paragraphs(6), async (texts, signal, language) => texts.map(text => language + ' ' + text));
  try {
    const clock = windowClock.install(f.w);
    const shown = () => blocks(f, 'p', 0, 6).map(el => el.querySelector('[data-local-lens-translation]')?.textContent ?? null);
    f.translator.setLanguage('French');
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'p', 0, 3));
    f.translator.start();
    await clock.advance(0);
    scrollPage(f, 1000);
    f.io.leave(blocks(f, 'p', 0, 3));
    f.io.enter(blocks(f, 'p', 3, 6));
    await clock.advance(300);
    assert.deepEqual(shown(), names(0, 6).map(text => 'French ' + text));
    f.translator.setLanguage('English');
    await clock.advance(0);
    assert.deepEqual(shown(), [null, null, null, ...names(3, 6).map(text => 'English ' + text)]);
    assert.deepEqual(f.requests.slice(2).map(request => [request.language, request.texts]), [['English', names(3, 6)]]);
    assert.deepEqual(counts(f), {done: 3, total: 6, skipped: 0});
    f.io.enter(blocks(f, 'p', 0, 3));
    await clock.advance(0);
    assert.deepEqual(shown(), names(0, 6).map(text => 'English ' + text));
    assert.deepEqual(f.requests.slice(3).map(request => [request.language, request.texts]), [['English', names(0, 3)]]);
    assert.deepEqual(counts(f), {done: 6, total: 6, skipped: 0});
  } finally {
    f.close();
  }
});

test('pause and an error keep translations and the blocks found, stop clears both; resume and retry watch the page again; a new service gets its own limit', async () => {
  let fail = false;
  const f = fixture(paragraphs(6), async texts => {
    if (fail) throw Error('模型不可用');
    return texts.map(text => '译 ' + text);
  });
  try {
    const clock = windowClock.install(f.w);
    const shown = () => f.w.document.querySelectorAll('[data-local-lens-translation]').length;
    f.io.setDefault(false);
    f.io.enter(blocks(f, 'p', 0, 3));
    f.translator.start();
    await clock.advance(0);
    scrollPage(f, 1000);
    f.io.leave(blocks(f, 'p', 0, 3));
    f.io.enter(blocks(f, 'p', 3, 5));
    await clock.advance(300);
    assert.deepEqual(counts(f), {done: 5, total: 5, skipped: 0});
    f.translator.pause();
    assert.deepEqual(f.io.observed(), []);
    assert.equal(shown(), 5);
    assert.deepEqual(counts(f), {done: 5, total: 5, skipped: 0}, 'pause keeps translations and the blocks found');
    f.translator.start();
    assert.equal(f.io.observed().length, 6, 'resume watches every block again');
    await clock.advance(0);
    assert.deepEqual(counts(f), {done: 5, total: 5, skipped: 0});
    fail = true;
    f.io.enter(blocks(f, 'p', 5, 6));
    await clock.advance(0);
    assert.equal(f.translator.state, 'error');
    assert.deepEqual(f.io.observed(), []);
    assert.equal(shown(), 5);
    assert.deepEqual(counts(f), {done: 5, total: 6, skipped: 0}, 'an error keeps translations and the blocks found');
    fail = false;
    f.translator.retry();
    assert.equal(f.io.observed().length, 6, 'retry watches every block again');
    await clock.advance(0);
    assert.deepEqual(counts(f), {done: 6, total: 6, skipped: 0});
    f.translator.stop();
    assert.equal(shown(), 0);
    assert.deepEqual(counts(f), {done: 0, total: 0, skipped: 0});
    // The blocks found before the stop are forgotten. Only the range counts now.
    f.translator.start();
    await clock.advance(0);
    assert.deepEqual(counts(f), {done: 3, total: 3, skipped: 0});
  } finally {
    f.close();
  }
  // A new service: the round in flight ends and the next round uses the new limit.
  const model = heldModel();
  const g = fixture(paragraphs(12), model.translate, {concurrency: 1});
  try {
    g.translator.start();
    await turn();
    assert.equal(g.requests.length, 1);
    g.translator.setConcurrency(4);
    g.translator.restart();
    await turn();
    assert.equal(g.requests[0].signal.aborted, true);
    assert.deepEqual(g.requests.slice(1).map(request => request.texts.length), [3, 6, 3], 'three batches run at once under the new limit');
  } finally {
    g.close();
  }
});

test('a single-page app that swaps the article at the same address drops the old records and translates the new blocks in range', async () => {
  const f = fixture('<main id="app"><p id="old0">Old paragraph 0.</p><p id="old1">Old paragraph 1.</p><p id="old2">Old paragraph 2.</p></main>');
  try {
    const doc = f.w.document;
    f.translator.start();
    await turn();
    assert.deepEqual(counts(f), {done: 3, total: 3, skipped: 0});
    const old = [...doc.querySelectorAll('p')];
    f.io.setDefault(false);
    doc.getElementById('app').innerHTML = '<p id="new0">New paragraph 0.</p><p id="new1">New paragraph 1.</p><p id="new2">New paragraph 2.</p>';
    await turn();
    assert.deepEqual(counts(f), {done: 0, total: 0, skipped: 0}, 'the old records leave with the old blocks');
    assert.equal(old.some(el => f.io.observed().includes(el)), false);
    f.io.enter(doc.querySelectorAll('p'));
    await turn();
    assert.deepEqual(f.sent().slice(3), ['New paragraph 0.', 'New paragraph 1.', 'New paragraph 2.']);
    assert.equal(f.translationOf('new0').textContent, '译 New paragraph 0.');
    assert.deepEqual(counts(f), {done: 3, total: 3, skipped: 0});
  } finally {
    f.close();
  }
});

test('an endless page that adds blocks at the bottom and removes them at the top keeps no watch, record or count of removed blocks', async () => {
  const f = fixture('<section id="feed">' + Array.from({length: 10}, (_, i) => `<p id="p${i}">Feed item ${i}.</p>`).join('') + '</section>');
  try {
    const doc = f.w.document;
    const feed = doc.getElementById('feed');
    const {BLOCKS} = f.w.LocalLensDomExtract;
    f.translator.start();
    await settle();
    const clock = windowClock.install(f.w);
    let next = 10;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 5; i++) feed.firstElementChild.remove();
      await clock.advance(0);
      assert.deepEqual(counts(f), {done: 5, total: 5, skipped: 0}, 'the numbers fall with the removal');
      for (let i = 0; i < 5; i++) {
        const item = doc.createElement('p');
        item.id = 'p' + next;
        item.textContent = `Feed item ${next++}.`;
        feed.append(item);
      }
      await clock.advance(0);
      assert.deepEqual(counts(f), {done: 10, total: 10, skipped: 0});
      const watched = f.io.observed();
      assert.equal(watched.length, doc.querySelectorAll(BLOCKS).length, 'the watch list does not grow');
      assert.ok(watched.every(el => el.isConnected));
    }
    assert.equal(f.sent().length, 25);
  } finally {
    f.close();
  }
});

test('pause keeps translations and ignores new content until start resumes', async () => {
  const f = fixture('<p id="a">First paragraph</p>');
  try {
    f.translator.start();
    await turn();
    const clock = windowClock.install(f.w);
    f.translator.pause();
    assert.equal(f.translator.state, 'paused');
    const added = f.w.document.createElement('p');
    added.id = 'b';
    added.textContent = 'Second paragraph';
    f.w.document.body.append(added);
    await clock.advance(1000);
    assert.ok(f.translationOf('a'));
    assert.equal(f.translationOf('b'), null);
    f.translator.start();
    await turn();
    assert.ok(f.translationOf('b'));
    assert.deepEqual(f.sent(), ['First paragraph', 'Second paragraph']);
  } finally {
    f.close();
  }
});

test('stop aborts the request in flight and removes translations; reset also forgets the cache', async () => {
  let release;
  let count = 0;
  const f = fixture('<p id="a">Paragraph</p>', texts => {
    count++;
    if (count === 1) return new Promise(resolve => release = () => resolve(texts.map(() => 'late')));
    return Promise.resolve(texts.map(text => '译 ' + text));
  });
  try {
    f.translator.start();
    await turn();
    f.translator.stop();
    assert.equal(f.requests[0].signal.aborted, true);
    release();
    await turn();
    assert.equal(f.translationOf('a'), null);
    f.translator.start();
    await turn();
    assert.equal(f.translationOf('a').textContent, '译 Paragraph');
    f.translator.stop();
    f.translator.start();
    await turn();
    assert.equal(f.requests.length, 2, 'cached text is reused');
    f.translator.reset();
    f.translator.start();
    await turn();
    assert.equal(f.requests.length, 3, 'reset forgets the cache');
  } finally {
    f.close();
  }
});

test('a failed later batch keeps the shown translations, reports error and leaves the switch on', async () => {
  let count = 0;
  const html = Array.from({length: 21}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html, async texts => {
    count++;
    if (count === 2) throw Error('模型不可用');
    return texts.map(text => '译 ' + text);
  });
  try {
    f.translator.start();
    await settle();
    const last = f.states.at(-1);
    assert.equal(last.state, 'error');
    assert.equal(f.translator.state, 'error');
    assert.equal(last.error, '模型不可用');
    assert.equal(last.done, 3, 'the finished first batch stays on the page');
    assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length, 3);
    assert.ok(f.translationOf('p0'));
    f.translator.retry();
    await settle();
    // The first batch (3 texts) is cached; the retry only asks for the 18 that were not translated.
    const retried = f.requests.slice(2).flatMap(request => request.texts);
    assert.equal(retried.length, 18, 'only untranslated texts are requested again');
    assert.ok(!retried.includes('Paragraph 0'));
    assert.equal(f.translator.state, 'on');
    assert.equal(f.states.at(-1).error, '');
    assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length, 21);
  } finally {
    f.close();
  }
});

test('start after an error retries too, and stop in the error state removes the translations', async () => {
  let fail = true;
  const f = fixture('<p id="a">First paragraph</p>', async texts => {
    if (fail) throw Error('断开');
    return texts.map(text => '译 ' + text);
  });
  try {
    f.translator.start();
    await turn();
    assert.equal(f.translator.state, 'error');
    fail = false;
    f.translator.start();
    await turn();
    assert.equal(f.translator.state, 'on');
    assert.equal(f.translationOf('a').textContent, '译 First paragraph');
    const clock = windowClock.install(f.w);
    fail = true;
    f.w.document.getElementById('a').textContent = 'Changed paragraph';
    await clock.advance(1000);
    assert.equal(f.translator.state, 'error');
    f.translator.stop();
    assert.equal(f.translator.state, 'off');
    assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length, 0);
    assert.equal(f.states.at(-1).error, '');
  } finally {
    f.close();
  }
});

test('retry does nothing unless the translator is in the error state', async () => {
  const f = fixture('<p id="a">First paragraph</p>');
  try {
    f.translator.retry();
    assert.equal(f.translator.state, 'off');
    f.translator.start();
    await turn();
    f.translator.retry();
    assert.equal(f.requests.length, 1);
  } finally {
    f.close();
  }
});

test('with concurrency 1 only one request is in flight at a time', async () => {
  let inflight = 0;
  let peak = 0;
  const html = Array.from({length: 30}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html, async texts => {
    inflight++;
    peak = Math.max(peak, inflight);
    await wait(5);
    inflight--;
    return texts.map(text => '译 ' + text);
  });
  try {
    f.translator.start();
    await wait(150);
    assert.equal(peak, 1);
    assert.equal(f.sent().length, 30);
  } finally {
    f.close();
  }
});

test('concurrency lets several batches run at once and each batch shows its text when it returns', async () => {
  const releases = [];
  let inflight = 0;
  let peak = 0;
  const html = Array.from({length: 30}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html, texts => new Promise(resolve => {
    inflight++;
    peak = Math.max(peak, inflight);
    let open = true;
    releases.push(() => {
      if (!open) return;
      open = false;
      inflight--;
      resolve(texts.map(text => '译 ' + text));
    });
  }), {concurrency: 2});
  try {
    const shown = () => f.w.document.querySelectorAll('[data-local-lens-translation]').length;
    f.translator.start();
    await turn();
    assert.equal(f.requests.length, 2, 'two batches start together');
    releases[1]();
    await nextBatch();
    assert.ok(f.translationOf('p3'), 'the second batch shows its text while the first is pending');
    assert.equal(f.translationOf('p0'), null);
    assert.equal(f.requests.length, 3, 'a free slot takes the next batch');
    // Answers every request, also the ones each answer lets out, until the page is translated.
    for (let round = 0; round < 200 && (shown() < 30 || inflight); round++) {
      releases.forEach(release => release());
      await turn();
    }
    await wait(20);
    assert.ok(peak <= 2);
    assert.equal(new Set(f.sent()).size, 30);
    assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length, 30);
  } finally {
    f.close();
  }
});

test('setConcurrency changes the limit for the next run, and bad values fall back to 1', async () => {
  let inflight = 0;
  let peak = 0;
  const html = Array.from({length: 30}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html, async texts => {
    inflight++;
    peak = Math.max(peak, inflight);
    await wait(5);
    inflight--;
    return texts.map(text => '译 ' + text);
  });
  try {
    f.translator.setConcurrency(4);
    f.translator.start();
    await wait(150);
    assert.ok(peak > 1 && peak <= 4, 'peak ' + peak);
    f.translator.reset();
    peak = 0;
    f.translator.setConcurrency('x');
    f.translator.start();
    await wait(150);
    assert.equal(peak, 1);
  } finally {
    f.close();
  }
});

test('one failed batch among concurrent ones aborts the rest and keeps what is shown', async () => {
  let count = 0;
  const signals = [];
  const html = Array.from({length: 21}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html, (texts, signal) => {
    count++;
    signals.push(signal);
    if (count === 1) return Promise.resolve(texts.map(text => '译 ' + text));
    if (count === 2) return Promise.reject(Error('第二批失败'));
    return new Promise(() => {});
  }, {concurrency: 3});
  try {
    f.translator.start();
    await wait(20);
    assert.equal(f.translator.state, 'error');
    assert.equal(f.states.at(-1).error, '第二批失败');
    assert.ok(f.translationOf('p0'), 'the batch that finished stays');
    assert.equal(signals[2].aborted, true);
  } finally {
    f.close();
  }
});

test('a language change clears old translations in every state, and resuming translates in the new language', async () => {
  const f = fixture('<p id="a">A whole paragraph to read.</p>', async (texts, signal, language) => texts.map(() => language === 'French' ? 'Bonjour' : 'Hello'));
  try {
    f.translator.setLanguage('French');
    f.translator.start();
    await wait(20);
    assert.equal(f.translationOf('a').textContent, 'Bonjour');
    f.translator.pause();
    f.translator.setLanguage('English');
    assert.equal(f.translationOf('a'), null, 'the French text is gone while paused');
    assert.equal(f.states.at(-1).done, 0);
    assert.equal(f.translator.state, 'paused');
    assert.equal(f.requests.length, 1, 'nothing is requested while paused');
    f.translator.start();
    await wait(20);
    assert.equal(f.translationOf('a').textContent, 'Hello');
    assert.deepEqual(f.requests.map(request => request.language), ['French', 'English']);
  } finally {
    f.close();
  }
});

test('a language change in the error state clears the old translations and retry uses the new language', async () => {
  let count = 0;
  const html = Array.from({length: 5}, (_, i) => `<p id="p${i}">Paragraph ${i} of the text.</p>`).join('');
  const f = fixture(html, async (texts, signal, language) => {
    count++;
    if (count === 2) throw Error('失败');
    return texts.map(() => language);
  });
  try {
    f.translator.setLanguage('French');
    f.translator.start();
    await wait(20);
    assert.equal(f.translator.state, 'error');
    assert.ok(f.translationOf('p0'));
    f.translator.setLanguage('English');
    assert.equal(f.translationOf('p0'), null);
    assert.equal(f.translator.state, 'error');
    f.translator.retry();
    await wait(30);
    assert.equal(f.translationOf('p0').textContent, 'English');
    assert.equal(f.translationOf('p4').textContent, 'English');
  } finally {
    f.close();
  }
});

test('identical paragraphs are requested once, inside a batch and across batches', async () => {
  const same = Array.from({length: 21}, (_, i) => `<p id="s${i}">Same sentence</p>`).join('');
  const other = Array.from({length: 25}, (_, i) => `<p id="o${i}">Other ${i}</p>`).join('');
  const f = fixture(same + other);
  try {
    f.translator.start();
    await settle();
    assert.equal(f.sent().filter(text => text === 'Same sentence').length, 1);
    for (let i = 0; i < 21; i++) assert.equal(f.translationOf('s' + i).textContent, '译 Same sentence');
    assert.equal(f.translationOf('o24').textContent, '译 Other 24');
  } finally {
    f.close();
  }
});

test('a result that returns after the target language changed is dropped and not cached for the new language', async () => {
  const releases = [];
  const f = fixture('<p id="a">Paragraph</p>', texts => new Promise(resolve => releases.push(() => resolve(texts.map(text => '译 ' + text)))));
  try {
    f.translator.setLanguage('Français');
    f.translator.start();
    await turn();
    f.translator.setLanguage('English');
    releases[0]();
    await turn();
    await turn();
    assert.equal(f.translationOf('a'), null, 'the French result must not be shown as English');
    assert.equal(f.requests.length, 2, 'the paragraph is requested again for English');
    releases[1]();
    await turn();
    assert.equal(f.translationOf('a').lang, 'en');
    assert.equal(f.requests.length, 2);
  } finally {
    f.close();
  }
});

test('hidden <br> adds no line break and code, kbd, samp and pre-like elements keep their spaces', async () => {
  const f = fixture(`
    <p id="br">Visible<br style="display:none"> text<br style="visibility:hidden"> goes<br> on</p>
    <p id="ws">Run <code>a  b</code> then <kbd>x   y</kbd> and <samp>p    q</samp> and <span style="white-space:pre">m    n</span> and  plain    text here.</p>
  `);
  try {
    f.translator.start();
    await turn();
    assert.deepEqual(f.sent(), ['Visible text goes\non', 'Run a  b then x   y and p    q and m    n and plain text here.']);
  } finally {
    f.close();
  }
});

test('reported state counts done and total blocks', async () => {
  const f = fixture('<p>One sentence</p><p>Two sentence</p><div style="height:10px;overflow:hidden"><p>Three</p></div>');
  try {
    f.translator.start();
    await turn();
    await turn();
    const last = f.states.at(-1);
    assert.deepEqual({state: last.state, done: last.done, total: last.total, skipped: last.skipped, busy: last.busy, error: last.error},
      {state: 'on', done: 2, total: 2, skipped: 1, busy: false, error: ''});
  } finally {
    f.close();
  }
});

test('nested markup inside code keeps spaces and private-use characters in the page text stay as written', async () => {
  const f = fixture('<p id="a">Run <code><span>a  b</span></code> and keep  and  here.</p>'
    + '<p id="b">Use <kbd><b><i>x   y</i></b></kbd> and <samp><em>p    q</em></samp> too, please.</p>');
  try {
    f.translator.start();
    await turn();
    assert.deepEqual(f.sent(), ['Run a  b and keep  and  here.', 'Use x   y and p    q too, please.']);
  } finally {
    f.close();
  }
});

test('two languages with no known tag do not share a result in flight', async () => {
  const releases = [];
  const f = fixture('<p id="a">Paragraph</p>', texts => new Promise(resolve => releases.push(() => resolve(texts.map(text => '译 ' + text)))));
  try {
    f.translator.setLanguage('Português');
    f.translator.start();
    await turn();
    f.translator.setLanguage('العربية');
    releases[0]();
    await turn();
    await turn();
    assert.equal(f.translationOf('a'), null, 'the Portuguese result must not be shown for Arabic');
    assert.equal(f.requests.length, 2, 'the paragraph is requested again for Arabic');
  } finally {
    f.close();
  }
});

test('the language named in the reply decides what is shown and how it is labelled', async () => {
  const sentLanguages = [];
  const f = fixture('<p id="a">Paragraph</p>', async (texts, signal, language) => {
    sentLanguages.push(language);
    return language === 'French' && sentLanguages.length === 1
      ? {translations: texts.map(text => 'EN ' + text), targetLanguage: 'English'}
      : {translations: texts.map(text => 'ok ' + text), targetLanguage: language};
  });
  try {
    f.translator.setLanguage('French');
    f.translator.start();
    await turn();
    await turn();
    await turn();
    assert.deepEqual(sentLanguages, ['French', 'French'], 'a reply in another language is not shown for French');
    assert.equal(f.translationOf('a').textContent, 'ok Paragraph');
    assert.equal(f.translationOf('a').lang, 'fr');
  } finally {
    f.close();
  }
});

test('a reply in the language the setting just changed to is shown with that language', async () => {
  let release;
  const f = fixture('<p id="a">Paragraph</p>', texts => new Promise(resolve => {
    release = () => resolve({translations: texts.map(text => 'EN ' + text), targetLanguage: 'English'});
  }));
  try {
    f.translator.setLanguage('French');
    f.translator.start();
    await turn();
    f.translator.setLanguage('English');
    release();
    await turn();
    assert.equal(f.translationOf('a').textContent, 'EN Paragraph');
    assert.equal(f.translationOf('a').lang, 'en');
    assert.equal(f.requests.length, 1);
  } finally {
    f.close();
  }
});

test('changing the language while translations are shown replaces them with the new language', async () => {
  const f = fixture('<p id="a">A whole paragraph to read.</p>', async (texts, signal, language) => texts.map(() => language === 'French' ? 'Bonjour' : 'Hello'));
  try {
    f.translator.setLanguage('French');
    f.translator.start();
    await wait(20);
    assert.equal(f.translationOf('a').textContent, 'Bonjour');
    f.translator.setLanguage('English');
    await wait(20);
    assert.equal(f.translationOf('a').textContent, 'Hello');
    assert.deepEqual(f.requests.map(request => request.language), ['French', 'English']);
  } finally {
    f.close();
  }
});

test('line breaks at the edges of code keep their place in the text sent', async () => {
  const f = fixture('<p id="a"><code style="white-space:pre"><span>\na  b</span></code> is useful.</p><p id="b">Also useful: <kbd style="white-space:pre"><span>c  d\n</span></kbd></p>');
  try {
    f.translator.start();
    await wait(20);
    assert.deepEqual(f.sent(), ['\na  b is useful.', 'Also useful: c  d\n']);
  } finally {
    f.close();
  }
});

test('batches start small near the viewport and grow, so the first translations appear quickly', async () => {
  const html = Array.from({length: 40}, (_, i) => `<p id="p${i}">Paragraph number ${i} with a few more words to read.</p>`).join('');
  const f = fixture(html);
  try {
    f.translator.start();
    await wait(50);
    const sizes = f.requests.map(request => request.texts.length);
    assert.deepEqual(sizes.slice(0, 4), [3, 6, 12, 19]);
    assert.equal(sizes.reduce((a, b) => a + b, 0), 40);
    assert.ok(sizes.every(size => size <= 20));
    const {growingBatches} = f.w.LocalLensPageTranslator;
    assert.deepEqual(Array.from(growingBatches(['x'.repeat(23000)]), batch => batch.length), [1]);
  } finally {
    f.close();
  }
});

test('E3: restart aborts requests in flight and rescans with the new concurrency, keeping shown translations', async () => {
  let inflight = 0;
  let peak = 0;
  let calls = 0;
  const html = Array.from({length: 12}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html, async (texts, signal) => {
    const first = calls++ === 0;
    inflight++;
    peak = Math.max(peak, inflight);
    try {
      await wait(first ? 40 : 5);
      return texts.map(text => '译 ' + text);
    } finally {
      inflight--;
    }
  }, {concurrency: 4});
  try {
    f.translator.start();
    await wait(1);
    assert.ok(inflight > 1, 'several batches run at once with concurrency 4');
    f.translator.setConcurrency(1);
    f.translator.restart();
    assert.equal(f.requests[0].signal.aborted, true, 'the request in flight is aborted');
    peak = 0;
    await wait(300);
    assert.equal(f.translator.state, 'on');
    assert.ok(peak <= 1, 'after restart only one batch runs at a time, peak ' + peak);
    for (let i = 0; i < 12; i++) assert.ok(f.translationOf('p' + i), 'p' + i);
  } finally {
    f.close();
  }
});

test('E3: restart does nothing unless the translator is on', async () => {
  const f = fixture('<p id="a">Paragraph</p>');
  try {
    f.translator.restart();
    await turn();
    assert.equal(f.requests.length, 0);
    assert.equal(f.translator.state, 'off');
  } finally {
    f.close();
  }
});

test('E4: a failure from the old language round does not put the new language into error', async () => {
  const calls = [];
  const f = fixture('<p id="a">Paragraph</p>', (texts) => new Promise((resolve, reject) => calls.push({resolve: () => resolve(texts.map(text => '译 ' + text)), reject})));
  try {
    f.translator.setLanguage('Français');
    f.translator.start();
    await turn();
    f.translator.setLanguage('English');
    calls[0].reject(Error('old language failed'));
    await turn();
    await turn();
    assert.equal(f.translator.state, 'on');
    assert.equal(f.states.at(-1).error, '');
    calls[1].resolve();
    await turn();
    assert.equal(f.translationOf('a').lang, 'en');
    assert.equal(f.translator.state, 'on');
  } finally {
    f.close();
  }
});

test('E5: a client-side navigation to a path with the same text does not get cached translations', async () => {
  const f = fixture('<p id="a">Same paragraph</p>');
  try {
    f.translator.start();
    await wait(30);
    assert.ok(f.translationOf('a'));
    f.w.document.getElementById('a').querySelector('[data-local-lens-translation]').remove();
    f.w.history.pushState({}, '', '/other');
    f.translator.restart();
    await wait(30);
    assert.equal(f.translationOf('a'), null, 'nothing is written on the new page before navigation cleanup');
  } finally {
    f.close();
  }
});

test('E5: a scan that started before navigation does not insert on the new page', async () => {
  let release;
  const f = fixture('<p id="a">Paragraph</p>', texts => new Promise(resolve => { release = () => resolve(texts.map(text => '译 ' + text)); }));
  try {
    f.translator.start();
    await turn();
    f.w.history.pushState({}, '', '/other');
    release();
    await turn();
    await turn();
    assert.equal(f.translationOf('a'), null);
  } finally {
    f.close();
  }
});
