import express from 'express';
import { bearerAuth, exportOpenGuard, extensionOriginGuard } from '../http/security.js';

// Migration export routes, all POST. This router is mounted before the app-wide pairing check.
// Only the local admin page may open the window, with the pairing token. The other six answer
// extension origins only, with the migrate code of the current opening and never the pairing token.
export function createExportRouter({ exportService, pairingAuth }) {
  const router = express.Router();
  const json = express.json({ limit: '256kb', strict: true });
  // Window and bound origin come before JSON parsing: a closed window answers 409 and another
  // extension answers 403 whatever body they send. The ticket ties the request to this opening.
  const admit = (req, res, next) => { res.locals.exportTicket = exportService.admit(req.headers.origin); next(); };
  const codeAuth = bearerAuth(() => exportService.currentCode(), '迁移码无效，请在管理页重新点「迁移到新扩展」，再复制新的迁移码。');

  router.post('/export/open', pairingAuth, exportOpenGuard, json, (req, res) => res.json(exportService.open(req.body ?? {})));
  router.post('/export/manifest', extensionOriginGuard, admit, codeAuth, json, (req, res) => res.json(exportService.manifest(req.headers.origin, res.locals.exportTicket, req.body ?? {})));
  for (const name of ['settings', 'notes', 'articles', 'translations', 'complete']) {
    router.post(`/export/${name}`, extensionOriginGuard, admit, codeAuth, json, (req, res) => res.json(exportService[name](req.headers.origin, res.locals.exportTicket, req.body)));
  }
  // Data changed after manifest: 409 with { changed: true }. Every other error goes to the app handler.
  router.use('/export', (error, req, res, next) => {
    if (error?.changed !== true) return next(error);
    res.status(409).json({ changed: true, error: error.message });
  });

  return router;
}
