import {randomBytes, randomUUID, createHash, createPublicKey, verify} from 'node:crypto';
import {ServiceError} from './providers.js';
import {fetchModelJSON, modelEntries} from './models.js';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const TOKEN_URL = ISSUER + '/api/accounts/oauth/token';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const REQUIRED_SCOPES = ['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'];
const STATE_LIFETIME = 10 * 60 * 1000;
const MAX_STREAM_SIZE = 4 * 1024 * 1024;

function failure(message, status = 400) {
  return new ServiceError(status, message);
}

// This module has no filesystem or logging access. The application owns private storage.
export function createOAuth({store, fetchImpl = fetch, redirectUri = 'http://127.0.0.1:47821/api/oauth/callback', now = Date.now, timeoutMs = 60000}) {
  const callback = new URL(redirectUri);
  if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.pathname !== '/api/oauth/callback' || callback.search || callback.hash || callback.username || callback.password) {
    throw failure('OAuth 回调必须使用本机 127.0.0.1。');
  }
  let pending = null;
  let refreshPromise = null;
  let generation = 0;
  let attemptGeneration = 0;
  let sessionController = new AbortController();

  function record() { return store.getOAuth() || {}; }
  function assertCurrent(version) {
    if (version !== generation) throw failure('登录状态已改变，请重试。', 409);
  }
  async function request(url, options = {}) {
    try {
      return await fetchImpl(url, {...options, redirect: 'error', signal: AbortSignal.any([sessionController.signal, options.signal || AbortSignal.timeout(timeoutMs)])});
    } catch {
      throw failure('无法连接 OpenAI，请检查网络后重试。', 502);
    }
  }
  async function jsonRequest(url, options) {
    const response = await request(url, options);
    if (!response.ok) throw failure('OpenAI 授权请求失败，请重新登录。', 502);
    try { return await response.json(); } catch { throw failure('OpenAI 授权响应格式无效。', 502); }
  }
  async function discovery() {
    const config = await jsonRequest(ISSUER + '/.well-known/openid-configuration');
    if (config.issuer !== ISSUER) throw failure('OpenAI 身份配置无效。', 502);
    for (const key of ['jwks_uri', 'revocation_endpoint']) {
      const endpoint = new URL(config[key]);
      if (endpoint.origin !== ISSUER || endpoint.username || endpoint.password) throw failure('OpenAI 身份配置无效。', 502);
    }
    return config;
  }
  async function validateIdToken(token, clientId, nonce, subject) {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) throw new Error();
      const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit) throw new Error();
      const config = await discovery();
      const jwks = await jsonRequest(config.jwks_uri);
      const jwk = jwks.keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
      if (!jwk || !verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')), createPublicKey({key: jwk, format: 'jwk'}), Buffer.from(parts[2], 'base64url'))) throw new Error();
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      const seconds = now() / 1000;
      if (claims.iss !== ISSUER || !audiences.includes(clientId) || (audiences.length > 1 && claims.azp !== clientId) || (claims.azp && claims.azp !== clientId) || !Number.isFinite(claims.exp) || claims.exp <= seconds || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > seconds)) || typeof claims.sub !== 'string' || !claims.sub || (nonce && claims.nonce !== nonce) || (subject && claims.sub !== subject)) throw new Error();
      return claims;
    } catch {
      throw failure('ChatGPT 身份验证失败，请重新登录。');
    }
  }
  function tokenRecord(tokens, previous, identity) {
    const scopes = typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : [];
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || typeof tokens.refresh_token !== 'string' || !tokens.refresh_token || tokens.token_type?.toLowerCase() !== 'bearer' || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) {
      throw failure('OpenAI 凭据响应不完整，请重新登录。');
    }
    if (!REQUIRED_SCOPES.every(scope => scopes.includes(scope))) throw failure('尚未授权使用 ChatGPT 套餐，请重新登录并允许套餐使用。');
    return {...previous, subject: identity.sub, email: typeof identity.email === 'string' ? identity.email : previous.email,
      issuer: ISSUER, access_token: tokens.access_token, refresh_token: tokens.refresh_token,
      id_token: tokens.id_token || previous.id_token, token_type: 'Bearer', scopes,
      expires_at: now() + tokens.expires_in * 1000};
  }
  async function exchange(body) {
    return jsonRequest(TOKEN_URL, {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams(body).toString()});
  }
  function status() {
    const saved = record();
    return {connected: Boolean(saved.access_token && saved.refresh_token), email: saved.email || null};
  }
  async function start() {
    attemptGeneration++;
    pending = null;
    const saved = record();
    if (!saved.ext_agent_host_id) {
      saved.ext_agent_host_id = 'urn:uuid:' + randomUUID();
      store.setOAuth(saved);
    }
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    pending = {state, nonce, verifier, created: now(), version: attemptGeneration, clientId: saved.client_id, subject: saved.subject};
    const url = new URL(ISSUER + '/api/accounts/authorize');
    const params = {client_id: saved.client_id || 'dynamic_agent_client', ext_agent_host_id: saved.ext_agent_host_id,
      response_type: 'code', redirect_uri: redirectUri, scope: SCOPE, resource: RESOURCE, state, nonce,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url')};
    if (!saved.client_id) params.agent_name_hint = 'Local Lens';
    url.search = new URLSearchParams(params).toString();
    return {url: url.href};
  }
  async function handleCallback(query) {
    const attempt = pending;
    if (!attempt || typeof query.state !== 'string' || query.state !== attempt.state) throw failure('OAuth state 无效，请重新登录。');
    pending = null;
    if (now() - attempt.created > STATE_LIFETIME) throw failure('登录已过期，请重新登录。');
    if (query.error) throw failure(query.error === 'access_denied' ? '已取消 ChatGPT 登录。' : 'ChatGPT 登录失败，请重新登录。');
    const clientId = query.client_id || attempt.clientId;
    if (typeof clientId !== 'string' || !clientId || clientId === 'dynamic_agent_client' || (attempt.clientId && clientId !== attempt.clientId) || typeof query.code !== 'string' || !query.code) throw failure('ChatGPT 注册回调不完整或客户端不匹配。');
    const tokens = await exchange({grant_type: 'authorization_code', client_id: clientId, code: query.code, code_verifier: attempt.verifier, redirect_uri: redirectUri, resource: RESOURCE});
    const identity = await validateIdToken(tokens.id_token, clientId, attempt.nonce, attempt.subject);
    if (attempt.version !== attemptGeneration) throw failure('登录尝试已改变，请重试。', 409);
    const connected = tokenRecord(tokens, {...record(), client_id: clientId}, identity);
    store.setOAuth(connected);
    generation++;
    refreshPromise = null;
    sessionController.abort();
    sessionController = new AbortController();
    return {connected: true};
  }
  async function refresh(version) {
    const saved = record();
    const tokens = await exchange({grant_type: 'refresh_token', client_id: saved.client_id, refresh_token: saved.refresh_token, resource: RESOURCE});
    const identity = tokens.id_token ? await validateIdToken(tokens.id_token, saved.client_id, null, saved.subject) : {sub: saved.subject};
    assertCurrent(version);
    const renewed = tokenRecord(tokens, saved, identity);
    store.setOAuth(renewed);
    return renewed.access_token;
  }
  async function getAccessToken() {
    const saved = record();
    if (!saved.access_token || !saved.refresh_token) throw failure('请先使用 Continue with ChatGPT 登录。', 401);
    if (saved.expires_at > now() + 60000) return saved.access_token;
    if (!refreshPromise) {
      const promise = refresh(generation);
      refreshPromise = promise;
      promise.finally(() => { if (refreshPromise === promise) refreshPromise = null; }).catch(() => {});
    }
    return refreshPromise;
  }
  async function logout() {
    generation++;
    attemptGeneration++;
    pending = null;
    refreshPromise = null;
    sessionController.abort();
    sessionController = new AbortController();
    const saved = record();
    // Remove local credentials before network I/O so concurrent requests cannot resume.
    const retained = Object.fromEntries(['ext_agent_host_id', 'client_id', 'subject', 'email', 'issuer'].filter(k => saved[k]).map(k => [k, saved[k]]));
    store.setOAuth(retained);
    let revoked = !saved.refresh_token;
    if (saved.refresh_token) {
      try {
        const config = await discovery();
        const response = await request(config.revocation_endpoint, {method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:saved.refresh_token,token_type_hint:'refresh_token',client_id:saved.client_id}).toString()});
        revoked = response.ok;
      } catch { revoked = false; }
    }
    return {connected: false, revoked, ...(revoked ? {} : {warning:'本机已退出，尚未确认远程撤销。可在 ChatGPT 设置中断开此应用。'})};
  }
  async function models() {
    const version = generation;
    const token = await getAccessToken();
    assertCurrent(version);
    const result = await fetchModelJSON(RESOURCE + '/models', {fetchImpl, timeoutMs, signal:sessionController.signal, headers:{Authorization:'Bearer ' + token}});
    assertCurrent(version);
    if (!Array.isArray(result.models)) throw failure('ChatGPT 模型目录格式无效，请重试或手动填写。', 502);
    return modelEntries(result.models.filter(model => model?.visibility === 'list'), 'slug', 'display_name');
  }
  async function complete({model, messages, json, signal}) {
    const version = generation;
    const token = await getAccessToken();
    assertCurrent(version);
    const response = await request(RESOURCE + '/responses', {method: 'POST', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : undefined,
      headers: {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: JSON.stringify({model, input: messages.map(m => ({role: m.role === 'system' ? 'developer' : m.role, content: m.content})), store: false, stream: true,
        ...(json ? {text: {format: {type: 'json_object'}}} : {})})});
    if (!response.ok || !response.body) throw failure('ChatGPT 请求失败，请检查登录状态、套餐额度及模型。', 502);
    let buffer = '', output = '', completed = false, size = 0;
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > MAX_STREAM_SIZE) throw failure('ChatGPT 响应过大。', 502);
        buffer = (buffer + decoder.decode(chunk, {stream: true})).replace(/\r\n/g, '\n');
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data || data === '[DONE]') continue;
          const event = JSON.parse(data);
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') output += event.delta;
          if (output.length > 150000) throw failure('ChatGPT 响应过大。', 502);
          if (['response.failed', 'response.incomplete', 'error'].includes(event.type)) throw failure('ChatGPT 未完成请求，请检查套餐额度或重试。', 502);
          if (event.type === 'response.completed') completed = true;
        }
      }
    } catch {
      throw failure('ChatGPT 响应未完成，请检查套餐额度或重试。', 502);
    }
    assertCurrent(version);
    if (!completed || !output.trim()) throw failure('ChatGPT 响应未完成，请重试。', 502);
    return output;
  }
  return {status, start, handleCallback, getAccessToken, logout, complete, models};
}
