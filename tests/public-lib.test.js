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

function ndjson(...chunks) {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
      controller.close();
    }
  }));
}

test('admin stream skips pings and assembles Chinese characters across chunks', async t => {
  const w = await loadLibraries(t, 'api.js');
  w.TextDecoder = TextDecoder;
  const prefix = '{"type":"ping"}\n{"type":"res';
  const tail = new TextEncoder().encode('ult","data":{"answer":"中文"}}\n');
  const split = tail.indexOf(0xe4) + 1;
  w.fetch = async (path, options) => {
    assert.equal(path, '/api/articles/a1/ask');
    assert.equal(options.headers.Accept, 'application/x-ndjson');
    return ndjson(prefix, tail.slice(0, split), tail.slice(split));
  };
  const result = await w.LocalLensAdmin.createApi().requestStream('articles/a1/ask');
  assert.equal(result.answer, '中文');
});

test('admin stream reports an incomplete answer if the connection ends after a ping', async t => {
  const w = await loadLibraries(t, 'api.js');
  w.TextDecoder = TextDecoder;
  for (const tail of ['', '{"type":"result","data":']) {
    w.fetch = async () => ndjson('{"type":"ping"}\n', tail);
    await assert.rejects(w.LocalLensAdmin.createApi().requestStream('articles/a1/ask'), /连接.*结束.*未收到/);
  }
});

test('admin stream surfaces server errors', async t => {
  const w = await loadLibraries(t, 'api.js');
  w.TextDecoder = TextDecoder;
  w.fetch = async () => ndjson('{"type":"error","status":502,"error":"模型不可用"}\n');
  await assert.rejects(w.LocalLensAdmin.createApi().requestStream('articles/a1/ask'), { message: '模型不可用' });
});

test('admin stream refreshes the token just once after a 401', async t => {
  const w = await loadLibraries(t, 'api.js');
  w.TextDecoder = TextDecoder;
  let tokens = 0;
  const attempts = [];
  w.fetch = async (path, options) => {
    if (path === '/api/bootstrap') return Response.json({ token: `code-${++tokens}` });
    attempts.push([options.headers.Authorization, options.headers.Accept, options.body]);
    return Response.json({ error: '连接码无效' }, { status: 401 });
  };
  const api = w.LocalLensAdmin.createApi();
  await api.loadToken();
  await assert.rejects(api.requestStream('articles/a1/ask', { method: 'POST', body: '{}' }), { message: '连接码无效' });
  assert.deepEqual(attempts, [
    ['Bearer code-1', 'application/x-ndjson', '{}'],
    ['Bearer code-2', 'application/x-ndjson', '{}']
  ]);
  assert.equal(tokens, 2);
});

test('admin stream passes the abort signal through to fetch while reading', async t => {
  const w = await loadLibraries(t, 'api.js');
  w.TextDecoder = TextDecoder;
  const controller = new w.AbortController();
  w.fetch = async (_path, { signal }) => {
    assert.equal(signal, controller.signal);
    return new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"type":"ping"}\n'));
        signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
      }
    }));
  };
  const pending = w.LocalLensAdmin.createApi().requestStream('articles/a1/ask', { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});
