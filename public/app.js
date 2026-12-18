(() => {
  'use strict';

  const { dom, createApi, createToastUndo, createProvidersView, createNotesView, createArticlesView, createMigrateCard } = globalThis.LocalLensAdmin;
  const { $ } = dom;
  const api = createApi();
  const undo = createToastUndo({ toastEl: $('#toast'), undoMs: 5000, onChange: renderPending });
  const providersView = createProvidersView({ api, undo, dom });
  const notesView = createNotesView({ api, undo, dom });
  const articlesView = createArticlesView({ api, undo, dom });
  const migrateCard = createMigrateCard({ api, undo, dom });
  const views = { connect: providersView, notes: notesView, articles: articlesView };
  const secondaryTabs = Object.keys(views).filter(id => id !== 'connect');
  let activeTab = 'connect';

  function renderPending() {
    for (const view of Object.values(views)) view.syncPending?.();
  }

  function showConnection(state) {
    const bar = $('#connection');
    bar.dataset.state = state;
    bar.disabled = state !== 'error';
    bar.textContent = state === 'connected' ? '本地服务已连接' : state === 'error' ? '本地服务未连接 · 重试' : '';
  }

  function refreshTab(id) {
    return views[id].refresh().catch(error => undo.toast(error.message));
  }

  function showTab(button) {
    const prev = activeTab;
    activeTab = button.dataset.tab;
    if (prev !== activeTab) views[prev]?.onLeave?.();
    for (const section of document.querySelectorAll('.tab')) section.hidden = section.id !== button.dataset.tab;
    for (const other of document.querySelectorAll('nav button')) other.classList.toggle('active', other === button);
    if (button.dataset.tab !== 'connect') refreshTab(button.dataset.tab);
  }

  async function connect() {
    showConnection('checking');
    try {
      await api.loadToken();
      await views.connect.refresh();
      showConnection('connected');
    } catch (error) {
      showConnection('error');
      undo.toast(error.message);
      return;
    }
    await Promise.all(secondaryTabs.map(refreshTab));
  }

  for (const view of Object.values(views)) view.mount();
  migrateCard.mount();
  undo.bindPageHide();
  for (const button of document.querySelectorAll('nav button')) button.addEventListener('click', () => showTab(button));
  $('#connection').addEventListener('click', connect);
  // Sign-in finishes in another tab and the extension saves notes on its own: pick both up when the user comes back.
  window.addEventListener('focus', () => {
    if (!api.hasToken()) return;
    views.connect.refresh().then(
      () => showConnection('connected'),
      () => showConnection('error')
    );
    for (const id of secondaryTabs) {
      if (!document.getElementById(id).hidden) refreshTab(id);
    }
  });

  globalThis.__localLensAdminReady = connect();
})();
