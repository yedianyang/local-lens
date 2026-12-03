const form = document.querySelector('form'), status = document.querySelector('#status');
const connection = document.querySelector('#connection-status'), providerStatus = document.querySelector('#provider-status');
const mainAction = document.querySelector('#open-reader'), providerAction = document.querySelector('#provider-action');
const refreshButton = document.querySelector('#refresh-models'), drawer = document.querySelector('#settings-drawer');
const providerSelect = form.elements.provider;
const SERVICE_TIMEOUT = 5000;
const NO_MODELS = '未读取到模型。刷新或手动填写。';
const providerModels = { ollama: 'qwen3:4b', deepseek: 'deepseek-chat', openai: 'gpt-4.1-mini', chatgpt: '' };
const builtinNames = { ollama: 'Ollama', chatgpt: 'ChatGPT', deepseek: 'DeepSeek', openai: 'OpenAI' };
const cloudProviders = new Set(['chatgpt', 'openai', 'deepseek']);
// Menu values are what storage and the reader use. English keeps its old stored value.
const languages = [['简体中文', '简体中文'], ['繁体中文', '繁体中文'], ['English', '英语'], ['日语', '日语'], ['韩语', '韩语'], ['法语', '法语'], ['西班牙语', '西班牙语'], ['德语', '德语']];
const languageSelect = form.elements.targetLanguage, customLanguage = form.elements.customLanguage;
let serviceConfig = null, connectionSequence = 0, modelPicked = false;
// The service address whose catalog listed the model in the field, or '' when no catalog confirmed it.
let modelBase = '';
// True while the main action shows its progress text.
let opening = false;
// The service refused the credential, or the service does not answer.
let rejected = false, offline = false;
// The model last saved for each provider: { [provider]: { model, picked, catalogBase? } }.
let savedModels = {};
// What chrome.storage.local holds. It changes only after storage accepted a write.
const saved = {
  serverUrl: LocalLensCore.defaults.serverUrl, serverToken: '', provider: LocalLensCore.defaults.provider,
  model: LocalLensCore.defaults.model, modelPicked: false, targetLanguage: LocalLensCore.defaults.targetLanguage
};
// Nothing is written before storage has been read, or the defaults would replace the saved settings.
let loaded = false;
// The popup does one thing at a time. While a save or a catalog read runs, every control that could
// start another one is disabled, because interleaved writes and catalog reads mismatch the settings.
// Reading the service configuration does not lock anything.
let busy = false;
const settingFields = ['provider', 'model', 'targetLanguage', 'customLanguage', 'serverUrl'];
function setLocked(locked) {
  for (const name of settingFields) form.elements[name].disabled = locked;
  refreshButton.disabled = locked;
  mainAction.disabled = locked;
}
setLocked(true);
mainAction.disabled = false;

// Runs one task with the controls locked. Resolves to undefined without running when another task runs.
async function exclusive(task) {
  if (busy || !loaded) return undefined;
  busy = true;
  setLocked(true);
  try {
    return await task();
  } finally {
    busy = false;
    setLocked(false);
  }
}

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

// The menu lists the common languages, plus the stored one when it is not among them.
function renderLanguages(selected = languageSelect.value) {
  const entries = languages.some(([value]) => value === selected) || !selected ? languages : [...languages, [selected, selected]];
  languageSelect.replaceChildren(...entries.map(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  languageSelect.value = selected;
}
renderLanguages(LocalLensCore.defaults.targetLanguage);

// Before the first answer the list shows the four built-in services. After it, the configured services
// the server knows, custom ones included. The selected service always stays, configured or not.
function renderProviders(selected = providerSelect.value) {
  const listed = Object.entries(serviceConfig?.providers || {});
  const entries = listed.length
    ? listed.filter(([id]) => id === selected || !providerNeed(id)).map(([id, item]) => [id, item?.name || builtinNames[id] || id])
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
  if (opening) return;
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

// Under the menus: the cloud tag, and what the selected service still needs. In the settings: the account.
function providerHint() {
  const provider = providerSelect.value;
  const need = providerNeed(provider);
  providerStatus.textContent = need?.text || '';
  if (need) providerStatus.dataset.tone = 'warn';
  else delete providerStatus.dataset.tone;
  providerAction.hidden = !need;
  providerAction.textContent = need?.action || '';
  const cloud = isCloud(provider);
  document.querySelector('#provider-cloud').hidden = !cloud;
  // A hidden tag still counts in a description, so the menu points to it only while it shows.
  if (cloud) providerSelect.setAttribute('aria-describedby', 'provider-cloud');
  else providerSelect.removeAttribute('aria-describedby');
  const account = provider === 'chatgpt' && serviceConfig?.oauth?.connected;
  document.querySelector('#provider-account').textContent = account ? (serviceConfig.oauth.email ? `${serviceConfig.oauth.email} 已登录` : '已登录') : '';
}

// Writes the changes and, once storage accepted them, records them as saved.
async function store(changes) {
  await chrome.storage.local.set(changes);
  const { savedModels: models, ...values } = changes;
  Object.assign(saved, values);
  if (models) savedModels = models;
}

// Saves the provider in the menu together with the model in the field, in one write.
async function saveSelection() {
  const provider = providerSelect.value, model = form.elements.model.value.trim();
  const record = { model, picked: modelPicked, ...(modelBase ? { catalogBase: modelBase } : {}) };
  if (provider === saved.provider && model === saved.model && modelPicked === saved.modelPicked && savedModels[provider]?.catalogBase === record.catalogBase) return;
  await store({ provider, model, modelPicked, savedModels: { ...savedModels, [provider]: record } });
}

// What the provider menu shows; a change made while a task runs is drawn back to it.
let shownProvider = null;

// The service address the catalog confirmed for this provider's model, or '' when nobody confirmed it.
function catalogBaseFor(provider, model) {
  const record = savedModels[provider];
  return model && record?.model === model ? record.catalogBase || '' : '';
}

// Shows the stored provider and model again, after a switch or a save failed.
function restoreSelection() {
  renderProviders(saved.provider);
  shownProvider = saved.provider;
  form.elements.model.value = saved.model;
  modelPicked = saved.modelPicked;
  modelBase = catalogBaseFor(saved.provider, saved.model);
  document.querySelector('#models').replaceChildren();
  providerHint();
}

// A selection that could not be saved: the stored choice shows again with the error.
function failSelection(error) {
  restoreSelection();
  setStatus(error.message, 'error');
}

// A new service whose catalog gave no model stays in the menu unsaved. The settings open, and the model
// typed there is saved together with this service. The caller focuses the field once it is unlocked.
function awaitModel(error) {
  setStatus(error.message, 'error');
  // The catalog was just read, so the toggle this opening fires reads none.
  if (!drawer.open) skipNextToggle = true;
  drawer.open = true;
}
let skipNextToggle = false;

// True when the menu shows a service that storage does not hold yet.
function unsavedProvider() {
  return providerSelect.value !== saved.provider;
}

// A hand-picked model, or one a catalog of the current service listed, needs no catalog read.
function modelConfirmed() {
  const model = form.elements.model.value.trim();
  return Boolean(model) && (modelPicked || modelBase === saved.serverUrl);
}

function showCatalog(models) {
  document.querySelector('#models').replaceChildren(...models.map(model => {
    const option = document.createElement('option');
    option.value = model.id;
    option.label = model.name;
    return option;
  }));
}

// Reads the catalog for the provider in the menu and puts the model it confirms in the field:
// the current one when listed or hand-picked, else the first entry. Throws when it cannot.
async function confirmFromCatalog() {
  const provider = providerSelect.value, base = saved.serverUrl, token = saved.serverToken;
  if (!token) throw Error('未连接');
  const need = providerNeed(provider);
  if (need) throw Error(need.text);
  document.querySelector('#models').replaceChildren();
  const { models = [] } = await rpc({ action: 'models', provider }) || {};
  // Pairing in another tab can change the service while the catalog is read.
  if (base !== saved.serverUrl || token !== saved.serverToken) throw Error('本机服务已更换，请重试。');
  showCatalog(models);
  const current = form.elements.model.value.trim();
  if (models.some(model => model.id === current)) {
    modelBase = base;
  } else if (!(current && modelPicked)) {
    if (!models.length) throw Error(NO_MODELS);
    form.elements.model.value = models[0].id;
    modelPicked = false;
    modelBase = base;
  }
  if (!models.length) setStatus(NO_MODELS, 'error');
}

// The catalog for the stored provider, read when the settings open or on refresh.
function loadModels() {
  return exclusive(async () => {
    try {
      await confirmFromCatalog();
    } catch (error) {
      if (unsavedProvider()) setStatus(error.message, 'error');
      else failSelection(error);
      return;
    }
    try { await saveSelection(); } catch (error) { failSelection(error); }
  });
}

async function refreshConnection() {
  const sequence = ++connectionSequence;
  serviceConfig = null;
  rejected = false;
  offline = false;
  setStatus('');
  renderProviders();
  providerHint();
  if (!saved.serverToken) {
    renderMainAction();
    setConnection('disconnected', '未连接');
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
    providerHint();
    if (drawer.open) loadModels();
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
  for (const key of ['serverUrl', 'model']) form.elements[key].value = config[key];
  renderLanguages(config.targetLanguage);
  Object.assign(saved, { serverUrl: config.serverUrl, serverToken: config.serverToken, provider: config.provider, model: config.model, targetLanguage: config.targetLanguage });
  // Installs from before the flag existed count a non-default stored model as picked by hand.
  savedModels = { ...stored.savedModels };
  if (!savedModels[config.provider] && config.model) {
    savedModels[config.provider] = { model: config.model, picked: stored.modelPicked ?? config.model !== providerModels[config.provider] };
  }
  modelPicked = stored.modelPicked ?? (Boolean(stored.model) && stored.model !== providerModels[config.provider]);
  saved.modelPicked = modelPicked;
  modelBase = catalogBaseFor(config.provider, config.model);
  renderProviders(config.provider);
  providerHint();
  renderMainAction();
  loaded = true;
  setLocked(false);
  refreshConnection();
}).catch(error => setStatus(error.message, 'error'));

// A model typed by hand is confirmed, so it is saved together with the provider in the menu.
// A blank model is never written.
form.elements.model.addEventListener('change', () => {
  if (busy) return;
  const model = form.elements.model.value.trim();
  if (!model) { form.elements.model.value = unsavedProvider() ? '' : saved.model; return; }
  modelPicked = true;
  modelBase = '';
  exclusive(async () => {
    try { await saveSelection(); } catch (error) { failSelection(error); }
  });
});

// Saves one language. A failed write shows the stored language again.
function saveLanguage(language) {
  return exclusive(async () => {
    if (language === saved.targetLanguage) return;
    try { await store({ targetLanguage: language }); } catch (error) {
      renderLanguages(saved.targetLanguage);
      setStatus(error.message, 'error');
    }
  });
}
languageSelect.addEventListener('change', () => {
  if (busy) { renderLanguages(saved.targetLanguage); return; }
  saveLanguage(languageSelect.value);
});
// Another language typed in the settings joins the menu and is saved. An empty entry changes nothing.
customLanguage.addEventListener('change', () => {
  const language = customLanguage.value.trim();
  customLanguage.value = '';
  if (busy || !language) return;
  renderLanguages(language);
  saveLanguage(language);
});
form.addEventListener('submit', event => event.preventDefault());

// A new provider is saved with its model in one write. A model nobody confirmed is checked against the
// catalog first; when the catalog gives none, the service waits unsaved for a typed model. A catalog read
// only because the settings are open does not stop a confirmed model. A failed write shows the stored choice.
providerSelect.addEventListener('focus', () => { shownProvider = providerSelect.value; });
providerSelect.addEventListener('change', () => {
  if (busy) { renderProviders(shownProvider ?? saved.provider); providerHint(); return; }
  exclusive(async () => {
    const provider = providerSelect.value, remembered = savedModels[provider];
    form.elements.model.value = remembered?.model || providerModels[provider] || '';
    modelPicked = Boolean(remembered?.picked);
    modelBase = catalogBaseFor(provider, form.elements.model.value);
    setStatus('');
    providerHint();
    if (!modelConfirmed() || drawer.open) {
      try {
        await confirmFromCatalog();
      } catch (error) {
        if (!modelConfirmed()) { awaitModel(error); return true; }
        setStatus(error.message, 'error');
      }
    }
    try { await saveSelection(); } catch (error) { failSelection(error); }
    return false;
  }).then(waiting => { if (waiting) form.elements.model.focus(); });
  shownProvider = providerSelect.value;
});

// A new address starts without a credential, because a credential belongs to one service.
// A failed write shows the stored address again; submitting it again retries.
form.elements.serverUrl.addEventListener('change', () => {
  if (busy) { form.elements.serverUrl.value = saved.serverUrl; return; }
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
  exclusive(async () => {
    try {
      await store({ serverUrl: base, serverToken: '' });
    } catch (error) {
      form.elements.serverUrl.value = saved.serverUrl;
      setStatus(error.message, 'error');
      return;
    }
    refreshConnection();
  });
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

refreshButton.onclick = () => { setStatus(''); return loadModels(); };
drawer.addEventListener('toggle', () => {
  if (skipNextToggle) { skipNextToggle = false; return; }
  if (drawer.open) loadModels();
});
providerAction.onclick = () => {
  try { openManagement(providerSelect.value); } catch (error) { setStatus(error.message, 'error'); }
};
document.querySelector('#manage').onclick = () => {
  try { openManagement(); } catch (error) { setStatus(error.message, 'error'); }
};

// Opening confirms the model (reading the catalog when needed), saves it, checks the pairing and then
// opens the reader. The button shows its progress and every other control stays locked meanwhile.
mainAction.onclick = async () => {
  if (busy) return;
  if (!loaded) await ready;
  if (busy) return;
  if (needsConnect()) { await connect().catch(error => setStatus(error.message, 'error')); return; }
  if (offline) { await refreshConnection(); return; }
  await exclusive(async () => {
    opening = true;
    mainAction.textContent = '正在打开…';
    mainAction.setAttribute('aria-busy', 'true');
    try {
      if (!modelConfirmed()) await confirmFromCatalog();
      await saveSelection();
      if (needsConnect()) { await connect(); return; }
      await LocalLensEntry.open(chrome, { command: 'translatePage' });
      window.close();
    } catch (error) {
      setStatus(error.message, 'error');
    } finally {
      opening = false;
      mainAction.removeAttribute('aria-busy');
      renderMainAction();
    }
  });
};
