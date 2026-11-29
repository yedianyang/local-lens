import express from 'express';

export function createArticlesRouter({ articlesService, respond }) {
  const router = express.Router();
  const json = express.json({ limit: '256kb', strict: true });
  const articleJson = express.json({ limit: '2mb', strict: true });

  router.post('/articles', articleJson, (req, res) => {
    const result = articlesService.save(req.body);
    res.status(result.created ? 201 : 200).json(result);
  });
  router.use('/articles', json);
  router.get('/articles', (req, res) => res.json(articlesService.list(req.query)));
  router.get('/articles/:id', (req, res) => res.json({ article: articlesService.get(req.params.id) }));
  router.delete('/articles/:id', (req, res) => {
    articlesService.remove(req.params.id);
    res.json({ ok: true });
  });
  router.post('/articles/:id/ask', async (req, res) => {
    const prepared = articlesService.prepareAsk(req.params.id, req.body);
    await respond(req, res, signal => articlesService.executeAsk(prepared, signal));
  });

  return router;
}
