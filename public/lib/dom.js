(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  function node(tag, text, className) { const el = document.createElement(tag); if (text) el.textContent = text; if (className) el.className = className; return el; }
  function field(attrs) {
    const input = document.createElement('input');
    for (const [name, value] of Object.entries(attrs)) input.setAttribute(name, value);
    return input;
  }
  function submitButton(label = '保存') {
    const button = node('button', label, 'secondary');
    button.type = 'submit';
    return button;
  }

  function externalLink(rawUrl, label) {
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      const link = node('a', label || url.hostname);
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return link;
    } catch {
      return null;
    }
  }

  function downloadJson(filename, data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = node('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const admin = globalThis.LocalLensAdmin ??= {};
  admin.dom = { $, node, field, submitButton, externalLink, downloadJson };
})();
