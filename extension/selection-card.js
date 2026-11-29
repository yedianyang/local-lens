/* Page selection and its floating translation card. */
(() => {
  function create({
    core, tokens, icons, text: TEXT, getHost, getShadow, getTargetLanguage, pageKey, keyOf,
    rpc, saveNote, say, safe, onCaptureChange, maxSelection,
  }) {
    // Selected text is captured with the address it came from.
    let captured = null;
    let capturedRange = null;
    let cardHost = null;
    let cardShadow = null;
    let cardState = null;
    const uiFocused = () => document.activeElement === getHost() || (cardHost !== null && document.activeElement === cardHost);
    function liveSelection() {
      try {
        const selection = getSelection();
        const root = selection?.anchorNode?.getRootNode?.();
        if (root === getShadow() || (cardShadow && root === cardShadow)) return '';
        return selection?.toString().trim() || '';
      } catch {
        return '';
      }
    }
    function pageSelection() {
      return uiFocused() ? '' : liveSelection();
    }
    function selectionAnchor() {
      try {
        const range = getSelection()?.rangeCount ? getSelection().getRangeAt(0) : null;
        const rects = range?.getClientRects ? Array.from(range.getClientRects()).filter(rect => rect.width || rect.height) : [];
        const rect = rects.at(-1) || range?.getBoundingClientRect?.();
        if (!rect || !(rect.width || rect.height)) return null;
        return {left: rect.left + scrollX, bottom: rect.bottom + scrollY};
      } catch {
        return null;
      }
    }
    // The selection a question or a note takes along. The reader can remove it, and one that is
    // too long to send is left out. A new capture is a new object, so it comes back by itself.
    let removedContext = null;
    function contextText() {
      if (!captured || captured === removedContext || captured.text.length > maxSelection) return '';
      return captured.text;
    }
    function clearContext() {
      removedContext = captured;
      onCaptureChange();
    }
    // The live range as node and offset pairs, so the same words at another place count as a new selection.
    function selectionRange() {
      try {
        const selection = getSelection();
        if (!selection?.rangeCount) return null;
        const range = selection.getRangeAt(0);
        return {sc: range.startContainer, so: range.startOffset, ec: range.endContainer, eo: range.endOffset};
      } catch {
        return null;
      }
    }
    const sameRange = (a, b) => !a || !b || (a.sc === b.sc && a.so === b.so && a.ec === b.ec && a.eo === b.eo);
    function capture(text, {pinned = false} = {}) {
      const live = liveSelection() === text;
      captured = {text, url: location.href, title: document.title, anchor: selectionAnchor(), pinned};
      capturedRange = live ? selectionRange() : null;
      onCaptureChange();
    }
    const getCaptured = () => captured;
    function clearCaptured() {
      captured = null;
      capturedRange = null;
      onCaptureChange();
    }
    function selectedText() {
      if (!captured) throw Error(TEXT.noSelection);
      if (captured.text.length > maxSelection) throw Error(TEXT.selectionTooLong);
      return captured.text;
    }
    function syncSelection() {
      const text = pageSelection();
      const range = selectionRange();
      if (text) {
        if (!captured || captured.text !== text || !sameRange(capturedRange, range)) capture(text);
      } else if (!uiFocused()) {
        clearCaptured();
      }
      // A card opened from the context menu belongs to the text chosen there, even if the live selection changes.
      if (cardState && !cardState.source.pinned && !uiFocused()) {
        if (cardState.source.text !== liveSelection() || !sameRange(cardState.range, range)) closeCard();
      }
    }
    document.addEventListener('selectionchange', syncSelection);

    // Selection card: its own host in document coordinates, so it scrolls with the text.
    function ensureCard() {
      if (!cardHost) {
        cardHost = document.createElement('div');
        cardHost.id = 'local-lens-card';
        cardHost.style.cssText = 'all:initial!important;position:absolute!important;left:0!important;top:0!important;width:0!important;height:0!important;overflow:visible!important;display:block!important;z-index:2147483647!important';
        cardShadow = cardHost.attachShadow({mode: 'closed'});
        cardShadow.innerHTML = `<style>${tokens}
 .card{position:absolute;width:min(360px,calc(100vw - 16px));padding:var(--s3) var(--s1) var(--s1) var(--s4);border-radius:var(--r-md);
  background:var(--floating);color:var(--ink);box-shadow:var(--shadow);outline:1px solid var(--line);outline-offset:-1px;
  font-size:15px;line-height:1.6;animation:lens-card-in var(--motion-state)}
 @keyframes lens-card-in{from{opacity:0}to{opacity:1}}
 #cardText{padding-right:var(--s3);white-space:pre-wrap;overflow-wrap:anywhere;max-height:40vh;overflow:auto}
 .card[data-state=loading] #cardText{min-height:44px;animation:lens-shimmer 1.2s ease-in-out infinite;
  background:linear-gradient(var(--surface-2),var(--surface-2)) 0 6px/86% 10px no-repeat,linear-gradient(var(--surface-2),var(--surface-2)) 0 30px/58% 10px no-repeat}
 .card[data-state=error] #cardText{color:var(--danger);font-size:13px}
 .actions{display:flex;justify-content:flex-end;gap:var(--s1)}
 #cardSave,#cardReconnect{color:var(--accent);font-weight:600}
 #cardSave:disabled{color:var(--ink-3);cursor:default;transform:none}
 #cardClose{width:40px;padding:0;color:var(--ink-3)}#cardClose:hover{color:var(--ink)}
 </style><div class="card" role="dialog" aria-label="选文翻译" hidden><div id="cardText" aria-live="polite"></div><div class="actions"><button id="cardReconnect" hidden>重新连接</button><button id="cardSave" hidden>记下</button><button id="cardClose" aria-label="关闭">${icons.close}</button></div></div>`;
        cardShadow.addEventListener('mousedown', event => {
          if (event.target.closest?.('button')) event.preventDefault();
        });
        cardShadow.getElementById('cardClose').onclick = closeCard;
        cardShadow.getElementById('cardReconnect').onclick = safe(() => rpc({action: 'reconnect'}));
        cardShadow.getElementById('cardSave').onclick = safe(async () => {
          const state = cardState;
          if (!state?.translation) return;
          const button = cardShadow.getElementById('cardSave');
          try {
            await saveNote(state.translation, {url: state.source.url, title: state.source.title, selection: state.source.text});
          } catch (error) {
            // The panel may be closed or folded, so the card itself shows that the note was not saved.
            if (cardState === state && !error?.cancelled) {
              button.textContent = TEXT.retry;
              button.title = error?.message || '';
            }
            throw error;
          }
          if (cardState !== state) return;
          button.textContent = TEXT.noteSaved;
          button.title = '';
          button.disabled = true;
        });
      }
      if (!cardHost.isConnected) document.documentElement.append(cardHost);
      return cardShadow;
    }
    function placeCard(card, anchor) {
      const width = Math.min(360, innerWidth - 16);
      const point = anchor || {left: scrollX + (innerWidth - width) / 2, bottom: scrollY + 80};
      const left = Math.max(scrollX + 8, Math.min(point.left, scrollX + innerWidth - width - 8));
      card.style.left = left + 'px';
      card.style.top = point.bottom + 6 + 'px';
    }
    function closeCard() {
      if (!cardState) return;
      cardState.controller.abort();
      cardState = null;
      cardShadow.querySelector('.card').hidden = true;
    }
    async function translateSelection(source) {
      closeCard();
      const root = ensureCard();
      const card = root.querySelector('.card');
      const state = cardState = {source, range: capturedRange, translation: '', controller: new AbortController()};
      root.getElementById('cardText').textContent = TEXT.selecting;
      root.getElementById('cardSave').hidden = true;
      root.getElementById('cardReconnect').hidden = true;
      root.getElementById('cardSave').textContent = '记下';
      root.getElementById('cardSave').title = '';
      root.getElementById('cardSave').disabled = false;
      card.dataset.state = 'loading';
      card.setAttribute('aria-busy', 'true');
      card.hidden = false;
      placeCard(card, source.anchor);
      say('selecting');
      try {
        const data = await rpc({action: 'translate', texts: [source.text], targetLanguage: getTargetLanguage()}, state.controller.signal);
        if (cardState !== state || pageKey() !== keyOf(source.url)) return;
        state.translation = core.translations(data, 1)[0];
        root.getElementById('cardText').textContent = state.translation;
        root.getElementById('cardSave').hidden = false;
        card.dataset.state = 'done';
        card.removeAttribute('aria-busy');
        say('selectionDone');
      } catch (error) {
        if (error.cancelled || cardState !== state) return;
        // The card already shows the error next to the selection; #status would only repeat it.
        root.getElementById('cardText').textContent = error.message;
        root.getElementById('cardReconnect').hidden = !error.reconnect;
        card.dataset.state = 'error';
        card.removeAttribute('aria-busy');
      }
    }
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') closeCard();
    }, true);
    document.addEventListener('pointerdown', event => {
      if (cardState && event.target !== cardHost) closeCard();
    }, true);

    // A click on the panel must not clear what the reader selected. Only the text box takes focus.
    getShadow().addEventListener('mousedown', event => {
      if (!event.target.closest?.('textarea')) event.preventDefault();
    });

    function reset() {
      closeCard();
      clearCaptured();
    }

    return {
      sync: syncSelection, capture, getCaptured, getContextText: contextText, selectionAnchor,
      selectedText, clearContext, clearCaptured, translate: translateSelection, close: closeCard, reset,
    };
  }

  globalThis.LocalLensSelectionCard = {create};
})();
