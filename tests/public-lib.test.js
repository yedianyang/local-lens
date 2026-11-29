import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

async function loadLibraries(t, ...files) {
  const dom = new JSDOM('<div id="toast" hidden></div>', { runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  for (const file of files) {
    const source = await readFile(new URL(`../public/lib/${file}`, import.meta.url), 'utf8');
    new vm.Script(source, { filename: file }).runInContext(dom.getInternalVMContext());
  }
  return dom.window;
}

test('admin undo cancels every pending delete and tracks when a delete can no longer be undone', async t => {
  const w = await loadLibraries(t, 'dom.js', 'toast-undo.js');
  const timers = new Map();
  let nextTimer = 0;
  w.setTimeout = callback => { const id = ++nextTimer; timers.set(id, callback); return id; };
  w.clearTimeout = id => timers.delete(id);
  const toastEl = w.document.querySelector('#toast');
  const undo = w.LocalLensAdmin.createToastUndo({ toastEl, undoMs: 5000, onChange() {} });
  const commits = [];
  const note = 'note:n1';
  const provider = 'provider:custom-test';

  undo.scheduleDelete(note, () => commits.push(note));
  undo.scheduleDelete(provider, () => commits.push(provider));
  assert.equal(undo.isPending(note), true);
  assert.equal(undo.isPending(provider), true);
  undo.undoAll();
  assert.equal(undo.isPending(note), false);
  assert.equal(undo.isPending(provider), false);
  assert.equal(timers.size, 0);
  assert.deepEqual(commits, []);

  const startEpoch = undo.getEpoch();
  let finish;
  undo.scheduleDelete(note, () => {
    commits.push(note);
    return new Promise(resolve => { finish = resolve; });
  });
  assert.equal(undo.getEpoch(), startEpoch + 1);
  const [timer, send] = timers.entries().next().value;
  timers.delete(timer);
  const sending = send();
  assert.deepEqual(commits, [note]);
  assert.equal(undo.getEpoch(), startEpoch + 2);
  assert.equal(undo.isPending(note), false);
  assert.equal(undo.isHidden(note), true);
  assert.equal(toastEl.hidden, true);
  finish();
  await sending;
  assert.equal(undo.getEpoch(), startEpoch + 3);
  assert.equal(undo.isHidden(note), false);
});

test('admin API loads a new token after a 401 and retries only once', async t => {
  const w = await loadLibraries(t, 'api.js');
  const requests = [];
  let token = 0;
  w.fetch = async (path, options) => {
    requests.push([path, options?.headers.Authorization]);
    if (path === '/api/bootstrap') return { ok: true, json: async () => ({ token: `code-${++token}` }) };
    return { ok: false, status: 401, json: async () => ({ error: '连接码无效' }) };
  };

  const api = w.LocalLensAdmin.createApi();
  assert.equal(api.hasToken(), false);
  await api.loadToken();
  assert.equal(api.hasToken(), true);
  await assert.rejects(api.request('config'), { message: '连接码无效' });
  assert.deepEqual(requests, [
    ['/api/bootstrap', undefined],
    ['/api/config', 'Bearer code-1'],
    ['/api/bootstrap', undefined],
    ['/api/config', 'Bearer code-2']
  ]);
});
