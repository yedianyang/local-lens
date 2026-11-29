# ChatGPT 登录

Local Lens 使用本应用自己的 Sign in with ChatGPT 动态注册和 ChatGPT 套餐授权。适用范围是开源、本地部署应用。此功能处于官方预览阶段，账户、工作区策略和套餐额度仍由 OpenAI 决定。当前界面管理一个注册账户；不支持多账户并存，解除绑定后可以换账户。

核实日期：2026 年 11 月 13 日。协议依据是 OpenAI 官方的[概览](https://developers.openai.com/siwc/token-sharing-open-source)、[注册和登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)、[账户及刷新](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)、[模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)、[令牌参考](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)和[预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。

## 登录过程

启动本地服务后，在管理页点击 Continue with ChatGPT，由用户在 OpenAI 页面完成登录和套餐使用授权。回调监听在 `http://127.0.0.1:47821/api/oauth/callback`。首次请求使用 `dynamic_agent_client` 和实际应用名 `Local Lens`。首次回调必须提供签发的客户端 ID，令牌交换使用这个 ID。以后登录复用已保存的客户端 ID 和主机标识。

每次登录都生成新的 state、OIDC nonce 和 PKCE S256 校验值。登录有效期为十分钟，新登录使旧尝试失效，包括已经开始交换但尚未保存结果的旧回调。发起或取消登录不会作废活动会话，也不会丢弃正在刷新的轮换令牌。只有新登录成功并保存凭据，或用户退出时，才作废旧会话的在途结果。回调在交换前消耗 state，取消、错误和重复回调都不能继续交换。回调客户端 ID 不得替换已有注册。只有经过 OpenAI JWKS 的 RS256 签名校验，并通过 issuer、audience、有效期、nonce、账户身份及已授予套餐权限检查后，才保存新凭据。`exp` 和 `nbf` 校验允许 60 秒时钟偏差。

一个数据目录只绑定一个 ChatGPT 账户。首次登录成功后保存账户标识，退出后也保留。之后用其他账户登录会被拒绝，报错写明已绑定的账户（保存过邮箱时显示邮箱），并提示使用该账户登录或先解除绑定；已有会话不受影响。

解除绑定（`POST /api/oauth/unbind`）清除本机所有 ChatGPT 登录数据：令牌、账户标识、邮箱和客户端注册，只保留主机标识。有刷新令牌时和退出一样尝试远程撤销，失败只返回警告。之后可以用任何账户登录。状态接口返回 `boundEmail`（已绑定但未连接时保留的邮箱）和 `lastError`（最近一次登录失败的原因，成功或解除绑定后清空，只存在内存里）。

模块只返回授权网址和非机密状态。授权网址不携带已保存的 ID token。访问令牌、刷新令牌和 ID token 均留在服务端，不进入扩展、浏览器存储、错误正文或日志。模块不访问 Codex 的 `auth.json`，不读取其他应用的登录状态，不访问 Claude。

存储由应用的 store 完成。凭据存放在应用私有目录的配置文件，目录权限为 `0700`，文件权限为 `0600`，通过临时文件和重命名写入。请勿将配置目录放入源代码仓库或共享目录。

## 请求、刷新与退出

ChatGPT 请求发往公开的 `https://api.openai.com/v1/responses`，每次设置 `store: false` 和 `stream: true`。系统消息转为 developer 消息，当前请求所需上下文随 input 数组发送。不得改用 ChatGPT 网页内部接口。0.2.0 的模型框会从当前账户的真实模型目录读取可见选项，并使用 slug 发起请求；用户也可以手动覆盖。目录可见不等于该次推理一定可用。

请求只有收到 `response.completed` 且文本非空才成功。中断、`response.failed`、`response.incomplete`、超时或超过大小限制均返回错误，不把部分回答当作成功。超时时间由服务启动时传入。调用方可传入 `signal`（客户端断开或整次请求总超时任一触发）：等待共享刷新前后都会检查，已中止就抛中止错误，不发 `/responses`；`/responses` 的请求也使用该信号。某个调用方中止不会取消共享刷新，刷新照常完成并保存结果。上游非 2xx 时报错带上游状态码，429 提示额度或请求频率限制，401 和 403 返回 409，其余返回 502。流大小上限为四 MiB，文本上限为十五万字符。

访问令牌临近过期时，模块使用已签发客户端 ID 刷新。进程内并发请求共享一次刷新，刷新成功后一起替换访问令牌、刷新令牌、权限和过期时间。刷新失败时不继续发推理请求。一个数据目录只应运行一个服务进程；模块未实现跨进程刷新锁。

刷新响应按以下规则处理：

- 按 RFC 6749 第 6 节，刷新响应可以不带 `refresh_token`、`scope`、`expires_in`。缺少时沿用原来的刷新令牌和权限，缺 `expires_in` 时按 300 秒计。字段存在但取值无效时仍然报错。首次登录必须带齐这些字段。
- 刷新响应带新的 ID token 时，先保存轮换后的刷新令牌，再校验 ID token。校验失败或超时时，新刷新令牌已经保存，新访问令牌不保存，本次请求报错，下次请求用新刷新令牌重新刷新。这样服务端轮换了刷新令牌也不会丢。
- 刷新响应的 `id_token` 键存在但不是非空字符串（`null`、空串、`false` 等）时按校验失败处理，处理方式同上。只有键完全缺省才沿用旧身份。
- ID token 签名和声明有效、但账户标识和已绑定的不一致时，按安全失败处理：清除本机令牌，保留客户端注册和账户标识，提示重新登录。
- 令牌接口返回 `invalid_grant` 时，清除本机令牌，保留客户端注册和账户标识，状态显示未连接，报错提示重新登录。其他错误（例如 5xx）不清除令牌。
- 刷新进行中用户退出或重新登录成功时，旧刷新的结果一律丢弃，不写回存储。

只要保存着刷新令牌，状态就显示已连接；访问令牌缺失或过期时，下一次请求先刷新。discovery、JWKS 和令牌接口的响应体（包括错误响应）各限 256 KiB，超出即报错。

退出会立即清除本机令牌并取消进行中的网络请求，再尝试通过 OpenAI discovery 指定的撤销接口结束刷新会话。保留客户端注册、账户标识和主机标识以供以后登录。远程撤销失败时会返回明确提示，可到 [ChatGPT 设置](https://chatgpt.com/settings/usage)断开应用。退出后的旧回调或刷新结果不能恢复令牌。

## 验证边界

`node --test tests/oauth.test.js` 使用本地生成的 RSA 密钥和 HTTP mock，覆盖动态注册、PKCE、state 时效及一次性、取消、JWT 校验和时钟偏差、账户及权限检查、换账户报错、解除绑定、登录失败原因记录、刷新并发、刷新令牌轮换后 ID token 校验失败、刷新响应缺字段、`invalid_grant`、退出竞态、响应大小上限、远端撤销失败和 SSE 结束条件。这些测试证明本地协议处理，没有真实登录或消耗套餐额度。

以下行为只在 mock 上验证过，没有在真实 OpenAI 上验证：刷新响应是否真的会省略 `refresh_token`、`scope` 或 `expires_in`；刷新时是否轮换刷新令牌、是否返回新的 ID token；刷新令牌过期或被撤销时令牌接口是否返回 `invalid_grant`；换账户登录被拒时的实际表现；256 KiB 上限对真实 discovery、JWKS 和令牌响应是否足够。

真实验证需要用户在自己的浏览器完成登录，然后选择账户可用模型执行一次翻译或问答，并检查退出及套餐限制的实际提示。用户现已完成真实账户登录；0.2.0 已验证账户目录和公开问候语的实际翻译，远端撤销及套餐耗尽仍未验证。官方预览的未来协议变化需要重新核实上述来源。
