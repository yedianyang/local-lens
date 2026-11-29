(() => {
  'use strict';

  function createApi() {
    let token = '';

    async function loadToken() {
      const response = await fetch('/api/bootstrap');
      if (!response.ok) throw new Error('无法获取连接码');
      ({ token } = await response.json());
    }
    async function request(path, options = {}) {
      const { retried, ...init } = options;
      const response = await fetch(`/api/${path}`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...init.headers } });
      // The server may have restarted with a new code: fetch it again and repeat the request once.
      if (response.status === 401 && !retried) {
        await loadToken();
        return request(path, { ...options, retried: true });
      }
      const data = await response.json();
      if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message || '请求失败，请检查本地服务。');
      return data;
    }
    return { loadToken, hasToken: () => Boolean(token), request };
  }

  const admin = globalThis.LocalLensAdmin ??= {};
  admin.createApi = createApi;
})();
