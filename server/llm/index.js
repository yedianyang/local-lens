import { ServiceError } from '../errors.js';
import * as chatgpt from './chatgpt.js';
import * as ollama from './ollama.js';
import * as openaiCompatible from './openai-compatible.js';

export const BUILTIN_IDS = ['ollama', 'chatgpt', 'deepseek', 'openai'];
export const MAX_CUSTOM = 20;
const CUSTOM_ID = /^custom-[a-z0-9-]{1,32}$/;
export const isCustomId = id => typeof id === 'string' && CUSTOM_ID.test(id);
export const isProviderId = id => BUILTIN_IDS.includes(id) || isCustomId(id);

const isStored = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Custom services in the order they were created (the order of the keys in the saved config).
export const customIds = config => Object.keys(config.providers).filter(id => isCustomId(id) && isStored(config.providers[id]));

// Every service in display order: the built-in four, then the custom ones.
export function providerEntries(config) {
  return [...BUILTIN_IDS, ...customIds(config)].map(id => {
    if (id === 'ollama') return { id, kind: 'ollama', name: 'Ollama' };
    if (id === 'chatgpt') return { id, kind: 'chatgpt', name: 'ChatGPT' };
    const preset = openaiCompatible.PRESETS[id];
    if (preset) return { id, kind: 'openai-compatible', name: preset.name, preset: id };
    return { id, kind: 'openai-compatible', name: config.providers[id].name || id };
  });
}

// Returns the adapter for one service: {listModels({signal}), complete({model, messages, json, jsonSchema, signal})}.
export function getAdapter(id, { config, oauth, fetchImpl, timeoutMs, catalogTimeoutMs }) {
  const deps = { fetchImpl, timeoutMs, catalogTimeoutMs, oauth };
  const settings = config.providers[id] || {};
  if (id === 'ollama') return ollama.create(settings, deps);
  if (id === 'chatgpt') return chatgpt.create(settings, deps);
  if (openaiCompatible.PRESETS[id]) return openaiCompatible.create({ preset: id, apiKey: settings.apiKey }, deps);
  if (isCustomId(id) && isStored(config.providers[id])) return openaiCompatible.create(settings, deps);
  throw new ServiceError(409, '服务不存在，请在管理界面添加。');
}

export { DEFAULT_BASE_URL as DEFAULT_OLLAMA_BASE_URL } from './ollama.js';
export { isLocalUrl, normalizeBaseUrl } from './openai-compatible.js';
