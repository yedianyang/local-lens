import { ServiceError } from '../errors.js';
import { fetchModelJSON, modelEntries } from '../models.js';
import { completion, postJSON } from './http.js';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
const PROBE_TIMEOUT_MS = 2000;
const ERROR_BODY_LIMIT = 4096;

const notInstalled = model => new ServiceError(409, `模型 ${model} 未安装。运行 ollama pull ${model}，或在扩展里选择已安装的模型。`);
const wrongOllama = new ServiceError(409, 'Ollama 地址或版本不对（上游状态 404），请检查管理界面的地址，并升级 Ollama。');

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
async function notFoundError({ response, baseUrl, model, fetchImpl, signal, timeoutMs }) {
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

export function create(settings = {}, { fetchImpl, timeoutMs, catalogTimeoutMs = timeoutMs }) {
  const baseUrl = settings.baseUrl || DEFAULT_BASE_URL;
  return {
    endpoint: baseUrl,
    async listModels({ signal } = {}) {
      const result = await fetchModelJSON(`${baseUrl}/api/tags`, { fetchImpl, timeoutMs: catalogTimeoutMs, signal });
      return modelEntries(result.models, 'name');
    },
    // Whether /api/tags answers within two seconds, and how many models it lists.
    async probe({ signal } = {}) {
      try {
        const { models } = await fetchModelJSON(`${baseUrl}/api/tags`, { fetchImpl, timeoutMs: PROBE_TIMEOUT_MS, signal });
        // A body without a model list is not an Ollama directory; an empty list is.
        return Array.isArray(models) ? { reachable: true, modelCount: models.length } : { reachable: false };
      } catch {
        return { reachable: false };
      }
    },
    async complete({ model, messages, json = false, jsonSchema, signal }) {
      const body = { model, messages, stream: false, ...(json ? { format: jsonSchema || 'json' } : {}) };
      // The installed 4B template cannot close its thinking block on request. For
      // plain answers keep Ollama's thinking/content separation; schema translations
      // constrain the output directly. The installed 0.6B supports disabling thinking.
      if (/^qwen3(?::|$)/.test(model)) body.think = model === 'qwen3:4b' && !json;
      const result = await postJSON({
        url: `${baseUrl}/api/chat`, body, fetchImpl, timeoutMs, signal,
        onError: ({ response, signal: upstream }) => response.status === 404
          ? notFoundError({ response, baseUrl, model, fetchImpl, signal: upstream, timeoutMs })
          : null
      });
      return completion(result.message?.content, result.done_reason);
    }
  };
}
