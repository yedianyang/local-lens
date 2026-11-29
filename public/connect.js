(() => {
  const button = document.querySelector('#connect');
  const status = document.querySelector('#status');
  const panel = document.querySelector('.connect-panel');
  // The panel's data-state colours the status line and the mark; the text stays short.
  const show = (state, text) => { if (panel) panel.dataset.state = state; status.textContent = text; };
  const params = new URLSearchParams(location.hash.slice(1));
  const extension = params.get('extension');
  // Count entries by hand: URLSearchParams.size needs Chrome 113.
  const valid = [...params.keys()].length === 1 && /^[a-p]{32}$/.test(extension || '') && location.protocol === 'http:' && ['localhost','127.0.0.1'].includes(location.hostname);
  if (!valid) {
    show('error', '链接无效，请从扩展重新打开此页');
    button.disabled = true;
    return;
  }
  document.querySelector('#extension-id').textContent = extension;
  if (!globalThis.chrome?.runtime?.sendMessage) {
    show('error', '这个浏览器连不上扩展，请在装有 Local Lens 的 Chrome 中重试');
    button.textContent = '重试连接';
  }
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    show('busy', '');
    // Two failures need two different fixes, so they get two different messages.
    let failure = '扩展没响应';
    try {
      if (!globalThis.chrome?.runtime?.sendMessage) throw new Error();
      failure = '取连接码失败';
      const response = await fetch('/api/bootstrap', {credentials:'same-origin', signal:AbortSignal.timeout(10000)});
      if (!response.ok) throw new Error();
      const {token} = await response.json();
      if (typeof token !== 'string' || !token || token.length > 4096) throw new Error();
      failure = '扩展没响应';
      await new Promise((resolve,reject) => {
        const timeout = setTimeout(() => reject(new Error()), 10000);
        try {
          chrome.runtime.sendMessage(extension, {action:'pair',serverUrl:location.origin,token}, result => {
            clearTimeout(timeout);
            if (chrome.runtime.lastError || !result || result.ok !== true) reject(new Error());
            else resolve();
          });
        } catch { clearTimeout(timeout); reject(new Error()); }
      });
      button.removeAttribute('aria-busy');
      show('done', '');
      button.textContent = '已连接';
    } catch {
      button.removeAttribute('aria-busy');
      show('error', failure);
      button.textContent = '重试连接';
      button.disabled = false;
    }
  });
})();
