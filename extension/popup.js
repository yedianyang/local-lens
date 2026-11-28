const form = document.querySelector('form'), status = document.querySelector('#status');
const connection = document.querySelector('#connection-status'), providerStatus = document.querySelector('#provider-status');
const mainAction = document.querySelector('#open-reader');
const SERVICE_TIMEOUT = 5000;
const providerModels = { ollama: 'qwen3:4b', deepseek: 'deepseek-chat', openai: 'gpt-4.1-mini', chatgpt: '' };
const providerLabels = { ollama: 'Ollama', chatgpt: 'ChatGPT', openai: 'OpenAI API', deepseek: 'DeepSeek' };
const cloudProviders = new Set(['chatgpt', 'openai', 'deepseek']);
let serviceConfig = null, modelSequence = 0, connectionSequence = 0, modelPicked = false, rejected = false;
// The model last saved for each provider: { [provider]: { model, picked } }.
let savedModels = {};
// What chrome.storage.local holds right now, so later saves can compare against it.
const saved = { serverUrl: LocalLensCore.defaults.serverUrl, serverToken: '', provider: LocalLensCore.defaults.provider, model: LocalLensCore.defaults.model };

function setStatus(message, tone = 'info') {
  status.textContent = message || '';
  if (message) status.dataset.tone = tone;
  else delete status.dataset.tone;
}

function setConnection(state, message = '') {
  connection.dataset.state = state;
  connection.textContent = message;
}

function renderActiveMeta() {
  const provider = form.elements.provider.value;
  const providerEl = document.querySelector('#active-provider');
  const cloudEl = document.querySelector('#active-cloud');
  const modelEl = document.querySelector('#active-model');
  const langEl = document.querySelector('#active-lang');
  if (providerEl) providerEl.textContent = providerLabels[provider] || provider;
  if (cloudEl) cloudEl.hidden = !cloudProviders.has(provider);
  if (modelEl) modelEl.textContent = form.elements.model.value.trim();
  if (langEl) langEl.textContent = form.elements.targetLanguage.value.trim();
}

async function rpc(message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(Error('本机服务 5 秒内没有响应')), SERVICE_TIMEOUT);
  });
  try {
    const result = await Promise.race([chrome.runtime.sendMessage(message), timeout]);
    if (!result?.ok) throw Object.assign(Error(result?.error || '无法连接本机服务'), { status: result?.status });
    return result.data;
  } finally {
    clearTimeout(timer);
  }
}

// Without a pairing credential, or after the service rejected it, the main action pairs.
function needsConnect() { return !saved.serverToken || rejected; }
function renderMainAction() {
  mainAction.textContent = needsConnect() ? '连接' : '翻译此页';
  const connectBtn = document.querySelector('#connect');
  if (connectBtn) connectBtn.textContent = !saved.serverToken ? '连接本机' : '重新连接';
}

function providerHint() {
  const provider = form.elements.provider.value;
  let text = '';
  let tone = '';
  if (provider === 'chatgpt') {
    if (serviceConfig) {
      if (serviceConfig.oauth?.connected) {
        text = serviceConfig.oauth.email ? `${serviceConfig.oauth.email} 已登录` : '已登录';
        tone = 'ok';
      } else {
        text = '未登录';
        tone = 'warn';
      }
    }
  } else if (provider === 'openai' || provider === 'deepseek') {
    if (serviceConfig) {
      const ok = Boolean(serviceConfig.providers?.[provider]?.configured);
      text = ok ? '已配置' : '未配置 Key';
      tone = ok ? 'ok' : 'warn';
    }
  }
  providerStatus.textContent = text;
  if (tone) providerStatus.dataset.tone = tone;
  else delete providerStatus.dataset.tone;
  document.querySelector('#use-chatgpt').hidden = !(serviceConfig?.oauth?.connected && provider !== 'chatgpt');
  renderActiveMeta();
}

// An empty field, or a model the user never picked by hand, follows the catalog.
// The form changes only. Storage is written when the user saves.
function autoSelectModel(models) {
  const current = form.elements.model.value;
  if (!models.length || models.some(model => model.id === current)) return;
  if (current && modelPicked) return;
  form.elements.model.value = models[0].id;
  renderActiveMeta();
}

async function loadModels() {
  const sequence = ++modelSequence, provider = form.elements.provider.value;
  document.querySelector('#models').replaceChildren();
  providerHint();
  if (!form.elements.serverToken.value) return;
  if (provider === 'chatgpt' && !serviceConfig?.oauth?.connected) return;
  if (['openai', 'deepseek'].includes(provider) && !serviceConfig?.providers?.[provider]?.configured) return;
  try {
    const { models } = await rpc({ action: 'models', provider });
    if (sequence !== modelSequence || provider !== form.elements.provider.value) return;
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
  if (!form.elements.serverToken.value) {
    rejected = false;
    renderMainAction();
    setConnection('disconnected', '未连接');
    providerHint();
    return;
  }
  setConnection('checking', '');
  try {
    const config = await rpc({ action: 'config' });
    if (sequence !== connectionSequence) return;
    serviceConfig = config;
    rejected = false;
    setConnection('connected', '已连接');
    renderMainAction();
    await loadModels();
  } catch (error) {
    if (sequence !== connectionSequence) return;
    setConnection('error', error.message);
    rejected = error.status === 401 || error.status === 403;
    renderMainAction();
    providerHint();
  }
}

// Only local storage gates the buttons. The service check runs on its own and may hang.
const ready = chrome.storage.local.get(null).then(stored => {
  const config = { ...LocalLensCore.defaults, serverToken: '', ...stored };
  for (const [key, value] of Object.entries(config)) if (form.elements[key]) form.elements[key].value = value;
  Object.assign(saved, { serverUrl: config.serverUrl, serverToken: config.serverToken, provider: config.provider, model: config.model });
  // Installs from before the flag existed count a non-default stored model as picked by hand.
  savedModels = { ...stored.savedModels };
  if (!savedModels[config.provider] && config.model) {
    savedModels[config.provider] = { model: config.model, picked: stored.modelPicked ?? config.model !== providerModels[config.provider] };
  }
  modelPicked = stored.modelPicked ?? (Boolean(stored.model) && stored.model !== providerModels[config.provider]);
  renderMainAction();
  renderActiveMeta();
  refreshConnection();
});

form.elements.model.addEventListener('input', () => { modelPicked = true; renderActiveMeta(); });
form.elements.targetLanguage.addEventListener('input', renderActiveMeta);
form.elements.provider.addEventListener('change', () => {
  const provider = form.elements.provider.value, remembered = savedModels[provider];
  form.elements.model.value = remembered?.model || providerModels[provider] || '';
  form.elements.askModel.value = '';
  modelPicked = Boolean(remembered?.picked);
  form.elements.model.placeholder = '翻译模型';
  loadModels();
});

async function connect() {
  const base = LocalLensCore.serverBase(form.elements.serverUrl.value);
  const update = { serverUrl: base };
  if (saved.serverUrl !== base) { update.serverToken = ''; form.elements.serverToken.value = ''; }
  await chrome.storage.local.set(update);
  Object.assign(saved, update);
  renderMainAction();
  await chrome.tabs.create({ url: base + '/connect.html#' + new URLSearchParams({ extension: chrome.runtime.id }) });
}

document.querySelector('#connect').onclick = async () => { try { await ready; await connect(); } catch (error) { setStatus(error.message, 'error'); } };
document.querySelector('#refresh-models').onclick = () => loadModels();
document.querySelector('#use-chatgpt').onclick = () => { form.elements.provider.value = 'chatgpt'; form.elements.provider.dispatchEvent(new Event('change')); };
document.querySelector('#manage').onclick = () => { try { chrome.tabs.create({ url: LocalLensCore.serverBase(form.elements.serverUrl.value) }); } catch (error) { setStatus(error.message, 'error'); } };

// The save button is type=button, so the browser does not validate the form on its own.
function validateForm() {
  const invalid = Array.from(form.elements).find(element => element.willValidate && !element.checkValidity());
  if (!invalid) return;
  for (let details = invalid.closest('details'); details; details = details.parentElement?.closest('details')) {
    details.open = true;
  }
  invalid.focus();
  throw Error(invalid.validationMessage || '填写完整设置后重试');
}

async function saveSettings(openAfter) {
  await ready;
  validateForm();
  const config = Object.fromEntries(new FormData(form));
  config.serverUrl = LocalLensCore.serverBase(config.serverUrl);
  // A new address invalidates the old credential, but a code typed in this same save stays.
  if (config.serverUrl !== saved.serverUrl && config.serverToken === saved.serverToken) {
    config.serverToken = '';
    form.elements.serverToken.value = '';
  }
  if (config.serverToken && !config.model.trim()) throw Error('未填写模型名称。选择或输入后重试。');
  config.modelPicked = modelPicked;
  const nextModels = { ...savedModels, [config.provider]: { model: config.model, picked: modelPicked } };
  await chrome.storage.local.set({ ...config, savedModels: nextModels });
  savedModels = nextModels;
  const connectionChanged = config.serverUrl !== saved.serverUrl || config.serverToken !== saved.serverToken;
  Object.assign(saved, { serverUrl: config.serverUrl, serverToken: config.serverToken, provider: config.provider, model: config.model });
  renderMainAction();
  renderActiveMeta();
  if (connectionChanged) refreshConnection();
  if (!openAfter) { setStatus('已保存'); return; }
  if (!config.serverToken) { await connect(); return; }
  await LocalLensEntry.open(chrome, { command: 'open' });
  window.close();
}

// The page translation reads the stored model. When the form shows another one (picked from the
// catalog but never saved, or under a provider switched in the form), store what is shown,
// so the page uses the provider and model the user sees.
async function storeShownModel() {
  const model = form.elements.model.value.trim(), provider = form.elements.provider.value;
  if (!model || (model === saved.model && provider === saved.provider)) return;
  const nextModels = { ...savedModels, [provider]: { model, picked: modelPicked } };
  const changes = { provider, model, modelPicked, savedModels: nextModels };
  // A provider switched in the form also changes the question model, which follows the new provider.
  if (provider !== saved.provider) changes.askModel = form.elements.askModel.value.trim();
  await chrome.storage.local.set(changes);
  savedModels = nextModels;
  saved.provider = provider;
  saved.model = model;
}

mainAction.onclick = async () => {
  try {
    await ready;
    if (needsConnect()) { await connect(); return; }
    await storeShownModel();
    await LocalLensEntry.open(chrome, { command: 'translatePage' });
    window.close();
  } catch (error) { setStatus(error.message, 'error'); }
};

document.querySelector('#save-settings').onclick = async () => {
  try { await saveSettings(false); } catch (error) { setStatus(error.message, 'error'); }
};

form.onsubmit = async event => {
  event.preventDefault();
  try { await saveSettings(true); } catch (error) { setStatus(error.message, 'error'); }
};
