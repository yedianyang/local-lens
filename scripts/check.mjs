import { existsSync, readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const launcher = '启动 Local Lens.command';

function fail(message) {
  process.stderr.write(message.endsWith('\n') ? message : message + '\n');
  process.exitCode = 1;
}

async function checkSyntax(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await checkSyntax(file);
    } else if (/\.m?js$/.test(file)) {
      const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      if (result.status !== 0) fail(result.stderr);
    }
  }
}

function checkManifest() {
  try {
    JSON.parse(readFileSync('extension/manifest.json', 'utf8'));
  } catch (error) {
    fail(`extension/manifest.json 无法解析：${error.message}`);
  }
}

// Every script name written in reader-entry.js must exist, otherwise injection fails at runtime.
function checkInjectedFiles() {
  const source = readFileSync('extension/reader-entry.js', 'utf8');
  const names = [...source.matchAll(/['"]([\w./-]+\.js)['"]/g)].map(match => match[1]);
  if (names.length === 0) fail('extension/reader-entry.js 里找不到注入的脚本文件名。');
  for (const name of new Set(names)) {
    if (!existsSync(path.join('extension', name))) {
      fail(`extension/reader-entry.js 注入的 ${name} 不存在。`);
    }
  }
}

function checkLauncher() {
  const result = spawnSync('zsh', ['-n', launcher], { encoding: 'utf8' });
  if (result.error) fail(`无法运行 zsh 检查 ${launcher}：${result.error.message}`);
  else if (result.status !== 0) fail(`${launcher} 有 zsh 语法错误：\n${result.stderr}`);
}

for (const dir of ['server', 'extension', 'public', 'scripts', 'tests']) await checkSyntax(dir);
checkManifest();
checkInjectedFiles();
checkLauncher();
if (!process.exitCode) console.log('Syntax, manifest, injected files and launcher checks passed.');
