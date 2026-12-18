import { ServiceError } from '../errors.js';
import { isObject, keys, string, validate } from '../validation.js';
import { providerEntries, customIds, isProviderId, isCustomId, MAX_CUSTOM, DEFAULT_OLLAMA_BASE_URL, isLocalUrl, normalizeBaseUrl } from '../llm/index.js';

// Reads an API key: trimmed, ASCII only. An empty result means the key is cleared.
function apiKeyInput(value) {
  validate(string(value, 4096, true));
  const apiKey = value.trim();
  if (/[^\x20-\x7e]/.test(apiKey)) throw new ServiceError(400, 'API Key 含有无效字符，只能是英文字母、数字和英文符号。请重新复制后粘贴。');
  return apiKey;
}

// Returns the origin of an Ollama address this machine may use, or null when it is not allowed.
export function ollamaOrigin(value) {
  if (!string(value, 200)) return null;
  let url; try { url = new URL(value); } catch { return null; }
  if (!isLocalUrl(url) || url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
  return url.origin;
}

export function createConfigService({ store, oauth, gateway, translations }) {
  async function getView() {
    // Read the config once: the address, the probe and the cards all describe the same state.
    const config = { ...store.config };
    const [oauthStatus, probe] = await Promise.all([
      oauth.status(),
      gateway.adapterFor('ollama', config).probe()
    ]);
    const stored = id => config.providers[id] || {};
    const view = ({ id, kind, name, preset }) => {
      if (id === 'ollama') return { kind, name, configured: true, baseUrl: stored(id).baseUrl || DEFAULT_OLLAMA_BASE_URL, ...probe };
      if (id === 'chatgpt') return { kind, name, configured: Boolean(oauthStatus?.connected) };
      if (preset) return { kind, name, preset, configured: Boolean(stored(id).apiKey) };
      const { baseUrl, apiKey } = stored(id);
      const local = isLocalUrl(new URL(baseUrl));
      return { kind, name, baseUrl, local, configured: Boolean(apiKey) || local };
    };
    return {
      providers: Object.fromEntries(providerEntries(config).map(entry => [entry.id, view(entry)])),
      oauth: { connected: false, email: null, boundEmail: null, lastError: null, ...oauthStatus },
      translationCache: { entries: translations.size }
    };
  }

  // Checks one entry of a config update and returns what to store for that service.
  function providerUpdate(id, settings) {
    if (id === 'ollama') {
      keys(settings, ['baseUrl']);
      const baseUrl = ollamaOrigin(settings.baseUrl);
      validate(baseUrl);
      return { baseUrl };
    }
    if (!isCustomId(id)) {
      keys(settings, ['apiKey']);
      // An empty key clears the saved one.
      const apiKey = apiKeyInput(settings.apiKey);
      return apiKey ? { apiKey } : {};
    }
    keys(settings, ['name', 'baseUrl', 'apiKey']);
    const existing = store.config.providers[id];
    const next = { ...existing };
    if (!existing || 'name' in settings) {
      validate(string(settings.name, 40));
      next.name = settings.name.trim();
      validate(next.name.length > 0 && !/[\u0000-\u001f\u007f]/.test(next.name));
    }
    if (!existing || 'baseUrl' in settings) {
      next.baseUrl = normalizeBaseUrl(settings.baseUrl);
      validate(next.baseUrl);
    }
    // A key belongs to the address it was entered for. A new origin without a new key starts without one.
    if (existing && next.baseUrl !== existing.baseUrl && new URL(next.baseUrl).origin !== new URL(existing.baseUrl).origin) delete next.apiKey;
    if ('apiKey' in settings) {
      const apiKey = apiKeyInput(settings.apiKey);
      if (apiKey) next.apiKey = apiKey; else delete next.apiKey;
    }
    return next;
  }

  async function updateProviders(providersPatch) {
    validate(isObject(providersPatch) && Object.keys(providersPatch).every(id => isProviderId(id) && id !== 'chatgpt'));
    const updates = {};
    for (const [id, settings] of Object.entries(providersPatch)) updates[id] = providerUpdate(id, settings);
    const merged = { ...store.config.providers, ...updates };
    validate(customIds({ providers: merged }).length <= MAX_CUSTOM);
    store.setProviders(merged);
    return getView();
  }

  function deleteProvider(id) {
    validate(isCustomId(id));
    if (!store.config.providers[id]) throw new ServiceError(404, '服务不存在。');
    const { [id]: removed, ...rest } = store.config.providers;
    store.setProviders(rest);
  }

  function clearTranslations() {
    translations.clear();
  }

  return { getView, updateProviders, deleteProvider, clearTranslations };
}
