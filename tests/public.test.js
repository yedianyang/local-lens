import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

test('dashboard keeps failed remote revocation warning visible after logout', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const source = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:47821', runScripts: 'outside-only' });
  const warning = '本机已退出，尚未确认远程撤销。可在 ChatGPT 设置中断开此应用。';
  let connected = true;
  dom.window.fetch = async path => ({ ok: true, json: async () => {
    if (path === '/api/bootstrap') return { token: 'test' };
    if (path === '/api/config') return { providers: {}, oauth: { connected } };
    if (path === '/api/notes') return { notes: [] };
    if (path === '/api/oauth/logout') { connected = false; return { ok: true, revoked: false, warning }; }
    throw new Error('unexpected request');
  } });
  await new vm.Script(`(async()=>{${source}\n})()`).runInContext(dom.getInternalVMContext());
  dom.window.document.querySelector('#oauth-logout').click();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(dom.window.document.querySelector('#oauth-status').textContent, warning);
  dom.window.close();
});
