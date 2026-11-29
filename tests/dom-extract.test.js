import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';

const script = new URL('../extension/dom-extract.js', import.meta.url);

function fixture(t, html) {
  const source = readFileSync(script, 'utf8');
  const w = new JSDOM(html, {runScripts: 'outside-only', pretendToBeVisual: true}).window;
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
