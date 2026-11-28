import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, readFileSync, writeFileSync, renameSync, chmodSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

// ACL permissions that let someone other than the owner change what is inside the directory.
const aclWritePermissions = new Set([
  'write', 'append', 'add_file', 'add_subdirectory', 'delete', 'delete_child',
  'writeattr', 'writeextattr', 'writesecurity', 'chown'
]);

function aclGrantsWrite(dataDir) {
  if (process.platform !== 'darwin') return false;
  let listing;
  try {
    listing = execFileSync('/bin/ls', ['-lde', dataDir], { encoding: 'utf8' });
  } catch {
    return false;
  }
  return listing.split('\n').some(line => {
    // Modifiers such as "inherited" can sit between the principal and allow/deny.
    const entry = line.match(/^\s*\d+:\s*.*?\s(allow|deny)\s+(\S+)\s*$/);
    return entry?.[1] === 'allow' && entry[2].split(',').some(name => aclWritePermissions.has(name.trim()));
  });
}

function prepareDirectory(dataDir) {
  const created = mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  // Check the real directory: ls on a symbolic link lists the link, not its target.
  const realDir = realpathSync(dataDir);
  if (created !== undefined) chmodSync(realDir, 0o700);
  else if (statSync(realDir).mode & 0o022) {
    throw new Error(`数据目录 ${dataDir} 允许其他用户写入，为保护配对凭据已停止启动。请运行 chmod 700 "${dataDir}" 后重新启动。`);
  }
  if (aclGrantsWrite(realDir)) {
    throw new Error(`数据目录 ${dataDir} 的 ACL 允许其他用户写入，为保护配对凭据已停止启动。请运行 chmod -N "${dataDir}" 清除 ACL 后重新启动。`);
  }
}

function invalidFile(path, reason) {
  return new Error(`本地数据文件 ${path} ${reason}。原文件没有改动。请修复它，或把它移走后重新启动（移走会丢失其中的数据）。`);
}

export function createStore(dataDir) {
  prepareDirectory(dataDir);
  function read(name, fallback) {
    const path = join(dataDir, name);
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return fallback;
      throw error;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw invalidFile(path, '不是有效的 JSON');
    }
  }
  function write(name, value) {
    const path = join(dataDir, name);
    const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600, flag: 'wx' });
      chmodSync(temporary, 0o600);
      renameSync(temporary, path);
    } catch (error) {
      try { unlinkSync(temporary); } catch {}
      throw error;
    }
  }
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
  }
  return {
    config,
    getNotes: () => notes,
    setNotes(value) { write('notes.json', value); notes = value; },
    setProviders(value) { update('providers', value); },
    getOAuth: () => structuredClone(config.oauth),
    setOAuth(value) { update('oauth', structuredClone(value)); }
  };
}
