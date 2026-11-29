import { ServiceError } from '../errors.js';
import { fetchModelJSON, modelEntries } from '../models.js';
import { completion, postJSON } from './http.js';

// Presets have a fixed address; only the key is entered.
export const PRESETS = {
  deepseek: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com' },
  openai: { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', filterNonChat: true }
};

// OpenAI lists every model the key can reach; these families cannot answer chat completions.
// Judged on the model family only: a fine-tuned ID is ft:<base>:<org>:<custom name>:<id>, and the custom name must not count.
const nonChatToken = new Set(['embedding', 'tts', 'whisper', 'moderation', 'realtime', 'audio', 'transcribe', 'image', 'davinci', 'babbage', 'sora']);
const modelFamily = id => id.startsWith('ft:') ? id.split(':')[1] || '' : id;
const nonChatModel = id => { const family = modelFamily(id).toLowerCase(); return family.startsWith('dall-e') || family.split('-').some(token => nonChatToken.has(token)); };

export const isLocalUrl = url => url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);

// Returns the normalized address of a custom service (no trailing slash), or null when it is not allowed:
// https, or http on this machine; a path is fine; no query, fragment or credentials.
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.length > 200) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== 'https:' && !isLocalUrl(url)) return null;
  if (url.username || url.password || url.search || url.hash || value.includes('?') || value.includes('#')) return null;
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function create(settings = {}, { fetchImpl, timeoutMs, catalogTimeoutMs = timeoutMs }) {
  const preset = PRESETS[settings.preset];
  const baseUrl = preset?.baseUrl || settings.baseUrl;
  const apiKey = settings.apiKey;
  // A server on this machine may run without a key.
  const keyOptional = !preset && isLocalUrl(new URL(baseUrl));
  // An upstream may echo the key in a model id or in its text; it must never reach the extension.
  // Both the raw key and its JSON-escaped form are hidden, because translations are JSON before parsing.
  const escapedKey = apiKey ? JSON.stringify(apiKey).slice(1, -1) : '';
  const hide = text => apiKey && typeof text === 'string' ? text.split(apiKey).join('***').split(escapedKey).join('***') : text;
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  return {
    // Identifies where requests go, so cached translations from another server are never reused.
    endpoint: baseUrl,
    async listModels({ signal } = {}) {
      if (!apiKey && !keyOptional) throw new ServiceError(409, '请在管理界面配置此服务的 API key。');
      const result = await fetchModelJSON(`${baseUrl}/models`, { fetchImpl, timeoutMs: catalogTimeoutMs, signal, headers });
      const models = modelEntries(result.data, 'id').map(model => ({ id: hide(model.id), name: hide(model.name) }));
      return preset?.filterNonChat ? models.filter(model => !nonChatModel(model.id)) : models;
    },
    async complete({ model, messages, json = false, signal }) {
      if (!apiKey && !keyOptional) throw new ServiceError(409, '请在管理界面配置模型 API key。');
      const result = await postJSON({
        url: `${baseUrl}/chat/completions`, headers, fetchImpl, timeoutMs, signal,
        body: { model, messages, stream: false, ...(json ? { response_format: { type: 'json_object' } } : {}) }
      });
      const done = completion(result.choices?.[0]?.message?.content, result.choices?.[0]?.finish_reason);
      return { ...done, content: hide(done.content) };
    }
  };
}
