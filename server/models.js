import {ServiceError} from './providers.js';

const validName = (value, maximum = 300) => typeof value === 'string' && value.trim().length > 0 && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
export function modelEntries(items, idKey, nameKey = idKey) {
  if (!Array.isArray(items) || items.length > 5000 || items.some(item => !item || !validName(item[idKey], 200) || (item[nameKey] !== undefined && !validName(item[nameKey])))) {
    throw new ServiceError(502, '模型目录格式无效，请重试或手动填写模型名称。');
  }
  return [...new Map(items.map(item => [item[idKey], {id:item[idKey], name:item[nameKey] || item[idKey]}])).values()];
}

export async function fetchModelJSON(url, {fetchImpl = fetch, headers = {}, timeoutMs = 15000, signal} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {method:'GET', headers, redirect:'error', signal:signal ? AbortSignal.any([signal, controller.signal]) : controller.signal});
    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      throw new ServiceError([401,403].includes(response.status) ? 409 : 502,
        [401,403].includes(response.status) ? '模型目录授权失败，请检查登录状态或 API key。' : '无法获取模型目录，请稍后重试或手动填写。');
    }
    const reader = response.body?.getReader();
    if (!reader) throw new ServiceError(502, '模型目录响应无效。');
    let size = 0;
    const chunks = [];
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1000000) { await reader.cancel(); throw new ServiceError(502, '模型目录过大，请手动填写模型名称。'); }
      chunks.push(value);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new ServiceError(502, '模型目录格式无效，请重试或手动填写。');
    return result;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(controller.signal.aborted ? 504 : 502,
      controller.signal.aborted ? '获取模型目录超时，请重试或手动填写。' : '无法读取模型目录，请重试或手动填写。');
  } finally { clearTimeout(timer); }
}

export async function listModels({provider, config, oauth, fetchImpl, timeoutMs}) {
  if (provider === 'chatgpt') return oauth.models();
  const settings = config.providers[provider] || {};
  const local = provider === 'ollama';
  if (!local && !settings.apiKey) throw new ServiceError(409, '请在管理界面配置此服务的 API key。');
  const url = local ? `${settings.baseUrl || 'http://127.0.0.1:11434'}/api/tags` : provider === 'openai' ? 'https://api.openai.com/v1/models' : 'https://api.deepseek.com/models';
  const result = await fetchModelJSON(url, {fetchImpl, timeoutMs, headers:local ? {} : {Authorization:`Bearer ${settings.apiKey}`}});
  return modelEntries(local ? result.models : result.data, local ? 'name' : 'id');
}
