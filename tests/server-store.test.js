import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createStore } from '../server/store.js';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'local-lens-store-'));
}

test('a new data directory is created private', () => {
  const dataDir = join(tempDir(), 'nested', 'data');
  createStore(dataDir);
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
});

test('an existing data directory keeps its permissions', () => {
  const dataDir = tempDir();
  chmodSync(dataDir, 0o750);
  createStore(dataDir);
  assert.equal(statSync(dataDir).mode & 0o777, 0o750);
});

test('a data directory writable by group or others is refused with the reason', () => {
  for (const mode of [0o770, 0o707]) {
    const dataDir = tempDir();
    chmodSync(dataDir, mode);
    assert.throws(() => createStore(dataDir), error => {
      assert.ok(error.message.includes(dataDir));
      assert.match(error.message, /chmod 700/);
      return true;
    });
    assert.equal(statSync(dataDir).mode & 0o777, mode);
  }
});

test('corrupt or malformed data files are reported with their path and left untouched', () => {
  const cases = [
    ['config.json', '{"token": "abc", '],
    ['config.json', '[]'],
    ['config.json', '{"token": "", "providers": {}}'],
    ['notes.json', '{not json'],
    ['notes.json', '{"notes": []}']
  ];
  for (const [name, content] of cases) {
    const dataDir = tempDir();
    const path = join(dataDir, name);
    writeFileSync(path, content);
    assert.throws(() => createStore(dataDir), error => {
      assert.ok(error.message.includes(path), error.message);
      assert.match(error.message, /移走|修复/);
      return true;
    });
    assert.equal(readFileSync(path, 'utf8'), content);
  }
});

test('failed writes leave the in-memory configuration unchanged', t => {
  const dataDir = tempDir();
  const store = createStore(dataDir);
  store.setProviders({ openai: { apiKey: 'saved-key' } });
  store.setOAuth({ client_id: 'saved-client' });
  const config = store.config;
  chmodSync(dataDir, 0o500);
  t.after(() => chmodSync(dataDir, 0o700));

  assert.throws(() => store.setProviders({ openai: { apiKey: 'new-key' } }));
  assert.equal(store.config, config);
  assert.deepEqual(store.config.providers, { openai: { apiKey: 'saved-key' } });

  const oauth = store.getOAuth();
  oauth.client_id = 'mutated-client';
  oauth.ext_agent_host_id = 'urn:uuid:new';
  assert.throws(() => store.setOAuth(oauth));
  assert.deepEqual(store.getOAuth(), { client_id: 'saved-client' });
  assert.deepEqual(store.config.oauth, { client_id: 'saved-client' });
});

test('successful writes update memory and disk together', () => {
  const dataDir = tempDir();
  const store = createStore(dataDir);
  const config = store.config;
  store.setProviders({ deepseek: { apiKey: 'k' } });
  store.setOAuth({ client_id: 'c' });
  assert.equal(store.config, config);
  const saved = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  assert.deepEqual(saved.providers, { deepseek: { apiKey: 'k' } });
  assert.deepEqual(saved.oauth, { client_id: 'c' });
  assert.deepEqual(store.getOAuth(), { client_id: 'c' });
});

test('an existing valid config file is not rewritten on startup', () => {
  const dataDir = tempDir();
  const path = join(dataDir, 'config.json');
  const content = '{"token":"existing-token","providers":{"openai":{"apiKey":"k"}},"oauth":null}';
  writeFileSync(path, content, { mode: 0o600 });
  const store = createStore(dataDir);
  assert.equal(store.config.token, 'existing-token');
  assert.equal(readFileSync(path, 'utf8'), content);
});

test('a missing config file is created on first start', () => {
  const dataDir = tempDir();
  const store = createStore(dataDir);
  const saved = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  assert.equal(saved.token, store.config.token);
  assert.equal(statSync(join(dataDir, 'config.json')).mode & 0o777, 0o600);
});

test('a failing permission change cannot leave the new value on disk', t => {
  const dataDir = tempDir();
  const store = createStore(dataDir);
  store.setProviders({ openai: { apiKey: 'saved-key' } });
  const path = join(dataDir, 'config.json');
  const before = readFileSync(path, 'utf8');
  t.mock.method(fs, 'chmodSync', () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.throws(() => store.setProviders({ openai: { apiKey: 'new-key' } }));
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.deepEqual(store.config.providers, { openai: { apiKey: 'saved-key' } });
});

test('a config file loosened to 0644 is private again after a save', () => {
  const dataDir = tempDir();
  const store = createStore(dataDir);
  chmodSync(join(dataDir, 'config.json'), 0o644);
  store.setProviders({ openai: { apiKey: 'k' } });
  assert.equal(statSync(join(dataDir, 'config.json')).mode & 0o777, 0o600);
});

const darwin = process.platform === 'darwin';

test('a data directory with a macOS ACL granting others write access is refused', { skip: !darwin }, () => {
  for (const entry of ['add_file', 'add_subdirectory,delete_child', 'write', 'append']) {
    const dataDir = tempDir();
    chmodSync(dataDir, 0o700);
    execFileSync('chmod', ['+a', `everyone allow ${entry}`, dataDir]);
    assert.throws(() => createStore(dataDir), error => {
      assert.ok(error.message.includes(dataDir));
      assert.match(error.message, /ACL/);
      return true;
    }, entry);
  }
});

test('a data directory with a read-only or deny ACL is accepted', { skip: !darwin }, () => {
  const dataDir = tempDir();
  chmodSync(dataDir, 0o700);
  execFileSync('chmod', ['+a', 'everyone deny delete', dataDir]);
  execFileSync('chmod', ['+a', 'everyone allow list,search,readattr', dataDir]);
  createStore(dataDir);
});

test('a symbolic link to a directory with a write ACL is refused', { skip: !darwin }, () => {
  const target = tempDir();
  chmodSync(target, 0o700);
  execFileSync('chmod', ['+a', 'everyone allow add_file', target]);
  const link = join(tempDir(), 'data');
  fs.symlinkSync(target, link);
  assert.throws(() => createStore(link), /ACL/);
});

test('a new data directory that inherits a write ACL from its parent is refused', { skip: !darwin }, () => {
  const parent = tempDir();
  execFileSync('chmod', ['+a', 'everyone allow add_file,add_subdirectory,file_inherit,directory_inherit', parent]);
  const dataDir = join(parent, 'data');
  assert.throws(() => createStore(dataDir), error => error.message.includes('ACL') && error.message.includes(dataDir));
});

test('an existing data directory with an inherited write ACL is refused', { skip: !darwin }, () => {
  const parent = tempDir();
  execFileSync('chmod', ['+a', 'everyone allow add_file,file_inherit,directory_inherit', parent]);
  const dataDir = join(parent, 'data');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  chmodSync(dataDir, 0o700);
  assert.throws(() => createStore(dataDir), /ACL/);
});

test('onChange fires only after notes, providers or oauth writes succeed', t => {
  const dataDir = tempDir();
  let changes = 0;
  const store = createStore(dataDir, { onChange: () => { changes++; } });
  assert.equal(changes, 0);
  createStore(dataDir, { onChange: () => { changes++; } });
  assert.equal(changes, 0);

  store.setNotes([{ id: 'n1', text: 'note' }]);
  assert.equal(changes, 1);
  store.setProviders({ openai: { apiKey: 'k' } });
  assert.equal(changes, 2);
  store.setOAuth({ client_id: 'c' });
  assert.equal(changes, 3);

  chmodSync(dataDir, 0o500);
  t.after(() => chmodSync(dataDir, 0o700));
  assert.throws(() => store.setNotes([]));
  assert.throws(() => store.setProviders({}));
  assert.throws(() => store.setOAuth(null));
  assert.equal(changes, 3);
});
