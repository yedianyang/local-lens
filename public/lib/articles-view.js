(() => {
  'use strict';

  const admin = globalThis.LocalLensAdmin;
  const modelKey = 'localLens.articleAskModel';
  const articlePath = id => `articles/${encodeURIComponent(id)}`;
  const deleteKey = id => `article:${id}`;

  function appendMarkdown(parent, source, node) {
    const lines = source.split(/\r?\n/u);
    let block;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const fence = /^(\x60{3,})[^\x60]*$/u.exec(line);
      const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
      const quote = /^>\s?(.*)$/u.exec(line);
      const item = /^([-+*]|\d+\.)\s+(.+)$/u.exec(line);
      if (fence) {
        const code = [];
        const close = new RegExp('^' + fence[1] + '\\s*$');
        while (++index < lines.length && !close.test(lines[index])) code.push(lines[index]);
        const pre = node('pre');
        pre.append(node('code', code.join('\n')));
        parent.append(pre);
        block = null;
      } else if (heading) {
        parent.append(node('h' + heading[1].length, heading[2]));
        block = null;
      } else if (item) {
        const tag = item[1].endsWith('.') ? 'ol' : 'ul';
        if (block?.localName !== tag) {
          block = node(tag);
          if (tag === 'ol') block.start = Number.parseInt(item[1], 10);
          parent.append(block);
        }
        block.append(node('li', item[2]));
      } else if (quote) {
        if (block?.localName === 'blockquote') block.append('\n', quote[1]);
        else parent.append(block = node('blockquote', quote[1]));
      } else if (!line.trim()) {
        if (!['ul', 'ol'].includes(block?.localName)) block = null;
      } else if (block?.localName === 'p') {
        block.append('\n', line);
      } else {
        parent.append(block = node('p', line));
      }
    }
  }

  function createArticlesView({ api, undo, dom }) {
    const { $, node, field } = dom;
    const { request, requestStream } = api;
    const { toast, run, scheduleDelete, isHidden, getEpoch } = undo;
    let articles = [];
    let total = 0;
    let allCount = 0;
    let query = '';
    let searchSeq = 0;
    let searchTimer;
    let readerSeq = 0;
    let stopAsking;
    const pending = new Set();
    const deleting = new Map();

    function button(label, action, className = 'text-button') {
      const control = node('button', label, className);
      control.type = 'button';
      control.addEventListener('click', action);
      return control;
    }

    function removeButton(id) {
      return button('删除', () => {
        pending.add(id);
        scheduleDelete(deleteKey(id), () => deleteArticle(id));
      }, 'danger-text');
    }

    function renderList() {
      const list = $('#articles-list');
      const shown = articles.filter(article => !pending.has(article.id));
      const terms = query.split(/\s+/u).filter(Boolean).sort((a, b) => b.length - a.length);
      const pattern = terms.length && new RegExp(terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
      $('#article-count').textContent = Math.max(0, allCount - pending.size);
      $('#articles-more').hidden = articles.length >= total || query !== $('#articles-search').value.trim();
      if (!shown.length) {
        list.replaceChildren(node('div', query ? '没有匹配的文章' : '没有文章', 'empty'));
        return;
      }
      list.replaceChildren(...shown.map(article => {
        const card = node('article', '', 'article-card');
        const title = node('h2');
        const open = button(article.title, () => run(open, () => openArticle(article.id)), 'article-title');
        title.append(open);
        const snippet = article.snippet || article.excerpt;
        const summary = node('p');
        let end = 0;
        if (pattern) {
          for (const match of snippet.matchAll(pattern)) {
            summary.append(snippet.slice(end, match.index), node('mark', match[0]));
            end = match.index + match[0].length;
          }
        }
        summary.append(snippet.slice(end));
        const footer = node('div', '', 'article-meta');
        const date = node('time', new Date(article.updatedAt).toLocaleDateString('zh-CN'));
        date.dateTime = article.updatedAt;
        footer.append(node('span', article.site), date, removeButton(article.id));
        card.append(title, summary, footer);
        return card;
      }));
    }

    async function refresh(append = false) {
      clearTimeout(searchTimer);
      const seq = ++searchSeq;
      const q = $('#articles-search').value.trim();
      for (;;) {
        // A list read during a DELETE can already exclude the article. Wait before subtracting pending IDs.
        if (deleting.size) await Promise.allSettled(deleting.values());
        if (seq !== searchSeq) return;
        const epoch = getEpoch();
        const params = new URLSearchParams();
        if (q) params.set('q', q);
        if (append && articles.length) params.set('offset', articles.length);
        const suffix = params.toString();
        try {
          const result = await request(suffix ? `articles?${suffix}` : 'articles');
          if (seq !== searchSeq) return;
          if (epoch !== getEpoch()) continue;
          articles = append ? articles.concat(result.articles) : result.articles;
          ({ total, allCount } = result);
          query = q;
          renderList();
          return;
        } catch (error) {
          if (seq === searchSeq) throw error;
          return;
        }
      }
    }

    async function deleteArticle(id) {
      const operation = request(articlePath(id), { method: 'DELETE' });
      deleting.set(id, operation);
      try {
        await operation;
        if (articles.some(article => article.id === id)) total--;
        articles = articles.filter(article => article.id !== id);
        allCount--;
        pending.delete(id);
        renderList();
      } finally {
        deleting.delete(id);
      }
    }

    function showLibrary() {
      onLeave();
      const reader = $('#articles-reader');
      reader.hidden = true;
      reader.replaceChildren();
      $('#articles-library').hidden = false;
      $('#articles-search').focus();
    }

    function syncPending() {
      if (!pending.size) return;
      for (const id of pending) {
        if (!isHidden(deleteKey(id))) pending.delete(id);
      }
      renderList();
    }

    async function openArticle(id) {
      onLeave();
      const seq = readerSeq;
      const { article } = await request(articlePath(id));
      if (seq !== readerSeq || pending.has(id)) return;
      const actions = node('div', '', 'article-reader-actions');
      actions.append(button('返回', showLibrary));
      try {
        const url = new URL(article.url);
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          const link = node('a', '原网页');
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          actions.append(link);
        }
      } catch {}
      const remove = removeButton(id);
      remove.addEventListener('click', showLibrary);
      actions.append(remove);

      const title = node('h1', article.title);
      title.tabIndex = -1;
      const content = node('div', '', 'article-content');
      appendMarkdown(content, article.content, node);
      const reader = $('#articles-reader');
      reader.replaceChildren(actions, title, content, createAskForm(id));
      $('#articles-library').hidden = true;
      reader.hidden = false;
      title.focus();
    }

    function createAskForm(id) {
      const form = node('form', '', 'article-ask');
      const provider = node('select');
      provider.setAttribute('aria-label', '服务');
      provider.required = true;
      const model = field({ name: 'model', 'aria-label': '模型', placeholder: '模型', list: 'article-ask-models', maxlength: '200', required: '' });
      const models = node('datalist');
      models.id = 'article-ask-models';
      const question = node('textarea');
      question.setAttribute('aria-label', '问题');
      question.placeholder = '向这篇文章提问';
      question.maxLength = 4000;
      question.required = true;
      const submit = dom.submitButton('提问');
      submit.disabled = true;
      const status = node('p', '', 'article-answer');
      status.setAttribute('role', 'status');
      const controls = node('div', '', 'article-ask-controls');
      controls.append(provider, model, submit);
      form.append(question, controls, models, status);

      let preferred;
      let modelSeq = 0;
      let controller;
      try { preferred = JSON.parse(localStorage.getItem(modelKey)); } catch {}
      function remember() {
        try { localStorage.setItem(modelKey, JSON.stringify({ provider: provider.value, model: model.value.trim() })); } catch {}
      }

      async function loadModels() {
        const seq = ++modelSeq;
        models.replaceChildren();
        try {
          const { models: entries } = await request(`models?${new URLSearchParams({ provider: provider.value })}`);
          if (seq !== modelSeq) return;
          models.replaceChildren(...entries.map(entry => new Option(entry.name, entry.id)));
          if (!model.value && entries.length) model.value = entries[0].id;
        } catch {
          // Providers with no available catalog still accept a manually entered model.
        }
      }
      request('config').then(({ providers }) => {
        const choices = Object.entries(providers).filter(([, info]) => info.configured);
        provider.replaceChildren(...choices.map(([value, info]) => new Option(info.name, value)));
        if (!choices.length) {
          status.textContent = '请先在「服务」中配置服务。';
          return;
        }
        if (choices.some(([value]) => value === preferred?.provider)) {
          provider.value = preferred.provider;
          model.value = preferred.model || '';
        }
        submit.disabled = false;
        loadModels();
      }).catch(error => { status.textContent = error.message; });

      provider.addEventListener('change', () => {
        model.value = '';
        remember();
        loadModels();
      });
      model.addEventListener('change', remember);

      function finish() {
        controller = null;
        stopAsking = null;
        submit.textContent = '提问';
        provider.disabled = model.disabled = false;
      }
      question.addEventListener('keydown', event => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
          event.preventDefault();
          if (!controller && !submit.disabled) form.requestSubmit();
        }
      });
      submit.addEventListener('click', event => {
        if (!controller) return;
        event.preventDefault();
        stopAsking();
      });
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (controller || submit.disabled || !model.value.trim() || !question.value.trim()) return;
        remember();
        controller = new AbortController();
        const { signal } = controller;
        stopAsking = () => {
          controller.abort();
          status.textContent = '';
          finish();
        };
        submit.textContent = '取消';
        provider.disabled = model.disabled = true;
        status.textContent = '正在等待回答…';
        try {
          const { answer } = await requestStream(`${articlePath(id)}/ask`, {
            method: 'POST', signal,
            body: JSON.stringify({ question: question.value.trim(), provider: provider.value, model: model.value.trim() })
          });
          if (!signal.aborted) status.textContent = answer;
        } catch (error) {
          if (!signal.aborted) status.textContent = error.message;
        } finally {
          if (!signal.aborted) finish();
        }
      });
      return form;
    }

    function onLeave() {
      readerSeq++;
      stopAsking?.();
    }

    function mount() {
      const search = $('#articles-search');
      const more = $('#articles-more');
      function queueSearch() {
        searchSeq++;
        clearTimeout(searchTimer);
        more.hidden = true;
        searchTimer = setTimeout(() => refresh().catch(error => toast(error.message)), 200);
      }
      search.addEventListener('input', queueSearch);
      search.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !search.value) return;
        event.preventDefault();
        search.value = '';
        queueSearch();
      });
      more.addEventListener('click', () => run(more, () => refresh(true)));
    }

    return { mount, refresh, syncPending, onLeave };
  }

  admin.createArticlesView = createArticlesView;
})();
