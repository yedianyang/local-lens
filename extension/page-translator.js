/* Whole-page bilingual reading engine. Needs LocalLensCore (core.js) loaded first.
 *
 * LocalLensPageTranslator.create({translate, onState, concurrency}) returns a translator:
 *   translate(texts, signal, targetLanguage) -> Promise<string[] | {translations, targetLanguage}>
 *     one translation per text, same order. targetLanguage is the setting text sent with the
 *     request. A reply object may name the language really used. That one decides what is shown.
 *     The signal aborts when the translator stops, pauses, fails or the page changes.
 *   concurrency   most requests in flight at once, 1 when not given. Batches start small and grow.
 *     Every batch inserts its own translations when it returns.
 *   onState(state) receives a fresh object after every change:
 *     state    'off' | 'on' | 'paused' | 'error'
 *              'paused' keeps translations but processes nothing new.
 *              'error' keeps the translations already shown, processes nothing new and the switch
 *              stays on. retry() or start() continues with the blocks that have no translation.
 *     done     number of blocks that show a translation.
 *     total    number of translatable blocks found on the page.
 *     skipped  number of blocks left alone because a translation there would be clipped.
 *     busy     a model request is in flight.
 *     error    message of the first failed request, '' otherwise.
 *   translator.start()   turn on, or resume after pause() or an error.
 *   translator.retry()   leave the error state and request only the blocks without a translation.
 *   translator.pause()   stop processing new content, keep translations.
 *   translator.stop()    turn off and remove every translation. The text cache is kept.
 *   translator.reset()   stop() and forget the cache. Use it when the page changes.
 *   translator.setLanguage(name)   target language name from the settings, used for lang="".
 *     A new name removes the translations of the old language in every state.
 *   translator.setConcurrency(n)   limit for the next scan, a whole number from 1 to 8.
 *   translator.state     current state string.
 *
 * Each translation is one element with the data-local-lens-translation attribute, appended
 * inside its source block. It inherits the block's alignment, font and line-height ratio.
 */
(() => {
  if (globalThis.LocalLensPageTranslator) return;
  const core = globalThis.LocalLensCore;

  const TRANSLATION = '[data-local-lens-translation]';
  const OWN = TRANSLATION + ',#local-lens,#local-lens-card,[data-local-lens-captions]';
  // Keep "p,li," first: tests count scans by this prefix.
  const BLOCKS = 'p,li,blockquote,h1,h2,h3,h4,h5,h6,figcaption,dt,dd,td,th,caption,summary,div,section,article,aside,header,footer,main';
  // Blocks that need a sentence, not a label, before they count as reading text.
  const GENERIC = new Set(['div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'td', 'th', 'dd']);
  // A source block holds inline content only. Any of these inside means a smaller block owns the text.
  const NESTED = BLOCKS + ',ul,ol,dl,table,pre,figure,form,fieldset,hr,nav,menu,address,details,hgroup,iframe,video,audio,canvas,input,textarea,select,button,[contenteditable]:not([contenteditable="false"])';
  const SKIP = 'pre,code,kbd,samp,nav,menu,button,select,textarea,input,option,svg,script,style,noscript,template,'
    + '[role="navigation"],[role="menu"],[role="menubar"],[role="menuitem"],[role="button"],[role="toolbar"],[role="tablist"],[role="tab"],[role="listbox"],[role="option"],'
    + '[contenteditable]:not([contenteditable="false"]),[translate="no"],.notranslate,[aria-hidden="true"],' + OWN;
  const IGNORED_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'textarea', 'select', 'input', 'button']);
  const CODE_TAGS = new Set(['code', 'kbd', 'samp', 'var']);
  const READABLE_DISPLAY = new Set(['block', 'flow-root', 'list-item', 'inline-block', 'table-cell', 'table-caption']);
  const AUTO_HEIGHTS = new Set(['', 'auto', 'min-content', 'max-content', 'fit-content', 'stretch', 'initial', 'unset']);
  const MAX_TEXT = 24000;
  const DEBOUNCE_MS = 450;
  const MAX_CONCURRENCY = 8;

  const LANGS = [
    ['zh-TW', /繁體|繁体|traditional chinese|^zh-(tw|hk|hant)/],
    ['zh-CN', /^(简体中文|简体|简中|中文|汉语|chinese|simplified chinese|zh|zh-cn|zh-hans)$/],
    ['en', /^(english|英语|英文)$/],
    ['ja', /^(日本語|日语|日文|japanese)$/],
    ['ko', /^(한국어|韩语|韩文|korean)$/],
    ['fr', /^(français|francais|法语|法文|french)$/],
    ['de', /^(deutsch|德语|德文|german)$/],
    ['es', /^(español|espanol|西班牙语|spanish)$/],
    ['ru', /^(русский|俄语|俄文|russian)$/],
  ];


  // Batches that start small and grow. A local model can need a minute for 20 paragraphs, so the
  // first request carries only a few blocks near the viewport and the reader sees text in seconds.
  // Every batch stays inside the server limits (20 texts, 24000 characters).
  const BATCH_STEPS = [{count: 3, chars: 1200}, {count: 6, chars: 3000}, {count: 12, chars: 8000}];
  function growingBatches(texts) {
    const out = [];
    let batch = [], size = 0;
    const limit = () => BATCH_STEPS[out.length] || {count: 20, chars: 24000};
    for (const text of texts) {
      const {count, chars} = limit();
      if (batch.length && (batch.length === count || size + text.length > chars)) {
        out.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(text);
      size += text.length;
    }
    if (batch.length) out.push(batch);
    return out;
  }

  // Settings hold a free-text language name. Returns a BCP 47 tag, or '' when it is unclear.
  function langFor(name) {
    const value = String(name || '').trim().toLowerCase();
    if (!value) return '';
    for (const [tag, pattern] of LANGS) if (pattern.test(value)) return tag;
    return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(value) ? value : '';
  }

  // Elements whose descendants all keep their spaces, whatever the inner markup is.
  const SPACED_TAGS = new Set(['code', 'kbd', 'samp', 'pre']);
  const keepsSpaces = (name, style) => SPACED_TAGS.has(name) || /^(pre|pre-wrap|break-spaces)$/.test(style.whiteSpace);

  // Source text of a block: <br> becomes a line break, hidden and non-text content is left out.
  // prose is the same text without code, so a block made only of code is not reading text.
  // Text is collected as segments with a keep flag, so no marker character can clash with the page.
  function readText(root) {
    const segments = [];
    let prose = '';
    const visit = (node, visible, inCode, keep, inTag) => {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (!visible) continue;
          const value = keep ? child.nodeValue : child.nodeValue.replace(/\s+/g, ' ');
          segments.push({value, keep});
          if (!inCode) prose += value;
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const name = child.localName;
        if (IGNORED_TAGS.has(name) || child.hidden || child.matches(OWN)) continue;
        const style = getComputedStyle(child);
        if (style.display === 'none') continue;
        const shown = !['hidden', 'collapse'].includes(style.visibility);
        if (name === 'br') {
          if (visible && shown) segments.push({value: '\n', keep: false});
          continue;
        }
        const tag = inTag || SPACED_TAGS.has(name);
        visit(child, shown, inCode || CODE_TAGS.has(name), tag || keepsSpaces(name, style), tag);
      }
    };
    const rootStyle = getComputedStyle(root);
    visit(root, rootStyle.visibility !== 'hidden', false, keepsSpaces(root.localName, rootStyle), SPACED_TAGS.has(root.localName));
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
  function sourceOf(el) {
    if (el.closest(SKIP) || el.querySelector(NESTED) || !el.getClientRects().length) return null;
    const {text, prose} = readText(el);
    if (text.length < 2 || text.length > MAX_TEXT || !/\p{L}/u.test(prose)) return null;
    if (GENERIC.has(el.localName) && !sentenceLike(prose)) return null;
    return text;
  }

  function overflowY(style) {
    return style.overflowY || style.overflow || 'visible';
  }

  function heightLimited(node, style) {
    // Typed OM keeps the authored auto/percent height; getComputedStyle gives used pixels in Chrome.
    let height = style.height;
    try {
      height = node.computedStyleMap?.().get('height')?.toString() ?? height;
    } catch {
      // Keep the getComputedStyle value.
    }
    if (!AUTO_HEIGHTS.has(height)) return true;
    if (style.maxHeight && style.maxHeight !== 'none') return true;
    return ['absolute', 'fixed'].includes(style.position)
      && Boolean(style.top) && style.top !== 'auto' && Boolean(style.bottom) && style.bottom !== 'auto';
  }

  function clamped(style) {
    const lines = style.webkitLineClamp;
    return Boolean(lines) && lines !== 'none' && lines !== '0';
  }

  // A translation goes inside the block. Skip the block only when that translation would be
  // clipped or hidden, or would spill over the next block.
  function layoutAllows(el) {
    const own = getComputedStyle(el);
    if (!READABLE_DISPLAY.has(own.display) || own.visibility !== 'visible' || el.hidden) return false;
    if (clamped(own)) return false;
    if (own.textOverflow === 'ellipsis' && /nowrap|pre$/.test(own.whiteSpace)) return false;
    if (!own.display.startsWith('table') && heightLimited(el, own)) return false;
    if (['hidden', 'clip'].includes(overflowY(own)) && heightLimited(el, own)) return false;
    for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (node.hidden || style.display === 'none' || clamped(style)) return false;
      const overflow = overflowY(style);
      if (['auto', 'scroll'].includes(overflow) && heightLimited(node, style)) break;
      if (['hidden', 'clip'].includes(overflow) && heightLimited(node, style)) return false;
    }
    return true;
  }

  // Unitless line-height ratio of the source, so the larger translation keeps the same rhythm.
  function lineRatio(el) {
    const style = getComputedStyle(el);
    const size = parseFloat(style.fontSize);
    const line = parseFloat(style.lineHeight);
    return size > 0 && line > 0 ? String(Math.round(line / size * 1000) / 1000) : 'inherit';
  }

  function translationStyle(lineHeight) {
    return [
      'display:block', 'position:static', 'float:none', 'clear:none', 'box-sizing:border-box',
      'margin:0 0 .6em', 'padding:0', 'border:0', 'background:none', 'box-shadow:none',
      'inline-size:auto', 'min-inline-size:0', 'max-inline-size:100%', 'block-size:auto', 'max-block-size:none',
      'font-family:inherit', 'font-style:inherit', 'font-weight:inherit', 'font-size:calc(1em + 2px)', 'line-height:' + lineHeight,
      'text-align:inherit', 'text-indent:inherit', 'letter-spacing:inherit', 'writing-mode:inherit', 'direction:inherit',
      'text-transform:none', 'text-decoration:none', 'white-space:pre-line', 'overflow-wrap:anywhere',
      'color:inherit', 'opacity:.84', 'visibility:inherit', 'pointer-events:auto',
    ].map(rule => rule + '!important').join(';');
  }

  const pageKey = () => location.origin + location.pathname + location.search;

  const limitFor = value => Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(Number(value)) || 1));

  function create({translate, onState, concurrency: initialConcurrency}) {
    const tracked = new Map();
    const cache = new Map();
    const CACHE_LIMIT = 3000;
    let state = 'off';
    let name = '';
    let observer = null;
    let timer = null;
    let busy = false;
    let again = false;
    let generation = 0;
    let controller = null;
    let total = 0;
    let skipped = 0;
    let error = '';
    let startedOn = '';
    let concurrency = limitFor(initialConcurrency);

    const keyOf = (text, language = name) => language + '\u0000' + text;
    const current = run => run === generation && state === 'on' && pageKey() === startedOn;

    function emit() {
      onState?.({state, done: tracked.size, total: Math.max(total, tracked.size), skipped, busy, error});
    }

    function ownOnly(record) {
      if (record.type !== 'childList') return false;
      const nodes = [...record.addedNodes, ...record.removedNodes];
      return nodes.length > 0 && nodes.every(node => node.nodeType === Node.ELEMENT_NODE && node.matches(OWN));
    }

    function relevant(record) {
      const target = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
      if (target?.closest(OWN)) return false;
      if (!ownOnly(record)) return true;
      // Only our own nodes moved. That matters when the host page removed a translation.
      return [...record.removedNodes].some(node => node.matches(TRANSLATION));
    }

    function schedule() {
      if (state !== 'on' || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        scan();
      }, DEBOUNCE_MS);
    }

    // Our own inserts and removals are dropped here, so only host changes reach the scheduler.
    function afterOwnWrites() {
      if (!observer) return;
      if (observer.takeRecords().some(record => !ownOnly(record) && relevant(record))) schedule();
    }

    function connect() {
      if (observer || !document.body) return;
      observer = new MutationObserver(records => {
        if (records.some(relevant)) schedule();
      });
      observer.observe(document.body, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ['style', 'class', 'hidden', 'width', 'height'],
      });
    }

    function halt() {
      generation++;
      controller?.abort();
      controller = null;
      observer?.disconnect();
      observer = null;
      clearTimeout(timer);
      timer = null;
      again = false;
    }

    function removeAll() {
      for (const {node} of tracked.values()) node.remove();
      tracked.clear();
    }

    // Reads every block first, then writes. Returns the blocks that still need a translation.
    function collect() {
      const stale = [];
      for (const [el, record] of tracked) {
        if (!el.isConnected || sourceOf(el) !== record.text || !layoutAllows(el)) stale.push(el);
      }
      for (const el of stale) {
        tracked.get(el).node.remove();
        tracked.delete(el);
      }
      const found = [];
      let unsafe = 0;
      for (const el of document.querySelectorAll(BLOCKS)) {
        const text = sourceOf(el);
        if (text === null) continue;
        if (!layoutAllows(el)) {
          unsafe++;
          continue;
        }
        const record = tracked.get(el);
        if (record?.text === text && record.node.isConnected && record.node.parentNode === el) continue;
        found.push({el, text});
      }
      skipped = unsafe;
      total = tracked.size + found.length;
      return found;
    }

    // Blocks in or near the viewport first, then the rest in document order.
    function byViewport(entries) {
      const height = innerHeight || 0;
      // 0: on screen, 1: within one screen above or below, 2: the rest. Document order inside each.
      const rank = entries.map(({el}) => {
        const rect = el.getBoundingClientRect();
        if (rect.bottom >= 0 && rect.top <= height) return 0;
        return rect.bottom >= -height && rect.top <= height * 2 ? 1 : 2;
      });
      return [0, 1, 2].flatMap(level => entries.filter((_, i) => rank[i] === level));
    }

    // Re-checks the group (reads), then inserts every translation (writes).
    function render(group, translations) {
      // A navigation after the round began leaves the old page's text out of the new page.
      if (pageKey() !== startedOn) return;
      const ready = [];
      group.forEach(({el, text}, index) => {
        if (el.isConnected && sourceOf(el) === text && layoutAllows(el)) {
          ready.push({el, text, translation: translations[index], lineHeight: lineRatio(el)});
        }
      });
      for (const {el, text, translation, lineHeight} of ready) {
        tracked.get(el)?.node.remove();
        const node = document.createElement('span');
        node.setAttribute('data-local-lens-translation', '');
        const tag = langFor(name);
        if (tag) node.lang = tag;
        node.style.cssText = translationStyle(lineHeight);
        node.textContent = translation;
        el.append(node);
        if (typeof node.animate === 'function' && !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
          node.animate(
            [{opacity: 0, transform: 'translateY(4px)'}, {opacity: 0.84, transform: 'translateY(0)'}],
            {duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)'}
          );
        }
        tracked.set(el, {text, node});
      }
      afterOwnWrites();
    }

    async function scan() {
      if (state !== 'on') return;
      // The page changed under this round. Navigation handling stops or restarts the translator.
      if (pageKey() !== startedOn) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      again = false;
      const run = generation;
      try {
        const entries = collect();
        afterOwnWrites();
        const cached = entries.filter(entry => cache.has(keyOf(entry.text)));
        render(cached, cached.map(entry => cache.get(keyOf(entry.text))));
        const pending = byViewport(entries.filter(entry => !cache.has(keyOf(entry.text))));
        // One request per distinct text. Every block with the same text gets the result.
        const owners = new Map();
        for (const entry of pending) {
          if (!owners.has(entry.text)) owners.set(entry.text, []);
          owners.get(entry.text).push(entry);
        }
        emit();
        const batches = growingBatches([...owners.keys()]);
        if (batches.length) controller = new AbortController();
        const signal = controller?.signal;
        let mismatches = 0;
        let next = 0;
        let stopped = false;
        const worker = async () => {
          while (!stopped && next < batches.length && current(run)) {
            const texts = batches[next++];
            const sentIn = name;
            const reply = await translate(texts, signal, sentIn);
            // A superseded round (language or service changed) shows nothing and reports no failure.
            // A valid reply is still kept under the language it used, and the next scan shows it.
            const superseded = run !== generation && state === 'on' && pageKey() === startedOn;
            if (!current(run) && !superseded) return;
            // The reply may name the language the model really used. That one decides the cache.
            const translations = Array.isArray(reply) ? reply : reply?.translations;
            const used = (!Array.isArray(reply) && typeof reply?.targetLanguage === 'string' && reply.targetLanguage.trim()) || sentIn;
            if (!Array.isArray(translations) || translations.length !== texts.length) {
              if (superseded) return;
              throw Error('模型返回的译文数量或格式不正确，请重试');
            }
            texts.forEach((text, index) => {
              const key = keyOf(text, used);
              cache.delete(key); // re-inserting moves the key to the newest end
              cache.set(key, translations[index]);
            });
            // Long sessions on endless pages keep adding text. Drop the oldest entries past the cap.
            for (const key of cache.keys()) { if (cache.size <= CACHE_LIMIT) break; cache.delete(key); }
            if (superseded) return;
            if (used !== name) {
              // The target language changed while the request ran, or the reply used another
              // language. Keep the result for its own language only, and scan again.
              if (used !== sentIn && name === sentIn && mismatches++ > 0) throw Error('译文语言与设置不一致，请重试');
              again = true;
              stopped = true;
              return;
            }
            const group = texts.flatMap(text => owners.get(text));
            render(group, group.map(entry => cache.get(keyOf(entry.text))));
            emit();
          }
        };
        await Promise.all(Array.from({length: Math.min(concurrency, batches.length)}, worker));
      } catch (failure) {
        if (current(run)) {
          // Translations already shown stay and the switch stays on. The cache and the tracked
          // blocks keep finished batches, so a retry only requests what is still missing.
          halt();
          state = 'error';
          error = failure?.message || String(failure);
        }
      } finally {
        busy = false;
        if (run === generation) controller = null;
        if (state === 'on' && (again || run !== generation)) scan();
        else emit();
      }
    }

    function start() {
      if (state === 'on') return;
      // Leaving 'error' keeps the shown translations. collect() only returns untranslated blocks.
      halt();
      state = 'on';
      error = '';
      startedOn = pageKey();
      connect();
      scan();
    }

    function pause() {
      if (state !== 'on') return;
      halt();
      state = 'paused';
      emit();
    }

    function stop() {
      halt();
      removeAll();
      state = 'off';
      error = '';
      total = 0;
      skipped = 0;
      emit();
    }

    // Ends the round in flight and scans again. Shown translations stay.
    function newRound() {
      generation++;
      controller?.abort();
      controller = null;
    }

    function retry() {
      if (state === 'error') start();
    }

    function reset() {
      stop();
      cache.clear();
    }

    return {
      start, pause, stop, reset, retry,
      // The service changed: abort requests in flight and rescan with the current concurrency.
      restart() {
        if (state !== 'on') return;
        newRound();
        scan();
      },
      setConcurrency(value) {
        concurrency = limitFor(value);
      },
      // A new target language replaces translations already on the page, in every state.
      setLanguage(value) {
        const next = String(value || '').trim();
        if (next === name) return;
        name = next;
        const shown = tracked.size > 0;
        removeAll();
        if (state === 'on') {
          // Results and failures of the old language round are ignored.
          newRound();
          scan();
        } else if (shown) {
          emit();
        }
      },
      get state() {
        return state;
      },
    };
  }

  globalThis.LocalLensPageTranslator = {create, langFor, growingBatches};
})();
