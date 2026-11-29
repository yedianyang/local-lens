import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const launcherName = '启动 Local Lens.command';
const port = 47821;

function run(command, args, { cwd = root, env = {}, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, output: stdout + stderr });
    });
  });
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

// Returns a server holding the port, or null when another program already holds it.
function holdPort() {
  return new Promise(resolve => {
    const server = createServer();
    server.once('error', () => resolve(null));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function portIsFree() {
  const server = await holdPort();
  if (!server) return false;
  await new Promise(resolve => server.close(resolve));
  return true;
}

function startServer(dataDir) {
  return run(process.execPath, ['server/listen.js'], { env: { LOCAL_LENS_DATA_DIR: dataDir }, timeout: 10000 });
}

test('server exits non-zero with a Chinese message when the port is in use', async t => {
  const holder = await holdPort();
  t.after(() => holder && new Promise(resolve => holder.close(resolve)));
  const result = await startServer(tempDir('local-lens-listen-'));
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.stderr, /47821/);
  assert.match(result.stderr, /占用/);
  assert.doesNotMatch(result.stdout, /http:\/\/127\.0\.0\.1:47821/);
});

test('a second server fails on the port without touching the data directory', async t => {
  const holder = await holdPort();
  t.after(() => holder && new Promise(resolve => holder.close(resolve)));
  const freshDir = tempDir('local-lens-listen-');
  const fresh = await startServer(freshDir);
  assert.notEqual(fresh.code, 0, fresh.output);
  assert.equal(existsSync(join(freshDir, 'config.json')), false, 'a failed start must not create config.json');

  const usedDir = tempDir('local-lens-listen-');
  const content = '{"token":"existing","providers":{"openai":{"apiKey":"saved"}},"oauth":null}';
  writeFileSync(join(usedDir, 'config.json'), content, { mode: 0o600 });
  const used = await startServer(usedDir);
  assert.notEqual(used.code, 0, used.output);
  assert.equal(readFileSync(join(usedDir, 'config.json'), 'utf8'), content);
});

for (const name of ['config.json', 'notes.json']) {
  test(`server exits non-zero and names the damaged ${name}`, async () => {
    const dataDir = tempDir('local-lens-listen-');
    writeFileSync(join(dataDir, name), '{damaged');
    const result = await startServer(dataDir);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.stderr, /^Local Lens 无法启动：/m);
    assert.ok(result.stderr.includes(join(dataDir, name)), result.stderr);
    assert.doesNotMatch(result.stderr, /at .*\.js:\d+/, 'should not print a stack trace');
  });
}

test('server exits non-zero and names the file when a data file has the wrong shape', async () => {
  const dataDir = tempDir('local-lens-listen-');
  writeFileSync(join(dataDir, 'notes.json'), '{"not":"a list"}');
  const result = await startServer(dataDir);
  assert.notEqual(result.code, 0, result.output);
  assert.ok(result.stderr.includes(join(dataDir, 'notes.json')), result.stderr);
});

test('server starts and answers /api/health when the port is free', async t => {
  if (!(await portIsFree())) return t.skip('port 47821 is in use on this machine');
  const child = spawn(process.execPath, ['server/listen.js'], {
    cwd: root,
    env: { ...process.env, LOCAL_LENS_DATA_DIR: tempDir('local-lens-listen-') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('http://127.0.0.1:47821')) resolve();
    });
    child.once('exit', code => reject(new Error(`server exited with ${code}`)));
  });
  const response = await fetch('http://127.0.0.1:47821/api/health');
  assert.equal(response.status, 200);
});

test('package.json declares Node 22.16.0 and the browser test script', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.engines?.node, '>=22.16.0');
  assert.equal(pkg.scripts['test:browser'], 'node --test tests/browser/*.test.js');
});

test('README has no personal paths and documents the browser tests and bootstrap exposure', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /\/Users\//);
  assert.match(readme, /npm run test:browser/);
  assert.match(readme, /\/api\/bootstrap/);
});

// scripts/check.mjs works on the current directory, so each case copies it into a small project.
function checkFixture({ manifest = '{"manifest_version":3}', entry, launcher = '#!/bin/zsh\nprint ok\n', files = ['core.js', 'content.js'] } = {}) {
  const dir = tempDir('local-lens-check-');
  for (const sub of ['server', 'extension', 'public', 'scripts', 'tests']) mkdirSync(join(dir, sub));
  copyFileSync(join(root, 'scripts/check.mjs'), join(dir, 'scripts/check.mjs'));
  writeFileSync(join(dir, 'extension/manifest.json'), manifest);
  writeFileSync(join(dir, 'extension/reader-entry.js'), entry ?? "chrome.scripting.executeScript({files:['core.js','content.js']});\n");
  for (const file of files) writeFileSync(join(dir, 'extension', file), '');
  writeFileSync(join(dir, launcherName), launcher);
  return dir;
}

const runCheck = dir => run(process.execPath, ['scripts/check.mjs'], { cwd: dir });

test('check passes on a valid project', async () => {
  const result = await runCheck(checkFixture());
  assert.equal(result.code, 0, result.output);
});

test('check fails when manifest.json does not parse', async () => {
  const result = await runCheck(checkFixture({ manifest: '{"manifest_version":' }));
  assert.equal(result.code, 1, result.output);
  assert.match(result.stderr, /manifest\.json/);
});

test('check fails when reader-entry.js injects a missing file', async () => {
  const result = await runCheck(checkFixture({
    entry: "const files=['core.js','captions.js','content.js'];\n",
    files: ['core.js', 'content.js']
  }));
  assert.equal(result.code, 1, result.output);
  assert.match(result.stderr, /captions\.js/);
});

test('check fails when the launcher has a zsh syntax error', async () => {
  const result = await runCheck(checkFixture({ launcher: '#!/bin/zsh\nif true; then\n' }));
  assert.equal(result.code, 1, result.output);
  assert.ok(result.stderr.includes(launcherName), result.stderr);
});

// The launcher runs from its own folder, so each case copies it next to fake commands.
const stubs = {
  curl: '[ -f "$STUB/health" ] && cat "$STUB/health" && exit 0\nexit 7\n',
  open: 'echo "$@" >> "$STUB/open.log"\n',
  lsof: '[ -f "$STUB/lsof.out" ] && cat "$STUB/lsof.out" && exit 0\nexit 1\n',
  npm: 'echo "$@" >> "$STUB/npm.log"\nmkdir -p node_modules/express && echo "{}" > node_modules/express/package.json\n',
  node: [
    'case "$1" in',
    '  -e) exec "$REAL_NODE" "$@" ;;',
    '  -v|--version) echo "v$FAKE_NODE_VERSION" ;;',
    '  server/listen.js)',
    '    echo "$@" >> "$STUB/node.log"',
    '    if [ "$FAKE_SERVER" = ok ]; then',
    '      echo \'{"ok":true,"service":"local-lens"}\' > "$STUB/health"',
    '      echo "Local Lens: http://127.0.0.1:47821"',
    '      sleep 1',
    '    else',
    '      echo "fake server failure" >&2',
    '      exit 1',
    '    fi ;;',
    'esac',
    ''
  ].join('\n')
};

function launcherFixture({ nodeVersion = '22.16.0', server = 'ok', health, lsof, depsInstalled = true } = {}) {
  const dir = tempDir('local-lens-launcher-');
  const stub = join(dir, 'stub');
  mkdirSync(stub);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(stub, name), '#!/bin/sh\n' + body);
    chmodSync(join(stub, name), 0o755);
  }
  copyFileSync(join(root, launcherName), join(dir, launcherName));
  if (depsInstalled) {
    mkdirSync(join(dir, 'node_modules/express'), { recursive: true });
    writeFileSync(join(dir, 'node_modules/express/package.json'), '{}');
  }
  if (health) writeFileSync(join(stub, 'health'), health);
  if (lsof) writeFileSync(join(stub, 'lsof.out'), lsof);
  const env = {
    PATH: `${stub}:/usr/bin:/bin:/usr/sbin:/sbin`,
    // Keep the user's ~/.zshenv from putting real commands ahead of the stubs.
    ZDOTDIR: dir,
    STUB: stub,
    FAKE_NODE_VERSION: nodeVersion,
    FAKE_SERVER: server,
    REAL_NODE: process.execPath
  };
  const read = name => existsSync(join(stub, name)) ? readFileSync(join(stub, name), 'utf8') : '';
  return {
    run: () => run('/bin/zsh', [join(dir, launcherName)], { cwd: tmpdir(), env, timeout: 25000 }),
    read,
    dir
  };
}

test('launcher opens the running service without starting another one', async () => {
  const fixture = launcherFixture({ health: '{"ok":true,"service":"local-lens"}' });
  const result = await fixture.run();
  assert.equal(result.code, 0, result.output);
  assert.match(fixture.read('open.log'), /http:\/\/127\.0\.0\.1:47821/);
  assert.equal(fixture.read('node.log'), '');
});

test('launcher ignores a service name that is not at the top level of the health JSON', async () => {
  const fixture = launcherFixture({
    health: '{"service":"different","detail":{"service":"local-lens"}}',
    lsof: 'COMMAND   PID  USER   FD   TYPE DEVICE SIZE/OFF NODE NAME\nother 99 someone    3u  IPv4 0x1      0t0  TCP 127.0.0.1:47821 (LISTEN)\n'
  });
  const result = await fixture.run();
  assert.notEqual(result.code, 0, result.output);
  assert.equal(fixture.read('open.log'), '');
  assert.equal(fixture.read('node.log'), '');
  assert.match(result.output, /other/);
});

test('launcher ignores health text that only contains the service name', async () => {
  const fixture = launcherFixture({ health: '[{"service":"local-lens"}]', lsof: 'COMMAND PID\nx 1 u\n' });
  const result = await fixture.run();
  assert.notEqual(result.code, 0, result.output);
  assert.equal(fixture.read('open.log'), '');
});

test('launcher refuses Node older than 22.16.0', async () => {
  const fixture = launcherFixture({ nodeVersion: '22.15.0' });
  const result = await fixture.run();
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /22\.16\.0/);
  assert.match(result.output, /v22\.15\.0/);
  assert.equal(fixture.read('node.log'), '');
  assert.equal(fixture.read('open.log'), '');
});

test('launcher names the program that holds the port', async () => {
  const fixture = launcherFixture({
    health: '{"ok":true}',
    lsof: 'COMMAND   PID  USER   FD   TYPE DEVICE SIZE/OFF NODE NAME\npython3 4242 someone    3u  IPv4 0x1      0t0  TCP 127.0.0.1:47821 (LISTEN)\n'
  });
  const result = await fixture.run();
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /47821/);
  assert.match(result.output, /python3/);
  assert.match(result.output, /4242/);
  assert.equal(fixture.read('node.log'), '');
  assert.equal(fixture.read('open.log'), '');
});

test('launcher shows the server output when the server exits early', async () => {
  const fixture = launcherFixture({ server: 'fail' });
  const result = await fixture.run();
  assert.notEqual(result.code, 0, result.output);
  assert.match(result.output, /fake server failure/);
  assert.match(result.output, /回车/);
  assert.equal(fixture.read('open.log'), '');
});

test('launcher starts the server, waits for health, then opens the browser', async () => {
  const fixture = launcherFixture();
  const result = await fixture.run();
  assert.match(fixture.read('node.log'), /server\/listen\.js/);
  assert.match(fixture.read('open.log'), /http:\/\/127\.0\.0\.1:47821/);
  assert.equal(fixture.read('npm.log'), '', 'dependencies are installed, npm ci should not run');
  assert.match(result.output, /Local Lens: http:\/\/127\.0\.0\.1:47821/);
});

test('launcher runs npm ci only when express is missing', async () => {
  const fixture = launcherFixture({ depsInstalled: false });
  await fixture.run();
  assert.match(fixture.read('npm.log'), /^ci/m);
  assert.match(fixture.read('open.log'), /http:\/\/127\.0\.0\.1:47821/);
});

// The translation cache is written on Ctrl+C, quit and a closed terminal.
test('SIGINT, SIGTERM and SIGHUP flush fresh cache to private data dir before exiting', async t => {
  if (!(await portIsFree())) return t.skip('port 47821 is in use on this machine');
  const mock = createHttpServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [] })); return; }
    res.end(JSON.stringify({ message: { content: JSON.stringify({ translations: ['译文'] }) }, done_reason: 'stop' }));
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => new Promise(resolve => { mock.close(resolve); mock.closeAllConnections(); }));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const dataDir = mkdtempSync(join(tmpdir(), 'local-lens-signal-'));
    const file = join(dataDir, 'translations.json');
    const child = spawn(process.execPath, [join(root, 'server/listen.js')], { env: { ...process.env, LOCAL_LENS_DATA_DIR: dataDir }, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const started = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), exited.then(() => '')]);
    assert.match(started, /Local Lens: /, stderr);
    try {
      const base = 'http://127.0.0.1:47821';
      const { token } = await (await fetch(base + '/api/bootstrap')).json();
      const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const config = await fetch(base + '/api/config', { method: 'PUT', headers, body: JSON.stringify({ providers: { ollama: { baseUrl: 'http://127.0.0.1:' + mock.address().port } } }) });
      assert.equal(config.status, 200);
      const translated = await fetch(base + '/api/translate', { method: 'POST', headers, body: JSON.stringify({ provider: 'ollama', model: 'm', texts: ['line'], targetLanguage: 'zh' }) });
      assert.deepEqual(await translated.json(), { translations: ['译文'] });
      assert.equal(existsSync(file), false);
      child.kill(signal);
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(Object.values(JSON.parse(readFileSync(file, 'utf8'))).map(entry => entry.text), ['译文']);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }
});
