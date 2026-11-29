/* Notes in the floating reader panel. */
(() => {
  function create({elements, rpc, say, report, safe, isNotesTabOpen, undoMs, text: TEXT}) {
    const {noteList, noteCount, noteEmpty, undoBar, undoButton, exportButton} = elements;

    // Notes. A deleted note leaves the list at once and is sent to the service after undoMs.
    // Leaving the page drops the deletes that have not been sent, so the notes stay.
    let notes = [];
    const pendingDeletes = new Map();
    // Notes whose delete request was sent. A list that was fetched before it finished still has them.
    const sentDeletes = new Set();
    function render() {
      noteList.replaceChildren();
      noteCount.textContent = String(notes.length);
      noteEmpty.hidden = notes.length > 0;
      exportButton.hidden = notes.length === 0;
      for (const note of notes) {
        const article = document.createElement('article');
        const text = document.createElement('p');
        const link = document.createElement('a');
        text.textContent = note.text;
        article.append(text);
        link.textContent = note.title || TEXT.noteSource;
        try {
          const url = new URL(note.url);
          if (/^https?:$/.test(url.protocol)) {
            link.href = url.href;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
          }
        } catch {
          // Notes without a valid address show the title only.
        }
        article.append(link);
        if (note.id) {
          const remove = document.createElement('button');
          remove.className = 'delete';
          remove.dataset.delete = '';
          remove.textContent = TEXT.deleteNote;
          remove.onclick = () => deleteNote(note);
          article.append(remove);
        }
        noteList.append(article);
      }
    }
    async function load() {
      const data = await rpc({action: 'notes'});
      notes = data.notes.filter(note => !pendingDeletes.has(note.id) && !sentDeletes.has(note.id));
      render();
    }
    function deleteNote(note) {
      const index = notes.indexOf(note);
      if (index < 0) return;
      notes.splice(index, 1);
      const entry = {note, index};
      entry.timer = setTimeout(async () => {
        pendingDeletes.delete(note.id);
        undoBar.hidden = pendingDeletes.size === 0;
        sentDeletes.add(note.id);
        try {
          await rpc({action: 'deleteNote', id: note.id});
        } catch (error) {
          sentDeletes.delete(note.id);
          report(error);
          await load().catch(() => {});
        }
      }, undoMs);
      pendingDeletes.set(note.id, entry);
      undoBar.hidden = false;
      render();
    }
    // One undo brings back every delete that has not been sent. The last deleted goes back first,
    // because each index was taken from the list as it was at that moment.
    function undo() {
      const entries = [...pendingDeletes.values()].reverse();
      if (!entries.length) return;
      for (const entry of entries) {
        clearTimeout(entry.timer);
        notes.splice(Math.min(entry.index, notes.length), 0, entry.note);
      }
      pendingDeletes.clear();
      undoBar.hidden = true;
      render();
    }
    function clearPending() {
      for (const entry of pendingDeletes.values()) clearTimeout(entry.timer);
      pendingDeletes.clear();
    }
    async function exportJson() {
      await load();
      const blob = new Blob([JSON.stringify({exportedAt: new Date().toISOString(), notes}, null, 2)], {type: 'application/json'});
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'local-lens-notes.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      say('exported');
    }
    async function save(text, source) {
      if (!text?.trim()) throw Error(TEXT.noteEmpty);
      await rpc({action: 'saveNote', note: {text, ...source}});
      say('noteSaved');
      // An open notes tab shows the new note. A failed refresh does not undo the save.
      if (isNotesTabOpen()) {
        await load().catch(() => {});
      }
    }

    undoButton.onclick = undo;
    exportButton.onclick = safe(exportJson);
    addEventListener('pagehide', clearPending);

    return {load, render, save, undo, exportJson, clearPending};
  }

  globalThis.LocalLensPanelNotes = {create};
})();
