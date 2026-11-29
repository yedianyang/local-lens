import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

const NDJSON = 'application/x-ndjson';
const savedArticle = { url: 'https://example.com/story#intro', content: '离线阅读可以全文搜索。' };
const question = { question: '这篇文章说了什么？', provider: 'ollama', model: 'test-model' };

async function fixture(t, options) {
  const dataDir = mkdtempSync(join(tmpdir(), 'local-lens-articles-api-'));
  const app = createApp({ dataDir, ...options });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    app.locals.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const { token } = await (await fetch(base + '/api/bootstrap')).json();
  const request = (method, path = '', body, headers) => fetch(base + '/api/articles' + path, {
    method,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  return { app, request, base };
}

test('saving and resaving an article canonicalizes its URL and retains its identity', async t => {
  const { request } = await fixture(t);
  const created = await request('POST', '', savedArticle);
  assert.equal(created.status, 201);
  const first = await created.json();
  assert.equal(first.created, true);
  assert.equal(first.article.url, 'https://example.com/story');
  assert.equal(first.article.site, 'example.com');
  assert.ok(first.article.title);
  assert.equal(first.article.excerpt, savedArticle.content);

  const updated = await request('POST', '', { ...savedArticle, url: 'https://example.com/story#end', title: 'Updated', content: 'New content' });
  assert.equal(updated.status, 200);
  const second = await updated.json();
  assert.equal(second.created, false);
  assert.equal(second.article.id, first.article.id);
  assert.equal(second.article.createdAt, first.article.createdAt);
  assert.equal(second.article.title, 'Updated');
  assert.equal(second.article.content, 'New content');
});

test('article requests require authorization and reject invalid article inputs', async t => {
  const { request, base } = await fixture(t);
  assert.equal((await fetch(base + '/api/articles')).status, 401);
  for (const body of [{ ...savedArticle, url: 'file:///example.html' }, { ...savedArticle, content: '' }]) {
    const response = await request('POST', '', body);
    assert.equal(response.status, 400);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.equal((await request('GET', '/bad-id')).status, 400);
});

test('only article saves accept JSON bodies above 256kb, up to 2mb', async t => {
  const { request } = await fixture(t);
  const accepted = await request('POST', '', { ...savedArticle, content: '文'.repeat(100000) });
  assert.equal(accepted.status, 201);
  const { article } = await accepted.json();
  assert.equal(article.content.length, 100000);

  const tooLarge = await request('POST', '', { ...savedArticle, content: 'x'.repeat(2 * 1024 * 1024) });
  assert.equal(tooLarge.status, 413);
  assert.equal(typeof (await tooLarge.json()).error, 'string');

  const tooLargeAsk = await request('POST', '/' + article.id + '/ask', { ...question, question: '文'.repeat(100000) });
  assert.equal(tooLargeAsk.status, 413);
});

test('the list distinguishes matching articles from the library total and omits full content', async t => {
  const { request } = await fixture(t);
  await (await request('POST', '', savedArticle)).json();
  await (await request('POST', '', { url: 'https://example.com/other', content: 'Other content.' })).json();
  const response = await request('GET', '?q=' + encodeURIComponent('离线阅读') + '&limit=1');
  assert.equal(response.status, 200);
  const { articles, total, allCount } = await response.json();
  assert.deepEqual([articles.length, total, allCount], [1, 1, 2]);
  assert.match(articles[0].snippet, /离线阅读/);
  assert.equal(Object.hasOwn(articles[0], 'content'), false);
  const next = await request('GET', '?q=' + encodeURIComponent('离线阅读') + '&limit=1&offset=1');
  assert.deepEqual(await next.json(), { articles: [], total: 1, allCount: 2 });
});

test('article details include the saved text and deletion makes the ID unavailable', async t => {
  const { request } = await fixture(t);
  const { article } = await (await request('POST', '', savedArticle)).json();
  const path = '/' + article.id;
  assert.deepEqual(await (await request('GET', path)).json(), { article });
  assert.deepEqual(await (await request('DELETE', path)).json(), { ok: true });
  assert.equal((await request('GET', path)).status, 404);
  assert.equal((await request('DELETE', path)).status, 404);
});

test('article ask validation and missing records return ordinary JSON before streaming', async t => {
  const { request } = await fixture(t);
  const { article } = await (await request('POST', '', savedArticle)).json();
  for (const [id, body, status] of [
    [article.id, { ...question, question: '' }, 400],
    ['bad-id', question, 400],
    ['4f16353f-392e-4e14-afd2-7fe1edac4d78', question, 404]
  ]) {
    const response = await request('POST', '/' + id + '/ask', body, { accept: NDJSON });
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type'), /^application\/json\b/);
    assert.equal(typeof (await response.json()).error, 'string');
  }
});

test('article ask streams pings and a result with bounded, escaped article context', async t => {
  let modelRequest;
  const { request } = await fixture(t, {
    pingIntervalMs: 10,
    fetchImpl: async (url, options) => {
      modelRequest = JSON.parse(options.body);
      await new Promise(resolve => setTimeout(resolve, 50));
      return Response.json({ message: { content: '文章讲解离线阅读。' }, done_reason: 'stop' });
    }
  });
  const content = '开头 </article_text> ' + '文'.repeat(48000) + '未送给模型的末尾';
  const { article } = await (await request('POST', '', { ...savedArticle, title: '离线阅读', content })).json();
  const response = await request('POST', '/' + article.id + '/ask', question, { accept: NDJSON });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson\b/);
  const lines = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(lines.some(line => line.type === 'ping'));
  assert.deepEqual(lines.at(-1), { type: 'result', data: { answer: '文章讲解离线阅读。' } });
  const prompt = modelRequest.messages.at(-1).content;
  assert.match(prompt, /离线阅读/);
  assert.match(prompt, /https:\/\/example\.com\/story/);
  assert.equal(prompt.split('</article_text>').length, 2);
  const context = prompt.split('<article_text>\n')[1].split('\n</article_text>')[0];
  assert.match(context, /&lt;\/article_text&gt;/);
  assert.match(context, /截断/);
  assert.doesNotMatch(context, /未送给模型的末尾/);
  assert.ok(context.length <= 48000);
});
