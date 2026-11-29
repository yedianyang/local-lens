import { ServiceError } from '../errors.js';

const NDJSON = 'application/x-ndjson';

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const string = (value, max, empty = false) => typeof value === 'string' && value.length <= max && (empty || value.trim().length > 0);
export function validate(condition) { if (!condition) throw new ServiceError(400, '请求参数无效。'); }
export function keys(value, allowed) { validate(isObject(value) && Object.keys(value).every(key => allowed.includes(key))); }

export function errorBody(error) {
  if (error instanceof ServiceError) return { status: error.status, error: error.message };
  if (error.status === 413) return { status: 413, error: '请求过大。' };
  if (error instanceof SyntaxError) return { status: 400, error: '请求 JSON 无效。' };
  return { status: 500, error: '本地服务处理失败，请重试。' };
}
const escapeHtml = text => String(text).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
// The page the browser lands on after ChatGPT sign-in. It always links back to the admin page.
export const renderCallbackPage = (title, detail) => `<!doctype html><meta charset="utf-8"><title>Local Lens</title><h1>${escapeHtml(title)}</h1>${detail ? `<p>${escapeHtml(detail)}</p>` : ''}<p><a href="/">回到管理页</a></p>`;

// Runs a model request. The upstream request is aborted when the client disconnects.
// With Accept: application/x-ndjson the 200 is sent at once, followed by pings and one result or error line.
export function createResponder({ timeoutMs, pingIntervalMs }) {
  return async function respond(req, res, work) {
    // One signal for the whole request: client disconnect or the total timeout, whichever comes first.
    const controller = new AbortController();
    let ping;
    const timer = setTimeout(() => controller.abort(new ServiceError(504, '模型请求超时，请重试。')), timeoutMs);
    res.on('close', () => {
      clearTimeout(timer); clearInterval(ping);
      if (!res.writableFinished) controller.abort();
    });
    // Settles at once when the signal aborts, even if the provider ignores it.
    const run = () => new Promise((resolve, reject) => {
      const stop = () => reject(controller.signal.reason instanceof ServiceError ? controller.signal.reason : new ServiceError(499, '请求已取消。'));
      if (controller.signal.aborted) return stop();
      controller.signal.addEventListener('abort', stop, { once: true });
      work(controller.signal).then(resolve, reject);
    });
    if (!(req.headers.accept || '').includes(NDJSON)) {
      try { res.json(await run()); } finally { clearTimeout(timer); }
      return;
    }
    res.status(200).setHeader('Content-Type', `${NDJSON}; charset=utf-8`);
    res.flushHeaders();
    const line = value => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(value) + '\n'); };
    ping = setInterval(() => line({ type: 'ping' }), pingIntervalMs);
    try {
      line({ type: 'result', data: await run() });
    } catch (error) {
      line({ type: 'error', ...errorBody(error) });
    } finally {
      clearTimeout(timer); clearInterval(ping);
      res.end();
    }
  };
}
