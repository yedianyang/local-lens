(() => {
  'use strict';

  const admin = globalThis.LocalLensAdmin;
  const BUILTIN_PROVIDERS = [
    ['ollama', { kind: 'ollama', name: 'Ollama' }],
    ['chatgpt', { kind: 'chatgpt', name: 'ChatGPT' }],
    ['deepseek', { kind: 'openai-compatible', name: 'DeepSeek', preset: 'deepseek' }],
    ['openai', { kind: 'openai-compatible', name: 'OpenAI', preset: 'openai' }]
  ];

  function createProvidersView({ api, undo, dom }) {
    const { $, node, field, submitButton } = dom;
    const { request } = api;
    const { toast, run, scheduleDelete, isHidden } = undo;
    const deletedProviders = new Set();
    const createdIds = new Set();
    let providerDeletes = 0;
    // Logout warning to keep showing until the user signs in again.
    let oauthWarning = '';

    // Built-in services always show; custom ones follow in the order the server lists them.
    function providerEntries(config) {
      const listed = config.providers || {};
      const entries = BUILTIN_PROVIDERS.map(([id, fallback]) => [id, { ...fallback, ...listed[id] }]);
      for (const [id, info] of Object.entries(listed)) if (id.startsWith('custom-')) entries.push([id, info]);
      return entries;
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
          await request('config', { method: 'PUT', body: JSON.stringify({ providers: { ollama: Object.fromEntries(new FormData(form)) } }) });
          await refresh().catch(() => {});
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
          await request('config', { method: 'PUT', body: JSON.stringify({ providers: { [id]: { apiKey } } }) });
          form.reset();
          await refresh().catch(() => {});
          toast('已保存');
        });
      });
      clear.addEventListener('click', () => run(clear, async () => {
        // An empty key tells the server to remove the saved one.
        await request('config', { method: 'PUT', body: JSON.stringify({ providers: { [id]: { apiKey: '' } } }) });
        await refresh();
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
          await request('config', { method: 'PUT', body: JSON.stringify({ providers: { [id]: fields } }) });
          apiKey.value = '';
          await refresh().catch(() => {});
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
        const result = await request('oauth/logout', { method: 'POST', body: '{}' });
        oauthWarning = result.warning || '';
        await refresh();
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
        const result = await request('oauth/unbind', { method: 'POST', body: '{}' });
        oauthWarning = result.warning || '';
        await refresh();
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
        await request('translations', { method: 'DELETE' });
        cacheClears++;
        await refresh();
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
          const { url } = await request('oauth/start', { method: 'POST', body: '{}' });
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
      syncPending();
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
    async function refresh() {
      const clearsAtStart = cacheClears;
      const deletesAtStart = providerDeletes;
      const config = await request('config');
      // An older config can still list a service that has already been deleted.
      if (deletesAtStart !== providerDeletes) return config;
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
      await request(`providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      deletedProviders.add(id);
      providerDeletes++;
      await refresh().catch(() => {});
    }

    function syncPending() {
      for (const card of $('#providers').children) {
        const id = card.id.slice('provider-'.length);
        card.hidden = isHidden(`provider:${id}`) || deletedProviders.has(id);
      }
    }

    // An id for a new custom service that no listed or just-deleted service uses.
    function newCustomId(name) {
      const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'service';
      const taken = id => $(`#provider-${id}`) || deletedProviders.has(id) || createdIds.has(id);
      let id;
      do id = `custom-${base}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`; while (taken(id));
      createdIds.add(id);
      return id;
    }
    function mount() {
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
          await request('config', { method: 'PUT', body: JSON.stringify({ providers: { [newCustomId(name)]: fields } }) });
          form.reset();
          await refresh().catch(() => {});
          toast('已添加');
        });
      });
    }

    return { mount, refresh, syncPending, focusAnchor };
  }

  admin.createProvidersView = createProvidersView;
})();
