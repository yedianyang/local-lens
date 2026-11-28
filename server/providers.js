import { fetchModelJSON } from './models.js';
import { ServiceError } from './errors.js';

export { ServiceError };

async function discardBody(response) {
  try { await response.body?.cancel(); } catch {}
}

const notInstalled = model => new ServiceError(409, `模型 ${model} 未安装。运行 ollama pull ${model}，或在扩展里选择已安装的模型。`);
const wrongOllama = new ServiceError(409, 'Ollama 地址或版本不对（上游状态 404），请检查管理界面的地址，并升级 Ollama。');

const ERROR_BODY_LIMIT = 4096;

// Reads at most ERROR_BODY_LIMIT bytes of an error body, then cancels the rest. A byte reader
// with a fixed buffer stops the stream from handing over a larger chunk; other bodies are
// read chunk by chunk and only the part that still fits is kept.
async function readErrorBody(response) {
  const body = response.body;
  if (!body?.getReader) return '';
  let reader, byob = false;
  try { reader = body.getReader({ mode: 'byob' }); byob = true; } catch { reader = body.getReader(); }
  const chunks = [];
  let size = 0;
  try {
    while (size < ERROR_BODY_LIMIT) {
      const { done, value } = byob ? await reader.read(new Uint8Array(ERROR_BODY_LIMIT - size)) : await reader.read();
      if (done || !value) break;
      const part = value.subarray(0, ERROR_BODY_LIMIT - size);
      chunks.push(Buffer.from(part));
      size += part.byteLength;
    }
  } catch {}
  try { await reader.cancel(); } catch {}
  return Buffer.concat(chunks).toString('utf8');
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A 404 from /api/chat is also what a wrong address or an old Ollama returns, so only
// say "not installed" when the body names this model as missing, or /api/tags parses
// cleanly and lacks it. Anything unclear is treated as "cannot confirm".
async function ollamaNotFound({ response, baseUrl, model, fetchImpl, signal, timeoutMs }) {
  const raw = await readErrorBody(response);
  // Ollama puts its message in the JSON "error" field. Other fields never decide the result.
  let text = raw;
  try {
    const parsed = JSON.parse(raw);
    text = parsed && typeof parsed === 'object' && typeof parsed.error === 'string' ? parsed.error : '';
  } catch {}
  if (new RegExp(`\\bmodel\\s*\\\\?["'\`]?${escapeRegExp(model)}\\\\?["'\`]?\\s+not found`, 'i').test(text)) return notInstalled(model);
  try {
    const { models } = await fetchModelJSON(`${baseUrl}/api/tags`, { fetchImpl, signal, timeoutMs });
    const names = Array.isArray(models) ? models.map(item => item?.name ?? item?.model) : null;
    if (names?.every(name => typeof name === 'string' && name.trim()) && !names.includes(model)) return notInstalled(model);
  } catch {}
  return wrongOllama;
}

function upstreamFailure(status) {
  if (status === 401 || status === 403) {
    return new ServiceError(409, `模型授权失败（上游状态 ${status}），请检查管理界面的凭据。`);
  }
  return new ServiceError(502, `模型服务请求失败（上游状态 ${status}），请检查模型是否可用。`);
}

// Returns {content, truncated}. truncated is true when the model stopped at its output length limit.
export async function complete({ provider, model, messages, json = false, jsonSchema, config, oauth, fetchImpl, timeoutMs, signal }) {
  if (provider === 'chatgpt') return { content: await oauth.complete({ model, messages, json, signal }), truncated: false };
  const settings = config.providers[provider] || {};
  if (provider !== 'ollama' && !settings.apiKey) throw new ServiceError(409, '请在管理界面配置模型 API key。');
  const isOllama = provider === 'ollama';
  const url = isOllama ? `${settings.baseUrl || 'http://127.0.0.1:11434'}/api/chat`
    : provider === 'openai' ? 'https://api.openai.com/v1/chat/completions' : 'https://api.deepseek.com/chat/completions';
  const body = { model, messages, stream: false, ...(isOllama ? (json ? { format: jsonSchema || 'json' } : {}) : (json ? { response_format: { type: 'json_object' } } : {})) };
  // The installed 4B template cannot close its thinking block on request. For
  // plain answers keep Ollama's thinking/content separation; schema translations
  // constrain the output directly. The installed 0.6B supports disabling thinking.
  if (isOllama && /^qwen3(?::|$)/.test(model)) body.think = model === 'qwen3:4b' && !json;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // One signal for the model request and the tag lookup after a 404: the caller or the timeout stops both.
  const upstream = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: upstream,
      headers: { 'Content-Type': 'application/json', ...(!isOllama ? { Authorization: `Bearer ${settings.apiKey}` } : {}) },
      body: JSON.stringify(body)
    });
    if (!response.ok) {
      if (isOllama && response.status === 404) throw await ollamaNotFound({ response, baseUrl: settings.baseUrl || 'http://127.0.0.1:11434', model, fetchImpl, signal: upstream, timeoutMs });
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
    const content = isOllama ? result.message?.content : result.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim() || content.length > 1000000) throw new ServiceError(502, '模型返回了无效内容。');
    const stopReason = isOllama ? result.done_reason : result.choices[0].finish_reason;
    return { content, truncated: stopReason === 'length' };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    if (signal?.aborted) throw signal.reason instanceof ServiceError ? signal.reason : new ServiceError(499, '请求已取消。');
    throw new ServiceError(controller.signal.aborted ? 504 : 502,
      controller.signal.aborted ? '模型请求超时，请重试。' : '无法连接模型服务，请检查服务和网络。');
  } finally { clearTimeout(timer); }
}
