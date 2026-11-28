#!/bin/zsh
cd -- "${0:A:h}" || exit 1
if curl --max-time 2 -fsS http://127.0.0.1:47821/api/health >/dev/null 2>&1; then
  open http://127.0.0.1:47821
  exit 0
fi
if ! command -v node >/dev/null; then
  print '请先安装 Node.js 22 或更新版本。'
  read '?按回车退出。'
  exit 1
fi
if [[ ! -d node_modules ]]; then
  npm ci || exit 1
fi
(sleep 2; open http://127.0.0.1:47821) &
npm start
