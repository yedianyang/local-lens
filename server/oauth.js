import {randomBytes, randomUUID, createHash, createPublicKey, verify} from 'node:crypto';
import {ServiceError} from './errors.js';
import {fetchModelJSON, modelEntries} from './models.js';

const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const TOKEN_URL = ISSUER + '/api/accounts/oauth/token';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const REQUIRED_SCOPES = ['openid', 'resource.invoke', 'chatgpt.tokens.use.direct'];
const STATE_LIFETIME = 10 * 60 * 1000;
const MAX_STREAM_SIZE = 4 * 1024 * 1024;
const MAX_OUTPUT_LENGTH = 150000;
const MAX_JSON_SIZE = 256 * 1024;
const CLOCK_SKEW_SECONDS = 60;
const DEFAULT_REFRESH_LIFETIME_SECONDS = 300;
const RETAINED_FIELDS = ['ext_agent_host_id', 'client_id', 'subject', 'email', 'issuer'];

const KNOWN_ERROR_CODES = new Set(['invalid_grant', 'invalid_client', 'invalid_request', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope', 'access_denied', 'server_error', 'temporarily_unavailable']);
function errorCodeLabel(code) { return typeof code === 'string' && KNOWN_ERROR_CODES.has(code) ? code : '其他'; }
function failure(message, status = 400) {
  return new ServiceError(status, message);
}

async function readLimitedJSON(response) {
  const reader = response.body?.getReader();
  if (!reader) throw failure('OpenAI 授权响应格式无效。', 502);
  const chunks = [];
  let size = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_JSON_SIZE) {
      await reader.cancel().catch(() => {});
      throw failure('OpenAI 授权响应过大。', 502);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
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
  let lastError = null;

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
  // step names the request in the error, so a failed login says where it stopped. The status and
  // the OAuth error code (for example invalid_grant) are not secret and make the cause findable.
  async function jsonRequest(url, options, step) {
    const response = await request(url, options);
    if (!response.ok) {
      let code = null;
      try { code = (await readLimitedJSON(response))?.error; } catch {}
      const detail = [step, `上游状态 ${response.status}`, typeof code === 'string' && code ? errorCodeLabel(code) : ''].filter(Boolean).join('，');
      // Only the token endpoint's invalid_grant is acted on; callers ignore this flag elsewhere.
      throw Object.assign(failure(`OpenAI 授权请求失败（${detail}），请重新登录。`, 502), {invalidGrant: code === 'invalid_grant'});
    }
    let result;
    try {
      result = await readLimitedJSON(response);
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      throw failure('OpenAI 授权响应格式无效。', 502);
    }
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw failure('OpenAI 授权响应格式无效。', 502);
    return result;
  }
  async function discovery() {
    const config = await jsonRequest(ISSUER + '/.well-known/openid-configuration', undefined, '读取身份配置');
    if (config.issuer !== ISSUER) throw failure('OpenAI 身份配置无效。', 502);
    for (const key of ['jwks_uri', 'revocation_endpoint']) {
      const endpoint = new URL(config[key]);
      if (endpoint.origin !== ISSUER || endpoint.username || endpoint.password) throw failure('OpenAI 身份配置无效。', 502);
    }
    return config;
  }
  async function validateIdToken(token, clientId, nonce) {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) throw new Error();
      const header = JSON.parse(Buffer.from(parts[0], 'base64url'));
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit) throw new Error();
      const config = await discovery();
      const jwks = await jsonRequest(config.jwks_uri, undefined, '读取签名密钥');
      const jwk = jwks.keys.find(k => k.kid === header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
      if (!jwk || !verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')), createPublicKey({key: jwk, format: 'jwk'}), Buffer.from(parts[2], 'base64url'))) throw new Error();
      const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
      const seconds = now() / 1000;
      if (claims.iss !== ISSUER || !audiences.includes(clientId) || (audiences.length > 1 && claims.azp !== clientId) || (claims.azp && claims.azp !== clientId)) throw new Error();
      if (!Number.isFinite(claims.exp) || claims.exp <= seconds - CLOCK_SKEW_SECONDS) throw new Error();
      if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > seconds + CLOCK_SKEW_SECONDS)) throw new Error();
      if (typeof claims.sub !== 'string' || !claims.sub || (nonce && claims.nonce !== nonce)) throw new Error();
      return claims;
    } catch {
      throw failure('ChatGPT 身份验证失败，请重新登录。');
    }
  }
  // Pass the saved record when refreshing: RFC 6749 section 6 lets a refresh response omit
  // refresh_token, scope and expires_in. A first login must return all of them.
  function tokenFields(tokens, previous = null) {
    const omitted = field => previous !== null && tokens[field] === undefined;
    const refreshToken = omitted('refresh_token') ? previous.refresh_token : tokens.refresh_token;
    const lifetime = omitted('expires_in') ? DEFAULT_REFRESH_LIFETIME_SECONDS : tokens.expires_in;
    const scopes = omitted('scope') ? previous.scopes
      : typeof tokens.scope === 'string' ? tokens.scope.split(/\s+/).filter(Boolean) : [];
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || typeof refreshToken !== 'string' || !refreshToken
      || typeof tokens.token_type !== 'string' || tokens.token_type.toLowerCase() !== 'bearer' || !Number.isFinite(lifetime) || lifetime <= 0) {
      throw failure('OpenAI 凭据响应不完整，请重新登录。');
    }
    if (!Array.isArray(scopes) || !REQUIRED_SCOPES.every(scope => scopes.includes(scope))) throw failure('尚未授权使用 ChatGPT 套餐，请重新登录并允许套餐使用。');
    return {access_token: tokens.access_token, refresh_token: refreshToken, token_type: 'Bearer', scopes, expires_at: now() + lifetime * 1000};
  }
  // Keep the client registration and the bound account so a later sign-in reuses them.
  function clearTokens() {
    const saved = record();
    store.setOAuth(Object.fromEntries(RETAINED_FIELDS.filter(k => saved[k]).map(k => [k, saved[k]])));
  }
  function boundAccountMessage() {
    const email = record().email;
    return email ? `已绑定 ChatGPT 账户 ${email}。请使用该账户登录，或先解除绑定。`
      : '已绑定其他 ChatGPT 账户。请使用原账户登录，或先解除绑定。';
  }
  async function exchange(body) {
    return jsonRequest(TOKEN_URL, {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body: new URLSearchParams(body).toString()}, '换取令牌');
  }
  function status() {
    const saved = record();
    // A refresh token alone counts as connected: the next request obtains a usable access token.
    const connected = Boolean(saved.refresh_token);
    return {connected, email: saved.email || null, boundEmail: !connected && saved.email ? saved.email : null, lastError};
  }
  async function start() {
    attemptGeneration++;
    lastError = null;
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
  // The failure reason is kept for the management page and the callback page. It is not secret.
  async function handleCallback(query) {
    // Only a callback that matches the pending attempt may write lastError, and only while that attempt is still the latest.
    const attempt = pending;
    // An expired attempt is stale too: its failure is not recorded.
    const matched = Boolean(attempt) && typeof query.state === 'string' && query.state === attempt.state && now() - attempt.created <= STATE_LIFETIME;
    try {
      const result = await finishCallback(query);
      lastError = null;
      return result;
    } catch (error) {
      if (!matched || attempt.version !== attemptGeneration) throw error;
      lastError = error instanceof ServiceError ? error.message : 'ChatGPT 登录失败，请重新登录。';
      throw error;
    }
  }
  async function finishCallback(query) {
    const attempt = pending;
    if (!attempt || typeof query.state !== 'string' || query.state !== attempt.state) throw failure('OAuth state 无效，请重新登录。');
    pending = null;
    if (now() - attempt.created > STATE_LIFETIME) throw failure('登录已过期，请重新登录。');
    if (query.error) throw failure(query.error === 'access_denied' ? '已取消 ChatGPT 登录。' : `ChatGPT 登录失败（${errorCodeLabel(query.error)}），请重新登录。`);
    const clientId = query.client_id || attempt.clientId;
    if (typeof clientId !== 'string' || !clientId || clientId === 'dynamic_agent_client' || (attempt.clientId && clientId !== attempt.clientId) || typeof query.code !== 'string' || !query.code) throw failure('ChatGPT 注册回调不完整或客户端不匹配。');
    const tokens = await exchange({grant_type: 'authorization_code', client_id: clientId, code: query.code, code_verifier: attempt.verifier, redirect_uri: redirectUri, resource: RESOURCE});
    const identity = await validateIdToken(tokens.id_token, clientId, attempt.nonce);
    if (attempt.version !== attemptGeneration) throw failure('登录尝试已改变，请重试。', 409);
    if (attempt.subject && identity.sub !== attempt.subject) throw failure(boundAccountMessage(), 409);
    const fields = tokenFields(tokens);
    const saved = record();
    store.setOAuth({...saved, client_id: clientId, subject: identity.sub, email: typeof identity.email === 'string' ? identity.email : saved.email,
      issuer: ISSUER, id_token: tokens.id_token, ...fields});
    generation++;
    refreshPromise = null;
    sessionController.abort();
    sessionController = new AbortController();
    return {connected: true};
  }
  async function refresh(version) {
    const saved = record();
    let tokens;
    try {
      tokens = await exchange({grant_type: 'refresh_token', client_id: saved.client_id, refresh_token: saved.refresh_token, resource: RESOURCE});
    } catch (error) {
      if (!error.invalidGrant) throw error;
      assertCurrent(version);
      if (record().refresh_token === saved.refresh_token) clearTokens();
      throw failure('ChatGPT 登录已失效，请重新登录。', 401);
    }
    // No await between this check and the writes below, so logout or a new login cannot be overwritten.
    assertCurrent(version);
    const fields = tokenFields(tokens, saved);
    // A present but invalid id_token (null, empty, wrong type) is not the same as an omitted one.
    if (!Object.hasOwn(tokens, 'id_token')) {
      store.setOAuth({...record(), ...fields});
      return fields.access_token;
    }
    // Save the rotated refresh token before verifying the ID token. The new access token is
    // not saved until verification succeeds, so the next request refreshes again.
    const {access_token, expires_at, ...withoutAccess} = record();
    store.setOAuth({...withoutAccess, refresh_token: fields.refresh_token});
    let identity;
    try {
      identity = await validateIdToken(tokens.id_token, saved.client_id, null);
    } catch {
      assertCurrent(version);
      throw failure('无法验证 ChatGPT 身份，请稍后重试。', 502);
    }
    assertCurrent(version);
    if (saved.subject && identity.sub !== saved.subject) {
      clearTokens();
      throw failure('ChatGPT 返回的账户与已绑定的账户不一致，已清除本机登录，请重新登录。', 401);
    }
    const current = record();
    store.setOAuth({...current, ...fields, subject: identity.sub, id_token: tokens.id_token,
      email: typeof identity.email === 'string' ? identity.email : current.email});
    return fields.access_token;
  }
  function abortError(signal) {
    return signal.reason instanceof Error ? signal.reason : Object.assign(new Error('请求已取消。'), {name: 'AbortError'});
  }
  async function getAccessToken(signal) {
    if (signal?.aborted) throw abortError(signal);
    const saved = record();
    if (!saved.refresh_token) throw failure('请先使用 Continue with ChatGPT 登录。', 401);
    if (saved.access_token && saved.expires_at > now() + 60000) return saved.access_token;
    if (!refreshPromise) {
      const promise = refresh(generation);
      refreshPromise = promise;
      promise.finally(() => { if (refreshPromise === promise) refreshPromise = null; }).catch(() => {});
    }
    if (!signal) return refreshPromise;
    // The shared refresh keeps running when this caller aborts; only this caller stops waiting.
    const shared = refreshPromise;
    let onAbort;
    const aborted = new Promise((_, reject) => { onAbort = () => reject(abortError(signal)); signal.addEventListener('abort', onAbort, {once: true}); });
    try { return await Promise.race([shared, aborted]); } finally { signal.removeEventListener('abort', onAbort); aborted.catch(() => {}); }
  }
  async function endSession(clearLocal) {
    lastError = null;
    generation++;
    attemptGeneration++;
    pending = null;
    refreshPromise = null;
    sessionController.abort();
    sessionController = new AbortController();
    const saved = record();
    // Remove local credentials before network I/O so concurrent requests cannot resume.
    clearLocal();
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
  function logout() { return endSession(clearTokens); }
  // Unbinding forgets the account and the client registration. Only the host id stays.
  function unbind() {
    return endSession(() => {
      const hostId = record().ext_agent_host_id;
      store.setOAuth(hostId ? {ext_agent_host_id: hostId} : {});
    });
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
    const token = await getAccessToken(signal);
    assertCurrent(version);
    if (signal?.aborted) throw abortError(signal);
    const response = await request(RESOURCE + '/responses', {method: 'POST', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : undefined,
      headers: {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: JSON.stringify({model, input: messages.map(m => ({role: m.role === 'system' ? 'developer' : m.role, content: m.content})), store: false, stream: true,
        ...(json ? {text: {format: {type: 'json_object'}}} : {})})});
    if (!response.ok) {
      try { await response.body?.cancel(); } catch {}
      const code = response.status;
      const error = code === 429 ? failure('ChatGPT 套餐额度已用完或请求过于频繁（上游状态 429），请稍后重试。', 429)
        : failure(`ChatGPT 请求失败（上游状态 ${code}），请检查登录状态、套餐额度及模型。`, code === 401 || code === 403 ? 409 : 502);
      throw Object.assign(error, {upstreamStatus: code});
    }
    if (!response.body) throw failure('ChatGPT 请求失败，请检查登录状态、套餐额度及模型。', 502);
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
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string' && output.length < MAX_OUTPUT_LENGTH) output = (output + event.delta).slice(0, MAX_OUTPUT_LENGTH);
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
  return {status, start, handleCallback, getAccessToken, logout, unbind, complete, models};
}
