import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';

const script = new URL('../extension/dom-extract.js', import.meta.url);

function fixture(t, html, url = 'https://example.com/article') {
  const source = readFileSync(script, 'utf8');
  const w = new JSDOM(html, {url, runScripts: 'outside-only', pretendToBeVisual: true}).window;
  t.after(() => w.close());
  w.HTMLElement.prototype.getClientRects = () => [{}];
  w.eval(source);
  return {document: w.document, extract: w.LocalLensDomExtract};
}

test('readText ignores extension output and hidden text while preserving code spaces and line breaks', t => {
  const {document, extract} = fixture(t, `
    <p id="source">Use <code>a  b</code><br>next<span hidden> hidden</span>
      <span style="display:none"> invisible</span><span data-local-lens-translation> translation</span>
      <span id="local-lens"> panel</span></p>
  `);
  assert.equal(extract.readText(document.getElementById('source')).text, 'Use a  b\nnext');
});

test('collectReadableBlocks returns innermost reading blocks in document order and skips navigation and the floating panel', t => {
  const {document, extract} = fixture(t, `
    <nav><p>Navigation text</p></nav>
    <article id="article"><div><p id="first">First paragraph.</p></div><p id="hidden" hidden>Hidden paragraph.</p><p id="last">Last paragraph.</p></article>
    <div id="local-lens"><p>Panel text</p></div>
  `);
  const entries = blocks => Array.from(blocks, ({el, text}) => [el.id, text]);
  const expected = [['first', 'First paragraph.'], ['last', 'Last paragraph.']];
  assert.deepEqual(entries(extract.collectReadableBlocks()), expected);
  assert.deepEqual(entries(extract.collectReadableBlocks(document.getElementById('article'))), expected);
});

test('sourceOf uses the translation limit by default and collection can opt into longer blocks', t => {
  const text = 'a'.repeat(24001);
  const {document, extract} = fixture(t, `<p>${text}</p>`);
  const el = document.querySelector('p');
  assert.equal(extract.sourceOf(el), null);
  assert.equal(extract.sourceOf(el, {maxText: Infinity}), text);
  assert.deepEqual(Array.from(extract.collectReadableBlocks(document, {maxText: Infinity}), entry => entry.text), [text]);
});

test('extractArticle prefers the article inside main and preserves Markdown and original code', t => {
  const paragraph = 'This paragraph explains how the example works and gives readers enough context to try it themselves.';
  const {document, extract} = fixture(t, `
    <title>Page title</title>
    <main>
      <p>This introduction belongs to the surrounding page and should stay out of the saved article.</p>
      <article>
        <h1>Article title</h1><h3>Example</h3>
        <p>${paragraph}<span data-local-lens-translation>Translation</span></p>
        <blockquote><p>First line<br>Second line</p></blockquote>
        <ul><li><p>One item</p></li></ul>
        <pre><code>  const x = 1;\n  const y = 2;</code></pre>
        <div id="local-lens"><p>Panel text</p></div>
        <div id="local-lens-card"><p>Selection card text</p></div>
        <div data-local-lens-captions><p>Caption text</p></div>
      </article>
    </main>
  `);
  const {url, title, site, content} = extract.extractArticle(document);
  assert.deepEqual({url, title, site, content}, {
    url: 'https://example.com/article',
    title: 'Page title',
    site: 'example.com',
    content: ['# Article title', '### Example', paragraph, '> First line\n> Second line', '- One item',
      '```\n  const x = 1;\n  const y = 2;\n```'].join('\n\n'),
  });
});

test('extractArticle picks visible main content over a hidden article and page chrome', t => {
  const paragraph = 'This page describes the complete example, including the steps readers follow when they open the original link.';
  const {document, extract} = fixture(t, `
    <article hidden><p>${'Hidden content. '.repeat(20)}</p></article>
    <header><p>Page header</p></header>
    <div role="main"><header><h2>Article heading</h2></header><p>${paragraph}</p></div>
  `);
  assert.equal(extract.extractArticle(document).content, '## Article heading\n\n' + paragraph);
});

test('extractArticle falls back to body when main is too short and excludes page chrome', t => {
  const {document, extract} = fixture(t, `
    <header>Page header</header>
    <main><h1>Title</h1></main>
    <div>Before the paragraph.<p>Use <code>a  b</code> and <kbd>Enter</kbd>.</p>After the paragraph.</div>
    <aside>Related articles</aside>
    <footer>Page footer</footer>
  `);
  assert.equal(extract.extractArticle(document).content,
    '# Title\n\nBefore the paragraph.\n\nUse a  b and Enter.\n\nAfter the paragraph.');
});

test('extractArticle preserves long paragraphs and bounds the saved content', t => {
  const paragraph = '正文'.repeat(12001);
  const {document, extract} = fixture(t, `<p>${paragraph}</p>`);
  assert.equal(extract.extractArticle(document).content, paragraph);
  assert.equal(extract.extractArticle(document, {maxContent: 500}).content, paragraph.slice(0, 500));
});

test('extractArticle keeps notranslate code, uses longer fences for backticks, and prefers article inside main', t => {
  const sidebar = '侧栏推荐卡片摘要'.repeat(12);
  const {document, extract} = fixture(t, `
    <aside><article><p>${sidebar}</p></article></aside>
    <main><article>
      <h1>Markdown Guide</h1>
      <pre><code translate="no">echo keep-this</code></pre>
      <div class="notranslate"><pre><code>\`\`\`js\nconst x = 1;\n\`\`\`</code></pre></div>
      <p>Following paragraph after the fenced code example stays prose in the saved article.</p>
    </article></main>
  `);
  const content = extract.extractArticle(document).content;
  assert.equal(content.includes(sidebar), false);
  assert.equal(content.includes('```\necho keep-this\n```'), true);
  assert.equal(content.includes('````\n```js\nconst x = 1;\n```\n````'), true);
  assert.equal(content.includes('Following paragraph after the fenced code example stays prose'), true);
});
