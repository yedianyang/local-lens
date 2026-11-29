(() => {
  'use strict';

  const admin = globalThis.LocalLensAdmin;

  function createNotesView({ api, undo, dom }) {
    const { $, node, downloadJson } = dom;
    const { request } = api;
    const { run, scheduleDelete, isHidden, getEpoch } = undo;
    let notes = [];
    const deletedIds = new Set();

    async function refresh() {
      for (let attempt = 0; ; attempt++) {
        const sentAt = getEpoch();
        const result = await request('notes');
        // A response sent before the latest delete may still hold the deleted note: read again.
        if (sentAt !== getEpoch() && attempt < 3) continue;
        notes = result.notes || [];
        render();
        return;
      }
    }
    // Notes waiting for their undo window, being deleted, or already deleted are hidden everywhere, including exports.
    function visibleNotes() {
      return notes.filter(note => !isHidden(`note:${note.id}`) && !deletedIds.has(note.id));
    }
    function render() {
      const shown = visibleNotes();
      $('#note-count').textContent = shown.length;
      const list = $('#notes-list'); list.replaceChildren();
      if (!shown.length) { list.append(node('div', '没有笔记', 'empty')); return; }
      for (const note of shown) {
        const article = node('article', '', 'card note');
        article.append(node('p', note.text));
        if (note.selection) article.append(node('blockquote', note.selection));
        const meta = node('div', '', 'note-meta');
        meta.append(node('span', new Date(note.createdAt).toLocaleString('zh-CN')));
        try { const url = new URL(note.url); if (['https:', 'http:'].includes(url.protocol)) { const link = node('a', note.title || url.hostname); link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer'; meta.append(link); } } catch {}
        const remove = node('button', '删除', 'text-button');
        remove.addEventListener('click', () => scheduleDelete(`note:${note.id}`, () => deleteNote(note.id)));
        meta.append(remove); article.append(meta); list.append(article);
      }
    }
    async function deleteNote(id) {
      await request(`notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      deletedIds.add(id);
      notes = notes.filter(note => note.id !== id);
    }

    function mount() {
      $('#export-notes').addEventListener('click', () => run($('#export-notes'), async () => {
        // Notes may have been added from the extension since this page loaded.
        await refresh();
        const data = { version: 1, exportedAt: new Date().toISOString(), notes: visibleNotes() };
        downloadJson(`local-lens-notes-${new Date().toISOString().slice(0, 10)}.json`, data);
      }));
    }

    return { mount, refresh, syncPending: render };
  }

  admin.createNotesView = createNotesView;
})();
