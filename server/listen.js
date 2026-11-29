import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.js';
import { createOAuth } from './oauth.js';

const host = '127.0.0.1';
const port = 47821;
const address = `http://${host}:${port}`;
const dataDir = process.env.LOCAL_LENS_DATA_DIR || join(homedir(), 'Library/Application Support/Local Lens');

function fail(message) {
  console.error(`Local Lens 无法启动：${message}`);
  process.exit(1);
}

// Take the port first. A process that cannot listen must not open the data directory,
// or it could overwrite what the running service has saved.
const server = createServer();
server.once('error', error => {
  if (error.code === 'EADDRINUSE') {
    fail(`端口 ${port} 已被其他程序占用。如果 Local Lens 已经在运行，直接打开 ${address}；否则请关闭占用这个端口的程序后重新启动。`);
  }
  fail(`无法监听 ${host}:${port}（${error.message}）。`);
});
server.listen(port, host, () => {
  try {
    const app = createApp({ dataDir, oauthFactory: createOAuth });
    server.on('request', app);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.once(signal, () => {
        try { (app.locals.close ?? app.locals.flushTranslations)(); } catch {}
        process.exit(0);
      });
    }
  } catch (error) {
    // The store explains damaged data files itself; system errors only carry Node's English text.
    if (error.code) {
      fail(`无法使用数据目录 ${dataDir}（${error.message}）。请检查这个目录的权限，或用 LOCAL_LENS_DATA_DIR 指定另一个目录。`);
    }
    fail(error.message);
  }
  console.log(`Local Lens: ${address}`);
});
