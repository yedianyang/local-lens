import { closeSync, fchmodSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { invalidFile, prepareDirectory } from './fs-atomic.js';

const SUMMARY_COLUMNS = 'a.id, a.url, a.title, a.site, a.excerpt, a.created_at AS createdAt, a.updated_at AS updatedAt';
const ARTICLE_COLUMNS = SUMMARY_COLUMNS + ', a.content';
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS articles (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    site TEXT NOT NULL,
    content TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
    title, content, content='articles', content_rowid='rowid', tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS articles_ai AFTER INSERT ON articles BEGIN
    INSERT INTO articles_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
  END;
  CREATE TRIGGER IF NOT EXISTS articles_ad AFTER DELETE ON articles BEGIN
    INSERT INTO articles_fts(articles_fts, rowid, title, content)
      VALUES ('delete', old.rowid, old.title, old.content);
  END;
  CREATE TRIGGER IF NOT EXISTS articles_au AFTER UPDATE ON articles BEGIN
    INSERT INTO articles_fts(articles_fts, rowid, title, content)
      VALUES ('delete', old.rowid, old.title, old.content);
    INSERT INTO articles_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content);
  END;
`;

function likePattern(term) {
  return '%' + term.replace(/[\\%_]/g, '\\$&') + '%';
}

function shortSnippet(content, terms, excerpt) {
  // SQLite LIKE folds ASCII case only. Match the same text without shifting its offsets.
  const fold = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const searchable = fold(content);
  const matches = terms.map(term => searchable.indexOf(fold(term))).filter(index => index >= 0);
  if (!matches.length) return excerpt;
  const start = Math.max(0, Math.min(...matches) - 40);
  const end = start + 160;
  return (start ? '…' : '') + content.slice(start, end) + (end < content.length ? '…' : '');
}

export function createArticlesStore(dataDir, { onChange } = {}) {
  prepareDirectory(dataDir);
  const path = join(dataDir, 'articles.db');
  const file = openSync(path, 'a', 0o600);
  try {
    fchmodSync(file, 0o600);
  } finally {
    closeSync(file);
  }

  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    db.exec('BEGIN IMMEDIATE; ' + SCHEMA + ' COMMIT;');
  } catch (error) {
    db.close();
    // SQLITE_CORRUPT and SQLITE_NOTADB, including extended result codes.
    if ([11, 26].includes(error.errcode & 0xff)) {
      throw invalidFile(path, '不是有效的 SQLite 数据库');
    }
    throw error;
  }

  const findById = db.prepare('SELECT ' + ARTICLE_COLUMNS + ' FROM articles a WHERE a.id = ?');
  const findByUrl = db.prepare('SELECT 1 FROM articles WHERE url = ?');
  const write = db.prepare(
    'INSERT INTO articles (id, url, title, site, content, excerpt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(url) DO UPDATE SET title = excluded.title, site = excluded.site, content = excluded.content, ' +
    'excerpt = excluded.excerpt, updated_at = excluded.updated_at ' +
    'RETURNING id, url, title, site, content, excerpt, created_at AS createdAt, updated_at AS updatedAt'
  );
  const removeById = db.prepare('DELETE FROM articles WHERE id = ?');
  const exportRows = db.prepare(
    'SELECT a.rowid AS _rowid, ' + ARTICLE_COLUMNS + ' FROM articles a WHERE a.rowid > ? ORDER BY a.rowid ASC'
  );
  const countAll = db.prepare('SELECT count(*) AS count FROM articles');
  const count = () => countAll.get().count;
  let closed = false;

  function upsert({ id, url, title, site, content, excerpt, now }) {
    const normalized = new URL(url);
    normalized.hash = '';
    url = normalized.href;
    let created;
    let article;
    db.exec('BEGIN IMMEDIATE');
    try {
      created = !findByUrl.get(url);
      article = write.get(id, url, title, site, content, excerpt, now, now);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    onChange?.();
    return { article: { ...article }, created };
  }

  function search({ q, limit, offset }) {
    const terms = q.trim().split(/\s+/u).filter(Boolean);
    const long = terms.filter(term => [...term].length >= 3);
    const short = terms.filter(term => [...term].length < 3);
    const from = long.length ? ' FROM articles_fts JOIN articles a ON a.rowid = articles_fts.rowid' : ' FROM articles a';
    const filters = [];
    const params = [];
    let select = SUMMARY_COLUMNS + ', a.excerpt AS snippet';
    let order = 'a.updated_at DESC, a.rowid DESC';
    if (long.length) {
      filters.push('articles_fts MATCH ?');
      params.push(long.map(term => '"' + term.replaceAll('"', '""') + '"').join(' AND '));
      select = SUMMARY_COLUMNS + ", snippet(articles_fts, 1, '', '', '…', 32) AS snippet";
      order = 'bm25(articles_fts, 5.0, 1.0), ' + order;
    }
    for (const term of short) {
      filters.push("(a.title LIKE ? ESCAPE '\\' OR a.content LIKE ? ESCAPE '\\')");
      const pattern = likePattern(term);
      params.push(pattern, pattern);
    }
    let orderParams = [];
    if (short.length && !long.length) {
      select = SUMMARY_COLUMNS + ', a.content';
      const titleMatches = short.map(() => "(a.title LIKE ? ESCAPE '\\')").join(' + ');
      order = titleMatches + ' DESC, ' + order;
      orderParams = short.map(likePattern);
    }

    const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
    const allCount = count();
    const total = filters.length ? db.prepare('SELECT count(*) AS count' + from + where).get(...params).count : allCount;
    const rows = db.prepare('SELECT ' + select + from + where + ' ORDER BY ' + order + ' LIMIT ? OFFSET ?')
      .all(...params, ...orderParams, limit, offset);
    const articles = rows.map(({ content, ...summary }) =>
      content === undefined ? summary : { ...summary, snippet: shortSnippet(content, short, summary.excerpt) });
    return { articles, total, allCount };
  }

  function remove(id) {
    const removed = removeById.run(id).changes > 0;
    if (removed) onChange?.();
    return removed;
  }

  // Pages in rowid order. A page stops before the article that would pass maxBytes, but always
  // holds at least one article, so an oversized article is returned alone instead of blocking the export.
  function exportPage({ after = 0, maxBytes }) {
    const items = [];
    let bytes = 0;
    let lastRowid = null;
    let hasMore = false;
    for (const { _rowid, ...article } of exportRows.iterate(after)) {
      const itemBytes = Buffer.byteLength(JSON.stringify(article), 'utf8');
      if (items.length > 0 && bytes + itemBytes > maxBytes) {
        hasMore = true;
        break;
      }
      items.push(article);
      bytes += itemBytes;
      lastRowid = _rowid;
    }
    return { items, next: hasMore ? lastRowid : null };
  }

  function getById(id) {
    const article = findById.get(id);
    return article && { ...article };
  }

  function close() {
    if (closed) return;
    db.close();
    closed = true;
  }

  return { upsert, search, getById, remove, exportPage, count, close };
}
