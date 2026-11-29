import { randomUUID } from 'node:crypto';
import { ServiceError } from '../errors.js';
import { keys, string, validate } from '../validation.js';

const ARTICLE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function parsePageNumber(value) {
  validate(typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

function articleNotFound() {
  return new ServiceError(404, '文章不存在。');
}

export function createArticlesService({ articlesStore, askService }) {
  function save(body) {
    keys(body, ['url', 'title', 'site', 'content']);
    validate(string(body.url, 4000) && string(body.content, 500000) &&
      string(body.title ?? '', 1000, true) && string(body.site ?? '', 1000, true));
    let url;
    try { url = new URL(body.url); } catch { validate(false); }
    validate(['http:', 'https:'].includes(url.protocol));
    url.hash = '';
    return articlesStore.upsert({
      id: randomUUID(),
      url: url.href,
      title: body.title?.trim() || url.hostname,
      site: body.site?.trim() || url.hostname,
      content: body.content,
      excerpt: body.content.trim().replace(/\s+/gu, ' ').slice(0, 240),
      now: new Date().toISOString()
    });
  }

  function list(query) {
    keys(query, ['q', 'limit', 'offset']);
    const { q = '', limit = '50', offset = '0' } = query;
    validate(string(q, 1000, true));
    const pageSize = parsePageNumber(limit);
    validate(pageSize > 0);
    return articlesStore.search({ q, limit: Math.min(pageSize, 100), offset: parsePageNumber(offset) });
  }

  function get(id) {
    validate(ARTICLE_ID.test(id));
    const article = articlesStore.getById(id);
    if (!article) throw articleNotFound();
    return article;
  }

  function remove(id) {
    validate(ARTICLE_ID.test(id));
    if (!articlesStore.remove(id)) throw articleNotFound();
  }

  function prepareAsk(id, body) {
    const prepared = askService.prepareArticle(body);
    const { content, title, url } = get(id);
    return { ...prepared, context: content, kind: 'article', meta: { title, url } };
  }

  function executeAsk(prepared, signal) {
    return askService.askWithContext({ ...prepared, signal });
  }

  return { save, list, get, remove, prepareAsk, executeAsk };
}
