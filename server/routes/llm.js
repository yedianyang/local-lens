import express from 'express';
import { keys } from '../http/respond.js';

export function createLlmRouter({ gateway, translateService, askService, respond }) {
  const router = express.Router();
  const json = express.json({ limit: '256kb', strict: true });

  router.get('/models', json, async (req, res) => {
    keys(req.query, ['provider']);
    res.json({ models: await gateway.listModels(req.query.provider) });
  });
  router.post('/translate', json, async (req, res) => {
    const prepared = translateService.prepare(req.body);
    await respond(req, res, signal => translateService.execute(prepared, signal));
  });
  router.post('/ask', json, async (req, res) => {
    const prepared = askService.prepareSelection(req.body);
    await respond(req, res, signal => askService.askWithContext({ ...prepared, signal }));
  });

  return router;
}
