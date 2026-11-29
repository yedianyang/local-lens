(() => {
  'use strict';

  function createApi() {
    let token = '';

    async function loadToken(signal) {
      const response = await fetch('/api/bootstrap', signal ? { signal } : undefined);
      if (!response.ok) throw new Error('无法获取连接码');
      ({ token } = await response.json());
    }
    async function send(path, options) {
      const { retried, ...init } = options;
      init.signal?.throwIfAborted();
      const response = await fetch(`/api/${path}`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...init.headers } });
      init.signal?.throwIfAborted();
      // The server may have restarted with a new code: fetch it again and repeat the request once.
      if (response.status === 401 && !retried) {
        await response.body?.cancel();
        await loadToken(init.signal);
        return send(path, { ...options, retried: true });
      }
      return response;
    }
    function requestError(data) {
      return new Error(typeof data.error === 'string' ? data.error : data.error?.message || '请求失败，请检查本地服务。');
    }
    async function request(path, options = {}) {
      const response = await send(path, options);
      const data = await response.json();
      if (!response.ok) throw requestError(data);
      return data;
    }
    async function requestStream(path, options = {}) {
      const response = await send(path, { ...options, headers: { ...options.headers, Accept: 'application/x-ndjson' } });
      if (!response.ok) throw requestError(await response.json());
      const disconnected = '连接已结束，未收到回答。请重试。';
      const reader = response.body?.getReader();
      if (!reader) throw new Error(disconnected);
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          let chunk;
          try {
            chunk = await reader.read();
          } catch (error) {
            options.signal?.throwIfAborted();
            throw new Error(disconnected, { cause: error });
          }
          options.signal?.throwIfAborted();
          buffer += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop();
          if (chunk.done) lines.push(buffer);
          for (const line of lines) {
            if (!line.trim()) continue;
            let event;
            try {
              event = JSON.parse(line);
            } catch (error) {
              throw new Error(chunk.done ? disconnected : '本地服务返回了无效的回答。请重试。', { cause: error });
            }
            if (event?.type === 'ping') continue;
            if (event?.type === 'result') return event.data;
            if (event?.type === 'error') throw requestError(event);
          }
          if (chunk.done) throw new Error(disconnected);
        }
      } finally {
        reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    return { loadToken, hasToken: () => Boolean(token), request, requestStream };
  }

  const admin = globalThis.LocalLensAdmin ??= {};
  admin.createApi = createApi;
})();
