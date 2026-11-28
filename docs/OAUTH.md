# ChatGPT 登录

Local Lens 使用本应用自己的 Sign in with ChatGPT 动态注册和 ChatGPT 套餐授权。适用范围是开源、本地部署应用。此功能处于官方预览阶段，账户、工作区策略和套餐额度仍由 OpenAI 决定。当前界面管理一个注册账户；不支持多账户切换。

核实日期：2026 年 11 月 13 日。协议依据是 OpenAI 官方的[概览](https://developers.openai.com/siwc/token-sharing-open-source)、[注册和登录](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)、[账户及刷新](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)、[模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)、[令牌参考](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)和[预览限制](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)。

## 登录过程

启动本地服务后，在管理页点击 Continue with ChatGPT，由用户在 OpenAI 页面完成登录和套餐使用授权。回调监听在 `http://127.0.0.1:47821/api/oauth/callback`。首次请求使用 `dynamic_agent_client` 和实际应用名 `Local Lens`。首次回调必须提供签发的客户端 ID，令牌交换使用这个 ID。以后登录复用已保存的客户端 ID 和主机标识。

每次登录都生成新的 state、OIDC nonce 和 PKCE S256 校验值。登录有效期为十分钟，新登录使旧尝试失效，包括已经开始交换但尚未保存结果的旧回调。发起或取消登录不会作废活动会话，也不会丢弃正在刷新的轮换令牌。只有新登录成功并保存凭据，或用户退出时，才作废旧会话的在途结果。回调在交换前消耗 state，取消、错误和重复回调都不能继续交换。回调客户端 ID 不得替换已有注册。只有经过 OpenAI JWKS 的 RS256 签名校验，并通过 issuer、audience、有效期、nonce、账户身份及已授予套餐权限检查后，才保存新凭据。

模块只返回授权网址和非机密状态。授权网址不携带已保存的 ID token。访问令牌、刷新令牌和 ID token 均留在服务端，不进入扩展、浏览器存储、错误正文或日志。模块不访问 Codex 的 `auth.json`，不读取其他应用的登录状态，不访问 Claude。

存储由应用的 store 完成。凭据存放在应用私有目录的配置文件，目录权限为 `0700`，文件权限为 `0600`，通过临时文件和重命名写入。请勿将配置目录放入源代码仓库或共享目录。

## 请求、刷新与退出

ChatGPT 请求发往公开的 `https://api.openai.com/v1/responses`，每次设置 `store: false` 和 `stream: true`。系统消息转为 developer 消息，当前请求所需上下文随 input 数组发送。不得改用 ChatGPT 网页内部接口。0.2.0 的模型框会从当前账户的真实模型目录读取可见选项，并使用 slug 发起请求；用户也可以手动覆盖。目录可见不等于该次推理一定可用。

请求只有收到 `response.completed` 且文本非空才成功。中断、`response.failed`、`response.incomplete`、超时或超过大小限制均返回错误，不把部分回答当作成功。默认超时为六十秒，流大小上限为四 MiB，文本上限为十五万字符。

访问令牌临近过期时，模块使用已签发客户端 ID 刷新。进程内并发请求共享一次刷新，刷新成功后一起替换访问令牌、刷新令牌、权限和过期时间。刷新失败时不继续发推理请求。一个数据目录只应运行一个服务进程；模块未实现跨进程刷新锁。

退出会立即清除本机令牌并取消进行中的网络请求，再尝试通过 OpenAI discovery 指定的撤销接口结束刷新会话。保留客户端注册、账户标识和主机标识以供以后登录。远程撤销失败时会返回明确提示，可到 [ChatGPT 设置](https://chatgpt.com/settings/usage)断开应用。退出后的旧回调或刷新结果不能恢复令牌。

## 验证边界

`node --test tests/oauth.test.js` 使用本地生成的 RSA 密钥和 HTTP mock，覆盖动态注册、PKCE、state 时效及一次性、取消、JWT 校验、账户及权限检查、刷新并发、退出竞态、远端撤销失败和 SSE 结束条件。这些测试证明本地协议处理，没有真实登录或消耗套餐额度。

真实验证需要用户在自己的浏览器完成登录，然后选择账户可用模型执行一次翻译或问答，并检查退出及套餐限制的实际提示。用户现已完成真实账户登录；0.2.0 已验证账户目录和公开问候语的实际翻译，远端撤销及套餐耗尽仍未验证。官方预览的未来协议变化需要重新核实上述来源。
