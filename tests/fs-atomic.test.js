import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareDirectory, readJsonFile, writeJsonAtomic } from '../server/storage/fs-atomic.js';

function temporaryDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'local-lens-atomic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('writeJsonAtomic writes 0600 file and leaves no temp file', t => {
  const dir = join(temporaryDirectory(t), 'data');
  prepareDirectory(dir);
  const target = join(dir, 'sample.json');
  writeJsonAtomic(target, { ok: true }, { pretty: true });
  assert.deepEqual(readJsonFile(target, null), { ok: true });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['sample.json']);
  assert.equal(readFileSync(target, 'utf8'), '{\n  "ok": true\n}');
});

test('readJsonFile returns fallback on ENOENT and throws on invalid JSON', t => {
  const path = join(temporaryDirectory(t), 'sample.json');
  assert.deepEqual(readJsonFile(path, { a: 1 }), { a: 1 });
  writeFileSync(path, '{');
  assert.throws(() => readJsonFile(path, null), /不是有效的 JSON/);
});

test('writeJsonAtomic removes the temporary file when the rename fails', t => {
  const dir = temporaryDirectory(t);
  const target = join(dir, 'sample.json');
  mkdirSync(target);
  assert.throws(() => writeJsonAtomic(target, { ok: true }));
  assert.deepEqual(readdirSync(dir), ['sample.json']);
  assert.ok(statSync(target).isDirectory());
});
