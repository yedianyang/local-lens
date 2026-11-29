import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
const html = readFileSync(new URL('../public/connect.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../public/connect.js', import.meta.url), 'utf8');
const id = 'a'.repeat(32);
function setup({hash = '#extension=' + id, callback, chrome = true, fetchImpl, withoutSize = false} = {}) {
  const dom = new JSDOM(html, {url: 'http://127.0.0.1:47821/connect.html' + hash, runScripts: 'outside-only'});
  if (withoutSize) {
    // Chrome 106 has no URLSearchParams.prototype.size.
    assert.ok(delete dom.window.URLSearchParams.prototype.size);
    assert.equal('size' in dom.window.URLSearchParams.prototype, false);
  }
  const calls = [];
  dom.window.fetch = fetchImpl || (async url => { calls.push({url}); return {ok:true,json:async()=>({token:'secret-pair-token'})}; });
  if(chrome) dom.window.chrome = {runtime:{sendMessage(extension, message, done){calls.push({extension,message});callback?.(done,dom.window);}}};
  dom.window.eval(script);
  return {dom,calls,button:dom.window.document.querySelector('#connect'),status:()=>dom.window.document.querySelector('#status').textContent};
}
const tick = () => new Promise(resolve => setTimeout(resolve,0));
test('connect requires a click, sends token only by runtime message and waits for ack', async()=>{
  let ack;
  const h=setup({callback:done=>{ack=done}});
  assert.equal(h.calls.length,0);
  h.button.click(); await tick();
  assert.equal(h.calls[0].url,'/api/bootstrap');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[1])),{extension:id,message:{action:'pair',serverUrl:'http://127.0.0.1:47821',token:'secret-pair-token'}});
  assert.notEqual(h.button.textContent,'已连接');
  assert.ok(!h.dom.window.document.documentElement.outerHTML.includes('secret-pair-token'));
  assert.ok(!h.dom.window.location.href.includes('secret-pair-token'));
  ack({ok:true}); await tick();
  assert.equal(h.button.textContent,'已连接');assert.equal(h.status(),'');
  h.dom.window.close();
});
test('invalid target and unavailable runtime never fetch bootstrap', async()=>{
  for(const options of [{hash:'#extension=bad'}, {hash:'#extension='+id+'&extension='+id}, {chrome:false}]) {
    const h=setup(options);h.button.click();await tick();assert.equal(h.calls.length,0);assert.match(h.status(),/重试|扩展|Chrome/);h.dom.window.close();
  }
});
test('runtime errors and malformed acknowledgement say the extension did not respond and permit retry', async()=>{
  for(const mode of ['lastError','bad']) {
    const h=setup({callback:(done,window)=>{if(mode==='lastError')window.chrome.runtime.lastError={message:'private-pair-token'};done({ok:false,error:'secret-pair-token'});}});
    h.button.click();await tick();assert.equal(h.button.disabled,false);assert.equal(h.status(),'扩展没响应');assert.equal(h.button.textContent,'重试连接');assert.doesNotMatch(h.status(),/secret|private/);h.dom.window.close();
  }
});
test('a missing acknowledgement from the extension times out as no response', async()=>{
  const h=setup({callback:()=>{}});
  const realSetTimeout=h.dom.window.setTimeout;
  h.dom.window.setTimeout=(fn)=>realSetTimeout(fn,0);
  h.button.click();await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(h.status(),'扩展没响应');assert.equal(h.button.disabled,false);
  h.dom.window.close();
});
test('bootstrap errors and malformed token say the connection code failed and are retryable', async()=>{
  for(const response of [{ok:false},{ok:true,json:async()=>({token:1})}]) {
    const h=setup({fetchImpl:async()=>response});h.button.click();await tick();assert.equal(h.button.disabled,false);assert.equal(h.status(),'取连接码失败');assert.equal(h.button.textContent,'重试连接');assert.equal(h.calls.length,0);h.dom.window.close();
  }
  const rejected=setup({fetchImpl:async()=>{throw new Error('offline');}});
  rejected.button.click();await tick();assert.equal(rejected.status(),'取连接码失败');rejected.dom.window.close();
});
test('valid target works without URLSearchParams.size (Chrome 106)', async()=>{
  let ack;
  const h=setup({withoutSize:true,callback:done=>{ack=done}});
  assert.equal(h.button.disabled,false);
  h.button.click(); await tick();
  assert.equal(h.calls[0].url,'/api/bootstrap');
  ack({ok:true}); await tick();
  assert.equal(h.button.textContent,'已连接');assert.equal(h.status(),'');
  h.dom.window.close();
});
test('without URLSearchParams.size, extra or duplicate params are still rejected', async()=>{
  for(const hash of ['#extension='+id+'&extension='+id, '#extension='+id+'&x=1', '#x=1']) {
    const h=setup({hash,withoutSize:true});
    assert.equal(h.button.disabled,true);
    h.button.click(); await tick();
    assert.equal(h.calls.length,0);
    h.dom.window.close();
  }
});
