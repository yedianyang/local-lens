import { mkdirSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  function read(name, fallback) {
    try { return JSON.parse(readFileSync(join(dataDir, name), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
  }
  function write(name, value) {
    const path = join(dataDir, name);
    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  }
  const config = read('config.json', { token: randomBytes(32).toString('hex'), providers: {}, oauth: null });
  if (typeof config.token !== 'string' || !config.token || !config.providers) throw new Error('Invalid local configuration');
  let notes = read('notes.json', []);
  if (!Array.isArray(notes)) throw new Error('Invalid local notes');
  write('config.json', config);
  return {
    config,
    getNotes: () => notes,
    setNotes(value) { write('notes.json', value); notes = value; },
    saveConfig() { write('config.json', config); },
    getOAuth: () => config.oauth,
    setOAuth(value) { config.oauth = value; write('config.json', config); }
  };
}
