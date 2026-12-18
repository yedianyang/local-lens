import express from 'express';
import { exportOpenGuard, extensionOriginGuard } from '../http/security.js';

// Migration export routes. All are POST behind the bearer token. Only the local admin page may
// open the window; the other six answer extension origins only.
export function createExportRouter({ exportService }) {
  const router = express.Router();
  const json = express.json({ limit: '256kb', strict: true });
  // Window and bound origin come before JSON parsing: a closed window answers 409 and another
  // extension answers 403 whatever body they send. The ticket ties the request to this opening.
  const admit = (req, res, next) => { res.locals.exportTicket = exportService.admit(req.headers.origin); next(); };

  router.post('/export/open', exportOpenGuard, json, (req, res) => res.json(exportService.open(req.body ?? {})));
  router.post('/export/manifest', extensionOriginGuard, admit, json, (req, res) => res.json(exportService.manifest(req.headers.origin, res.locals.exportTicket, req.body ?? {})));
  for (const name of ['settings', 'notes', 'articles', 'translations', 'complete']) {
    router.post(`/export/${name}`, extensionOriginGuard, admit, json, (req, res) => res.json(exportService[name](req.headers.origin, res.locals.exportTicket, req.body)));
  }
  // Data changed after manifest: 409 with { changed: true }. Every other error goes to the app handler.
  router.use('/export', (error, req, res, next) => {
    if (error?.changed !== true) return next(error);
    res.status(409).json({ changed: true, error: error.message });
  });

  return router;
}
