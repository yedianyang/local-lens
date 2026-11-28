let token = '';
let notes = [];
const $ = (s) => document.querySelector(s);
let toastTimer;
function toast(message) { const el = $('#toast'); el.textContent = message; el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, 5500); }
async function api(path, options = {}) {
  const response = await fetch(`/api/${path}`, { ...options, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...options.headers } });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message || '请求失败，请检查本地服务。');
  return data;
}
async function refresh() {
  const config = await api('config');
  for (const name of ['openai', 'deepseek', 'ollama']) {
    const provider = config.providers?.[name];
    $(`#${name}-status`).textContent = provider?.configured ? '已保存配置' : name === 'ollama' ? '使用本机 Ollama 服务' : '尚未配置';
  }
  if (config.providers?.ollama?.baseUrl) $('#ollama-form [name=baseUrl]').value = config.providers.ollama.baseUrl;
  const connected = config.oauth?.connected;
  $('#oauth-status').textContent = connected ? '已授权。模型可用性以实际请求为准。' : config.oauth?.pending ? '等待浏览器授权完成…' : '尚未登录';
  $('#oauth-logout').hidden = !connected;
  $('#oauth-login').textContent = connected ? '重新授权 ChatGPT' : '使用 ChatGPT 登录';
  const result = await api('notes'); notes = result.notes || []; renderNotes();
}
function node(tag, text, className) { const el = document.createElement(tag); if (text) el.textContent = text; if (className) el.className = className; return el; }
function renderNotes() {
  $('#note-count').textContent = notes.length;
  const list = $('#notes-list'); list.replaceChildren();
  if (!notes.length) { list.append(node('div', '还没有笔记。在网页浮窗中保存你的第一条想法。', 'empty')); return; }
  for (const note of notes) {
    const article = node('article', '', 'card note');
    article.append(node('p', note.text));
    if (note.selection) article.append(node('blockquote', note.selection));
    const meta = node('div', '', 'note-meta');
    meta.append(node('span', new Date(note.createdAt).toLocaleString('zh-CN')));
    try { const url = new URL(note.url); if (['https:', 'http:'].includes(url.protocol)) { const link = node('a', note.title || url.hostname); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; meta.append(link); } } catch {}
    const remove = node('button', '删除', 'text-button');
    remove.addEventListener('click', async () => { if (!confirm('删除这条笔记？')) return; await run(remove, async () => { await api(`notes/${encodeURIComponent(note.id)}`, { method: 'DELETE' }); await refresh(); toast('笔记已删除'); }); });
    meta.append(remove); article.append(meta); list.append(article);
  }
}
async function run(button, action) { button.disabled = true; try { await action(); } catch (error) { toast(error.message); } finally { button.disabled = false; } }
for (const button of document.querySelectorAll('nav button')) button.addEventListener('click', () => { for (const section of document.querySelectorAll('.tab')) section.hidden = section.id !== button.dataset.tab; for (const b of document.querySelectorAll('nav button')) b.classList.toggle('active', b === button); if (button.dataset.tab === 'notes') refresh().catch(e => toast(e.message)); });
$('#server-address').value = location.origin;
$('#copy-token').addEventListener('click', () => run($('#copy-token'), async () => { await navigator.clipboard.writeText(token); toast('配对码已复制，在扩展设置中粘贴即可'); }));
$('#toggle-token').addEventListener('click', () => { const shown = $('#pair-token').type === 'text'; $('#pair-token').type = shown ? 'password' : 'text'; $('#toggle-token').textContent = shown ? '显示配对码' : '隐藏配对码'; });
for (const provider of ['ollama', 'deepseek', 'openai']) $(`#${provider}-form`).addEventListener('submit', event => { event.preventDefault(); const form = event.currentTarget; run(form.querySelector('button'), async () => { const fields = Object.fromEntries(new FormData(form)); await api('config', { method: 'PUT', body: JSON.stringify({ providers: { [provider]: fields } }) }); if (provider !== 'ollama') form.reset(); await refresh(); toast('配置已保存至本机'); }); });
$('#refresh').addEventListener('click', () => run($('#refresh'), async () => { await refresh(); toast('状态已刷新'); }));
$('#oauth-login').addEventListener('click', () => run($('#oauth-login'), async () => { const { url } = await api('oauth/start', { method: 'POST', body: '{}' }); const dest = new URL(url); if (dest.protocol !== 'https:') throw new Error('授权地址无效'); location.assign(dest.href); }));
$('#oauth-logout').addEventListener('click', () => run($('#oauth-logout'), async () => { const result = await api('oauth/logout', { method: 'POST', body: '{}' }); await refresh(); if (result.warning) $('#oauth-status').textContent = result.warning; toast(result.warning || '已退出本应用'); }));
$('#export-notes').addEventListener('click', () => { const blob = new Blob([JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), notes }, null, 2)], { type: 'application/json' }); const url = URL.createObjectURL(blob); const link = node('a'); link.href = url; link.download = `local-lens-notes-${new Date().toISOString().slice(0, 10)}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); });
try { const response = await fetch('/api/bootstrap'); if (!response.ok) throw new Error('无法获取配对信息'); ({ token } = await response.json()); $('#pair-token').value = token; await refresh(); $('#connection').textContent = '本地服务已连接'; } catch (error) { $('#connection').textContent = '连接失败'; toast(error.message); }
