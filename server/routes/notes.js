import express from 'express';

export function createNotesRouter({ notesService }) {
  const router = express.Router();
  const json = express.json({ limit: '256kb', strict: true });
  const noteJson = express.json({ limit: '512kb', strict: true });

  const createNote = (req, res) => res.status(201).json({ note: notesService.create(req.body) });
  // Only the existing POST /notes path gets the higher limit, including its optional trailing slash.
  router.post(/^\/notes\/?$/, noteJson, createNote);
  router.use('/notes', json);
  router.post('/notes', createNote);
  router.get('/notes', (req, res) => res.json({ notes: notesService.list() }));
  router.delete('/notes/:id', (req, res) => {
    notesService.remove(req.params.id);
    res.json({ ok: true });
  });

  return router;
}
