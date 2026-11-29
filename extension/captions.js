/* YouTube caption translation layer. Needs LocalLensCore (core.js) loaded first.
 *
 * LocalLensCaptions.create({translate, onState}) returns {start(), stop()}.
 *   translate(text) -> Promise<string>: translates one caption cue.
 *   onState(state) is called whenever the state changes, and once shortly after create().
 *   It is never called synchronously inside create(). state is a fresh object:
 *     enabled    boolean  start() is running on this video page.
 *     available  boolean  The address is a YouTube video page (/watch?v=...), so the caption
 *                         switch should be shown. It follows in-page navigation.
 *     error      string   Last translation error, '' when the latest translation worked.
 *     noCaptions boolean  Running, but the video has shown no caption for about 3 seconds.
 *
 * While running, the translation is drawn in one element with the data-local-lens-captions
 * attribute inside #movie_player, directly below the original caption, using the caption's
 * font family and size. It stays inside the player (so it is visible in fullscreen). When
 * there is no room below the caption, the original caption's container is moved up with the
 * CSS translate property (it does not touch the page's own transform) so the translation
 * still sits directly below it. stop() removes the element and puts the container back.
 * Leaving the video page stops a running session. A change of the v parameter keeps it on:
 * the caches and the shown translation are cleared and the new video's captions are translated.
 * The target language is read from chrome.storage.local (targetLanguage) and followed live.
 * Cached translations are kept per language.
 */
(() => {
  if (globalThis.LocalLensCaptions) return;
  const core = globalThis.LocalLensCore;
  const POLL_MS = 500;
  const MISSING_POLLS = 6;
  const GAP_PX = 4;
  const EDGE_PX = 4;

  function isVideoPage(href = location.href) {
    try {
      const url = new URL(href);
      return /(^|\.)youtube\.com$/.test(url.hostname) && url.pathname === '/watch' && Boolean(url.searchParams.get('v'));
    } catch {
      return false;
    }
  }

  function videoId(href = location.href) {
    try {
      return new URL(href).searchParams.get('v') || '';
    } catch {
      return '';
    }
  }

  function create({translate, onState}) {
    const state = {enabled: false, available: isVideoPage(), error: '', noCaptions: false};
    let reported = '';
    let timer = null;
    let layer = null;
    let lastHref = location.href;
    let lastVideo = videoId();
    let missing = 0;
    let language = '';
    let moved = null; // {element, original, shift}: the caption container moved up by place()
    // Errors are reported here, because update() only rejects when the failed cue is still current.
    const translator = core.captionTranslator(async text => {
      try {
        return await translate(text);
      } catch (error) {
        if (timer) emit({error: error?.message || String(error)});
        throw error;
      }
    }, render, () => language);

    // A changed language shows the same caption again in the new language.
    function setLanguage(value) {
      if (typeof value !== 'string' || value === language) return;
      language = value;
      translator.clear();
    }
    try {
      globalThis.chrome?.storage?.local?.get('targetLanguage')?.then(
        stored => { if (!language) setLanguage(stored?.targetLanguage); },
        () => {},
      );
      globalThis.chrome?.storage?.onChanged?.addListener((changes, area) => {
        if (area === 'local' && changes?.targetLanguage) setLanguage(changes.targetLanguage.newValue);
      });
    } catch {}

    function emit(changes) {
      Object.assign(state, changes);
      const snapshot = JSON.stringify(state);
      if (snapshot === reported) return;
      reported = snapshot;
      onState?.({...state});
    }

    function player() {
      return document.getElementById('movie_player');
    }

    function segments(root) {
      return Array.from((root || document).querySelectorAll('.ytp-caption-segment'))
        .filter(segment => segment.textContent.trim());
    }

    function readCaption() {
      const root = player();
      const found = segments(root);
      if (found.length) return found.map(segment => segment.textContent).join(' ').replace(/\s+/g, ' ').trim();
      const video = (root || document).querySelector('video');
      let text = '';
      for (const track of video?.textTracks || []) {
        if (track.mode === 'disabled' || !track.activeCues) continue;
        text += Array.from(track.activeCues).map(cue => cue.text).join(' ');
      }
      return text.replace(/\s+/g, ' ').trim();
    }

    // The element that holds the original caption: the outermost ancestor of the first
    // segment that is still inside the caption window container.
    function captionContainer(segment) {
      const own = segment.closest('.caption-window');
      if (own) return own;
      let node = segment;
      while (node.parentElement && !node.parentElement.classList.contains('ytp-caption-window-container') && node.parentElement !== player()) node = node.parentElement;
      return node;
    }

    function moveCaption(element, shift) {
      if (moved && moved.element !== element) restoreCaption();
      if (!moved) {
        if (!shift) return;
        moved = {element, original: element.style.translate, shift: 0};
      }
      moved.shift = shift;
      element.style.translate = shift ? '0 ' + -shift + 'px' : moved.original;
    }

    function restoreCaption() {
      if (!moved) return;
      moved.element.style.translate = moved.original;
      moved = null;
    }

    function ensureLayer() {
      const root = player();
      if (!root) return null;
      if (!layer) {
        layer = document.createElement('div');
        layer.setAttribute('data-local-lens-captions', '');
        layer.setAttribute('aria-live', 'polite');
        const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        layer.style.cssText = [
          'position:absolute', 'z-index:40', 'display:none', 'box-sizing:border-box',
          'width:max-content', 'max-width:90%', 'margin:0', 'padding:4px 12px',
          'border-radius:8px', 'text-align:center', 'white-space:pre-wrap', 'line-height:1.3',
          'box-shadow:0 4px 16px rgba(0,0,0,0.28)',
          'pointer-events:none', 'transform:translateX(-50%)',
          reducedMotion ? '' : 'transition:opacity 120ms cubic-bezier(0.2,0,0,1)',
        ].filter(Boolean).join(';');
      }
      if (layer.parentNode !== root) root.append(layer);
      return layer;
    }

    // Reads every measurement first, then writes the layer's style, then reads its height once.
    function place() {
      const root = player();
      if (!layer || !root || layer.style.display === 'none') return;
      const box = root.getBoundingClientRect();
      const found = segments(root);
      let caption = null;
      let font;
      let container = null;
      if (found.length) {
        container = captionContainer(found[0]);
        // Rects include the shift applied earlier, so take it out to get the original position.
        const applied = moved && moved.element === container ? moved.shift : 0;
        const rects = found.map(segment => segment.getBoundingClientRect());
        caption = {
          top: Math.min(...rects.map(rect => rect.top)) - box.top + applied,
          bottom: Math.max(...rects.map(rect => rect.bottom)) - box.top + applied,
          left: Math.min(...rects.map(rect => rect.left)) - box.left,
          right: Math.max(...rects.map(rect => rect.right)) - box.left,
        };
        const style = getComputedStyle(found[0]);
        font = {family: style.fontFamily, size: style.fontSize, color: style.color, background: style.backgroundColor};
      } else {
        font = {
          family: '"YouTube Noto", Roboto, Arial, sans-serif',
          size: Math.max(16, Math.round(box.height * 0.045)) + 'px',
          color: '#fff',
          background: 'rgba(8, 8, 8, 0.75)',
        };
      }
      layer.style.fontFamily = font.family;
      layer.style.fontSize = font.size;
      layer.style.color = font.color;
      layer.style.backgroundColor = font.background;
      layer.style.left = (caption ? (caption.left + caption.right) / 2 : box.width / 2) + 'px';
      if (!caption) {
        restoreCaption();
        layer.style.top = '';
        layer.style.bottom = Math.round(box.height * 0.1) + 'px';
        return;
      }
      layer.style.bottom = '';
      const height = layer.offsetHeight;
      const shift = Math.max(0, Math.ceil(caption.bottom + GAP_PX + height + EDGE_PX - box.height));
      moveCaption(container, shift);
      layer.style.top = Math.max(EDGE_PX, caption.bottom - shift + GAP_PX) + 'px';
    }

    function render(text) {
      if (!timer) return;
      if (!text) {
        restoreCaption();
        if (layer) {
          layer.style.display = 'none';
          layer.textContent = '';
        }
        return;
      }
      if (!ensureLayer()) return;
      const changed = layer.textContent !== text || layer.style.display === 'none';
      layer.textContent = text;
      layer.style.display = 'block';
      place();
      if (changed && typeof layer.animate === 'function' && !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
        layer.animate([{opacity: 0}, {opacity: 1}], {duration: 120, easing: 'cubic-bezier(0.2, 0, 0, 1)'});
      }
      emit({error: ''});
    }

    function poll() {
      if (location.href !== lastHref) {
        lastHref = location.href;
        // A changed hash or other parameter keeps the session; another video does not.
        if (!isVideoPage()) {
          stop();
          emit({available: false});
          return;
        }
        if (videoId() !== lastVideo) {
          lastVideo = videoId();
          // Same session, new video: forget the old video's translations and start over.
          translator.stop();
          missing = 0;
          emit({error: '', noCaptions: false});
          return;
        }
      }
      const text = readCaption();
      if (!text) {
        translator.update('');
        missing++;
        if (missing >= MISSING_POLLS) emit({noCaptions: true});
        return;
      }
      missing = 0;
      emit({noCaptions: false});
      if (layer && layer.parentNode !== player() && layer.style.display !== 'none') ensureLayer();
      place();
      // The error was already reported by the translate wrapper above.
      translator.update(text.slice(0, 24000)).catch(() => {});
    }

    function start() {
      if (timer) return;
      if (!isVideoPage()) {
        emit({available: false, enabled: false});
        return;
      }
      lastHref = location.href;
      lastVideo = videoId();
      missing = 0;
      timer = setInterval(poll, POLL_MS);
      emit({available: true, enabled: true, error: '', noCaptions: false});
      poll();
    }

    function stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      translator.stop();
      restoreCaption();
      layer?.remove();
      layer = null;
      emit({enabled: false, error: '', noCaptions: false});
    }

    function checkAddress() {
      if (timer) {
        poll();
        return;
      }
      lastHref = location.href;
      lastVideo = videoId();
      emit({available: isVideoPage()});
    }

    document.addEventListener('yt-navigate-finish', checkAddress);
    window.addEventListener('popstate', checkAddress);
    queueMicrotask(() => emit({}));
    return {start, stop};
  }

  globalThis.LocalLensCaptions = {create};
})();
