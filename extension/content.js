/* Floating reader panel. Wires the page translator, selection card, questions, notes and captions. */
(() => {
  if (globalThis.__localLens) {
    globalThis.__localLens.show();
    return;
  }
  const core = globalThis.LocalLensCore;
  if (!/^https?:$/.test(location.protocol)) return;
  try {
    if (core.isManagementUrl(location.href, globalThis.__localLensServerUrl || core.defaults.serverUrl)) return;
  } catch {
    return;
  }

  const MAX_SELECTION = 24000;

  // Every text shown to the reader comes from this table, through say() or fail().
  // Progress and success are shown by the controls themselves, so most states have no words.
  // Errors keep one readable sentence: what went wrong and, where there is one, what to do.
  const TEXT = {
    ready: '',
    pageDone: (done, skipped) => skipped ? `${skipped} 段未翻译` : '',
    pageOff: '',
    pageError: message => message,
    pageChanged: '',
    selecting: '',
    selectionDone: '',
    noSelection: '没有选中文字',
    selectionTooLong: `选中的文字超过 ${MAX_SELECTION} 字符，请缩短后重试。`,
    thinking: '',
    answered: '',
    noQuestion: '没有输入问题',
    noteEmpty: '没有可记下的内容',
    noteSaved: '已记下',
    articleEmpty: '当前页面没有可收藏的正文',
    articleSaved: '已收藏',
    articleUpdated: '已更新收藏',
    noAnswer: '没有可记下的回答',
    noteSource: '来源',
    exported: '已导出',
    searchEmpty: '没有可搜索的文字',
    captionsOn: '',
    captionsOff: '',
    noCaptions: '未找到字幕，先打开播放器字幕',
    captionError: message => message,
    disconnected: '扩展连接中断，请重新打开浮窗',
    reconnect: '连接已失效，请重新连接。',
    cancelled: '已取消',
    staleReader: '网页已切换，请重新打开。',
    badCommand: '不支持的阅读操作',
    fold: '折叠',
    unfold: '展开',
    error: message => message,
    noteDeleted: '已删除',
    retry: '重试',
    deleteNote: '删除',
    undo: '撤销',
    removeContext: '去掉选文',
  };
  // Keys whose text is a confirmation; everything not listed here and not empty reads as an error.
  const TONE = {pageDone: 'info', noteSaved: 'ok', articleSaved: 'ok', articleUpdated: 'ok', exported: 'ok'};
  const UNDO_MS = 5000;
  const explainPrompt = language => `请用${language}直接解释所选词语、短语或段落。若只选中了一个词，请说明常见词义与用法。`;

  // Design tokens shared by the panel and the selection card. Each shadow root gets its own copy.
  const TOKENS = `
 :host{
  --canvas:#f6f6f4;--surface:#f4f4f2;--surface-2:#e9e9e6;--floating:#ffffff;--ink:#1a1b1a;--ink-2:#5c605d;--ink-3:#8a8e8b;
  --line:rgba(24,26,24,.10);--line-strong:rgba(24,26,24,.18);--accent:#1d5b44;--accent-hover:#174a37;--accent-ink:#ffffff;--accent-soft:rgba(29,91,68,.12);
  --danger:#b3261e;--danger-soft:rgba(179,38,30,.10);--warning:#8a5300;
  --shadow:0 12px 32px rgba(16,18,16,.14),0 1px 3px rgba(16,18,16,.08);
  --s1:4px;--s2:8px;--s3:12px;--s4:16px;--s5:24px;--s6:32px;--s7:48px;
  --r-sm:8px;--r-md:12px;--r-lg:16px;--r-pill:999px;
  --motion-micro:120ms cubic-bezier(0.2,0,0,1);--motion-state:240ms cubic-bezier(0.22,1,0.36,1);
  --font:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Segoe UI","Microsoft YaHei",system-ui,sans-serif;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace
 }
 @media (prefers-color-scheme:dark){:host{
  --canvas:#141615;--surface:#262a27;--surface-2:#30352f;--floating:#1c1f1d;--ink:#ecedeb;--ink-2:#a3a8a4;--ink-3:#747a76;
  --line:rgba(236,237,235,.12);--line-strong:rgba(236,237,235,.20);--accent:#5cbf91;--accent-hover:#6fcc9f;--accent-ink:#0b1711;--accent-soft:rgba(92,191,145,.16);
  --danger:#f08a7e;--danger-soft:rgba(240,138,126,.14);--warning:#e0a44b;
  --shadow:0 16px 40px rgba(0,0,0,.45),0 1px 3px rgba(0,0,0,.3)
 }}
 *,*::before,*::after{box-sizing:border-box}[hidden]{display:none!important}
 .panel,.card{font:400 14px/1.5 var(--font);color:var(--ink);text-align:start;-webkit-font-smoothing:antialiased}
 button,textarea{font:inherit;color:inherit}
 button{display:inline-flex;align-items:center;justify-content:center;gap:var(--s2);min-width:40px;min-height:40px;margin:0;padding:0 var(--s3);
  border:0;border-radius:var(--r-sm);background:transparent;cursor:pointer;font-weight:500;white-space:nowrap;-webkit-tap-highlight-color:transparent;
  transition:transform var(--motion-micro),background-color var(--motion-micro),color var(--motion-micro),opacity var(--motion-micro)}
 button:hover{background:var(--surface-2)}
 button:active{transform:scale(.96)}
 button:focus-visible,textarea:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
 svg{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
 @keyframes lens-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
 @keyframes lens-pulse{0%,100%{opacity:1}50%{opacity:.35}}
 @keyframes lens-shimmer{0%,100%{opacity:.55}50%{opacity:1}}
 @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}`;

  const host = document.createElement('div');
  host.id = 'local-lens';
  host.style.cssText = 'all:initial!important;position:fixed!important;display:block!important;right:16px!important;top:72px!important;z-index:2147483647!important';
  const shadow = host.attachShadow({mode: 'closed'});
  const ICON_FOLD = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>';
  const ICON_NOTE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h8v11H4zM6 6h4M6 8.5h4"/></svg>';
  const ICON_CLOSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>';
  shadow.innerHTML = `<style>${TOKENS}
 .panel{width:min(296px,calc(100vw - 32px));max-height:calc(100vh - 88px);overflow:auto;overscroll-behavior:contain;
  background:var(--floating);border:1px solid var(--line);border-radius:var(--r-lg);box-shadow:var(--shadow)}
 header{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:var(--s1);padding:0 0 0 var(--s3);
  background:var(--floating);touch-action:none;cursor:grab;user-select:none}
 header:active{cursor:grabbing}
 .dot{width:8px;height:8px;border-radius:50%;background:var(--ink-3);flex:none;transition:background-color var(--motion-state)}
 .panel[data-page=on] .dot{background:var(--accent)}
 .panel[data-page=busy] .dot{background:var(--accent);animation:lens-pulse 1.2s ease-in-out infinite}
 .panel[data-page=error] .dot{background:var(--danger)}
 header strong{flex:none;padding-left:var(--s1);white-space:nowrap;font-size:13px;font-weight:600;letter-spacing:-.01em;color:var(--ink-2)}
 #progress{font-size:12px;font-variant-numeric:tabular-nums;color:var(--ink-2);padding:0 var(--s1)}
 .icon{width:40px;padding:0;color:var(--ink-3)}.icon:hover{color:var(--ink)}
 #fold svg{transition:transform var(--motion-state)}
 .collapsed #fold svg{transform:rotate(180deg)}
 main{display:flex;flex-direction:column;gap:var(--s3);padding:0 var(--s3) var(--s3);animation:lens-in var(--motion-state)}
 .controls{display:flex;flex-direction:column;gap:var(--s1)}
 .switch{position:relative;overflow:hidden;justify-content:space-between;width:100%;min-height:40px;padding:0 var(--s2) 0 var(--s3);border-radius:var(--r-sm);background:var(--surface);font-size:14px;font-weight:600}
 .switch:hover{background:var(--surface-2)}
 .switch:active{transform:scale(.98)}
 .switch.secondary{font-weight:500}
 .track{position:relative;width:36px;height:22px;border-radius:var(--r-pill);background:var(--surface-2);flex:none;
  box-shadow:inset 0 0 0 1px var(--line);transition:background-color var(--motion-state)}
 .thumb{position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:var(--floating);
  box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform var(--motion-state)}
 .switch[aria-pressed=true]{background:var(--accent-soft);color:var(--accent)}
 .meter{position:absolute;left:0;right:0;bottom:0;height:3px;background:var(--accent);transform-origin:left center;
  transform:scaleX(var(--done,0));opacity:0;transition:transform var(--motion-state),opacity var(--motion-state)}
 .panel[data-page=busy] .meter{opacity:1}
 .switch[aria-pressed=true] .track{background:var(--accent);box-shadow:none}
 .switch[aria-pressed=true] .thumb{transform:translateX(14px)}
 .chips{display:grid;grid-template-columns:repeat(3,1fr);gap:var(--s2);animation:lens-in var(--motion-state)}
 .chips button{background:var(--surface)}
 .chips button:hover{background:var(--surface-2)}
 .bar{display:flex;align-items:center;gap:var(--s1)}
 nav{display:flex;flex:1;gap:var(--s1)}
 nav button{flex:1;color:var(--ink-2)}
 #saveArticle{flex:none}
 nav button[aria-selected=true]{color:var(--ink);background:var(--surface)}
 .meta{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--ink-3)}
 .count{font-size:12px;font-weight:400;font-variant-numeric:tabular-nums;color:var(--ink-3)}
 .count:empty{display:none}
 [role=tabpanel]{display:flex;flex-direction:column;gap:var(--s1);animation:lens-in var(--motion-state)}
 textarea{display:block;width:100%;min-height:80px;max-height:240px;resize:vertical;margin:0;padding:var(--s2) var(--s3);
  border:0;border-radius:var(--r-md);background:var(--surface);color:var(--ink);line-height:1.5;transition:background-color var(--motion-micro)}
 textarea:focus{background:var(--surface-2)}
 textarea::placeholder{color:var(--ink-3)}
 .row{display:flex;align-items:center;gap:var(--s1)}
 .row .end{margin-left:auto}
 .strong{background:var(--surface);color:var(--ink);font-weight:600;padding:0 var(--s4)}
 .strong:hover{background:var(--surface-2)}
 .quiet{color:var(--ink-2)}
 .link{color:var(--ink-3);font-size:13px;padding:0 var(--s2)}
 .link:hover{color:var(--ink)}
 #answer{padding:var(--s3);border-radius:var(--r-md);background:var(--surface);white-space:pre-wrap;overflow-wrap:anywhere;
  max-height:260px;overflow:auto;line-height:1.6;animation:lens-in var(--motion-state)}
 #answer[data-state=loading]{min-height:76px;background:linear-gradient(var(--surface-2),var(--surface-2)) var(--s3) var(--s3)/70% 10px no-repeat,
  linear-gradient(var(--surface-2),var(--surface-2)) var(--s3) 32px/88% 10px no-repeat,linear-gradient(var(--surface-2),var(--surface-2)) var(--s3) 52px/52% 10px no-repeat,var(--surface);
  animation:lens-shimmer 1.2s ease-in-out infinite}
 #saveAnswer{align-self:flex-start}
 #noteList{display:flex;flex-direction:column;gap:var(--s1)}
 #noteList:empty{display:none}
 article{display:flex;flex-direction:column;gap:var(--s1);font-size:13px;line-height:1.55}
 article p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
 article+article{padding-top:var(--s1);border-top:1px solid var(--line)}
 article a{align-self:flex-start;color:var(--ink-3);font-size:12px;text-decoration:none;white-space:normal}
 article a:hover{color:var(--accent);text-decoration:underline}
 #status{margin:0 var(--s3) var(--s3);padding:var(--s2) var(--s3);border-radius:var(--r-sm);font-size:12px;line-height:1.5;
  font-variant-numeric:tabular-nums;overflow-wrap:anywhere;background:var(--danger-soft);color:var(--danger);animation:lens-in var(--motion-micro)}
 #status:empty{display:none}
 #notice{display:flex;flex-wrap:wrap;align-items:center;gap:var(--s1);margin:0 var(--s3) var(--s3)}
 #notice #status{flex:1 1 100%;margin:0}
 #noticeActions{display:flex;gap:var(--s1)}
 .context{display:flex;align-items:center;gap:var(--s1);min-width:0;padding-left:var(--s3);border-radius:var(--r-md);background:var(--accent-soft);color:var(--accent);font-size:13px}
 .context span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
 .context button{min-height:32px;min-width:32px;padding:0;color:inherit}
 #noteList article{position:relative}
 article .delete{align-self:flex-start;min-height:32px;padding:0 var(--s2);margin-left:calc(var(--s2) * -1);color:var(--ink-3);font-size:12px;font-weight:400}
 article .delete:hover{color:var(--danger)}
 .empty{display:flex;justify-content:center;padding:var(--s5) 0;color:var(--ink-3)}
 .empty svg{width:32px;height:32px;stroke-width:1.4}
 #undoBar{display:flex;align-items:center;justify-content:space-between;padding-left:var(--s3);border-radius:var(--r-md);background:var(--surface);color:var(--ink-2);font-size:13px;animation:lens-in var(--motion-micro)}
 #undo{color:var(--accent);font-weight:600}
 #status[data-tone=ok]{background:var(--accent-soft);color:var(--accent)}
 #status[data-tone=info]{background:var(--surface);color:var(--ink-2)}
 .collapsed{width:auto;max-width:min(296px,calc(100vw - 32px))}
 .collapsed main,.collapsed #notice{display:none}
 </style>
<section class="panel" aria-label="Local Lens" data-page="off">
 <header><span class="dot" aria-hidden="true"></span><strong>Local Lens</strong><span id="meta" class="meta"></span><span id="progress" hidden></span><button id="fold" class="icon" aria-label="${TEXT.fold}" aria-expanded="true">${ICON_FOLD}</button><button id="close" class="icon" aria-label="关闭">${ICON_CLOSE}</button></header>
 <main>
  <div class="controls">
   <button id="translate" class="switch" aria-pressed="false"><span>翻译网页</span><span class="track" aria-hidden="true"><span class="thumb"></span></span><span class="meter" aria-hidden="true"></span></button>
   <button id="youtube" class="switch secondary" aria-pressed="false" hidden><span>字幕</span><span class="track" aria-hidden="true"><span class="thumb"></span></span></button>
  </div>
  <div id="selectionActions" class="chips" hidden><button id="selection">翻译</button><button id="explain">解释</button><button id="saveSelection">记下</button></div>
  <div class="bar"><nav role="tablist"><button data-tab="ask" aria-selected="false" role="tab" aria-controls="view-ask">问答</button><button data-tab="notes" aria-selected="false" role="tab" aria-controls="view-notes">笔记<span id="noteCount" class="count"></span></button></nav><button id="saveArticle" type="button" class="quiet">收藏本页</button></div>
  <section data-view="ask" id="view-ask" role="tabpanel" hidden>
   <div id="context" class="context" hidden><span id="contextText"></span><button id="contextClear" class="icon" aria-label="${TEXT.removeContext}">${ICON_CLOSE}</button></div>
   <textarea id="question" rows="3" aria-label="问题或笔记" placeholder="问题或想法"></textarea>
   <div class="row"><button id="ask" class="strong">提问</button><button id="save" class="quiet">记下</button><button id="google" class="link end">Google</button><button id="bing" class="link">Bing</button></div>
   <div id="answer" aria-live="polite" hidden></div>
   <button id="saveAnswer" class="quiet" hidden>记下回答</button>
  </section>
  <section data-view="notes" id="view-notes" role="tabpanel" hidden>
   <div id="noteEmpty" class="empty" hidden>${ICON_NOTE}</div>
   <div id="noteList"></div>
   <div id="undoBar" hidden role="status"><span>${TEXT.noteDeleted}</span><button id="undo">${TEXT.undo}</button></div>
   <div class="row"><button id="export" class="quiet end" hidden>导出 JSON</button></div>
  </section>
 </main>
 <div id="notice"><div id="status" role="status"></div><div id="noticeActions"><button id="retry" class="strong" hidden>${TEXT.retry}</button><button id="reconnect" class="strong" hidden>重新连接</button></div></div>
</section>`;
  // The reader can be injected before the page has a root element. The panel waits for the root,
  // so setup and the message listener do not depend on it.
  let rootWatch = null;
  function mount() {
    if (host.isConnected) return;
    const root = document.documentElement;
    if (root) {
      rootWatch?.disconnect();
      rootWatch = null;
      root.append(host);
    } else if (!rootWatch) {
      rootWatch = new MutationObserver(() => mount());
      rootWatch.observe(document, {childList: true});
    }
  }
  mount();
  const $ = id => shadow.getElementById(id);
  const panel = shadow.querySelector('.panel');

  // The one place that writes #status. Confirmations fade after a moment; errors stay until replaced.
  let statusTimer = 0;
  // Actions next to the message. A new message removes them; setActions() adds them back.
  function setActions({retry = false, reconnect = false} = {}) {
    $('retry').hidden = !retry;
    $('reconnect').hidden = !reconnect;
    $('notice').hidden = !$('status').textContent && !retry && !reconnect;
  }
  function say(key, ...args) {
    const entry = TEXT[key];
    const text = typeof entry === 'function' ? entry(...args) : entry;
    const tone = TONE[key] || 'error';
    const status = $('status');
    clearTimeout(statusTimer);
    status.textContent = text;
    if (text) status.dataset.tone = tone;
    else delete status.dataset.tone;
    setActions();
    // An error must be seen: a folded panel opens for it.
    if (text && tone === 'error') setFolded(false);
    if (text && tone === 'ok') {
      statusTimer = setTimeout(() => {
        if (status.textContent === text) say('ready');
      }, 2400);
    }
  }
  const fail = key => Error(TEXT[key]);
  const report = error => {
    if (error?.cancelled) return;
    say('error', error?.message || String(error));
    setActions({reconnect: Boolean(error?.reconnect)});
  };
  const safe = fn => async () => {
    try {
      await fn();
    } catch (error) {
      report(error);
    }
  };

  const keyOf = href => {
    try {
      const url = new URL(href);
      return url.origin + url.pathname + url.search;
    } catch {
      return '';
    }
  };
  const pageKey = () => keyOf(location.href);

  const {createClient, createSettings} = globalThis.LocalLensContentRpc;
  const {rpc, needsReconnect} = createClient({core, chrome, text: TEXT});

  // The service decides how many batches run at once: Ollama is one at a time.
  let targetLanguage = core.defaults.targetLanguage;
  let provider = core.defaults.provider;
  // The provider the engine was last told about.
  let shownProvider = provider;
  let model = core.defaults.model;
  const concurrencyFor = name => name === 'ollama' ? 1 : 4;
  function showMeta() {
    $('meta').textContent = `${model} · ${targetLanguage}`;
    $('meta').title = $('meta').textContent;
  }
  function useSettings(values) {
    const text = value => typeof value === 'string' && value.trim() ? value.trim() : '';
    targetLanguage = text(values?.targetLanguage) || targetLanguage;
    provider = text(values?.provider) || provider;
    model = text(values?.model) || model;
    showMeta();
    translator.setLanguage(targetLanguage);
    if (provider !== shownProvider) {
      shownProvider = provider;
      // New concurrency for the new service, then restart so batches already queued for the old
      // service are not sent in parallel to the new one. Shown translations stay.
      translator.setConcurrency(concurrencyFor(provider));
      translator.restart();
    }
  }
  // Whole-page translation. #translate is a switch.
  const translator = globalThis.LocalLensPageTranslator.create({
    // Starting value; useSettings() calls setConcurrency() when the stored service arrives or changes.
    concurrency: concurrencyFor(provider),
    translate: async (texts, signal, language) => {
      // The page names its service and model, so batches queued before a settings change still go
      // to the service they were planned for, and the concurrency limit holds per service.
      const data = await rpc({action: 'translate', texts, targetLanguage: language || targetLanguage, provider, model}, signal);
      const used = typeof data?.targetLanguage === 'string' ? data.targetLanguage.trim() : '';
      return {translations: core.translations(data, texts.length), targetLanguage: used || language || targetLanguage};
    },
    onState: showPageState,
  });
  translator.setLanguage(targetLanguage);
  showMeta();
  const settings = createSettings({core, chrome, onChange: useSettings});
  // Commands from the popup or the context menu wait for this read, so the first batch uses the
  // service and model the popup just saved. A failed read leaves the defaults in place.
  const settingsRead = settings.load().catch(() => {});
  settings.subscribe();

  // The switch, the header dot and the numbers carry the page state. #status only gets errors
  // and the skipped count, and only when that text changes, so other messages are not wiped.
  let pageMessage = '';
  let pageError = '';
  let captionError = '';
  // Page translation and captions each keep their own error. The buttons follow both, so one
  // side recovering never hides the other side's retry or reconnect.
  function refreshActions() {
    setActions({retry: Boolean(pageError), reconnect: needsReconnect(pageError) || needsReconnect(captionError)});
  }
  function showPageState(state) {
    pageError = state.error || '';
    const on = state.state !== 'off';
    $('translate').setAttribute('aria-pressed', String(on));
    panel.dataset.page = state.error ? 'error' : !on ? 'off' : state.busy ? 'busy' : 'on';
    $('progress').hidden = !on || !state.total;
    $('progress').textContent = `${state.done}/${state.total}`;
    $('translate').style.setProperty('--done', state.total ? String(Math.min(1, state.done / state.total)) : '0');
    let key = 'pageOff';
    let args = [];
    if (state.error) [key, args] = ['pageError', [state.error]];
    else if (state.state === 'on' && !state.busy) [key, args] = ['pageDone', [state.done, state.skipped]];
    const entry = TEXT[key];
    const message = typeof entry === 'function' ? entry(...args) : entry;
    if (message === pageMessage) {
      refreshActions();
      return;
    }
    pageMessage = message;
    say(key, ...args);
    refreshActions();
  }
  // The translation stays on screen after a failure. Retry asks only for what is still missing.
  $('retry').onclick = () => translator.retry();
  $('reconnect').onclick = safe(() => rpc({action: 'reconnect'}));
  $('translate').onclick = () => {
    if (translator.state === 'off') translator.start();
    else translator.stop();
  };
  const saveArticleButton = $('saveArticle');
  // One save at a time, owned by the page it started on. The panel can open before the page is
  // parsed, so a save may wait for DOMContentLoaded. A page change ends the old save at once
  // (endArticleSave() from checkNavigation()): a save asked for on the new page starts right away,
  // and the old save can no longer touch the button or the status.
  let articleSave = null;
  function endArticleSave() {
    if (!articleSave) return;
    articleSave.end();
    articleSave = null;
    saveArticleButton.disabled = false;
  }
  const saveArticle = safe(async () => {
    // A page change seen only later by polling would clear this save's status or end it.
    checkNavigation();
    if (articleSave) return;
    const save = articleSave = {page: pageKey(), end: () => {}};
    const current = () => articleSave === save && pageKey() === save.page;
    saveArticleButton.disabled = true;
    try {
      // Only a page that is still loading waits, so a parsed page extracts at once.
      if (document.readyState === 'loading') {
        await new Promise(resolve => {
          save.end = () => {
            document.removeEventListener('DOMContentLoaded', save.end);
            resolve();
          };
          document.addEventListener('DOMContentLoaded', save.end);
        });
      }
      if (!current()) return;
      const article = globalThis.LocalLensDomExtract.extractArticle();
      if (!article.content.trim()) {
        say('articleEmpty');
        return;
      }
      const {created} = await rpc({action: 'saveArticle', article});
      if (current()) say(created ? 'articleSaved' : 'articleUpdated');
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (articleSave === save) {
        articleSave = null;
        saveArticleButton.disabled = false;
      }
    }
  });
  saveArticleButton.onclick = saveArticle;

  const notes = globalThis.LocalLensPanelNotes.create({
    elements: {
      noteList: $('noteList'), noteCount: $('noteCount'), noteEmpty: $('noteEmpty'),
      undoBar: $('undoBar'), undoButton: $('undo'), exportButton: $('export'),
    },
    rpc, say, report, safe, undoMs: UNDO_MS, text: TEXT,
    isNotesTabOpen: () => shadow.querySelector('[data-tab="notes"]').getAttribute('aria-selected') === 'true',
  });
  const selection = globalThis.LocalLensSelectionCard.create({
    core, tokens: TOKENS, icons: {close: ICON_CLOSE}, text: TEXT,
    host, shadow, getTargetLanguage: () => targetLanguage,
    pageKey, keyOf, rpc, saveNote: notes.save, say, safe, onCaptureChange: renderSelectionActions,
    maxSelection: MAX_SELECTION,
  });
  // A click on the panel must not clear what the reader selected. Only the text box takes focus.
  shadow.addEventListener('mousedown', event => {
    if (!event.target.closest?.('textarea')) event.preventDefault();
  });
  function renderSelectionActions() {
    $('selectionActions').hidden = !selection.getCaptured();
    const text = selection.getContextText();
    $('context').hidden = !text;
    $('contextText').textContent = text;
  }
  $('contextClear').onclick = selection.clearContext;
  selection.sync();

  function tab(name) {
    shadow.querySelectorAll('[data-view]').forEach(view => {
      view.hidden = view.dataset.view !== name;
    });
    shadow.querySelectorAll('[data-tab]').forEach(button => button.setAttribute('aria-selected', String(button.dataset.tab === name)));
  }
  shadow.querySelectorAll('[data-tab]').forEach(button => {
    button.onclick = () => {
      // The selected tab closes again, so the panel can shrink back to its switches.
      if (button.getAttribute('aria-selected') === 'true') {
        tab('read');
        return;
      }
      tab(button.dataset.tab);
      if (button.dataset.tab === 'notes') notes.load().catch(report);
    };
  });

  function setFolded(folded) {
    panel.classList.toggle('collapsed', folded);
    $('fold').setAttribute('aria-label', folded ? TEXT.unfold : TEXT.fold);
    $('fold').setAttribute('aria-expanded', String(!folded));
  }
  $('fold').onclick = () => setFolded(!panel.classList.contains('collapsed'));
  // Closing only hides the controls. Page translation and captions go on; their switches stop them.
  $('close').onclick = () => {
    selection.close();
    host.style.setProperty('display', 'none', 'important');
  };
  function show() {
    mount();
    host.style.setProperty('display', 'block', 'important');
    setFolded(false);
    tab('read');
    selection.sync();
  }
  globalThis.__localLens = {show};

  // Drag by the header. Buttons keep their normal behavior.
  const header = shadow.querySelector('header');
  header.addEventListener('pointerdown', event => {
    if (event.target.closest('button')) return;
    const rect = host.getBoundingClientRect();
    const x = event.clientX;
    const y = event.clientY;
    try {
      header.setPointerCapture(event.pointerId);
    } catch {
      // Dragging still works while the pointer stays over the header.
    }
    const move = e => {
      host.style.setProperty('left', Math.max(0, Math.min(innerWidth - rect.width, rect.left + e.clientX - x)) + 'px', 'important');
      host.style.setProperty('top', Math.max(0, Math.min(innerHeight - 45, rect.top + e.clientY - y)) + 'px', 'important');
      host.style.setProperty('right', 'auto', 'important');
    };
    const ends = ['pointerup', 'pointercancel', 'lostpointercapture'];
    const end = () => {
      header.removeEventListener('pointermove', move);
      for (const type of ends) header.removeEventListener(type, end);
    };
    header.addEventListener('pointermove', move);
    for (const type of ends) header.addEventListener(type, end);
  });

  // Questions and notes.
  let answerController = null;
  let answerSource = null;
  function setAnswer(text, source) {
    $('answer').textContent = text;
    $('answer').hidden = !text;
    delete $('answer').dataset.state;
    $('answer').removeAttribute('aria-busy');
    answerSource = source;
    $('saveAnswer').hidden = !source;
  }
  // While a question is out, the answer area shows placeholder lines instead of a sentence.
  function showAnswerLoading() {
    $('answer').dataset.state = 'loading';
    $('answer').setAttribute('aria-busy', 'true');
    $('answer').hidden = false;
    tab('ask');
  }
  async function generateAnswer(question, context) {
    answerController?.abort();
    const controller = answerController = new AbortController();
    const startedOn = pageKey();
    const captured = selection.getCaptured();
    const source = {url: captured?.url || location.href, title: captured?.title || document.title, selection: context};
    setAnswer('', null);
    showAnswerLoading();
    say('thinking');
    try {
      const data = await rpc({action: 'ask', question, context}, controller.signal);
      if (controller !== answerController || pageKey() !== startedOn) return;
      setAnswer(data.answer, source);
      tab('ask');
      say('answered');
    } catch (error) {
      if (controller === answerController && pageKey() === startedOn) report(error);
    } finally {
      if (controller === answerController) {
        answerController = null;
        if ($('answer').dataset.state === 'loading') setAnswer('', null);
      }
    }
  }
  // Read the anchor again at click time: translations inserted since the capture move the text.
  $('selection').onclick = safe(() => {
    const text = selection.selectedText();
    const captured = selection.getCaptured();
    return selection.translate({...captured, text, anchor: selection.selectionAnchor() || captured.anchor, pinned: false});
  });
  $('explain').onclick = safe(() => {
    const context = selection.selectedText();
    return generateAnswer(explainPrompt(targetLanguage), context);
  });
  $('saveSelection').onclick = safe(() => {
    const text = selection.selectedText();
    const captured = selection.getCaptured();
    return notes.save(text, {url: captured.url, title: captured.title, selection: text});
  });
  $('ask').onclick = safe(() => {
    const question = $('question').value.trim();
    if (!question) throw fail('noQuestion');
    return generateAnswer(question, selection.getContextText());
  });
  $('save').onclick = safe(() => {
    const captured = selection.getCaptured();
    const context = selection.getContextText();
    return notes.save($('question').value.trim() || context, {url: captured?.url || location.href, title: captured?.title || document.title, selection: context});
  });
  $('saveAnswer').onclick = safe(() => {
    if (!answerSource) throw fail('noAnswer');
    return notes.save($('answer').textContent, answerSource);
  });

  for (const engine of ['google', 'bing']) {
    $(engine).onclick = () => {
      const query = $('question').value.trim() || selection.getCaptured()?.text || '';
      if (!query) {
        say('searchEmpty');
        return;
      }
      const base = engine === 'google' ? 'https://www.google.com/search?q=' : 'https://www.bing.com/search?q=';
      window.open(base + encodeURIComponent(query.slice(0, MAX_SELECTION)), '_blank', 'noopener,noreferrer');
    };
  }

  // Captions live in captions.js. Without it the switch stays hidden.
  let captionState = {enabled: false, available: false};
  // Stopping the captions cancels the request in flight, so a restart can send a new one at once.
  let captionController = null;
  // The text of the last caption hint, so only that hint is cleared when captions recover.
  let captionNotice = '';
  const captions = globalThis.LocalLensCaptions?.create({
    translate: async text => {
      captionController ||= new AbortController();
      return core.translations(await rpc({action: 'translate', texts: [text], targetLanguage}, captionController.signal), 1)[0];
    },
    onState(state) {
      if (state.enabled === false) {
        captionController?.abort();
        captionController = null;
      }
      captionState = {...captionState, ...state};
      renderCaptions();
      const hint = state.error ? 'captionError' : state.noCaptions ? 'noCaptions' : '';
      const status = $('status');
      captionError = state.error || '';
      if (hint) {
        say(hint, ...(state.error ? [state.error] : []));
        captionNotice = status.textContent;
      } else if (captionNotice && status.textContent === captionNotice) {
        // The caption hint is gone; a page error that was still there comes back into view.
        if (pageError) say('pageError', pageError);
        else say('ready');
        captionNotice = '';
      } else {
        captionNotice = '';
      }
      refreshActions();
    },
  }) || null;
  function renderCaptions() {
    $('youtube').hidden = !captions || !captionState.available;
    $('youtube').setAttribute('aria-pressed', String(Boolean(captionState.enabled)));
  }
  $('youtube').onclick = () => {
    if (!captions) return;
    if (captionState.enabled) {
      captions.stop();
      captionError = '';
    } else {
      captions.start();
    }
    // A whole-page error that is still there keeps its text and its buttons.
    if (pageError) say('pageError', pageError);
    else say(captionState.enabled ? 'captionsOn' : 'captionsOff');
    refreshActions();
  };

  chrome.runtime.onMessage?.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.action !== 'reader') return false;
    try {
      checkNavigation();
      if (typeof message.pageUrl !== 'string' || keyOf(message.pageUrl) !== pageKey()) throw fail('staleReader');
      if (!['open', 'translatePage', 'translateSelection', 'saveArticle'].includes(message.command)) throw fail('badCommand');
      let text = '';
      if (message.command === 'translateSelection') {
        text = typeof message.text === 'string' ? message.text.trim() : '';
        if (!text) throw fail('noSelection');
        if (text.length > MAX_SELECTION) throw fail('selectionTooLong');
      }
      show();
      const page = pageKey();
      if (message.command === 'translatePage') {
        void settingsRead.then(() => {
          if (pageKey() === page && translator.state !== 'on') translator.start();
        });
      }
      if (message.command === 'translateSelection') {
        selection.capture(text, {pinned: true});
        const captured = selection.getCaptured();
        void settingsRead.then(() => {
          if (pageKey() === page && selection.getCaptured() === captured) void selection.translate(captured);
        });
      }
      if (message.command === 'saveArticle') void saveArticle();
      respond({ok: true});
    } catch (error) {
      respond({ok: false, error: error.message});
    }
    return false;
  });

  // Only a new path or query is a new page. A changed #fragment keeps translations and drafts.
  let lastKey = pageKey();
  function checkNavigation() {
    const key = pageKey();
    if (key === lastKey) return;
    lastKey = key;
    // Only a save of an old page ends. A save already started on this page goes on.
    if (articleSave && articleSave.page !== key) endArticleSave();
    // Switching video is handled only by captions.js (yt-navigate-finish).
    translator.reset();
    selection.reset();
    answerController?.abort();
    answerController = null;
    setAnswer('', null);
    $('question').value = '';
    say('pageChanged');
  }
  setInterval(checkNavigation, 700);
  addEventListener('popstate', checkNavigation);
})();
