import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createArticlesStore } from '../server/storage/articles-store.js';

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'local-lens-articles-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const dir = temporaryDirectory(t);
  const store = createArticlesStore(dir);
  t.after(() => store.close());
  return { dir, store };
}

function article(fields = {}) {
  return {
    id: 'a', url: 'https://example.com/a', title: 'Saved article', site: 'example.com',
    content: 'A searchable article about offline reading.', excerpt: 'A searchable article',
    now: '2026-11-29T14:00:00.000Z', ...fields
  };
}

const search = (store, q, limit = 50, offset = 0) => store.search({ q, limit, offset });

test('the database is private, persists articles, and closes idempotently', t => {
  const { dir, store } = fixture(t);
  assert.equal(statSync(join(dir, 'articles.db')).mode & 0o777, 0o600);
  assert.equal(store.upsert(article()).created, true);
  store.close();
  store.close();
  const reopened = createArticlesStore(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.getById('a').content, article().content);
});

test('the database is created only after the data directory passes the safety check', t => {
  const dir = temporaryDirectory(t);
  chmodSync(dir, 0o777);
  assert.throws(() => createArticlesStore(dir), /允许其他用户写入/);
  assert.equal(existsSync(join(dir, 'articles.db')), false);
});

test('a damaged database reports its path and preserves its contents', t => {
  const dir = temporaryDirectory(t);
  const path = join(dir, 'articles.db');
  writeFileSync(path, 'damaged database');
  assert.throws(() => createArticlesStore(dir), error => error.message.includes(path));
  assert.equal(readFileSync(path, 'utf8'), 'damaged database');
});

test('resaving the same URL keeps its identity and replaces its search index', t => {
  const { store } = fixture(t);
  const saved = store.upsert(article({ url: 'https://example.com/a#old', title: 'Old heading' }));
  const updated = store.upsert(article({
    id: 'new-id', url: 'https://example.com/a#new', title: 'New heading',
    content: 'Updated text.', excerpt: 'Updated', now: '2026-11-29T15:00:00.000Z'
  }));
  assert.equal(updated.created, false);
  assert.deepEqual(updated.article, {
    id: 'a', url: 'https://example.com/a', title: 'New heading', site: 'example.com',
    content: 'Updated text.', excerpt: 'Updated',
    createdAt: saved.article.createdAt, updatedAt: '2026-11-29T15:00:00.000Z'
  });
  assert.equal(store.count(), 1);
  assert.equal(search(store, 'offline').total, 0);
  assert.equal(search(store, 'Old heading').total, 0);
  assert.equal(search(store, 'Updated').articles[0].id, 'a');
});

test('trigram searches return matching excerpts and counts separately from pagination', t => {
  const { store } = fixture(t);
  store.upsert(article({ content: '正文开头。这里介绍离线阅读和 offline reading。' }));
  store.upsert(article({ id: 'b', url: 'https://example.com/b', content: 'Other content.', now: '2026-11-29T15:00:00.000Z' }));
  for (const q of ['离线阅读', 'offline']) {
    const { articles, total, allCount } = search(store, q);
    assert.deepEqual([total, allCount], [1, 2]);
    assert.match(articles[0].snippet, new RegExp(q));
    assert.equal(articles[0].excerpt, 'A searchable article');
    assert.equal(Object.hasOwn(articles[0], 'content'), false);
    assert.deepEqual(search(store, q, 1, 1), { articles: [], total: 1, allCount: 2 });
  }
  const recent = search(store, '', 1);
  assert.deepEqual([recent.total, recent.allCount], [2, 2]);
  assert.equal(recent.articles[0].id, 'b');
  assert.equal(recent.articles[0].snippet, recent.articles[0].excerpt);
});

test('short searches prefer titles, include tail matches, and match SQL wildcards literally', t => {
  const { store } = fixture(t);
  store.upsert(article({ content: '正文 '.repeat(100) + '100% test_case 使用 AI 架构' }));
  store.upsert(article({ id: 'b', url: 'https://example.com/b', title: 'AI', content: '1000 testcase' }));
  assert.deepEqual(search(store, 'ai').articles.map(row => row.id), ['b', 'a']);
  for (const q of ['AI', '架构', '构', '%', '_']) {
    const match = search(store, q).articles.find(row => row.id === 'a');
    assert.ok(match?.snippet.includes(q), q);
  }
  assert.equal(search(store, '%').total, 1);
  assert.equal(search(store, '_').total, 1);
});

test('mixed searches require both long and short terms and accept FTS punctuation literally', t => {
  const { store } = fixture(t);
  store.upsert(article({ content: '离线阅读 AI: say "go" and use a*b or x-y.' }));
  store.upsert(article({ id: 'b', url: 'https://example.com/b', content: '离线阅读适用于日常工作。' }));
  for (const q of ['AI 离线阅读', 'AI "go"', 'a*b', 'x-y']) {
    assert.deepEqual(search(store, q).articles.map(row => row.id), ['a']);
  }
});

test('removing an article also removes its search matches', t => {
  const { store } = fixture(t);
  store.upsert(article());
  assert.equal(store.remove('a'), true);
  assert.equal(store.remove('a'), false);
  assert.equal(store.getById('a'), undefined);
  assert.deepEqual(search(store, 'offline'), { articles: [], total: 0, allCount: 0 });
});

test('onChange fires after upsert and existing remove, not after missing remove', t => {
  const dir = temporaryDirectory(t);
  // onChange reads through a second connection, which only sees committed data.
  const seen = [];
  let reader;
  const store = createArticlesStore(dir, {
    onChange: () => { seen.push(reader.prepare('SELECT title FROM articles WHERE id = ?').get('a')?.title ?? null); }
  });
  reader = new DatabaseSync(join(dir, 'articles.db'), { readOnly: true });
  t.after(() => { reader.close(); store.close(); });
  assert.deepEqual(seen, []);
  store.upsert(article());
  assert.deepEqual(seen, ['Saved article']);
  store.upsert(article({ title: 'Updated', now: '2026-11-30T00:00:00.000Z' }));
  assert.deepEqual(seen, ['Saved article', 'Updated']);
  assert.equal(store.remove('missing'), false);
  assert.equal(seen.length, 2);
  assert.equal(store.remove('a'), true);
  assert.deepEqual(seen, ['Saved article', 'Updated', null]);
});

test('exportPage paginates by rowid and byte budget and always returns at least one article', t => {
  const { store } = fixture(t);
  assert.deepEqual(store.exportPage({ maxBytes: 4 * 1024 * 1024 }), { items: [], next: null });

  const maxBytes = 2000;
  const ids = ['a', 'b', 'c', 'd'];
  for (const id of ids) {
    store.upsert(article({
      id, url: `https://example.com/${id}`, title: `Title ${id}`,
      content: id === 'b' ? 'x'.repeat(maxBytes * 2) : `Short ${id}`
    }));
  }

  const pages = [];
  let after = 0;
  for (let guard = 0; guard < 10; guard++) {
    const page = store.exportPage({ after, maxBytes });
    pages.push(page);
    for (const item of page.items) {
      assert.equal(typeof item.content, 'string');
      assert.equal('rowid' in item, false);
      assert.equal('_rowid' in item, false);
      assert.deepEqual(Object.keys(item).sort(),
        ['content', 'createdAt', 'excerpt', 'id', 'site', 'title', 'updatedAt', 'url']);
    }
    if (page.next === null) break;
    assert.ok(Number.isInteger(page.next) && page.next > after);
    after = page.next;
  }
  assert.equal(pages.at(-1).next, null);
  assert.deepEqual(pages.flatMap(page => page.items.map(item => item.id)), ids);
  assert.deepEqual(pages.map(page => page.items.map(item => item.id)), [['a'], ['b'], ['c', 'd']]);

  // An oversized article that is also the last one ends the export.
  const { store: single } = fixture(t);
  single.upsert(article({ content: 'y'.repeat(maxBytes * 2) }));
  const only = single.exportPage({ maxBytes });
  assert.deepEqual(only.items.map(item => item.id), ['a']);
  assert.equal(only.next, null);
});
