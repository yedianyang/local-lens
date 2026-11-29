let token = '';
let notes = [];
const $ = (s) => document.querySelector(s);
const UNDO_MS = 5000;
// 'note:<id>' or 'provider:<id>' -> timer that sends the DELETE when the undo window ends; null while the DELETE is in flight.
const pendingDeletes = new Map();
const deletedIds = new Set();
// Custom services whose DELETE succeeded; their cards stay hidden until the config stops listing them.
const deletedProviders = new Set();
// Logout warning to keep showing until the user signs in again.
let oauthWarning = '';
let toastTimer;
let toastOwner = null;
// Message shown next to the undo entry while deletes are still undoable, so it never replaces the entry.
let undoNotice = '';
function hideToast() {
  clearTimeout(toastTimer);
  toastOwner = null;
  undoNotice = '';
  $('#toast').hidden = true;
}
// action: { label, onClick, owner, duration }. The owner lets a caller hide only its own toast.
function toast(message, action) {
  const el = $('#toast');
  if (!action && undoable().length) {
    undoNotice = message;
    showUndo();
    return;
  }
  if (!action) undoNotice = '';
  el.replaceChildren(message);
  toastOwner = action?.owner ?? null;
  if (action) {
    const button = node('button', action.label, 'text-button');
    button.id = 'toast-action';
    button.type = 'button';
    button.addEventListener('click', action.onClick);
    el.append(button);
    if (action.owner === 'undo' && undoNotice) el.append(node('span', undoNotice, 'toast-notice'));
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action?.duration ?? 5500);
}
// The dot carries the state; the label says which service it is about. Only the failed state can be clicked to retry.
function showConnection(state) {
  const bar = $('#connection');
  bar.dataset.state = state;
  bar.disabled = state !== 'error';
  bar.textContent = state === 'connected' ? '本地服务已连接' : state === 'error' ? '本地服务未连接 · 重试' : '';
}
async function loadToken() {
  const response = await fetch('/api/bootstrap');
  if (!response.ok) throw new Error('无法获取连接码');
  ({ token } = await response.json());
}
async function api(path, options = {}) {
  const { retried, ...init } = options;
  const response = await fetch(`/api/${path}`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...init.headers } });
  // The server may have restarted with a new code: fetch it again and repeat the request once.
  if (response.status === 401 && !retried) {
    await loadToken();
    return api(path, { ...options, retried: true });
  }
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message || '请求失败，请检查本地服务。');
  return data;
}

const BUILTIN_PROVIDERS = [
  ['ollama', { kind: 'ollama', name: 'Ollama' }],
  ['chatgpt', { kind: 'chatgpt', name: 'ChatGPT' }],
  ['deepseek', { kind: 'openai-compatible', name: 'DeepSeek', preset: 'deepseek' }],
  ['openai', { kind: 'openai-compatible', name: 'OpenAI', preset: 'openai' }]
];
// Built-in services always show; custom ones follow in the order the server lists them.
function providerEntries(config) {
  const listed = config.providers || {};
  const entries = BUILTIN_PROVIDERS.map(([id, fallback]) => [id, { ...fallback, ...listed[id] }]);
  for (const [id, info] of Object.entries(listed)) if (id.startsWith('custom-')) entries.push([id, info]);
  return entries;
}
function field(attrs) {
  const input = document.createElement('input');
  for (const [name, value] of Object.entries(attrs)) input.setAttribute(name, value);
  return input;
}
function submitButton(label = '保存') {
  const button = node('button', label, 'secondary');
  button.type = 'submit';
  return button;
}
function cardHead(id, info, tag) {
  const head = node('div', '', 'provider-head');
  const title = node('h2', info.name);
  title.id = `name-${id}`;
  const status = node('small', '', 'provider-status');
  status.id = `${id}-status`;
  head.append(title, node('span', tag, tag === '本机' ? 'tag' : 'tag cloud'), status);
  return head;
}
function newCard(id, info) {
  const card = node('section', '', 'provider');
  card.id = `provider-${id}`;
  card.tabIndex = -1;
  card.setAttribute('aria-labelledby', `name-${id}`);
  if (info.kind === 'ollama') fillOllamaCard(card, id, info);
  else if (info.kind === 'chatgpt') fillChatgptCard(card, id, info);
  else if (id.startsWith('custom-')) fillCustomCard(card, id, info);
  else fillKeyCard(card, id, info);
  return card;
}
function formFor(id, ...children) {
  const form = document.createElement('form');
  form.id = `${id}-form`;
  form.append(...children);
  return form;
}
function fillOllamaCard(card, id, info) {
  const input = field({ name: 'baseUrl', value: info.baseUrl || 'http://127.0.0.1:11434', required: '', 'aria-label': 'Ollama 服务地址' });
  const form = formFor(id, input, submitButton());
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(form.querySelector('button'), async () => {
      await api('config', { method: 'PUT', body: JSON.stringify({ providers: { ollama: Object.fromEntries(new FormData(form)) } }) });
      await refreshStatus().catch(() => {});
      toast('已保存');
    });
  });
  card.append(cardHead(id, info, '本机'), form);
}
function fillKeyCard(card, id, info) {
  const input = field({ name: 'apiKey', type: 'password', placeholder: 'API Key', 'aria-label': `${info.name} API Key`, autocomplete: 'off', required: '' });
  const form = formFor(id, input, submitButton());
  const clear = node('button', '清除 Key', 'danger-text');
  clear.id = `${id}-clear`;
  clear.type = 'button';
  clear.hidden = true;
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(form.querySelector('button'), async () => {
      const apiKey = input.value.trim();
      if (!apiKey) throw new Error('请输入 API Key');
      await api('config', { method: 'PUT', body: JSON.stringify({ providers: { [id]: { apiKey } } }) });
      form.reset();
      await refreshStatus().catch(() => {});
      toast('已保存');
    });
  });
  clear.addEventListener('click', () => run(clear, async () => {
    // An empty key tells the server to remove the saved one.
    await api('config', { method: 'PUT', body: JSON.stringify({ providers: { [id]: { apiKey: '' } } }) });
    await refreshStatus();
    toast('已清除');
  }));
  card.append(cardHead(id, info, '云端'), form, clear);
}
function fillCustomCard(card, id, info) {
  const name = field({ name: 'name', value: info.name, required: '', maxlength: '40', 'aria-label': '服务名称' });
  const baseUrl = field({ name: 'baseUrl', value: info.baseUrl || '', required: '', 'aria-label': '服务地址' });
  const apiKey = field({ name: 'apiKey', type: 'password', placeholder: 'API Key', 'aria-label': `${info.name} API Key`, autocomplete: 'off' });
  const form = formFor(id, name, baseUrl, apiKey, submitButton());
  form.className = 'stacked';
  form.addEventListener('submit', event => {
    event.preventDefault();
    run(form.querySelector('button'), async () => {
      const fields = { name: name.value.trim(), baseUrl: baseUrl.value.trim() };
      // A blank key leaves the saved one alone.
      if (apiKey.value.trim()) fields.apiKey = apiKey.value.trim();
      await api('config', { method: 'PUT', body: JSON.stringify({ providers: { [id]: fields } }) });
      apiKey.value = '';
      await refreshStatus().catch(() => {});
      toast('已保存');
    });
  });
  const remove = node('button', '删除', 'danger-text');
  remove.type = 'button';
  remove.addEventListener('click', () => scheduleDelete(`provider:${id}`, () => deleteProvider(id)));
  const actions = node('div', '', 'actions');
  actions.append(remove);
  card.append(cardHead(id, info, info.local ? '本机' : '云端'), form, actions);
}
function fillChatgptCard(card, id, info) {
  const status = node('p', '', 'provider-status');
  status.id = 'oauth-status';
  const error = node('p', '', 'provider-status provider-error');
  error.id = 'oauth-error';
  error.hidden = true;
  const login = node('button', '登录', 'primary');
  login.id = 'oauth-login';
  const unbind = node('button', '解除绑定', 'danger-text');
  unbind.id = 'oauth-unbind';
  unbind.hidden = true;
  const logout = node('button', '退出', 'danger-text');
  logout.id = 'oauth-logout';
  logout.hidden = true;
  login.addEventListener('click', startLogin);
  unbind.addEventListener('click', () => confirmUnbind(unbind));
  logout.addEventListener('click', () => run(logout, async () => {
    const result = await api('oauth/logout', { method: 'POST', body: '{}' });
    oauthWarning = result.warning || '';
    await refreshStatus();
    toast(result.warning || '已退出');
  }));
  const actions = node('div', '', 'actions');
  actions.append(login, logout, unbind);
  card.append(cardHead(id, info, '云端'), status, error, actions);
}
// Unbinding drops every saved sign-in, so the first click only arms the button.
let unbindTimer = null;
function confirmUnbind(button) {
  if (!unbindTimer) {
    button.textContent = '确认解除';
    unbindTimer = setTimeout(() => disarmUnbind(button), 3000);
    return;
  }
  disarmUnbind(button);
  run(button, async () => {
    const result = await api('oauth/unbind', { method: 'POST', body: '{}' });
    oauthWarning = result.warning || '';
    await refreshStatus();
    toast(result.warning || '已解除');
  });
}
function disarmUnbind(button) {
  clearTimeout(unbindTimer);
  unbindTimer = null;
  button.textContent = '解除绑定';
}
// Clearing drops every saved translation, so the first click only arms the button.
let clearTimer = null;
function disarmClear(button) {
  clearTimeout(clearTimer);
  clearTimer = null;
  button.textContent = '清空译文';
}
function confirmClear(button) {
  if (!clearTimer) {
    button.textContent = '确认清空';
    clearTimer = setTimeout(() => disarmClear(button), 3000);
    return;
  }
  disarmClear(button);
  run(button, async () => {
    await api('translations', { method: 'DELETE' });
    cacheClears++;
    await refreshStatus();
    toast('已清空');
  });
}
function startLogin() {
  // Open the tab inside the click so the popup blocker allows it, then point it at the sign-in page.
  const tab = window.open('', '_blank');
  if (!tab) {
    toast('新标签页被浏览器拦截，允许本页弹出窗口后重试');
    return;
  }
  tab.opener = null;
  run($('#oauth-login'), async () => {
    try {
      const { url } = await api('oauth/start', { method: 'POST', body: '{}' });
      const dest = new URL(url);
      if (dest.protocol !== 'https:') throw new Error('授权地址无效');
      tab.location.href = dest.href;
    } catch (error) {
      tab.close();
      throw error;
    }
  });
}
function setStatus(id, text) {
  $(`#${id}-status`).textContent = text;
}
// Cards are created once and then only updated, so text the user is typing is never overwritten.
function syncCards(entries) {
  const grid = $('#providers');
  const wanted = new Set(entries.map(([id]) => `provider-${id}`));
  for (const card of [...grid.children]) if (!wanted.has(card.id)) card.remove();
  for (const [id, info] of entries) if (!$(`#provider-${id}`)) grid.append(newCard(id, info));
  const order = entries.map(([id]) => `provider-${id}`);
  if ([...grid.children].map(card => card.id).join() !== order.join()) grid.replaceChildren(...order.map(id => document.getElementById(id)));
  for (const id of [...deletedProviders]) if (!wanted.has(`provider-${id}`)) deletedProviders.delete(id);
  showPendingProviders();
}
function updateCard(id, info) {
  if (info.kind === 'ollama') {
    setStatus(id, info.reachable === false ? '无法连接' : info.reachable ? (Number.isInteger(info.modelCount) ? `${info.modelCount} 个模型` : '已连接') : info.configured ? '已保存' : '');
    return;
  }
  if (info.kind === 'chatgpt') return;
  setStatus(id, info.configured ? '已保存' : '未配置');
  const clear = $(`#${id}-clear`);
  if (clear) clear.hidden = !info.configured;
}
function updateOauth(oauth = {}) {
  const connected = Boolean(oauth.connected);
  if (connected) oauthWarning = '';
  const bound = oauth.boundEmail || '';
  $('#oauth-status').textContent = connected ? (oauth.email ? `已授权 ${oauth.email}` : '已授权') : oauthWarning || (bound ? `已绑定 ${bound}` : '尚未登录');
  const error = connected ? '' : oauth.lastError || '';
  $('#oauth-error').textContent = error;
  $('#oauth-error').hidden = !error;
  $('#oauth-logout').hidden = !connected;
  $('#oauth-unbind').hidden = !connected && !bound;
  $('#oauth-login').textContent = connected ? '重新授权' : '登录';
  $('#oauth-login').className = connected ? 'secondary' : 'primary';
}
// A link such as /#provider-deepseek opens the page with that card in view.
function focusAnchor() {
  const card = /^#provider-[a-z0-9-]+$/.test(location.hash) ? document.getElementById(location.hash.slice(1)) : null;
  if (!card) return;
  card.scrollIntoView?.({ block: 'center' });
  card.focus({ preventScroll: true });
}
let anchorHandled = false;
// A status read that started before the cache was cleared must not show the old count.
let cacheClears = 0;
async function refreshStatus() {
  const clearsAtStart = cacheClears;
  const config = await api('config');
  const entries = providerEntries(config);
  syncCards(entries);
  for (const [id, info] of entries) updateCard(id, info);
  updateOauth(config.oauth);
  if (clearsAtStart === cacheClears) $('#cache-count').textContent = config.translationCache?.entries ?? 0;
  if (!anchorHandled) {
    anchorHandled = true;
    focusAnchor();
  }
  return config;
}
async function deleteProvider(id) {
  await api(`providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  deletedProviders.add(id);
  await refreshStatus().catch(() => {});
}
// Bumped by every delete step, so a list request sent earlier can be recognised as stale.
let deleteEpoch = 0;
async function loadNotes() {
  for (let attempt = 0; ; attempt++) {
    const sentAt = deleteEpoch;
    const result = await api('notes');
    // A response sent before the latest delete may still hold the deleted note: read again.
    if (sentAt !== deleteEpoch && attempt < 3) continue;
    notes = result.notes || [];
    renderNotes();
    return;
  }
}
function node(tag, text, className) { const el = document.createElement(tag); if (text) el.textContent = text; if (className) el.className = className; return el; }
// Notes waiting for their undo window, being deleted, or already deleted are hidden everywhere, including exports.
function visibleNotes() {
  return notes.filter(note => !pendingDeletes.has(`note:${note.id}`) && !deletedIds.has(note.id));
}
function renderNotes() {
  const shown = visibleNotes();
  $('#note-count').textContent = shown.length;
  const list = $('#notes-list'); list.replaceChildren();
  if (!shown.length) { list.append(node('div', '没有笔记', 'empty')); return; }
  for (const note of shown) {
    const article = node('article', '', 'card note');
    article.append(node('p', note.text));
    if (note.selection) article.append(node('blockquote', note.selection));
    const meta = node('div', '', 'note-meta');
    meta.append(node('span', new Date(note.createdAt).toLocaleString('zh-CN')));
    try { const url = new URL(note.url); if (['https:', 'http:'].includes(url.protocol)) { const link = node('a', note.title || url.hostname); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; meta.append(link); } } catch {}
    const remove = node('button', '删除', 'text-button');
    remove.addEventListener('click', () => scheduleDelete(`note:${note.id}`, () => deleteNote(note.id)));
    meta.append(remove); article.append(meta); list.append(article);
  }
}
// Entries still inside their undo window; the ones whose DELETE is in flight can no longer be undone.
const undoable = () => [...pendingDeletes].filter(([, timer]) => timer).map(([key]) => key);
// One toast covers all of them: its undo restores every entry that is still undoable.
function showUndo() {
  const keys = undoable();
  if (!keys.length) { if (toastOwner === 'undo') hideToast(); return; }
  toast(keys.length > 1 ? `已删除 ${keys.length} 条` : '已删除', { label: '撤销', owner: 'undo', duration: UNDO_MS, onClick: undoDelete });
}
function showPendingProviders() {
  for (const card of $('#providers').children) {
    const id = card.id.slice('provider-'.length);
    card.hidden = pendingDeletes.has(`provider:${id}`) || deletedProviders.has(id);
  }
}
function renderPending() {
  renderNotes();
  showPendingProviders();
}
// commit sends the DELETE once the undo window ends.
function scheduleDelete(key, commit) {
  if (pendingDeletes.has(key)) return;
  deleteEpoch++;
  pendingDeletes.set(key, setTimeout(() => commitDelete(key, commit), UNDO_MS));
  renderPending();
  showUndo();
}
function undoDelete() {
  for (const key of undoable()) {
    clearTimeout(pendingDeletes.get(key));
    pendingDeletes.delete(key);
  }
  hideToast();
  renderPending();
}
async function commitDelete(key, commit) {
  deleteEpoch++;
  pendingDeletes.set(key, null);
  showUndo();
  try {
    await commit();
    pendingDeletes.delete(key);
    deleteEpoch++;
  } catch (error) {
    pendingDeletes.delete(key);
    renderPending();
    toast(error.message);
  }
}
async function deleteNote(id) {
  await api(`notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
  deletedIds.add(id);
  notes = notes.filter(note => note.id !== id);
}
// Leaving the page inside the undo window abandons the deletes: the entries stay. The page is
// redrawn at once, so a page restored from the back-forward cache shows them again.
window.addEventListener('pagehide', () => { if (undoable().length) undoDelete(); });
async function run(button, action) { button.disabled = true; try { await action(); } catch (error) { toast(error.message); } finally { button.disabled = false; } }
function showTab(button) {
  for (const section of document.querySelectorAll('.tab')) section.hidden = section.id !== button.dataset.tab;
  for (const other of document.querySelectorAll('nav button')) other.classList.toggle('active', other === button);
  if (button.dataset.tab === 'notes') loadNotes().catch(error => toast(error.message));
}
for (const button of document.querySelectorAll('nav button')) button.addEventListener('click', () => showTab(button));
// An id for a new custom service that no listed or just-deleted service uses.
const createdIds = new Set();
function newCustomId(name) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'service';
  const taken = id => $(`#provider-${id}`) || deletedProviders.has(id) || createdIds.has(id);
  let id;
  do id = `custom-${base}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`; while (taken(id));
  createdIds.add(id);
  return id;
}
$('#cache-clear').addEventListener('click', () => confirmClear($('#cache-clear')));
$('#add-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  run(form.querySelector('button[type=submit]'), async () => {
    const name = form.elements.name.value.trim();
    const baseUrl = form.elements.baseUrl.value.trim();
    const apiKey = form.elements.apiKey.value.trim();
    if (!name) throw new Error('请输入名称');
    if (!baseUrl) throw new Error('请输入服务地址');
    const fields = { name, baseUrl };
    if (apiKey) fields.apiKey = apiKey;
    await api('config', { method: 'PUT', body: JSON.stringify({ providers: { [newCustomId(name)]: fields } }) });
    form.reset();
    await refreshStatus().catch(() => {});
    toast('已添加');
  });
});
async function connect() {
  showConnection('checking');
  try {
    await loadToken();
    await refreshStatus();
    showConnection('connected');
  } catch (error) {
    showConnection('error');
    toast(error.message);
    return;
  }
  await loadNotes().catch(error => toast(error.message));
}
$('#connection').addEventListener('click', connect);
window.addEventListener('hashchange', focusAnchor);
// Sign-in finishes in another tab and the extension saves notes on its own: pick both up when the user comes back.
window.addEventListener('focus', () => {
  if (!token) return;
  refreshStatus().then(
    () => showConnection('connected'),
    () => showConnection('error')
  );
  if (!$('#notes').hidden) loadNotes().catch(error => toast(error.message));
});
$('#export-notes').addEventListener('click', () => run($('#export-notes'), async () => {
  // Notes may have been added from the extension since this page loaded.
  await loadNotes();
  const data = { version: 1, exportedAt: new Date().toISOString(), notes: visibleNotes() };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = node('a');
  link.href = url;
  link.download = `local-lens-notes-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));
await connect();
