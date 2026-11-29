/* Shared reading text extraction for isolated content scripts. */
(() => {
  if (globalThis.LocalLensDomExtract) return;

  const TRANSLATION = '[data-local-lens-translation]';
  const OWN = TRANSLATION + ',#local-lens,#local-lens-card,[data-local-lens-captions]';
  // Keep "p,li," first: tests count scans by this prefix.
  const BLOCKS = 'p,li,blockquote,h1,h2,h3,h4,h5,h6,figcaption,dt,dd,td,th,caption,summary,div,section,article,aside,header,footer,main';
  // Blocks that need a sentence, not a label, before they count as reading text.
  const GENERIC = new Set(['div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'td', 'th', 'dd']);
  // A source block holds inline content only. Any of these inside means a smaller block owns the text.
  const NESTED = BLOCKS + ',ul,ol,dl,table,pre,figure,form,fieldset,hr,nav,menu,address,details,hgroup,iframe,video,audio,canvas,input,textarea,select,button,[contenteditable]:not([contenteditable="false"])';
  const ARTICLE_SKIP = 'nav,menu,button,select,textarea,input,option,svg,script,style,noscript,template,'
    + '[role="navigation"],[role="menu"],[role="menubar"],[role="menuitem"],[role="button"],[role="toolbar"],[role="tablist"],[role="tab"],[role="listbox"],[role="option"],'
    + '[contenteditable]:not([contenteditable="false"]),[aria-hidden="true"],' + OWN;
  const SKIP = 'pre,code,kbd,samp,[translate="no"],.notranslate,' + ARTICLE_SKIP;
  const ARTICLE_BLOCKS = BLOCKS + ',address,details,figure,ul,ol,dl,table,thead,tbody,tfoot,tr,hr,pre';
  const MIN_ARTICLE_TEXT = 80;
  const IGNORED_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'textarea', 'select', 'input', 'button']);
  const CODE_TAGS = new Set(['code', 'kbd', 'samp', 'var']);
  const MAX_TEXT = 24000;

  // Elements whose descendants all keep their spaces, whatever the inner markup is.
  const SPACED_TAGS = new Set(['code', 'kbd', 'samp', 'pre']);
  const keepsSpaces = (name, style) => SPACED_TAGS.has(name) || /^(pre|pre-wrap|break-spaces)$/.test(style.whiteSpace);

  // Source text of a block: <br> becomes a line break, hidden and non-text content is left out.
  // prose is the same text without code, so a block made only of code is not reading text.
  // Text is collected as segments with a keep flag, so no marker character can clash with the page.
  function readText(root, {skip = OWN, children = root.childNodes} = {}) {
    const segments = [];
    let prose = '';
    const visit = (nodes, visible, inCode, keep, inTag) => {
      for (const child of nodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (!visible) continue;
          const value = keep ? child.nodeValue : child.nodeValue.replace(/\s+/g, ' ');
          segments.push({value, keep});
          if (!inCode) prose += value;
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const name = child.localName;
        if (IGNORED_TAGS.has(name) || child.hidden || child.matches(skip)) continue;
        const style = getComputedStyle(child);
        if (style.display === 'none') continue;
        const shown = !['hidden', 'collapse'].includes(style.visibility);
        if (name === 'br') {
          if (visible && shown) segments.push({value: '\n', keep: false});
          continue;
        }
        const tag = inTag || SPACED_TAGS.has(name);
        visit(child.childNodes, shown, inCode || CODE_TAGS.has(name), tag || keepsSpaces(name, style), tag);
      }
    };
    const rootStyle = getComputedStyle(root);
    if (root.hidden || rootStyle.display === 'none') return {text: '', prose: ''};
    visit(children, !['hidden', 'collapse'].includes(rootStyle.visibility), false, keepsSpaces(root.localName, rootStyle), SPACED_TAGS.has(root.localName));
    return {text: joinSegments(segments), prose: prose.trim()};
  }

  // Joins the segments. Spaces around a line break and at both ends go, unless a segment keeps them.
  function joinSegments(segments) {
    const chars = [];
    for (const {value, keep} of segments) for (const ch of value) chars.push({ch, keep});
    const loose = item => /\s/.test(item.ch) && !item.keep;
    const out = chars.filter((item, i) => {
      if (item.ch !== ' ' || item.keep) return true;
      let j = i - 1;
      while (j >= 0 && chars[j].ch === ' ' && !chars[j].keep) j--;
      if (j >= 0 && chars[j].ch === '\n' && !chars[j].keep) return false;
      j = i + 1;
      while (j < chars.length && chars[j].ch === ' ' && !chars[j].keep) j++;
      return !(j < chars.length && chars[j].ch === '\n' && !chars[j].keep);
    });
    let start = 0;
    let end = out.length;
    while (start < end && loose(out[start])) start++;
    while (end > start && loose(out[end - 1])) end--;
    return out.slice(start, end).map(item => item.ch).join('');
  }

  function sentenceLike(text) {
    const words = text.split(/\s+/).filter(word => /\p{L}/u.test(word)).length;
    if (words >= 4) return true;
    if (words >= 2 && /[.!?。！？]/.test(text)) return true;
    // Scripts written without spaces.
    return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]{8,}/u.test(text);
  }

  // Returns the source text when el is a block of reading text, otherwise null.
  function sourceOf(el, {maxText = MAX_TEXT} = {}) {
    if (el.closest(SKIP) || el.querySelector(NESTED) || !el.getClientRects().length) return null;
    const {text, prose} = readText(el);
    if (text.length < 2 || text.length > maxText || !/\p{L}/u.test(prose)) return null;
    if (GENERIC.has(el.localName) && !sentenceLike(prose)) return null;
    return text;
  }

  function collectReadableBlocks(root = document, options) {
    const blocks = [];
    for (const el of root.querySelectorAll(BLOCKS)) {
      const text = sourceOf(el, options);
      if (text !== null) blocks.push({el, text});
    }
    return blocks;
  }

  function articleText(el, skip) {
    if (el.hidden || el.matches(skip) || getComputedStyle(el).display === 'none') return '';
    const name = el.localName;
    if (name === 'pre') {
      const {text} = readText(el, {skip});
      if (!text.trim()) return '';
      let longest = 2;
      for (const run of text.match(/`+/g) || []) if (run.length > longest) longest = run.length;
      const fence = '`'.repeat(longest + 1);
      return fence + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
    }

    // Keep inline text on either side of nested blocks in its original order.
    const blocks = [];
    let inline = [];
    let hasInlineContent = false;
    function flush() {
      if (!inline.length) return;
      if (hasInlineContent) {
        const {text} = readText(el, {skip, children: inline});
        if (text.trim()) blocks.push(text);
      }
      inline = [];
      hasInlineContent = false;
    }
    for (const child of el.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE && child.matches(ARTICLE_BLOCKS)) {
        flush();
        const text = articleText(child, skip);
        if (text) blocks.push(text);
      } else {
        inline.push(child);
        if (!hasInlineContent && (child.nodeType === Node.ELEMENT_NODE || (child.nodeType === Node.TEXT_NODE && /\S/.test(child.nodeValue)))) {
          hasInlineContent = true;
        }
      }
    }
    flush();
    const text = blocks.join('\n\n');
    if (!text) return '';
    if (/^h[1-6]$/.test(name)) return '#'.repeat(Number(name[1])) + ' ' + text;
    if (name === 'blockquote') return text.split('\n').map(line => line ? '> ' + line : '>').join('\n');
    if (name === 'li') return '- ' + text;
    return text;
  }

  function extractArticle(doc = document, {maxContent = 500000} = {}) {
    const {href: url, hostname: site} = doc.location;
    const title = doc.title.trim() || site;
    // An article inside main usually leaves out the surrounding navigation and related links.
    const seen = new Set();
    for (const selector of ['main article,[role="main"] article', 'article', 'main,[role="main"]']) {
      for (const el of doc.querySelectorAll(selector)) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (el.closest(ARTICLE_SKIP + ',[hidden]') || !el.getClientRects().length) continue;
        const content = articleText(el, ARTICLE_SKIP);
        if (content.length >= MIN_ARTICLE_TEXT) return {url, title, site, content: content.slice(0, maxContent)};
      }
    }
    const content = doc.body ? articleText(doc.body, ARTICLE_SKIP + ',aside,footer,header') : '';
    return {url, title, site, content: content.slice(0, maxContent)};
  }

  globalThis.LocalLensDomExtract = {TRANSLATION, OWN, SKIP, readText, sourceOf, collectReadableBlocks, extractArticle};
})();
