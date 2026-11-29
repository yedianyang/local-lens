import express from 'express';
import { keys } from '../http/respond.js';

export function createConfigRouter({ configService, translations }) {
  const router = express.Router();
  const json = express.json({ limit: '256kb', strict: true });

  router.get('/config', json, async (req, res) => res.json(await configService.getView()));
  router.put('/config', json, async (req, res) => {
    keys(req.body, ['providers']);
    res.json(await configService.updateProviders(req.body.providers));
  });
  router.use('/providers', json);
  router.delete('/providers/:id', (req, res) => {
    configService.deleteProvider(req.params.id);
    res.json({ ok: true });
  });
  router.delete('/translations', json, (req, res) => {
    translations.clear();
    res.json({ ok: true });
  });

  return router;
}
