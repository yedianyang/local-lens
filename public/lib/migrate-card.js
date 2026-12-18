(() => {
  'use strict';

  // Fallback only, for an answer without a valid expiresAt; the server's expiresAt is what counts.
  const WINDOW_MS = 10 * 60 * 1000;

  function createMigrateCard({ api, undo, dom }) {
    const { $ } = dom;
    let expiryTimer;

    function clearCode() {
      clearTimeout(expiryTimer);
      // Forget the id: a later clearCode must not cancel a timer the page reused this id for.
      expiryTimer = undefined;
      $('#migrate-code').value = '';
      $('#migrate-copy').disabled = true;
    }

    function close() {
      clearCode();
      $('#migrate-result').hidden = false;
      $('#migrate-status').textContent = '迁移窗口已关闭，请重新点「迁移到新扩展」。';
    }

    // Network failures and non-JSON answers carry browser messages in English; server errors are already Chinese.
    async function requestOpen() {
      try {
        return await api.request('export/open', { method: 'POST', body: '{}' });
      } catch (error) {
        if (error?.name === 'TypeError') throw new Error('无法连接本地服务，请确认它正在运行。');
        if (error?.name === 'SyntaxError') throw new Error('本地服务返回了无效的回答。');
        throw error;
      }
    }

    async function open() {
      clearCode();
      $('#migrate-result').hidden = true;
      const result = await requestOpen();
      if (typeof result?.code !== 'string' || !result.code) throw new Error('本地服务没有返回迁移码。');
      const left = Date.parse(result.expiresAt) - Date.now();
      // A missing or invalid expiresAt gives NaN, which is not <= 0 and falls back below.
      if (left <= 0) {
        close();
        return;
      }
      $('#migrate-result').hidden = false;
      $('#migrate-code').value = result.code;
      $('#migrate-copy').disabled = false;
      $('#migrate-status').textContent = '迁移码 10 分钟内有效，完成一次导出后关闭。';
      expiryTimer = setTimeout(close, Number.isFinite(left) ? left : WINDOW_MS);
    }

    async function copy() {
      const input = $('#migrate-code');
      if (!input.value) return;
      try {
        await navigator.clipboard.writeText(input.value);
        undo.toast('迁移码已复制');
      } catch {
        input.focus();
        input.select();
        undo.toast('无法写入剪贴板，请手动复制迁移码。');
      }
    }

    function mount() {
      const button = $('#migrate-open');
      button.addEventListener('click', () => undo.run(button, open));
      $('#migrate-copy').addEventListener('click', copy);
    }

    return { mount };
  }

  globalThis.LocalLensAdmin.createMigrateCard = createMigrateCard;
})();
