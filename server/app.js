import express from 'express';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.js';
import { createArticlesStore } from './storage/articles-store.js';
import { createTranslationCache } from './translation-cache.js';
import { ServiceError } from './errors.js';
import { securityMiddleware, bootstrapGuard, bearerAuth } from './http/security.js';
import { createResponder, errorBody } from './http/respond.js';
import { createLlmGateway } from './services/llm-gateway.js';
import { createConfigService } from './services/config.js';
import { createTranslateService } from './services/translate.js';
import { createAskService } from './services/ask.js';
import { createArticlesService } from './services/articles.js';
import { createNotesService } from './services/notes.js';
import { createExportService } from './services/export.js';
import { createConfigRouter } from './routes/config.js';
import { createLlmRouter } from './routes/llm.js';
import { createArticlesRouter } from './routes/articles.js';
import { createNotesRouter } from './routes/notes.js';
import { createOAuthRouter, createOAuthCallbackHandler } from './routes/oauth.js';
import { createExportRouter } from './routes/export.js';

const SERVER_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const unavailableOAuth = {
  status: () => ({ connected: false }),
  start: () => { throw new ServiceError(409, 'ChatGPT 登录尚不可用。'); },
  logout: () => {},
  unbind: () => ({ connected: false, revoked: true }),
  models: () => { throw new ServiceError(409, '请在管理界面登录 ChatGPT。'); },
  complete: () => { throw new ServiceError(409, '请在管理界面登录 ChatGPT。'); }
};

export function createApp({ dataDir = process.env.LOCAL_LENS_DATA_DIR || join(homedir(), 'Library/Application Support/Local Lens'), fetchImpl = fetch, timeoutMs = 180000, pingIntervalMs = 10000, oauth, oauthFactory, oauthRedirectUri = 'http://127.0.0.1:47821/api/oauth/callback', translationCacheOptions, exportOptions } = {}) {
  // In memory only: counts writes of notes, articles, services and sign-in records so an export
  // can tell that the data changed after its manifest. The translation cache does not count.
  let dataRevision = 0;
  const onChange = () => { dataRevision++; };
  const store = createStore(dataDir, { onChange });
  const translations = createTranslationCache(dataDir, translationCacheOptions);
  oauth = oauth || (oauthFactory ? oauthFactory({ store, fetchImpl, redirectUri: oauthRedirectUri, timeoutMs }) : unavailableOAuth);

  const gateway = createLlmGateway({ store, oauth, fetchImpl, timeoutMs });
  const configService = createConfigService({ store, oauth, gateway, translations });
  const translateService = createTranslateService({ gateway, translations });
  const askService = createAskService({ gateway });
  const notesService = createNotesService({ store });
  const articlesStore = createArticlesStore(dataDir, { onChange });
  const exportService = createExportService({ store, articlesStore, translations, getDataRevision: () => dataRevision, serverVersion: SERVER_VERSION, ...exportOptions });
  const articlesService = createArticlesService({ articlesStore, askService });
  const respond = createResponder({ timeoutMs, pingIntervalMs });

  const app = express();
  app.locals.flushTranslations = () => translations.flush();
  app.locals.close = () => {
    try {
      translations.flush();
    } finally {
      articlesStore.close();
    }
  };
  app.disable('x-powered-by');
  app.use(securityMiddleware());
  app.get('/api/health', (req, res) => res.json({ ok: true, service: 'local-lens' }));
  app.get('/api/bootstrap', bootstrapGuard, (req, res) => res.json({ token: store.config.token }));
  app.get('/api/oauth/callback', createOAuthCallbackHandler({ oauth }));

  const pairingAuth = bearerAuth(() => store.config.token);
  // Before the pairing check: the export reads take the migrate code instead of the pairing token.
  app.use('/api', createExportRouter({ exportService, pairingAuth }));
  app.use('/api', pairingAuth);
  app.use('/api', createConfigRouter({ configService }));
  app.use('/api', createLlmRouter({ gateway, translateService, askService, respond }));
  app.use('/api', createNotesRouter({ notesService }));
  app.use('/api', createArticlesRouter({ articlesService, respond }));
  app.use('/api', createOAuthRouter({ oauth }));
  app.use('/api', express.json({ limit: '256kb', strict: true }), (req, res) => res.status(404).json({ error: '接口不存在。' }));
  app.use(express.static(resolve(fileURLToPath(new URL('../public', import.meta.url))), { dotfiles: 'deny' }));
  app.use((error, req, res, next) => {
    const { status, error: message } = errorBody(error);
    res.status(status).json({ error: message });
  });
  return app;
}
