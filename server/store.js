import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { prepareDirectory, invalidFile, readJsonFile, writeJsonAtomic } from './storage/fs-atomic.js';

export function createStore(dataDir, { onChange } = {}) {
  prepareDirectory(dataDir);
  const read = (name, fallback) => readJsonFile(join(dataDir, name), fallback);
  const write = (name, value) => writeJsonAtomic(join(dataDir, name), value, { pretty: true });
  const configExisted = existsSync(join(dataDir, 'config.json'));
  const config = read('config.json', { token: randomBytes(32).toString('hex'), providers: {}, oauth: null });
  const validConfig = config !== null && typeof config === 'object' && !Array.isArray(config) &&
    typeof config.token === 'string' && config.token && config.providers !== null && typeof config.providers === 'object';
  if (!validConfig) throw invalidFile(join(dataDir, 'config.json'), '格式无效');
  let notes = read('notes.json', []);
  if (!Array.isArray(notes)) throw invalidFile(join(dataDir, 'notes.json'), '格式无效');
  if (configExisted) chmodSync(join(dataDir, 'config.json'), 0o600);
  else write('config.json', config);
  // Write to disk first; memory changes only after the write succeeds.
  function update(field, value) {
    write('config.json', { ...config, [field]: value });
    config[field] = value;
    onChange?.();
  }
  return {
    config,
    getNotes: () => notes,
    setNotes(value) { write('notes.json', value); notes = value; onChange?.(); },
    setProviders(value) { update('providers', value); },
    getOAuth: () => structuredClone(config.oauth),
    setOAuth(value) { update('oauth', structuredClone(value)); }
  };
}
