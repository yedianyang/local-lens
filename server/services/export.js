// Migration export for the new extension. The window, the bound extension origin and the
// active exportId live only in memory, so a restart closes the window. Nothing here writes
// to the data directory or logs: the responses carry API keys and sign-in tokens.
import { randomBytes, randomUUID } from 'node:crypto';
import { ServiceError } from '../errors.js';
import { isObject, keys, validate } from '../validation.js';
import { customIds, DEFAULT_OLLAMA_BASE_URL, isLocalUrl } from '../llm/index.js';
import { PRESETS } from '../llm/openai-compatible.js';
import { ollamaOrigin } from './config.js';

const NOTES_LIMIT = 500;
const TRANSLATIONS_LIMIT = 2000;

const closedError = () => new ServiceError(409, '请先在旧管理页点「迁移到新扩展」。');
const changedError = () => Object.assign(new ServiceError(409, '旧服务的数据在检查之后有变化，请重新点「检查旧数据」。'), { changed: true });

const hasKey = settings => typeof settings.apiKey === 'string' && settings.apiKey.length > 0;

// A missing limit gives the default; larger values are cut to the maximum. validLimit has already
// let only undefined or a positive integer through.
const pageLimit = (value, max) => Math.min(value ?? max, max);
const validLimit = value => value === undefined || (Number.isSafeInteger(value) && value > 0);
const stringCursor = value => value === undefined || value === null || typeof value === 'string';
const rowidCursor = value => value === undefined || value === null || (Number.isSafeInteger(value) && value > 0);

// Every saved secret, so a service name that quotes one is not echoed in the manifest.
function savedSecrets(config) {
  const secrets = Object.values(config.providers).map(settings => settings?.apiKey);
  for (const field of ['access_token', 'refresh_token', 'id_token']) secrets.push(config.oauth?.[field]);
  secrets.push(config.token);
  return secrets.filter(secret => typeof secret === 'string' && secret.length > 0);
}

// The host a stored custom address needs: the origin of an https address, or null for an
// address on this machine or one that cannot be used. The save limits (length, path form) belong
// to the save path; a stored value is only parsed here.
function customHost(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password) return null;
  if (isLocalUrl(url) || url.protocol !== 'https:') return null;
  return url.origin;
}

// The manifest only lists services and the hosts they need. Custom addresses are left out because
// a path may carry a key; settings returns them in full. A name or host that contains a saved
// secret is replaced (host compared without case, as URL parsing lowercases it).
function providerList(config) {
  const stored = id => (isObject(config.providers[id]) ? config.providers[id] : {});
  const list = [{ id: 'ollama', name: 'Ollama', baseUrl: ollamaOrigin(stored('ollama').baseUrl) || DEFAULT_OLLAMA_BASE_URL, hasKey: false, host: null }];
  for (const [id, preset] of Object.entries(PRESETS)) {
    const keyed = hasKey(stored(id));
    list.push({ id, name: preset.name, hasKey: keyed, host: keyed ? new URL(preset.baseUrl).origin : null });
  }
  const secrets = savedSecrets(config);
  const quotesSecret = text => secrets.some(secret => text.includes(secret));
  const quotesSecretAnyCase = text => secrets.some(secret => text.toLowerCase().includes(secret.toLowerCase()));
  for (const id of customIds(config)) {
    const settings = stored(id);
    const named = typeof settings.name === 'string' && settings.name.trim() && !quotesSecret(settings.name);
    const host = customHost(settings.baseUrl);
    list.push({ id, name: named ? settings.name : id, hasKey: hasKey(settings), host: host && !quotesSecretAnyCase(host) ? host : null });
  }
  return list;
}

export function createExportService({
  store,
  articlesStore,
  translations: translationCache,
  getDataRevision,
  serverVersion,
  now = Date.now,
  windowMs = 10 * 60 * 1000,
  articlePageBytes = 4 * 1024 * 1024
}) {
  let expiresAt = null;
  // Changes on every open. A request records it before its body is parsed; if the window was
  // reopened meanwhile, the request is answered as closed and cannot bind or read the new window.
  let openId = 0;
  let boundOrigin = null;
  let activeExport = null;
  // The migrate code of this opening. It is not the pairing token: an extension that only holds
  // the pairing token cannot read the export.
  let code = null;

  function close() {
    expiresAt = null;
    boundOrigin = null;
    activeExport = null;
    code = null;
  }

  // The window, the opening the request was admitted in, and the bound origin. A ticket from an
  // earlier opening is answered as a closed window.
  function gate(origin, ticket) {
    if (expiresAt === null || now() >= expiresAt) {
      close();
      throw closedError();
    }
    if (ticket !== openId) throw closedError();
    if (boundOrigin !== null && origin !== boundOrigin) throw new ServiceError(403, '迁移已由另一个扩展开始。');
  }

  // The router runs this before parsing JSON, so a closed window or another extension never gets
  // a 400 or 413 from the parser. The returned ticket goes back to the handler after parsing.
  function admit(origin) {
    gate(origin, openId);
    return openId;
  }

  // Order: window, opening, bound origin, body fields and types, exportId, data revision. A rejected request
  // changes no state, so another extension cannot rebind, replace the exportId or close the window.
  function check(origin, ticket, body, allowed, types = true) {
    gate(origin, ticket);
    keys(body, allowed);
    validate(types);
    if (!allowed.includes('exportId')) return;
    validate(typeof body.exportId === 'string' && body.exportId.length > 0);
    if (!activeExport || body.exportId !== activeExport.id) throw new ServiceError(409, '导出编号已失效，请重新点「检查旧数据」。');
    if (getDataRevision() !== activeExport.revision) throw changedError();
  }

  function open(body) {
    keys(body, []);
    close();
    openId++;
    expiresAt = now() + windowMs;
    code = randomBytes(32).toString('hex');
    return { ok: true, code, expiresAt: new Date(expiresAt).toISOString() };
  }

  function manifest(origin, ticket, body) {
    check(origin, ticket, body, []);
    const config = store.config;
    const oauth = config.oauth;
    const result = {
      version: 1,
      serverVersion,
      exportId: randomUUID(),
      exportedAt: new Date(now()).toISOString(),
      counts: { notes: store.getNotes().length, articles: articlesStore.count(), translations: translationCache.size },
      providers: providerList(config),
      hasOAuth: Boolean(oauth && typeof oauth.refresh_token === 'string' && oauth.refresh_token.length > 0)
    };
    boundOrigin = origin;
    activeExport = { id: result.exportId, revision: getDataRevision() };
    return result;
  }

  function settings(origin, ticket, body) {
    check(origin, ticket, body, ['exportId']);
    const config = store.config;
    return { version: 1, providers: structuredClone(config.providers), order: customIds(config), oauth: store.getOAuth() ?? null };
  }

  function notes(origin, ticket, body) {
    check(origin, ticket, body, ['exportId', 'after', 'limit'], body && validLimit(body.limit) && stringCursor(body.after));
    const limit = pageLimit(body.limit, NOTES_LIMIT);
    const all = store.getNotes();
    let start = 0;
    if (body.after !== undefined && body.after !== null) {
      const index = all.findIndex(note => note.id === body.after);
      validate(index >= 0);
      start = index + 1;
    }
    const items = all.slice(start, start + limit);
    const more = start + limit < all.length;
    return { version: 1, items, next: more ? items.at(-1).id : null };
  }

  function articles(origin, ticket, body) {
    check(origin, ticket, body, ['exportId', 'after'], body && rowidCursor(body.after));
    return { version: 1, ...articlesStore.exportPage({ after: body.after ?? 0, maxBytes: articlePageBytes }) };
  }

  function translations(origin, ticket, body) {
    check(origin, ticket, body, ['exportId', 'after', 'limit'], body && validLimit(body.limit) && stringCursor(body.after));
    return { version: 1, ...translationCache.exportPage({ after: body.after ?? null, limit: pageLimit(body.limit, TRANSLATIONS_LIMIT) }) };
  }

  function complete(origin, ticket, body) {
    check(origin, ticket, body, ['exportId']);
    close();
    return { ok: true };
  }

  return { open, admit, currentCode: () => code, manifest, settings, notes, articles, translations, complete };
}
