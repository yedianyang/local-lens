/* Content script messages and the non-secret reader settings. */
(() => {
  function createClient({core, chrome, text: TEXT}) {
    const cancelledError = () => Object.assign(Error(TEXT.cancelled), {cancelled: true});
    // Requests to the background. translate and ask carry a requestId so they can be cancelled.
    let requestCount = 0;
    function sendCancel(requestId) {
      try {
        Promise.resolve(chrome.runtime.sendMessage({action: 'cancel', requestId})).catch(() => {});
      } catch {
        // The background may be gone. Nothing to cancel then.
      }
    }
    async function rpc(message, signal) {
      if (signal?.aborted) throw cancelledError();
      const cancellable = core.actionMeta(message.action)?.cancellable;
      const requestId = cancellable ? `lens-${Date.now().toString(36)}-${++requestCount}` : '';
      const request = Promise.resolve(chrome.runtime.sendMessage(cancellable ? {...message, requestId} : message));
      if (!signal) return unwrap(await request);
      let onAbort;
      const aborted = new Promise((_, reject) => {
        onAbort = () => {
          if (cancellable) sendCancel(requestId);
          reject(cancelledError());
        };
        signal.addEventListener('abort', onAbort, {once: true});
      });
      try {
        return unwrap(await Promise.race([request, aborted]));
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    }
    // Whether the last error with this message needed a new pairing. Each error keeps its own mark,
    // so a batch that succeeds or fails later cannot change what another error shows.
    const reconnectByMessage = new Map();
    const needsReconnect = message => reconnectByMessage.get(message) === true;
    function unwrap(result) {
      if (result?.cancelled) throw cancelledError();
      if (!result?.ok) {
        const error = Object.assign(Error(result?.error || (result?.reconnect ? TEXT.reconnect : TEXT.disconnected)), {reconnect: Boolean(result?.reconnect)});
        reconnectByMessage.set(error.message, error.reconnect);
        throw error;
      }
      return result.data;
    }
    return {rpc, needsReconnect, sendCancel};
  }

  function createSettings({core, chrome, onChange}) {
    const {targetLanguage, provider, model} = core.defaults;
    const defaults = {targetLanguage, provider, model};
    const keys = Object.keys(defaults);

    async function load() {
      let values;
      try {
        values = await chrome.storage?.local?.get(defaults);
      } catch {
        // Keep the defaults when storage is unavailable.
        return;
      }
      if (values) {
        const {targetLanguage, provider, model} = values;
        onChange({targetLanguage, provider, model});
      }
    }

    function subscribe() {
      try {
        chrome.storage?.onChanged?.addListener((changes, area) => {
          if (area !== 'local') return;
          const next = {};
          for (const key of keys) {
            if (changes[key]) next[key] = changes[key].newValue;
          }
          if (Object.keys(next).length) onChange(next);
        });
      } catch {
        // Keep the current settings if the extension was disconnected.
      }
    }

    return {load, subscribe};
  }

  globalThis.LocalLensContentRpc = {createClient, createSettings};
})();
