let token = '';
let notes = [];
const $ = (s) => document.querySelector(s);
const UNDO_MS = 5000;
// Note id -> timer that sends the DELETE when the undo window ends; null while the DELETE is in flight.
const pendingDeletes = new Map();
const deletedIds = new Set();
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
// The dot carries the state; words appear only for the two settled states.
function showConnection(state) {
  $('#connection').dataset.state = state;
  $('#connection').textContent = state === 'connected' ? '已连接' : '连接失败';
}
async function api(path, options = {}) {
  const response = await fetch(`/api/${path}`, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...options.headers } });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message || '请求失败，请检查本地服务。');
  return data;
}
// Updates status text only, so it never overwrites what the user is typing.
async function refreshStatus() {
  const config = await api('config');
  for (const name of ['openai', 'deepseek', 'ollama']) {
    const provider = config.providers?.[name];
    $(`#${name}-status`).textContent = provider?.configured ? '已保存' : name === 'ollama' ? '' : '未配置';
  }
  for (const name of ['openai', 'deepseek']) $(`#${name}-clear`).hidden = !config.providers?.[name]?.configured;
  const connected = config.oauth?.connected;
  if (connected) oauthWarning = '';
  $('#oauth-status').textContent = connected ? (config.oauth.email ? `已授权 ${config.oauth.email}` : '已授权') : oauthWarning || '尚未登录';
  $('#oauth-logout').hidden = !connected;
  $('#oauth-login').textContent = connected ? '重新授权' : '登录';
  $('#oauth-login').className = connected ? 'secondary' : 'primary';
  return config;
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
async function refresh() {
  const config = await refreshStatus();
  if (config.providers?.ollama?.baseUrl) $('#ollama-form [name=baseUrl]').value = config.providers.ollama.baseUrl;
  await loadNotes();
}
function node(tag, text, className) { const el = document.createElement(tag); if (text) el.textContent = text; if (className) el.className = className; return el; }
// Notes waiting for their undo window, being deleted, or already deleted are hidden everywhere, including exports.
function visibleNotes() {
  return notes.filter(note => !pendingDeletes.has(note.id) && !deletedIds.has(note.id));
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
    remove.addEventListener('click', () => scheduleDelete(note.id));
    meta.append(remove); article.append(meta); list.append(article);
  }
}
// Notes still inside their undo window; the ones whose DELETE is in flight can no longer be undone.
const undoable = () => [...pendingDeletes].filter(([, timer]) => timer).map(([id]) => id);
// One toast covers all of them: its undo restores every note that is still undoable.
function showUndo() {
  const ids = undoable();
  if (!ids.length) { if (toastOwner === 'undo') hideToast(); return; }
  toast(ids.length > 1 ? `已删除 ${ids.length} 条` : '已删除', { label: '撤销', owner: 'undo', duration: UNDO_MS, onClick: undoDelete });
}
function scheduleDelete(id) {
  if (pendingDeletes.has(id)) return;
  deleteEpoch++;
  pendingDeletes.set(id, setTimeout(() => commitDelete(id), UNDO_MS));
  renderNotes();
  showUndo();
}
function undoDelete() {
  for (const id of undoable()) {
    clearTimeout(pendingDeletes.get(id));
    pendingDeletes.delete(id);
  }
  hideToast();
  renderNotes();
}
async function commitDelete(id) {
  deleteEpoch++;
  pendingDeletes.set(id, null);
  showUndo();
  try {
    await api(`notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    deletedIds.add(id);
    notes = notes.filter(note => note.id !== id);
    pendingDeletes.delete(id);
    deleteEpoch++;
  } catch (error) {
    pendingDeletes.delete(id);
    renderNotes();
    toast(error.message);
  }
}
// Leaving the page inside the undo window abandons the deletes: the notes stay. The list is
// redrawn at once, so a page restored from the back-forward cache shows them again.
window.addEventListener('pagehide', () => { if (undoable().length) undoDelete(); });
async function run(button, action) { button.disabled = true; try { await action(); } catch (error) { toast(error.message); } finally { button.disabled = false; } }
for (const button of document.querySelectorAll('nav button')) button.addEventListener('click', () => { for (const section of document.querySelectorAll('.tab')) section.hidden = section.id !== button.dataset.tab; for (const b of document.querySelectorAll('nav button')) b.classList.toggle('active', b === button); if (button.dataset.tab === 'notes') loadNotes().catch(e => toast(e.message)); });
$('#server-address').value = location.origin;
$('#copy-token').addEventListener('click', () => run($('#copy-token'), async () => { await navigator.clipboard.writeText(token); toast('已复制'); }));
$('#toggle-token').addEventListener('click', () => { const shown = $('#pair-token').type === 'text'; $('#pair-token').type = shown ? 'password' : 'text'; $('#toggle-token').textContent = shown ? '显示' : '隐藏'; });
for (const provider of ['ollama', 'deepseek', 'openai']) {
  $(`#${provider}-form`).addEventListener('submit', event => {
    event.preventDefault();
    const form = event.currentTarget;
    run(form.querySelector('button[type=submit]'), async () => {
      const fields = Object.fromEntries(new FormData(form));
      if (provider !== 'ollama') {
        fields.apiKey = fields.apiKey.trim();
        if (!fields.apiKey) throw new Error('请输入 API Key');
      }
      await api('config', { method: 'PUT', body: JSON.stringify({ providers: { [provider]: fields } }) });
      if (provider !== 'ollama') form.reset();
      await refresh();
      toast('已保存');
    });
  });
}
for (const provider of ['deepseek', 'openai']) {
  const button = $(`#${provider}-clear`);
  button.addEventListener('click', () => run(button, async () => {
    // An empty key tells the server to remove the saved one.
    await api('config', { method: 'PUT', body: JSON.stringify({ providers: { [provider]: { apiKey: '' } } }) });
    await refreshStatus();
    toast('已清除');
  }));
}
$('#refresh').addEventListener('click', () => run($('#refresh'), async () => { await refresh(); toast('已刷新'); }));
$('#oauth-login').addEventListener('click', () => {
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
});
// Sign-in finishes in another tab; pick up the new status when the user comes back.
window.addEventListener('focus', () => {
  if (!token) return;
  refreshStatus().then(
    () => showConnection('connected'),
    () => showConnection('error')
  );
});
$('#oauth-logout').addEventListener('click', () => run($('#oauth-logout'), async () => {
  const result = await api('oauth/logout', { method: 'POST', body: '{}' });
  oauthWarning = result.warning || '';
  await refresh();
  toast(result.warning || '已退出');
}));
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
try { const response = await fetch('/api/bootstrap'); if (!response.ok) throw new Error('无法获取配对信息'); ({ token } = await response.json()); $('#pair-token').value = token; await refresh(); showConnection('connected'); } catch (error) { showConnection('error'); toast(error.message); }
