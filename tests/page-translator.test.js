import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';

const read = name => readFileSync(new URL('../extension/' + name, import.meta.url), 'utf8');
const core = read('core.js');
const extract = read('dom-extract.js');
const engine = read('page-translator.js');
const turn = () => new Promise(resolve => setTimeout(resolve, 0));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture(html, translate = async texts => texts.map(text => '译 ' + text), options = {}) {
  const dom = new JSDOM(html, {url: 'https://example.com/article', runScripts: 'outside-only', pretendToBeVisual: true});
  const w = dom.window;
  w.HTMLElement.prototype.getClientRects = () => [{}];
  w.eval(core);
  w.eval(extract);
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
    w, translator, requests, states,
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
    await turn();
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
    await turn();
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

test('blocks in and near the viewport are translated before the rest of the page', async () => {
  const html = Array.from({length: 30}, (_, i) => `<p id="p${i}">Paragraph ${i}</p>`).join('');
  const f = fixture(html);
  try {
    // Paragraphs 25 and later are on screen; the earlier ones are far above.
    f.w.HTMLElement.prototype.getBoundingClientRect = function() {
      const index = Number(this.id.slice(1));
      const top = index < 25 ? -100000 + index * 20 : (index - 25) * 300;
      return {top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20};
    };
    f.translator.start();
    await turn();
    await turn();
    const order = f.requests.flatMap(request => request.texts);
    assert.deepEqual(f.requests[0].texts, ['Paragraph 25', 'Paragraph 26', 'Paragraph 27']);
    assert.deepEqual(order.slice(0, 6), ['Paragraph 25', 'Paragraph 26', 'Paragraph 27', 'Paragraph 28', 'Paragraph 29', 'Paragraph 0']);
  } finally {
    f.close();
  }
});

test('pause keeps translations and ignores new content until start resumes', async () => {
  const f = fixture('<p id="a">First paragraph</p>');
  try {
    f.translator.start();
    await turn();
    f.translator.pause();
    assert.equal(f.translator.state, 'paused');
    const added = f.w.document.createElement('p');
    added.id = 'b';
    added.textContent = 'Second paragraph';
    f.w.document.body.append(added);
    await wait(520);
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
    await turn();
    await turn();
    const last = f.states.at(-1);
    assert.equal(last.state, 'error');
    assert.equal(f.translator.state, 'error');
    assert.equal(last.error, '模型不可用');
    assert.equal(last.done, 3, 'the finished first batch stays on the page');
    assert.equal(f.w.document.querySelectorAll('[data-local-lens-translation]').length, 3);
    assert.ok(f.translationOf('p0'));
    f.translator.retry();
    await turn();
    await turn();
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
    fail = true;
    f.w.document.getElementById('a').textContent = 'Changed paragraph';
    await wait(520);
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
    releases.push(() => {
      inflight--;
      resolve(texts.map(text => '译 ' + text));
    });
  }), {concurrency: 2});
  try {
    f.translator.start();
    await turn();
    assert.equal(f.requests.length, 2, 'two batches start together');
    releases[1]();
    await turn();
    assert.ok(f.translationOf('p3'), 'the second batch shows its text while the first is pending');
    assert.equal(f.translationOf('p0'), null);
    assert.equal(f.requests.length, 3, 'a free slot takes the next batch');
    while (releases.length < f.requests.length || inflight) {
      releases.forEach(release => release());
      await turn();
      if (f.requests.length >= 4 && !inflight) break;
    }
    releases.forEach(release => release());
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
    await turn();
    await turn();
    await turn();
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
