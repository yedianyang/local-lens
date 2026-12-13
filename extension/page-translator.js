/* Bilingual reading engine for the part of the page near the reader. Needs core.js and
 * dom-extract.js loaded first. It can start while the page still loads, also before <body> exists.
 *
 * Range: the screen and the two screens below it. An IntersectionObserver watches every block
 * (dom-extract BLOCKS, without our own nodes) and reports which ones are in range. A block is in
 * range only with a positive area inside it. A block with no area at all, such as an empty one,
 * waits outside the range: a change inside it asks for a new report. The page is listed once when
 * the translator starts; after that a MutationObserver on the root element adds new subtrees to the
 * watch list and removes deleted ones. Source text, layout checks, position measurement and
 * requests are done only for blocks in range.
 * Scans: when the first range report arrives; when a report adds blocks to the range while nothing
 * scrolls; 300 ms after the page or a box inside it stopped scrolling, either way, also when the
 * range holds the same blocks; and after page changes that touch a block in range, at most once a
 * second. During a scroll the other scans wait for that one, unless the scroll goes on for two
 * seconds without a 300 ms pause: then the waiting scans run, at most once a second. New blocks
 * only join the watch list, their range report decides; the block around them is checked when it
 * had a record. A moved block in range is checked at its new place. After a scroll up only blocks
 * on the screen are requested: blocks inside the window and inside the scrolling area of every box
 * around them that clips them, such as a scrolling box. A box whose earlier position is not known
 * counts as scrolled up. A scan that starts while a round runs waits for the round to end, and then
 * like the other scans for a scroll in progress. A scroll that stops while a round runs also ends that round:
 * its requests in flight finish, the batches not sent yet are dropped. Before each batch, blocks
 * that left the range are taken out of it. After our inserts the next batch first waits for a
 * frame, so the range shows the layout with those inserts.
 * A translation out of range is checked again only when its block returns, at the next scan when a
 * change touched the block while it was in range, or at the first scan after start() or retry()
 * when the block was in range before the pause or the error. A block or translation that leaves the
 * page drops its record at once; start() and retry() drop the ones that left while nothing watched.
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
 *     total    number of translatable blocks found so far that are still on the page. A scroll
 *              does not lower it; a removed block or one that fails its next check does.
 *     skipped  number of blocks found so far that are left alone because a translation there
 *              would be clipped. Not part of total.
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
  const {TRANSLATION, OWN, BLOCKS, sourceOf} = globalThis.LocalLensDomExtract;

  const READABLE_DISPLAY = new Set(['block', 'flow-root', 'list-item', 'inline-block', 'table-cell', 'table-caption']);
  const AUTO_HEIGHTS = new Set(['', 'auto', 'min-content', 'max-content', 'fit-content', 'stretch', 'initial', 'unset']);
  // Page changes are scanned at most once a second, a scroll once it has stopped for 300 ms. A scroll
  // that goes on for two seconds without that pause lets the waiting scans run, at most once a second.
  const CHANGE_INTERVAL_MS = 1000;
  const SCROLL_SETTLE_MS = 300;
  const LONG_SCROLL_MS = 2000;
  // Longest wait for the frame after our inserts. A tab may render no frames.
  const FRAME_WAIT_MS = 100;
  // Capture sees the scroll events of boxes inside the page too; they do not bubble.
  const SCROLL_LISTENER = {capture: true, passive: true};
  const MAX_CONCURRENCY = 8;
  // The range reaches two screens below the screen. Only one margin is set: rootMargin and
  // scrollMargin together widen the range far past three screens.
  const RANGE_MARGIN = '0px 0px 200% 0px';
  // A block that only touches the range has no area inside it and stays out.
  const RANGE_THRESHOLD = 1e-6;
  // The attributes that sourceOf() and layoutAllows() read.
  const MUTATIONS = {
    childList: true, subtree: true, characterData: true,
    attributes: true,
    attributeFilter: ['style', 'class', 'hidden', 'width', 'height', 'aria-hidden', 'role', 'translate', 'contenteditable'],
  };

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

  // Removes and returns the batch with number index (0 for the first) from the front of queue.
  function takeBatch(queue, index) {
    const {count, chars} = BATCH_STEPS[index] || {count: 20, chars: 24000};
    let end = Math.min(1, queue.length);
    let size = end ? queue[0].length : 0;
    while (end < queue.length && end < count && size + queue[end].length <= chars) size += queue[end++].length;
    return queue.splice(0, end);
  }

  function growingBatches(texts) {
    const queue = [...texts];
    const out = [];
    while (queue.length) out.push(takeBatch(queue, out.length));
    return out;
  }

  // Settings hold a free-text language name. Returns a BCP 47 tag, or '' when it is unclear.
  function langFor(name) {
    const value = String(name || '').trim().toLowerCase();
    if (!value) return '';
    for (const [tag, pattern] of LANGS) if (pattern.test(value)) return tag;
    return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(value) ? value : '';
  }

  function overflowY(style) {
    return style.overflowY || style.overflow || 'visible';
  }

  function overflowX(style) {
    return style.overflowX || style.overflow || 'visible';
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

  const hasArea = rect => rect.width > 0 && rect.height > 0;

  function create({translate, onState, concurrency: initialConcurrency}) {
    const tracked = new Map();
    // Every block found so far that is still on the page, with the result of its last check:
    // true when it can be translated, false when its layout would clip the translation.
    // A block keeps its entry when it leaves the range.
    const discovered = new Map();
    const cache = new Map();
    const CACHE_LIMIT = 3000;
    let state = 'off';
    let name = '';
    // Watches the root element (or the document until it has one) for host page changes.
    let observer = null;
    // Reports which blocks are in range.
    let rangeObserver = null;
    const inRange = new Set();
    // Blocks with no area at all that intersect the range, such as empty ones. They are not in range
    // and get no request. A change inside one asks the observer for a new report.
    const waiting = new Set();
    // Blocks that a page change touched while they were in range, and the blocks in range when the
    // translator paused or failed. The next scan checks them, also when they left the range since,
    // for example because the change hid them. A pause or an error keeps only the blocks that have a
    // record in discovered.
    const dirty = new Set();
    let firstReport = true;
    // Change scan timer, the timer that waits for a scroll to stop, and the one that ends the wait
    // of a scroll that goes on too long.
    let timer = null;
    let scrollTimer = null;
    let longTimer = null;
    let longScroll = false;
    // A scan waits for the scroll to stop.
    let held = false;
    // Last scroll position {x, y} of the page (document) and of each box, for the direction.
    let offsets = new WeakMap();
    let scrolledUp = false;
    let busy = false;
    let again = false;
    let generation = 0;
    // Counts the scrolls that stopped while a round ran. Such a round sends no more batches, and
    // the requests in flight still finish: newRound() would abort them.
    let rangeVersion = 0;
    // Counts our writes that move blocks: translations inserted, and stale ones removed.
    let writes = 0;
    let controller = null;
    let error = '';
    let startedOn = '';
    let concurrency = limitFor(initialConcurrency);

    const keyOf = (text, language = name) => language + '\u0000' + text;
    const current = run => run === generation && state === 'on' && pageKey() === startedOn;

    function emit() {
      let total = 0;
      let skipped = 0;
      for (const translatable of discovered.values()) translatable ? total++ : skipped++;
      onState?.({state, done: tracked.size, total: Math.max(total, tracked.size), skipped, busy, error});
    }

    // The first change starts the interval and later changes do not move it, so a page that never
    // stops changing is still scanned once a second. During a scroll the scan after the scroll
    // covers the change, unless the scroll has gone on too long.
    function schedule() {
      if (state !== 'on' || timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (scrollTimer !== null && !longScroll) held = true;
        else scan();
      }, CHANGE_INTERVAL_MS);
    }

    // A waiting block may have an area now. A new observe() gets a new report for it.
    function wake(block) {
      waiting.delete(block);
      rangeObserver.unobserve(block);
      rangeObserver.observe(block);
    }

    // The innermost block around el, or el itself, changed. Returns true when it is in range; then
    // the next scan checks it even if it leaves the range first. A waiting block gets a new report.
    function touch(el) {
      const block = el?.closest(BLOCKS);
      if (!block) return false;
      if (inRange.has(block)) {
        dirty.add(block);
        return true;
      }
      if (waiting.has(block)) wake(block);
      return false;
    }

    // An attribute can change el and everything inside it, for example a style on <body>.
    function reaches(el) {
      let hit = touch(el);
      if (!el.firstElementChild) return hit;
      for (const block of inRange) {
        if (!el.contains(block)) continue;
        dirty.add(block);
        hit = true;
      }
      for (const block of [...waiting]) if (el.contains(block)) wake(block);
      return hit;
    }

    // Text or an inline element changes the text of the block that holds it. Whitespace between
    // blocks changes nothing.
    function inlineChange(node, parent) {
      if (node.nodeType === Node.TEXT_NODE) return /\S/.test(node.nodeValue) && touch(parent);
      return node.nodeType === Node.ELEMENT_NODE && touch(parent);
    }

    // The blocks of a moved subtree keep their watch and may get no new report. Those in range are
    // checked, because the new place can hide them, for example inside <nav>.
    function movedInRange(blocks) {
      let hit = false;
      for (const el of blocks) {
        if (!inRange.has(el)) continue;
        dirty.add(el);
        hit = true;
      }
      return hit;
    }

    function blocksIn(node) {
      const blocks = [...node.querySelectorAll(BLOCKS)];
      if (node.matches(BLOCKS)) blocks.unshift(node);
      return blocks;
    }

    // Hands the records of our own writes, and of host changes made in between, to changed(). It
    // leaves our own inserts and removals out, so only host changes reach the scheduler.
    function afterOwnWrites() {
      if (observer) changed(observer.takeRecords());
    }

    function watch(el) {
      if (!el.closest(OWN)) rangeObserver.observe(el);
    }

    // Blocks in an added subtree join the watch list. Their first report says if they are in range,
    // so they do not scan here. A new block inside a block that had a record makes that one a
    // container, which is checked. Returns true when the node changes a block in range.
    function added(node, parent) {
      if (node.nodeType !== Node.ELEMENT_NODE) return inlineChange(node, parent);
      if (!node.isConnected || node.closest(OWN)) return false;
      const blocks = blocksIn(node);
      if (!blocks.length) return inlineChange(node, parent);
      for (const el of blocks) watch(el);
      let hit = movedInRange(blocks);
      const owner = parent?.closest(BLOCKS);
      if (owner && discovered.has(owner)) hit = touch(owner) || hit;
      return hit;
    }

    // A translation removed from its block. Our own removals change tracked first, so a record that
    // still holds the node means the host page removed it. The record goes at once, in range or
    // not. Returns true when the block is in range: then a scan puts the cached text back. A block
    // out of range gets it when it returns.
    function translationRemoved(node, parent) {
      if (!parent || tracked.get(parent)?.node !== node) return false;
      tracked.delete(parent);
      // The page moved the translation somewhere else. It is ours, so it goes.
      if (node.isConnected) node.remove();
      return inRange.has(parent);
    }

    // A block that left the page loses its watch, its record and its count.
    function forget(el) {
      rangeObserver.unobserve(el);
      discovered.delete(el);
      waiting.delete(el);
      dirty.delete(el);
      // The translation goes too, so the block shows no stale one if the page puts it back.
      tracked.get(el)?.node.remove();
      tracked.delete(el);
      return inRange.delete(el);
    }

    // A subtree that left the page leaves the watch list. A moved subtree is still connected and
    // stays, and its blocks in range are checked. The block it left may hold no block any more and
    // be a reading block now. Returns true when the node changes a block in range.
    function removed(node, parent) {
      if (node.nodeType !== Node.ELEMENT_NODE) return inlineChange(node, parent);
      if (node.matches(TRANSLATION)) return translationRemoved(node, parent);
      if (node.matches(OWN)) return false;
      const blocks = blocksIn(node);
      if (!blocks.length) return inlineChange(node, parent);
      let hit = false;
      if (node.isConnected) hit = movedInRange(blocks);
      else for (const el of blocks) hit = forget(el) || hit;
      const owner = parent?.closest(BLOCKS);
      if (owner?.isConnected && !owner.querySelector(BLOCKS)) hit = touch(owner) || hit;
      return hit;
    }

    // Reads every record, from the observer callback and from takeRecords() after our own writes,
    // so a new subtree later in the batch is not missed. Changes inside our own nodes (panel,
    // selection card, captions, translations) are left out. Other changes scan only when they
    // touch a block in range. Every record is read to the end: it also notes the blocks to check.
    function changed(records) {
      let rootArrived = false;
      // A scan that is already scheduled covers these records too.
      let rescan = timer !== null;
      // Only removals change the numbers here. They are shown at once, without a scan.
      const counted = tracked.size + discovered.size;
      for (const record of records) {
        if (record.target === document) rootArrived = true;
        const parent = record.target.nodeType === Node.ELEMENT_NODE ? record.target : record.target.parentElement;
        if (parent?.closest(OWN)) continue;
        if (record.type === 'attributes') {
          rescan = reaches(parent) || rescan;
        } else if (record.type === 'characterData') {
          rescan = (record.target.nodeType === Node.TEXT_NODE && touch(parent)) || rescan;
        } else {
          for (const node of record.removedNodes) rescan = removed(node, parent) || rescan;
          for (const node of record.addedNodes) rescan = added(node, parent) || rescan;
        }
      }
      // The root element arrived. From now on the root and everything in it is observed.
      if (rootArrived && document.documentElement) {
        observer.disconnect();
        observeRoot();
      }
      if (tracked.size + discovered.size !== counted) emit();
      if (rescan) schedule();
    }

    // The page and every box inside it that scrolls, sideways too. The direction compares the
    // vertical position with the last one of the same scroller; a sideways scroll keeps it. A box
    // whose earlier position is not known may have moved either way, so it counts as scrolled up:
    // then only blocks on the screen are requested. Once the scroll has stopped for 300 ms the range
    // is scanned, also when it holds the same blocks: other blocks may be on the screen now. A round
    // in flight then sends no more batches; the scan follows it.
    function scrolled(event) {
      const box = event.target.nodeType === Node.ELEMENT_NODE ? event.target : document;
      if (box !== document && box.closest(OWN)) return;
      const x = box === document ? scrollX : box.scrollLeft;
      const y = box === document ? scrollY : box.scrollTop;
      const last = offsets.get(box);
      if (last && last.x === x && last.y === y) return;
      if (!last || last.y !== y) scrolledUp = !last || y < last.y;
      offsets.set(box, {x, y});
      // The first scroll after a pause. Waiting scans may run when it goes on for too long, for
      // example in a box that scrolls by itself all the time. A change timer that is set already
      // runs the scan then, so scans stay a second apart.
      if (scrollTimer === null) {
        longTimer = setTimeout(() => {
          longTimer = null;
          longScroll = true;
          if (held && timer === null) scan();
        }, LONG_SCROLL_MS);
      }
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(scrollStopped, SCROLL_SETTLE_MS);
      if (longScroll && held) schedule();
    }

    // Ends the wait for a scroll to stop, the long-scroll wait and the change timer.
    function clearWaits() {
      clearTimeout(scrollTimer);
      scrollTimer = null;
      clearTimeout(longTimer);
      longTimer = null;
      longScroll = false;
      clearTimeout(timer);
      timer = null;
    }

    // This scan also covers the page changes and the range reports that waited for the scroll.
    function scrollStopped() {
      clearWaits();
      if (busy) rangeVersion++;
      scan();
    }

    // Notes the scroll position of every box around a block in range that has none yet. A box that
    // was scrolled before the start then gets the right direction on its first scroll.
    function remember(el) {
      for (let node = el.parentElement; node && !offsets.has(node); node = node.parentElement) {
        offsets.set(node, {x: node.scrollLeft, y: node.scrollTop});
      }
    }

    // A block is in range with a positive area inside it; one that only touches the range has none
    // and stays out. A block with no area at all, such as an empty one, is reported once with ratio
    // 1 and not again when text arrives. It waits: touch() asks for a new report. Range reports come
    // from the observer callback, and from takeRecords() before a batch.
    function reported(entries) {
      let entered = false;
      for (const {target, isIntersecting, intersectionRect, boundingClientRect} of entries) {
        const near = isIntersecting && target.isConnected;
        if (near && hasArea(intersectionRect)) {
          if (!inRange.has(target)) entered = true;
          inRange.add(target);
          waiting.delete(target);
        } else {
          inRange.delete(target);
          if (near && !hasArea(boundingClientRect)) waiting.add(target);
          else waiting.delete(target);
        }
        if (near) remember(target);
      }
      // The first report starts translation at once. Later reports scan when blocks joined the
      // range; during a scroll the scan waits until the scroll stops. A round in flight is not
      // stopped, the scan follows it.
      if (firstReport || (entered && scrollTimer === null)) {
        firstReport = false;
        scan();
      } else if (entered) {
        held = true;
      }
    }

    // Our inserts move the blocks after them, and the browser reports the new range with the next
    // frame. Waits for that frame and the task after it, then takes the reports not delivered yet.
    // A hidden tab renders no frames and goes on at once; a tab that renders none for FRAME_WAIT_MS
    // goes on then.
    function laidOut() {
      return new Promise(resolve => {
        if (document.visibilityState === 'hidden') {
          resolve();
          return;
        }
        const done = () => {
          clearTimeout(fallback);
          resolve();
        };
        const fallback = setTimeout(done, FRAME_WAIT_MS);
        requestAnimationFrame(() => setTimeout(done, 0));
      }).then(() => {
        const entries = rangeObserver?.takeRecords() ?? [];
        if (entries.length) reported(entries);
      });
    }

    function observeRoot() {
      const root = document.documentElement;
      // Without a root element only its arrival can be seen. Then the root is observed instead.
      if (root) observer.observe(root, MUTATIONS);
      else observer.observe(document, {childList: true});
    }

    function connect() {
      firstReport = true;
      scrolledUp = false;
      offsets = new WeakMap([[document, {x: scrollX, y: scrollY}]]);
      addEventListener('scroll', scrolled, SCROLL_LISTENER);
      const supportsScrollMargin = 'scrollMargin' in IntersectionObserver.prototype;
      const ranges = new IntersectionObserver(entries => {
        // A report queued before halt() can still arrive. It belongs to an observer that is gone.
        if (ranges === rangeObserver) reported(entries);
      }, supportsScrollMargin
        ? {scrollMargin: RANGE_MARGIN, threshold: RANGE_THRESHOLD}
        : {rootMargin: RANGE_MARGIN, threshold: RANGE_THRESHOLD});
      rangeObserver = ranges;
      // The only listing of the whole page. Later changes come from the mutation observer.
      for (const el of document.querySelectorAll(BLOCKS)) watch(el);
      const mutations = new MutationObserver(records => {
        if (mutations === observer) changed(records);
      });
      observer = mutations;
      observeRoot();
    }

    function halt() {
      generation++;
      controller?.abort();
      controller = null;
      observer?.disconnect();
      observer = null;
      rangeObserver?.disconnect();
      rangeObserver = null;
      // Nothing watches the page until start(). It may hide or change the blocks in range in the
      // meantime, also so that they leave the range, so the first scan after start() checks them.
      // Only blocks with a record are kept: a block never checked is checked when it is in range.
      for (const el of inRange) dirty.add(el);
      for (const el of dirty) if (!discovered.has(el)) dirty.delete(el);
      inRange.clear();
      waiting.clear();
      removeEventListener('scroll', scrolled, SCROLL_LISTENER);
      clearWaits();
      held = false;
      again = false;
    }

    function removeAll() {
      for (const {node} of tracked.values()) node.remove();
      tracked.clear();
      afterOwnWrites();
    }

    // Drops every translation whose block left the page, or that left its block, and the blocks
    // found that left the page, for example while nothing watched during a pause.
    function prune() {
      let removedAny = false;
      for (const [el, record] of tracked) {
        if (el.isConnected && record.node.parentNode === el) continue;
        record.node.remove();
        tracked.delete(el);
        removedAny = true;
      }
      for (const el of discovered.keys()) if (!el.isConnected) discovered.delete(el);
      if (removedAny) writes++;
    }

    // Reads the blocks to check first, then writes. Returns the blocks in range that still need a
    // translation. Checked are the blocks in range and the blocks a change touched while they were
    // in range. Other blocks out of range are not read: their translation and their entry in
    // discovered are checked again when they return.
    function collect() {
      prune();
      const checks = new Set(inRange);
      for (const el of dirty) checks.add(el);
      dirty.clear();
      const stale = [];
      const found = [];
      for (const el of checks) {
        if (!el.isConnected) continue;
        const text = sourceOf(el);
        const translatable = text !== null && layoutAllows(el);
        if (text === null) discovered.delete(el);
        else discovered.set(el, translatable);
        const record = tracked.get(el);
        if (record && translatable && record.text === text) continue;
        if (record) stale.push(el);
        if (translatable && inRange.has(el)) found.push({el, text});
      }
      for (const el of stale) {
        tracked.get(el).node.remove();
        tracked.delete(el);
      }
      if (stale.length) writes++;
      return found;
    }

    // Blocks on screen first, then the rest of the range. After a scroll up only the blocks on
    // screen: the reader moves away from the rest. On screen is the part of a block inside the window
    // and inside the scrolling area of every box around it that clips it, such as a scrolling box
    // smaller than the window.
    // Document order inside each group, not the order in which the range reports arrived. Only these
    // blocks and the boxes around them are measured, each box once.
    function byViewport(entries, onScreenOnly) {
      const ordered = entries.slice().sort((a, b) =>
        a.el === b.el ? 0 : (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
      const clips = new Map();
      // A box clips its content to its scrolling area: inside the border and without the
      // scrollbars. client* and offset* sizes are layout pixels; the ratio of the box on the screen
      // to offset* turns them into screen pixels, also when the box or a box around it is
      // transformed. Without those sizes (no layout, an inline box) the clip is the inner edge of
      // the border.
      const clipOf = node => {
        if (!clips.has(node)) {
          const style = getComputedStyle(node);
          let clip = null;
          if (overflowX(style) !== 'visible' || overflowY(style) !== 'visible') {
            const rect = node.getBoundingClientRect();
            if (node.offsetWidth > 0 && node.offsetHeight > 0 && node.clientWidth > 0 && node.clientHeight > 0) {
              const x = rect.width / node.offsetWidth;
              const y = rect.height / node.offsetHeight;
              const left = rect.left + node.clientLeft * x;
              const top = rect.top + node.clientTop * y;
              clip = {top, bottom: top + node.clientHeight * y, left, right: left + node.clientWidth * x};
            } else {
              const border = side => parseFloat(style['border' + side + 'Width']) || 0;
              clip = {
                top: rect.top + border('Top'), bottom: rect.bottom - border('Bottom'),
                left: rect.left + border('Left'), right: rect.right - border('Right'),
              };
            }
          }
          clips.set(node, clip);
        }
        return clips.get(node);
      };
      const onScreen = ordered.map(({el}) => {
        const rect = el.getBoundingClientRect();
        let top = Math.max(rect.top, 0);
        let bottom = Math.min(rect.bottom, innerHeight || 0);
        let left = Math.max(rect.left, 0);
        let right = Math.min(rect.right, innerWidth || 0);
        // The root and <body> pass their overflow on to the window.
        for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
          if (bottom <= top || right <= left) break;
          const clip = clipOf(node);
          if (!clip) continue;
          top = Math.max(top, clip.top);
          bottom = Math.min(bottom, clip.bottom);
          left = Math.max(left, clip.left);
          right = Math.min(right, clip.right);
        }
        return bottom > top && right > left;
      });
      const first = ordered.filter((_, i) => onScreen[i]);
      return onScreenOnly ? first : [...first, ...ordered.filter((_, i) => !onScreen[i])];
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
      if (ready.length) writes++;
      afterOwnWrites();
    }

    async function scan() {
      if (state !== 'on') return;
      // This scan, or the one after the round in flight, covers what waited for a scroll to stop.
      held = false;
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
        // The writes that the range shows: those before this scan. Every worker compares it with
        // writes before it takes a batch.
        let laid = writes;
        const entries = collect();
        afterOwnWrites();
        const cached = [];
        const uncached = [];
        for (const entry of entries) (cache.has(keyOf(entry.text)) ? cached : uncached).push(entry);
        render(cached, cached.map(entry => cache.get(keyOf(entry.text))));
        const pending = byViewport(uncached, scrolledUp);
        // One request per distinct text. Every block with the same text gets the result.
        const owners = new Map();
        for (const entry of pending) {
          if (!owners.has(entry.text)) owners.set(entry.text, []);
          owners.get(entry.text).push(entry);
        }
        emit();
        let queue = [...owners.keys()];
        if (queue.length) controller = new AbortController();
        const signal = controller?.signal;
        const version = rangeVersion;
        let mismatches = 0;
        let step = 0;
        let stopped = false;
        // The next batch. Blocks that left the range since the scan, for example pushed down by the
        // translations above them, are not sent. The batches keep growing.
        const take = () => {
          queue = queue.filter(text => {
            const near = owners.get(text).filter(({el}) => inRange.has(el));
            owners.set(text, near);
            return near.length > 0;
          });
          return takeBatch(queue, step++);
        };
        const worker = async () => {
          // A scroll that stopped (rangeVersion) ends the round. Requests in flight still finish.
          while (!stopped && current(run) && version === rangeVersion) {
            // Our writes moved the blocks after them. The next batch waits until the range shows that
            // layout, then the loop checks the round again. Each worker waits for itself: writes made
            // while it waits need another frame.
            if (laid !== writes && queue.length) {
              const mark = writes;
              await laidOut();
              laid = Math.max(laid, mark);
              continue;
            }
            const texts = take();
            if (!texts.length) return;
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
        await Promise.all(Array.from({length: Math.min(concurrency, queue.length)}, worker));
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
        const queued = state === 'on' && (again || run !== generation);
        // A scan that waited for this round also waits for a scroll in progress to stop, unless the
        // scroll has gone on too long. The scan after the scroll covers it. A new round (language or
        // service changed) scans at once.
        const scrolling = run === generation && scrollTimer !== null && !longScroll;
        if (queued && scrolling) held = true;
        if (queued && !scrolling) scan();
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
      // Blocks and translations may have left the page while nothing watched. A page with no block
      // left gets no range report and no scan, so their records go here.
      prune();
      // Both observers start now, without waiting for DOMContentLoaded. The first range report scans.
      connect();
      emit();
    }

    function pause() {
      if (state !== 'on') return;
      halt();
      state = 'paused';
      emit();
    }

    // pause() and an error keep the translations and the blocks found. stop() clears both.
    function stop() {
      halt();
      removeAll();
      discovered.clear();
      dirty.clear();
      state = 'off';
      error = '';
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
