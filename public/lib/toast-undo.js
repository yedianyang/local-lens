(() => {
  'use strict';

  const admin = globalThis.LocalLensAdmin;
  const { node } = admin.dom;

  function createToastUndo({ toastEl, undoMs, onChange }) {
    // 'note:<id>' or 'provider:<id>' -> timer that sends the DELETE when the undo window ends; null while the DELETE is in flight.
    const pendingDeletes = new Map();
    // Bumped by every delete step, so a list request sent earlier can be recognised as stale.
    let deleteEpoch = 0;
    let toastTimer;
    let toastOwner = null;
    // Message shown next to the undo entry while deletes are still undoable, so it never replaces the entry.
    let undoNotice = '';
    function hideToast() {
      clearTimeout(toastTimer);
      toastOwner = null;
      undoNotice = '';
      toastEl.hidden = true;
    }
    // action: { label, onClick, owner, duration }. The owner lets a caller hide only its own toast.
    function toast(message, action) {
      if (!action && undoable().length) {
        undoNotice = message;
        showUndo();
        return;
      }
      if (!action) undoNotice = '';
      toastEl.replaceChildren(message);
      toastOwner = action?.owner ?? null;
      if (action) {
        const button = node('button', action.label, 'text-button');
        button.id = 'toast-action';
        button.type = 'button';
        button.addEventListener('click', action.onClick);
        toastEl.append(button);
        if (action.owner === 'undo' && undoNotice) toastEl.append(node('span', undoNotice, 'toast-notice'));
      }
      toastEl.hidden = false;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(hideToast, action?.duration ?? 5500);
    }

    // Entries still inside their undo window; the ones whose DELETE is in flight can no longer be undone.
    const undoable = () => [...pendingDeletes].filter(([, timer]) => timer).map(([key]) => key);
    // One toast covers all of them: its undo restores every entry that is still undoable.
    function showUndo() {
      const keys = undoable();
      if (!keys.length) { if (toastOwner === 'undo') hideToast(); return; }
      toast(keys.length > 1 ? `已删除 ${keys.length} 条` : '已删除', { label: '撤销', owner: 'undo', duration: undoMs, onClick: undoAll });
    }

    // commit sends the DELETE once the undo window ends.
    function scheduleDelete(key, commit) {
      if (pendingDeletes.has(key)) return;
      deleteEpoch++;
      pendingDeletes.set(key, setTimeout(() => commitDelete(key, commit), undoMs));
      onChange();
      showUndo();
    }
    function undoAll() {
      for (const key of undoable()) {
        clearTimeout(pendingDeletes.get(key));
        pendingDeletes.delete(key);
      }
      hideToast();
      onChange();
    }
    async function commitDelete(key, commit) {
      deleteEpoch++;
      pendingDeletes.set(key, null);
      showUndo();
      try {
        await commit();
        pendingDeletes.delete(key);
        deleteEpoch++;
      } catch (error) {
        pendingDeletes.delete(key);
        onChange();
        toast(error.message);
      }
    }

    // Leaving the page inside the undo window abandons the deletes: the entries stay. The page is
    // redrawn at once, so a page restored from the back-forward cache shows them again.
    function bindPageHide() {
      window.addEventListener('pagehide', () => { if (undoable().length) undoAll(); });
    }

    async function run(button, action) {
      button.disabled = true;
      try {
        await action();
      } catch (error) {
        toast(error.message);
      } finally {
        button.disabled = false;
      }
    }

    return {
      toast, hideToast, run, scheduleDelete, undoAll,
      isPending: key => pendingDeletes.get(key) != null,
      isHidden: key => pendingDeletes.has(key),
      getEpoch: () => deleteEpoch,
      bindPageHide
    };
  }

  admin.createToastUndo = createToastUndo;
})();
