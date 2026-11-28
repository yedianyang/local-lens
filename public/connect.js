(() => {
  const button = document.querySelector('#connect');
  const status = document.querySelector('#status');
  const params = new URLSearchParams(location.hash.slice(1));
  const extension = params.get('extension');
  const valid = params.size === 1 && /^[a-p]{32}$/.test(extension || '') && location.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  if (!valid) {
    status.textContent = '扩展连接地址无效，请从 Local Lens 扩展重新打开此页。';
    button.disabled = true;
    return;
  }
  document.querySelector('#extension-id').textContent = extension;
  if (!globalThis.chrome?.runtime?.sendMessage) {
    status.textContent = '当前浏览器无法连接扩展，请使用已安装 Local Lens 的 Chrome 重试。';
    button.textContent = '重试连接';
  }
  button.addEventListener('click', async () => {
    button.disabled = true;
    status.textContent = '正在连接扩展，请稍候。';
    try {
      if (!globalThis.chrome?.runtime?.sendMessage) throw new Error();
      const response = await fetch('/api/bootstrap', {credentials:'same-origin', signal:AbortSignal.timeout(10000)});
      if (!response.ok) throw new Error();
      const {token} = await response.json();
      if (typeof token !== 'string' || !token || token.length > 4096) throw new Error();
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
      status.textContent = '连接成功。可以关闭此页，返回扩展选择模型。';
      button.textContent = '已连接';
    } catch {
      status.textContent = '连接未完成。请确认扩展已启用，再点击重试。';
      button.textContent = '重试连接';
      button.disabled = false;
    }
  });
})();
