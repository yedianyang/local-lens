#!/bin/zsh
cd -- "${0:A:h}" || exit 1

port=47821
url="http://127.0.0.1:$port"

pause() {
  print -n '按回车退出。'
  read -r _
}

is_local_lens() {
  command -v node >/dev/null || return 1
  curl --max-time 2 -fsS "$url/api/health" 2>/dev/null | node -e '
    let text = "";
    process.stdin.on("data", chunk => { text += chunk; });
    process.stdin.on("end", () => {
      try {
        const body = JSON.parse(text);
        process.exit(body !== null && typeof body === "object" && !Array.isArray(body) && body.service === "local-lens" ? 0 : 1);
      } catch {
        process.exit(1);
      }
    });
  ' 2>/dev/null
}

if is_local_lens; then
  print "Local Lens 已经在运行，正在打开 $url"
  open "$url"
  exit 0
fi

if ! command -v node >/dev/null; then
  print '请先安装 Node.js 22.16.0 或更新版本。'
  pause
  exit 1
fi

node_version=$(node -v)
autoload -Uz is-at-least
if [[ $node_version != v<->.<->.<-> ]] || ! is-at-least 22.16.0 "${node_version#v}"; then
  print "Local Lens 需要 Node.js 22.16.0 或更新版本，当前是 $node_version。请升级 Node.js 后重新打开。"
  pause
  exit 1
fi

holder=$(lsof -nP -iTCP:$port -sTCP:LISTEN 2>/dev/null | awk 'NR == 2 { print $1 "（PID " $2 "）" }')
if [[ -n $holder ]]; then
  print "端口 $port 已被 ${holder}占用，Local Lens 无法启动。请先关闭这个程序，再重新打开 Local Lens。"
  pause
  exit 1
fi

if [[ ! -f node_modules/express/package.json ]]; then
  print '正在安装依赖……'
  if ! npm ci; then
    print '依赖安装失败，请查看上面的输出。'
    pause
    exit 1
  fi
fi

node server/listen.js &
server=$!
trap 'kill $server 2>/dev/null' EXIT HUP INT TERM

deadline=$(( SECONDS + 15 ))
while (( SECONDS < deadline )); do
  if ! kill -0 $server 2>/dev/null; then
    wait $server
    print 'Local Lens 服务没有启动成功，原因见上面的输出。'
    pause
    exit 1
  fi
  if is_local_lens; then
    open "$url"
    print '关闭这个窗口即可停止 Local Lens。'
    wait $server
    exit $?
  fi
  sleep 0.5
done

print "等了 15 秒，$url/api/health 仍没有返回 Local Lens 的响应，上面是服务的输出。"
pause
exit 1
