import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { createTranslationCache } from '../server/translation-cache.js';

const NDJSON = 'application/x-ndjson';
const tempDir = () => mkdtempSync(join(tmpdir(), 'local-lens-cache-'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const entry = (provider, model, language, text) => ({ provider, model, language, text });

test('cache returns what was stored and keys differ by service, model, language and text', () => {
  const cache = createTranslationCache(tempDir(), { flushMs: 0 });
  cache.set(entry('ollama', 'm1', 'zh', 'hello'), '你好');
  assert.equal(cache.get(entry('ollama', 'm1', 'zh', 'hello')), '你好');
  assert.equal(cache.get(entry('ollama', 'm2', 'zh', 'hello')), undefined);
  assert.equal(cache.get(entry('openai', 'm1', 'zh', 'hello')), undefined);
  assert.equal(cache.get(entry('ollama', 'm1', 'ja', 'hello')), undefined);
  assert.equal(cache.get(entry('ollama', 'm1', 'zh', 'hello!')), undefined);
  // Fields that would collide if joined naively stay apart.
  cache.set(entry('a', 'b\0c', 'z', 't'), 'one');
  assert.equal(cache.get(entry('a\0b', 'c', 'z', 't')), undefined);
  cache.close();
});

test('cache drops the least recently used entries over the limit', () => {
  const cache = createTranslationCache(tempDir(), { maxEntries: 3, flushMs: 0 });
  for (const text of ['a', 'b', 'c']) cache.set(entry('p', 'm', 'zh', text), text.toUpperCase());
  assert.equal(cache.get(entry('p', 'm', 'zh', 'a')), 'A');
  cache.set(entry('p', 'm', 'zh', 'd'), 'D');
  assert.equal(cache.size, 3);
  assert.equal(cache.get(entry('p', 'm', 'zh', 'b')), undefined);
  assert.equal(cache.get(entry('p', 'm', 'zh', 'a')), 'A');
  assert.equal(cache.get(entry('p', 'm', 'zh', 'd')), 'D');
  cache.close();
});

test('cache merges updates into one write and saves a private file', async () => {
  const dir = tempDir();
  const cache = createTranslationCache(dir, { flushMs: 40 });
  const path = join(dir, 'translations.json');
  for (const text of ['a', 'b', 'c']) cache.set(entry('p', 'm', 'zh', text), text);
  assert.equal(cache.writes, 0);
  assert.equal(existsSync(path), false);
  await pause(150);
  assert.equal(cache.writes, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readdirSync(dir).filter(name => name.endsWith('.tmp')).length, 0);
  const reloaded = createTranslationCache(dir, { flushMs: 0 });
  assert.equal(reloaded.get(entry('p', 'm', 'zh', 'b')), 'b');
  assert.equal(reloaded.size, 3);
  cache.close(); reloaded.close();
});

test('a damaged file becomes an empty cache and is renamed aside', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'translations.json'), '{not json');
  const cache = createTranslationCache(dir, { flushMs: 0 });
  assert.equal(cache.size, 0);
  const names = readdirSync(dir);
  assert.equal(names.some(name => name.startsWith('translations.json.corrupt-')), true);
  assert.equal(names.includes('translations.json'), false);
  cache.set(entry('p', 'm', 'zh', 'a'), 'A');
  cache.flush();
  assert.equal(JSON.parse(readFileSync(join(dir, 'translations.json'), 'utf8')) !== null, true);
  cache.close();
});

async function fixture(t, { stream = false, flushMs = 20 } = {}) {
  const dataDir = tempDir();
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    const { texts } = JSON.parse(body.messages.at(-1).content);
    calls.push({ model: body.model, texts });
    return Response.json({ message: { content: JSON.stringify({ translations: texts.map(text => `${body.model}:${text}`) }) }, done_reason: 'stop' });
  };
  const app = createApp({ dataDir, fetchImpl, translationCacheOptions: { flushMs } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + '/api/bootstrap')).json()).token;
  const auth = { authorization: `Bearer ${token}` };
  const translate = async (body, { ndjson = stream } = {}) => {
    const response = await fetch(base + '/api/translate', {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', ...(ndjson ? { accept: NDJSON } : {}) },
      body: JSON.stringify({ provider: 'ollama', model: 'm1', targetLanguage: '简体中文', ...body })
    });
    if (!ndjson) return { status: response.status, ...(await response.json()) };
    const lines = (await response.text()).split('\n').filter(Boolean).map(line => JSON.parse(line));
    return lines.find(line => line.type === 'result').data;
  };
  return { app, base, auth, calls, translate, dataDir };
}

test('flushing translations leaves articles available, and app close flushes again and closes articles', async t => {
  const { app, base, auth, translate, dataDir } = await fixture(t, { flushMs: 0 });
  const file = join(dataDir, 'translations.json');
  const saved = await fetch(base + '/api/articles', {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/news', content: 'Article text.' })
  });
  assert.equal(saved.status, 201);
  const { article } = await saved.json();
  const articleUrl = base + '/api/articles/' + article.id;
  assert.deepEqual((await translate({ texts: ['a'] })).translations, ['m1:a']);
  assert.equal(existsSync(file), false);
  app.locals.flushTranslations();
  assert.equal(existsSync(file), true);
  assert.deepEqual(await (await fetch(articleUrl, { headers: auth })).json(), { article });

  assert.deepEqual((await translate({ texts: ['b'] })).translations, ['m1:b']);
  app.locals.close();
  app.locals.close();
  assert.equal((await fetch(articleUrl, { headers: auth })).status, 500);
  const cache = createTranslationCache(dataDir, { flushMs: 0 });
  assert.equal(cache.get(entry('ollama@http://127.0.0.1:11434', 'm1', '简体中文', 'b')), 'm1:b');
  cache.close();
});

test('a repeated request is answered without calling the model', async t => {
  const { translate, calls } = await fixture(t);
  const first = await translate({ texts: ['a', 'b'] });
  assert.deepEqual(first.translations, ['m1:a', 'm1:b']);
  const second = await translate({ texts: ['a', 'b'] });
  assert.deepEqual(second.translations, ['m1:a', 'm1:b']);
  assert.equal(calls.length, 1);
});

test('only texts that are not cached go to the model, in the original order', async t => {
  const { translate, calls } = await fixture(t);
  await translate({ texts: ['b'] });
  const result = await translate({ texts: ['a', 'b', 'c'] });
  assert.deepEqual(result.translations, ['m1:a', 'm1:b', 'm1:c']);
  assert.deepEqual(calls[1].texts, ['a', 'c']);
});

test('another model or language does not reuse a stored translation', async t => {
  const { translate, calls } = await fixture(t);
  await translate({ texts: ['a'] });
  assert.deepEqual((await translate({ texts: ['a'], model: 'm2' })).translations, ['m2:a']);
  await translate({ texts: ['a'], targetLanguage: 'English' });
  assert.equal(calls.length, 3);
});

test('the streaming response also uses the cache', async t => {
  const { translate, calls } = await fixture(t, { stream: true });
  await translate({ texts: ['a'] });
  const again = await translate({ texts: ['a', 'b'] });
  assert.deepEqual(again.translations, ['m1:a', 'm1:b']);
  assert.deepEqual(calls[1].texts, ['b']);
  const all = await translate({ texts: ['a', 'b'] });
  assert.deepEqual(all.translations, ['m1:a', 'm1:b']);
  assert.equal(calls.length, 2);
});

test('config reports the entry count and clearing needs the pairing token', async t => {
  const { base, auth, translate } = await fixture(t);
  await translate({ texts: ['a', 'b'] });
  assert.deepEqual((await (await fetch(base + '/api/config', { headers: auth })).json()).translationCache, { entries: 2 });
  assert.equal((await fetch(base + '/api/translations', { method: 'DELETE' })).status, 401);
  assert.deepEqual((await (await fetch(base + '/api/config', { headers: auth })).json()).translationCache, { entries: 2 });
  const cleared = await fetch(base + '/api/translations', { method: 'DELETE', headers: auth });
  assert.equal(cleared.status, 200);
  assert.deepEqual((await (await fetch(base + '/api/config', { headers: auth })).json()).translationCache, { entries: 0 });
});

test('a reply equal to the source is shown but not cached, so the next request asks the model again', async t => {
  const dataDir = tempDir();
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    const { texts } = JSON.parse(JSON.parse(options.body).messages.at(-1).content);
    return Response.json({ message: { content: JSON.stringify({ translations: texts }) }, done_reason: 'stop' });
  };
  const app = createApp({ dataDir, fetchImpl, translationCacheOptions: { flushMs: 20 } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = (await (await fetch(base + '/api/bootstrap')).json()).token;
  const send = () => fetch(base + '/api/translate', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'ollama', model: 'm1', targetLanguage: '简体中文', texts: ['Hello world.'] }) }).then(r => r.json());
  assert.deepEqual((await send()).translations, ['Hello world.']);
  await send();
  assert.equal(calls, 2);
});

test('exportPage returns entries in key order without mutating lastUsed or LRU order', () => {
  let clock = 1000;
  const dir = tempDir();
  const cache = createTranslationCache(dir, { maxEntries: 6, flushMs: 0, now: () => clock++ });
  const texts = ['a', 'b', 'c', 'd', 'e', 'f'];
  for (const text of texts) cache.set(entry('p', 'm', 'zh', text), text.toUpperCase());
  // A hit moves "a" to the newest end, so "b" is now the least recently used entry.
  assert.equal(cache.get(entry('p', 'm', 'zh', 'a')), 'A');
  cache.flush();
  const writesBefore = cache.writes;
  // Baseline taken from the file, independent of exportPage.
  const readSaved = () => JSON.parse(readFileSync(join(dir, 'translations.json'), 'utf8'));
  const saved = readSaved();
  const baseline = Object.fromEntries(Object.entries(saved).map(([key, value]) => [key, value.lastUsed]));
  assert.equal(Object.keys(baseline).length, 6);

  const collect = () => {
    const items = [];
    let after = null;
    for (let guard = 0; guard < 20; guard++) {
      const page = cache.exportPage({ after, limit: 4 });
      items.push(...page.items);
      if (page.next === null) break;
      assert.equal(page.next, page.items.at(-1).key);
      after = page.next;
    }
    return items;
  };
  const first = collect();
  // Before any other cache call: nothing is waiting to be written and lastUsed matches the file.
  cache.flush();
  assert.equal(cache.writes, writesBefore);
  assert.deepEqual(readSaved(), saved);
  assert.deepEqual(Object.fromEntries(first.map(item => [item.key, item.lastUsed])), baseline);
  assert.equal(first.length, 6);
  for (let i = 1; i < first.length; i++) assert.ok(first[i - 1].key < first[i].key);
  assert.deepEqual(first.map(item => item.text).sort(), ['A', 'B', 'C', 'D', 'E', 'F']);
  const clockAfterFirst = clock;
  assert.deepEqual(collect(), first);
  assert.equal(clock, clockAfterFirst);
  assert.equal(cache.writes, writesBefore);
  assert.deepEqual(cache.exportPage({ limit: 2000 }), { items: first, next: null });

  // Eviction order is unchanged: the next insert drops "b", not "a".
  cache.set(entry('p', 'm', 'zh', 'g'), 'G');
  assert.equal(cache.get(entry('p', 'm', 'zh', 'b')), undefined);
  assert.equal(cache.get(entry('p', 'm', 'zh', 'a')), 'A');

  // Hits and inserts during paging never bring back a key at or before the cursor.
  const seen = [];
  let after = null;
  for (let guard = 0; guard < 20; guard++) {
    const page = cache.exportPage({ after, limit: 2 });
    for (const item of page.items) {
      if (after !== null) assert.ok(item.key > after);
      assert.equal(seen.includes(item.key), false);
      seen.push(item.key);
    }
    cache.get(entry('p', 'm', 'zh', 'c'));
    cache.set(entry('p', 'm', 'zh', `new-${guard}`), 'N');
    if (page.next === null) break;
    after = page.next;
  }
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i - 1] < seen[i]);
  cache.close();
});
