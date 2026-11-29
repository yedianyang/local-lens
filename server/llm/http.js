import { ServiceError } from '../errors.js';

export async function discardBody(response) {
  try { await response.body?.cancel(); } catch {}
}

export function upstreamFailure(status) {
  if (status === 401 || status === 403) {
    return new ServiceError(409, `模型授权失败（上游状态 ${status}），请检查管理界面的凭据。`);
  }
  return new ServiceError(502, `模型服务请求失败（上游状态 ${status}），请检查模型是否可用。`);
}

// Sends one JSON chat request and returns the parsed response body (at most 1 MB).
// `onError({response, signal})` may return the error to throw for a non-2xx answer;
// signal is the caller's signal combined with the timeout.
export async function postJSON({ url, headers = {}, body, fetchImpl, timeoutMs, signal, onError }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // One signal for the model request and any lookup after a failure: the caller or the timeout stops both.
  const upstream = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: upstream,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      const custom = onError ? await onError({ response, signal: upstream }) : null;
      if (custom) throw custom;
      await discardBody(response);
      throw upstreamFailure(response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw new ServiceError(502, '模型返回了无效内容。');
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1000000) {
        await reader.cancel();
        throw new ServiceError(502, '模型返回内容过大。');
      }
      chunks.push(value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new ServiceError(502, '模型返回了无效内容。');
    return result;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    if (signal?.aborted) throw signal.reason instanceof ServiceError ? signal.reason : new ServiceError(499, '请求已取消。');
    throw new ServiceError(controller.signal.aborted ? 504 : 502,
      controller.signal.aborted ? '模型请求超时，请重试。' : '无法连接模型服务，请检查服务和网络。');
  } finally { clearTimeout(timer); }
}

// Checks the model's text and reports whether it stopped at its output length limit.
export function completion(content, stopReason) {
  if (typeof content !== 'string' || !content.trim() || content.length > 1000000) throw new ServiceError(502, '模型返回了无效内容。');
  return { content, truncated: stopReason === 'length' };
}
