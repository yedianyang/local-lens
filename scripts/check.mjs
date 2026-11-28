import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
async function check(dir) { for (const e of await readdir(dir, { withFileTypes: true })) { const file = path.join(dir, e.name); if (e.isDirectory()) await check(file); else if (/\.(m?js)$/.test(file)) { const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' }); if (r.status !== 0) { process.stderr.write(r.stderr); process.exitCode = 1; } } } }
for (const dir of ['server', 'extension', 'public', 'scripts', 'tests']) await check(dir);
if (!process.exitCode) console.log('JavaScript syntax checks passed.');
