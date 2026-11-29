import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const reply = data => Response.json(data);
const ndjson = answer => new Response(JSON.stringify({ type: 'result', data: { answer } }) + '\n');
const articles = [
  {
    id: 'a1', title: '第一篇', url: 'https://example.com/a', site: 'example.com',
    snippet: '前文 <img src=x> 中文 后文', excerpt: '起始段落',
    updatedAt: '2026-11-03T00:00:00Z',
    content: '# 标题\n\n> 引用\n> 第二行\n\n- 第一项\n\n- 第二项\n\n```js\n<p>代码</p>\n```\n\n正文 <script>坏内容</script>'
  },
  {
    id: 'a2', title: '第二篇', url: 'javascript:alert(1)', site: 'example.net',
    snippet: '另一段', excerpt: '另一段', updatedAt: '2026-11-02T00:00:00Z', content: '另一篇正文'
  }
];

async function dashboard(t, intercept = () => {}) {
  const dom = new JSDOM(page, { url: 'http://127.0.0.1:47821/', runScripts: 'outside-only' });
  const w = dom.window;
  t.after(() => w.close());
  w.TextDecoder = TextDecoder;
  delete w.URLSearchParams.prototype.size;
  const timers = new Map();
  let now = 0;
  let timerId = 0;
  w.setTimeout = (fn, ms) => { timers.set(++timerId, { fn, due: now + ms }); return timerId; };
  w.clearTimeout = id => timers.delete(id);
  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      const [id, { fn, due }] = next;
      timers.delete(id);
      now = due;
      fn();
      await settle();
    }
    now = end;
    await settle();
  }
  let saved = [...articles];
  const requests = [];
  w.fetch = async (path, options = {}) => {
    const url = new URL(path, w.location.href);
    const method = options.method || 'GET';
    requests.push([method, path]);
    const override = intercept(url, options);
    if (override) return override;
    if (path === '/api/bootstrap') return reply({ token: 'test' });
    if (path === '/api/config') return reply({
      providers: { ollama: { name: 'Ollama', configured: true }, chatgpt: { name: 'ChatGPT', configured: true } },
      oauth: { connected: true }
    });
    if (path === '/api/notes') return reply({ notes: [] });
    if (url.pathname === '/api/models') {
      const id = url.searchParams.get('provider') === 'ollama' ? 'local-model' : 'cloud-model';
      return reply({ models: [{ id, name: id }] });
    }
    if (url.pathname === '/api/articles') {
      const q = url.searchParams.get('q');
      const matches = saved.filter(item => !q || item.snippet.includes(q));
      return reply({ articles: matches.map(({ content, ...summary }) => summary), total: matches.length, allCount: saved.length });
    }
    const article = saved.find(item => path === '/api/articles/' + item.id);
    if (article && method === 'DELETE') {
      saved = saved.filter(item => item !== article);
      return reply({ ok: true });
    }
    if (article) return reply({ article });
    throw new Error(`Unexpected request ${method} ${path}`);
  };
  for (const script of w.document.querySelectorAll('script[src]')) {
    assert.equal(script.hasAttribute('type'), false);
    const path = script.getAttribute('src');
    new vm.Script(readFileSync(new URL('../public' + path, import.meta.url), 'utf8'), { filename: path })
      .runInContext(dom.getInternalVMContext());
  }
  await w.__localLensAdminReady;
  const $ = selector => w.document.querySelector(selector);
  const click = (selector, label) => {
    const buttons = [...w.document.querySelectorAll(selector)];
    const button = buttons.find(item => label === undefined || item.textContent === label);
    assert.ok(button, `Missing control: ${selector} ${label ?? ''}`);
    button.click();
  };
  click('nav [data-tab="articles"]');
  await settle();
  const titles = () => [...w.document.querySelectorAll('#articles-list h2')].map(item => item.textContent);
  const search = value => {
    const input = $('#articles input[type="search"]');
    input.value = value;
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
  };
  const open = async title => { click('#articles-list h2 button', title); await settle(); };
  return { w, $, click, requests, advance, titles, search, open };
}

test('article search debounces, keeps the global count and marks matches as plain text', async t => {
  const h = await dashboard(t);
  assert.deepEqual(h.titles(), ['第一篇', '第二篇']);
  h.search('中');
  await h.advance(100);
  h.search('中文');
  await h.advance(199);
  assert.equal(h.requests.filter(([, path]) => path.includes('?q=')).length, 0);
  await h.advance(1);
  assert.deepEqual(h.titles(), ['第一篇']);
  assert.equal(h.$('#article-count').textContent, '2');
  assert.equal(h.$('#articles-list mark').textContent, '中文');
  assert.match(h.$('#articles-list p').textContent, /<img src=x>/);
  assert.equal(h.$('#articles-list img'), null);
});

test('a late search cannot overwrite newer results and Escape clears the search', async t => {
  let finishOld;
  const h = await dashboard(t, url => url.searchParams.get('q') === '旧'
    ? new Promise(resolve => { finishOld = resolve; }) : undefined);
  h.search('旧');
  await h.advance(200);
  h.search('另一');
  await h.advance(200);
  assert.deepEqual(h.titles(), ['第二篇']);
  finishOld(reply({ articles: [articles[0]], allCount: 1, total: 1 }));
  await settle();
  assert.deepEqual(h.titles(), ['第二篇']);
  assert.equal(h.$('#article-count').textContent, '2');
  const input = h.$('#articles input[type="search"]');
  input.dispatchEvent(new h.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await h.advance(200);
  assert.equal(input.value, '');
  assert.deepEqual(h.titles(), ['第一篇', '第二篇']);
});

test('the article list can load the rest of a search without changing the library count', async t => {
  const h = await dashboard(t, url => {
    if (url.searchParams.get('q') !== '篇') return;
    const index = url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0;
    return reply({ articles: [articles[index]], total: 2, allCount: 2 });
  });
  h.search('篇');
  await h.advance(200);
  assert.deepEqual(h.titles(), ['第一篇']);
  assert.equal(h.$('#articles-more').hidden, false);
  h.click('#articles-more');
  await settle();
  assert.deepEqual(h.titles(), ['第一篇', '第二篇']);
  assert.equal(h.$('#articles-more').hidden, true);
  assert.equal(h.$('#article-count').textContent, '2');
});

test('the saved article renders Markdown blocks safely and only links to HTTP or HTTPS', async t => {
  const h = await dashboard(t);
  await h.open('第一篇');
  assert.equal(h.$('#articles-reader a').href, 'https://example.com/a');
  assert.equal(h.$('.article-content h1').textContent, '标题');
  assert.match(h.$('.article-content blockquote').textContent, /引用\n第二行/);
  assert.deepEqual([...h.w.document.querySelectorAll('.article-content ul li')].map(li => li.textContent), ['第一项', '第二项']);
  assert.equal(h.$('.article-content pre code').textContent, '<p>代码</p>');
  assert.equal(h.$('.article-content p').textContent, '正文 <script>坏内容</script>');
  assert.equal(h.$('.article-content script'), null);
  h.click('#articles-reader button', '返回');
  await h.open('第二篇');
  assert.equal(h.$('#articles-reader a'), null);
});

test('list and reader deletes share the 5-second undo window and update the global count', async t => {
  const h = await dashboard(t);
  h.click('#articles-list button', '删除');
  await h.open('第二篇');
  h.click('#articles-reader button', '删除');
  assert.deepEqual(h.titles(), []);
  assert.equal(h.$('#article-count').textContent, '0');
  await h.advance(4999);
  assert.equal(h.requests.filter(([method]) => method === 'DELETE').length, 0);
  h.click('#toast-action');
  assert.deepEqual(h.titles(), ['第一篇', '第二篇']);
  assert.equal(h.$('#article-count').textContent, '2');
  h.search('另一');
  await h.advance(200);
  h.click('#articles-list button', '删除');
  await h.advance(5000);
  h.search('');
  await h.advance(200);
  assert.deepEqual(h.titles(), ['第一篇']);
  assert.equal(h.$('#article-count').textContent, '1');
  assert.deepEqual(h.requests.filter(([method]) => method === 'DELETE'), [['DELETE', '/api/articles/a2']]);
});

test('a list response issued before a committed delete cannot restore the article or count', async t => {
  let finish;
  let hold = false;
  const h = await dashboard(t, (url, options) => {
    if (hold && url.pathname === '/api/articles' && !options.method) return new Promise(resolve => { finish = resolve; });
  });
  hold = true;
  h.click('nav [data-tab="articles"]');
  await settle();
  hold = false;
  h.click('#articles-list button', '删除');
  await h.advance(5000);
  finish(reply({ articles, total: 2, allCount: 2 }));
  await settle();
  assert.deepEqual(h.titles(), ['第二篇']);
  assert.equal(h.$('#article-count').textContent, '1');
});

test('article Q&A uses the selected model, remembers it, and submits with Ctrl+Enter', async t => {
  const posted = [];
  const h = await dashboard(t, (url, options) => {
    if (url.pathname !== '/api/articles/a1/ask') return;
    posted.push(JSON.parse(options.body));
    return ndjson('这里是回答');
  });
  await h.open('第一篇');
  const provider = h.$('#articles-reader select');
  provider.value = 'chatgpt';
  provider.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await settle();
  const model = h.$('#articles-reader input[name="model"]');
  model.value = 'cloud-model';
  const question = h.$('#articles-reader textarea');
  question.value = '文章讲了什么？';
  question.dispatchEvent(new h.w.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
  await settle();
  assert.deepEqual(posted, [{ provider: 'chatgpt', model: 'cloud-model', question: '文章讲了什么？' }]);
  assert.match(h.$('#articles-reader').textContent, /这里是回答/);
  assert.deepEqual(JSON.parse(h.w.localStorage.getItem('localLens.articleAskModel')), { provider: 'chatgpt', model: 'cloud-model' });
  h.click('#articles-reader button', '返回');
  await h.open('第二篇');
  assert.equal(h.$('#articles-reader select').value, 'chatgpt');
  assert.equal(h.$('#articles-reader input[name="model"]').value, 'cloud-model');
});

for (const action of ['取消', '返回', '删除', '切换标签']) {
  test(`article Q&A aborts on ${action} and discards late results`, async t => {
    let request;
    const h = await dashboard(t, (url, options) => {
      if (url.pathname !== '/api/articles/a1/ask') return;
      return new Promise(resolve => { request = { signal: options.signal, resolve }; });
    });
    await h.open('第一篇');
    h.$('#articles-reader input[name="model"]').value = 'local-model';
    h.$('#articles-reader textarea').value = '问题';
    h.click('#articles-reader button', '提问');
    assert.equal(h.$('#articles-reader button[type="submit"]').textContent, '取消');
    assert.equal(request.signal.aborted, false);
    const reader = h.$('#articles-reader');
    if (action === '切换标签') h.click('nav [data-tab="notes"]');
    else h.click('#articles-reader button', action);
    assert.equal(request.signal.aborted, true);
    request.resolve(ndjson('迟到答案'));
    await settle();
    assert.doesNotMatch(reader.textContent, /迟到答案/);
    if (action === '切换标签') assert.equal(h.$('#notes').hidden, false);
  });
}
