const form = document.querySelector('form'), status = document.querySelector('#status');
const connection = document.querySelector('#connection-status'), providerStatus = document.querySelector('#provider-status');
const mainAction = document.querySelector('#open-reader'), providerAction = document.querySelector('#provider-action');
const providerSelect = form.elements.provider;
const SERVICE_TIMEOUT = 5000;
const providerModels = { ollama: 'qwen3:4b', deepseek: 'deepseek-chat', openai: 'gpt-4.1-mini', chatgpt: '' };
const builtinNames = { ollama: 'Ollama', chatgpt: 'ChatGPT', deepseek: 'DeepSeek', openai: 'OpenAI' };
const cloudProviders = new Set(['chatgpt', 'openai', 'deepseek']);
let serviceConfig = null, modelSequence = 0, connectionSequence = 0, modelPicked = false;
// The service refused the credential, or the service does not answer.
let rejected = false, offline = false;
// The model last saved for each provider: { [provider]: { model, picked } }.
let savedModels = {};
// What chrome.storage.local holds right now. Every form change is compared against it and written.
const saved = {
  serverUrl: LocalLensCore.defaults.serverUrl, serverToken: '', provider: LocalLensCore.defaults.provider,
  model: LocalLensCore.defaults.model, modelPicked: false, targetLanguage: LocalLensCore.defaults.targetLanguage
};
// Writes go out in order, so the main action can wait for the last one.
let writes = Promise.resolve();
// Nothing is written before storage has been read, or the defaults would replace the saved settings.
let loaded = false;
const settingFields = ['provider', 'model', 'targetLanguage', 'serverUrl'];
const setFieldsDisabled = disabled => { for (const name of settingFields) form.elements[name].disabled = disabled; };
setFieldsDisabled(true);

function setStatus(message, tone = 'info') {
  status.textContent = message || '';
  if (message) status.dataset.tone = tone;
  else delete status.dataset.tone;
}

function setConnection(state, message = '') {
  connection.dataset.state = state;
  connection.textContent = message;
}

const isCloud = provider => cloudProviders.has(provider) || serviceConfig?.providers?.[provider]?.kind === 'openai-compatible';

function renderActiveMeta() {
  const provider = providerSelect.value;
  const providerEl = document.querySelector('#active-provider');
  const cloudEl = document.querySelector('#active-cloud');
  const modelEl = document.querySelector('#active-model');
  const langEl = document.querySelector('#active-lang');
  if (providerEl) providerEl.textContent = serviceConfig?.providers?.[provider]?.name || builtinNames[provider] || provider;
  if (cloudEl) cloudEl.hidden = !isCloud(provider);
  if (modelEl) modelEl.textContent = form.elements.model.value.trim();
  if (langEl) langEl.textContent = form.elements.targetLanguage.value.trim();
}

// The list shows the services the connected server knows, custom ones included.
// Before the first answer it shows the four built-in services. A stored service missing from the list still shows.
function renderProviders(selected = providerSelect.value) {
  const listed = Object.entries(serviceConfig?.providers || {});
  const entries = listed.length
    ? listed.map(([id, item]) => [id, item?.name || builtinNames[id] || id])
    : Object.entries(builtinNames);
  if (!entries.some(([id]) => id === selected)) entries.push([selected, builtinNames[selected] || selected]);
  providerSelect.replaceChildren(...entries.map(([id, name]) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = name;
    return option;
  }));
  providerSelect.value = selected;
}

async function rpc(message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(Error('本机服务 5 秒内没有响应'), { offline: true })), SERVICE_TIMEOUT);
  });
  try {
    const result = await Promise.race([chrome.runtime.sendMessage(message), timeout]);
    if (!result?.ok) {
      throw Object.assign(Error(result?.error || '无法连接本机服务'), { status: result?.status, reconnect: result?.reconnect, offline: result?.offline });
    }
    return result.data;
  } finally {
    clearTimeout(timer);
  }
}

// Without a pairing credential, or after the service rejected it, the main action pairs.
function needsConnect() { return !saved.serverToken || rejected; }
function renderMainAction() {
  mainAction.textContent = needsConnect() ? '连接' : offline ? '重试' : '翻译此页';
}

function openManagement(provider) {
  const base = LocalLensCore.serverBase(saved.serverUrl);
  chrome.tabs.create({ url: provider ? `${base}/#provider-${provider}` : base + '/' });
}

// What the selected service still needs: a sign-in, a key, or nothing.
function providerNeed(provider) {
  if (!serviceConfig) return null;
  if (provider === 'chatgpt') return serviceConfig.oauth?.connected ? null : { text: '未登录', action: '登录' };
  const item = serviceConfig.providers?.[provider];
  if (item && item.kind !== 'ollama' && !item.configured) return { text: '未配置 Key', action: '填 Key' };
  return null;
}

function providerHint() {
  const provider = providerSelect.value;
  const need = providerNeed(provider);
  let text = '', tone = '';
  if (need) {
    text = need.text;
    tone = 'warn';
  } else if (provider === 'chatgpt' && serviceConfig) {
    text = serviceConfig.oauth.email ? `${serviceConfig.oauth.email} 已登录` : '已登录';
    tone = 'ok';
  } else if (serviceConfig?.providers?.[provider]?.kind === 'openai-compatible') {
    text = '已配置';
    tone = 'ok';
  }
  providerStatus.textContent = text;
  if (tone) providerStatus.dataset.tone = tone;
  else delete providerStatus.dataset.tone;
  providerAction.hidden = !need;
  providerAction.textContent = need?.action || '';
  document.querySelector('#use-chatgpt').hidden = !(serviceConfig?.oauth?.connected && provider !== 'chatgpt');
  renderActiveMeta();
}

// Writes whatever in the form differs from storage. An empty language or model is never written.
function persist() {
  if (!loaded) return writes;
  const changes = {};
  const provider = providerSelect.value, model = form.elements.model.value.trim(), language = form.elements.targetLanguage.value.trim();
  if (model !== saved.model || modelPicked !== saved.modelPicked || provider !== saved.provider) {
    changes.provider = provider;
    changes.model = model;
    changes.modelPicked = modelPicked;
    savedModels = { ...savedModels, [provider]: { model, picked: modelPicked } };
    changes.savedModels = savedModels;
  }
  if (language && language !== saved.targetLanguage) changes.targetLanguage = language;
  if (!Object.keys(changes).length) return writes;
  Object.assign(saved, changes);
  writes = writes.then(() => chrome.storage.local.set(changes)).catch(error => setStatus(error.message, 'error'));
  return writes;
}

// An empty field, or a model the user never picked by hand, follows the catalog.
function autoSelectModel(models) {
  const current = form.elements.model.value;
  if (!models.length || models.some(model => model.id === current)) return;
  if (current && modelPicked) return;
  form.elements.model.value = models[0].id;
  renderActiveMeta();
  persist();
}

async function loadModels() {
  const sequence = ++modelSequence, provider = providerSelect.value, base = saved.serverUrl, checkId = connectionSequence;
  document.querySelector('#models').replaceChildren();
  providerHint();
  if (!saved.serverToken || providerNeed(provider)) return;
  try {
    const { models } = await rpc({ action: 'models', provider });
    if (sequence !== modelSequence || provider !== providerSelect.value || base !== saved.serverUrl || checkId !== connectionSequence) return;
    for (const model of models) {
      const option = document.createElement('option');
      option.value = model.id;
      option.label = model.name;
      document.querySelector('#models').append(option);
    }
    autoSelectModel(models);
    if (!models.length) setStatus('未读取到模型。刷新或手动填写。', 'error');
  } catch (error) {
    if (sequence === modelSequence) setStatus(error.message, 'error');
  }
}

async function refreshConnection() {
  const sequence = ++connectionSequence;
  serviceConfig = null;
  rejected = false;
  offline = false;
  setStatus('');
  renderProviders();
  if (!saved.serverToken) {
    renderMainAction();
    setConnection('disconnected', '未连接');
    providerHint();
    return;
  }
  setConnection('checking', '');
  renderMainAction();
  try {
    const config = await rpc({ action: 'config' });
    if (sequence !== connectionSequence) return;
    serviceConfig = config;
    setConnection('connected', '已连接');
    renderProviders();
    renderMainAction();
    await loadModels();
  } catch (error) {
    if (sequence !== connectionSequence) return;
    setConnection('error', error.message);
    rejected = error.reconnect === true || error.status === 401 || error.status === 403;
    offline = !rejected && error.offline === true;
    renderMainAction();
    providerHint();
  }
}

// Only local storage gates the controls. The service check runs on its own and may hang.
const ready = chrome.storage.local.get(null).then(stored => {
  const config = { ...LocalLensCore.defaults, serverToken: '', ...stored };
  for (const key of ['serverUrl', 'model', 'targetLanguage']) if (form.elements[key]) form.elements[key].value = config[key];
  Object.assign(saved, { serverUrl: config.serverUrl, serverToken: config.serverToken, provider: config.provider, model: config.model, targetLanguage: config.targetLanguage });
  // Installs from before the flag existed count a non-default stored model as picked by hand.
  savedModels = { ...stored.savedModels };
  if (!savedModels[config.provider] && config.model) {
    savedModels[config.provider] = { model: config.model, picked: stored.modelPicked ?? config.model !== providerModels[config.provider] };
  }
  modelPicked = stored.modelPicked ?? (Boolean(stored.model) && stored.model !== providerModels[config.provider]);
  saved.modelPicked = modelPicked;
  renderProviders(config.provider);
  renderMainAction();
  renderActiveMeta();
  loaded = true;
  setFieldsDisabled(false);
  refreshConnection();
}).catch(error => setStatus(error.message, 'error'));

form.elements.model.addEventListener('input', () => { modelPicked = true; renderActiveMeta(); persist(); });
form.elements.targetLanguage.addEventListener('input', () => { renderActiveMeta(); persist(); });
providerSelect.addEventListener('change', () => {
  const provider = providerSelect.value, remembered = savedModels[provider];
  form.elements.model.value = remembered?.model || providerModels[provider] || '';
  modelPicked = Boolean(remembered?.picked);
  setStatus('');
  loadModels();
  persist();
});
form.elements.serverUrl.addEventListener('change', async () => {
  await ready;
  let base;
  try {
    if (!form.elements.serverUrl.checkValidity()) throw Error(form.elements.serverUrl.validationMessage || '服务地址无效');
    base = LocalLensCore.serverBase(form.elements.serverUrl.value);
  } catch (error) {
    setStatus(error.message, 'error');
    return;
  }
  form.elements.serverUrl.value = base;
  if (base === saved.serverUrl) return;
  // A credential belongs to one service. A new address starts without it.
  const update = { serverUrl: base, serverToken: '' };
  Object.assign(saved, update);
  try { await chrome.storage.local.set(update); } catch (error) { setStatus(error.message, 'error'); }
  refreshConnection();
});

// Pairing can finish in another tab while the popup is open.
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local') return;
  let stale = false;
  for (const key of ['serverUrl', 'serverToken']) {
    const next = changes[key]?.newValue;
    if (changes[key] && (next ?? '') !== saved[key]) {
      saved[key] = next ?? (key === 'serverUrl' ? LocalLensCore.defaults.serverUrl : '');
      stale = true;
    }
  }
  if (!stale) return;
  form.elements.serverUrl.value = saved.serverUrl;
  refreshConnection();
});

async function connect() {
  await chrome.tabs.create({ url: LocalLensCore.serverBase(saved.serverUrl) + '/connect.html#' + new URLSearchParams({ extension: chrome.runtime.id }) });
}

document.querySelector('#refresh-models').onclick = () => { setStatus(''); return loadModels(); };
document.querySelector('#use-chatgpt').onclick = () => { providerSelect.value = 'chatgpt'; providerSelect.dispatchEvent(new Event('change')); };
providerAction.onclick = () => {
  try { openManagement(providerSelect.value); } catch (error) { setStatus(error.message, 'error'); }
};
document.querySelector('#manage').onclick = () => {
  try { openManagement(); } catch (error) { setStatus(error.message, 'error'); }
};

mainAction.onclick = async () => {
  try {
    await ready;
    if (needsConnect()) { await connect(); return; }
    if (offline) { await refreshConnection(); return; }
    await writes;
    await LocalLensEntry.open(chrome, { command: 'translatePage' });
    window.close();
  } catch (error) { setStatus(error.message, 'error'); }
};
