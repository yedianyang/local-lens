import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function fixture() {
  const globals = {};
  for (const file of ['core.js', 'content-rpc.js']) {
    runInNewContext(readFileSync(new URL('../extension/' + file, import.meta.url), 'utf8'), globals);
  }
  return {core: globals.LocalLensCore, ...globals.LocalLensContentRpc};
}

test('aborting a translation cancels its background request and marks the error', async () => {
  const {core, createClient} = fixture();
  const sent = [];
  const chrome = {runtime: {sendMessage(message) {
    sent.push({...message});
    if (message.action === 'translate') return new Promise(() => {});
  }}};
  const client = createClient({core, chrome, text: {cancelled: '已取消'}});
  const controller = new AbortController();
  const pending = client.rpc({action: 'translate', texts: ['hello']}, controller.signal);
  controller.abort();
  await assert.rejects(pending, {message: '已取消', cancelled: true});
  assert.ok(sent[0].requestId);
  assert.deepEqual(sent[1], {action: 'cancel', requestId: sent[0].requestId});
});

test('reconnect follows the latest failure for each error message', async () => {
  const {core, createClient} = fixture();
  const results = [
    {ok: false, reconnect: true, error: 'X'},
    {ok: false, reconnect: false, error: 'Y'},
    {ok: false, reconnect: false, error: 'X'},
  ];
  const chrome = {runtime: {sendMessage: () => results.shift()}};
  const client = createClient({core, chrome, text: {}});
  await assert.rejects(client.rpc({action: 'notes'}), {message: 'X'});
  assert.equal(client.needsReconnect('X'), true);
  await assert.rejects(client.rpc({action: 'notes'}), {message: 'Y'});
  assert.equal(client.needsReconnect('X'), true);
  await assert.rejects(client.rpc({action: 'notes'}), {message: 'X'});
  assert.equal(client.needsReconnect('X'), false);
});

test('settings load and subscribe only to the three non-secret keys', async () => {
  const {core, createSettings} = fixture();
  const updates = [];
  let listener;
  const chrome = {storage: {
    local: {async get(defaults) {
      assert.deepEqual(Object.keys(defaults).sort(), ['model', 'provider', 'targetLanguage']);
      return {targetLanguage: 'English', provider: 'ollama', model: 'test', serverToken: 'secret'};
    }},
    onChanged: {addListener(callback) { listener = callback; }},
  }};
  const settings = createSettings({core, chrome, onChange: values => updates.push({...values})});
  await settings.load();
  settings.subscribe();
  listener({serverToken: {newValue: 'new secret'}}, 'local');
  listener({model: {newValue: 'other'}}, 'sync');
  listener({model: {newValue: 'next'}, serverToken: {newValue: 'new secret'}}, 'local');
  assert.deepEqual(updates, [
    {targetLanguage: 'English', provider: 'ollama', model: 'test'},
    {model: 'next'},
  ]);
});
