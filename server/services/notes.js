import { randomUUID } from 'node:crypto';
import { ServiceError } from '../errors.js';
import { keys, string, validate } from '../http/respond.js';

export function createNotesService({ store }) {
  function create(body) {
    keys(body, ['text', 'url', 'title', 'selection']);
    validate(string(body.text, 48000) && string(body.url ?? '', 4000, true) && string(body.title ?? '', 1000, true) && string(body.selection ?? '', 24000, true));
    if (body.url) { let url; try { url = new URL(body.url); } catch { validate(false); } validate(['https:', 'http:'].includes(url.protocol)); }
    const note = { id: randomUUID(), createdAt: new Date().toISOString(), text: body.text, url: body.url || '', title: body.title || '', selection: body.selection || '' };
    store.setNotes([...store.getNotes(), note]);
    return note;
  }

  function remove(id) {
    const notes = store.getNotes();
    if (!notes.some(note => note.id === id)) throw new ServiceError(404, '笔记不存在。');
    store.setNotes(notes.filter(note => note.id !== id));
  }

  return { list: () => store.getNotes(), create, remove };
}
