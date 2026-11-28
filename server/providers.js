export class ServiceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function complete({ provider, model, messages, json = false, jsonSchema, config, oauth, fetchImpl, timeoutMs }) {
  if (provider === 'chatgpt') return oauth.complete({ model, messages, json });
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
  try {
    const response = await fetchImpl(url, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...(!isOllama ? { Authorization: `Bearer ${settings.apiKey}` } : {}) },
      body: JSON.stringify(body)
    });
    if (!response.ok) throw new ServiceError(response.status === 401 || response.status === 403 ? 409 : 502,
      response.status === 401 || response.status === 403 ? '模型授权失败，请检查管理界面的凭据。' : '模型服务请求失败，请检查模型是否可用。');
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
    if (typeof content !== 'string' || !content.trim() || content.length > 150000) throw new ServiceError(502, '模型返回了无效内容。');
    return content;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError(controller.signal.aborted ? 504 : 502,
      controller.signal.aborted ? '模型请求超时，请重试。' : '无法连接模型服务，请检查服务和网络。');
  } finally { clearTimeout(timer); }
}
