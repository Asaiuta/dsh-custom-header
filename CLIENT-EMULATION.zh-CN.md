# 客户端模拟可行性与当前实现

核对日期：2026-12-28。

## 判断

在 dsh-custom-header 基础上，可以实现客户端身份头与 HTTP Responses 协议部分的高度兼容。现有 fetch 中间件链适合承担这部分工作，无须注册新的 provider，也不会与已有适配器争抢路由。

“接近完美”需要指定比较对象：客户端版本、前端入口、认证方式、请求协议和传输方式。同一 Codex 的 TUI、App Server、ChatGPT 登录和 API key 路径都不完全相同。无法给这几个对象共用一套静态头，再合理地声称与所有原生客户端不可区分。

当前实现是可选择的 HTTP Responses 兼容增强，不能声称完整复刻 Codex。已有 Codex 0.180.0 exec 入口的受限 localhost 原生基线及真实 DSH 适配器对照；真实目标网关、TUI 和桌面入口仍未验收，不提供虚构的模拟百分比或通过率。

## 依据

| 来源 | 已确认行为 |
| --- | --- |
| [Codex default_client](https://github.com/openai/codex/blob/1febf8ac6c58811497013493c99c1983bc0ab2e7/codex-rs/login/src/auth/default_client.rs) | 默认 originator 为 codex_cli_rs；UA 由入口、构建版本、系统和终端信息生成；codex-tui 是第一方入口之一。 |
| [Responses 会话头](https://github.com/openai/codex/blob/1febf8ac6c58811497013493c99c1983bc0ab2e7/codex-rs/codex-api/src/requests/headers.rs) | 原生头名为 session-id 和 thread-id，不能把旧库中的 session_id / conversation_id 写法直接当作原生格式。 |
| [Responses HTTP endpoint](https://github.com/openai/codex/blob/1febf8ac6c58811497013493c99c1983bc0ab2e7/codex-rs/codex-api/src/endpoint/responses.rs) | POST /responses，Accept 为 text/event-stream；x-client-request-id 取 thread id；底层支持可选 zstd。 |
| [Codex 请求构造与会话状态](https://github.com/openai/codex/blob/1febf8ac6c58811497013493c99c1983bc0ab2e7/codex-rs/core/src/client.rs) | 普通采样设置 store=false、stream=true、tool_choice=auto，请求 reasoning.encrypted_content；缓存 key 可独立配置；WebSocket、逐轮路由状态和部分验证头有真实状态依赖。 |
| [当前请求结构](https://github.com/openai/codex/blob/1febf8ac6c58811497013493c99c1983bc0ab2e7/codex-rs/codex-api/src/common.rs) | 当前版本连顶层字段和序列化顺序也会变化；新版本的基础指令可以进入 input，不能只改 UA 版本号就认定整套协议已经跟随升级。 |
| [最新稳定版 0.180.0](https://github.com/openai/codex/releases/tag/rust-v0.180.0) | 2026-12-23 发布。插件原来的 0.147.0 仍作为兼容基线保留，不再把它描述为最新版本。 |

以上源码固定在提交 1febf8ac6c58811497013493c99c1983bc0ab2e7，避免 main 随后变化导致结论无法追溯。

## 各层能达到的范围

| 层次 | 可行性与边界 |
| --- | --- |
| UA / Originator / SDK 头 | 适合在本插件内实现。可以清除显式 SDK 指纹并模拟指定入口；系统、终端和版本仍须与目标入口一致。 |
| 会话关联 | 可以复用 DSH sessionId。UUID 原样使用，其他非空 key 映射为稳定 UUIDv5；无 session key 时不生成所有会话共用的身份。原生 Codex 的线程 UUID 生成策略不因此被完整复刻。 |
| HTTP Responses JSON | 可以补缺省参数并保留工具、输入、指令、推理设置与缓存 key。严格逐字节复刻还涉及字段顺序、默认值省略、模型能力、工具表示与历史回放。 |
| Chat Completions → Responses | 需要请求与响应双向转换。只改 URL 会让当前适配器继续按 Chat Completions 解码 Responses SSE，不能在 header 插件里草率处理。 |
| WebSocket / 增量续传 | 连接建立不一定经过 globalThis.fetch；previous_response_id、连接缓存、预热、断线回退需要原生协议适配器。 |
| 逐轮粘性路由 | 已接入 DSH 的真实 turn/start/end，在同轮、同端点与认证归属内固定成功 SSE 的首个 x-codex-turn-state；辅助 purpose 调用不共享。未知 turn 不推断，WebSocket 状态仍未复刻。 |
| 认证 / 验证签名 | header 名称可设置，合法凭证、token 刷新、账号归属和证明签名由认证实现决定。模拟身份不会产生认证权限。 |
| TLS / HTTP2 指纹 | Node fetch 与原生 Rust HTTP 客户端可能存在握手、协议协商、连接复用和自动头差异。fetch 上层中间件不能完整控制这些差异。 |
| 工具与代理行为 | DSH 的工具、提示词、上下文压缩和调用节奏仍是 DSH。换成 Codex 工具名可能导致模型调用不存在的工具，不能为外观一致牺牲真实执行能力。 |

## 已实现的增强

新增配置 codexResponses，默认 false。开启后，需要同时满足：

1. provider 位于配置白名单，且实际解析出的预设是三个 Codex 预设之一。
2. 请求为 POST，路径以 /responses 结束；/responses/compact 不匹配。
3. 请求体已经包含 model、input 和 stream=true，不包含 Chat Completions 的 messages。
4. body 是可重读的 JSON 字符串或字节缓冲区，且没有压缩编码。

增强会补充缺失的 store=false、tools=[]、tool_choice=auto、parallel_tool_calls=true，以及请求 reasoning.encrypted_content 的 include。原有 include 项保留；调用方明确设置的 store、并发开关、工具 schema、推理配置和指令保持不变。这是兼容增强，明确设置的 store=true 也不会被强制改写为 false。

有 session key 时补充 prompt_cache_key、session-id、thread-id 和 x-client-request-id。调用方已有头优先；自定义 prompt_cache_key 保留在 JSON 中，不替代 HTTP 会话身份，也不反推 client_metadata 的身份。此处纠正了旧版把任意缓存 key 用作 session-id 的逻辑：固定官方源码的 Custom 缓存策略与 responses_session_id 独立。缺失的 Accept 与 Content-Type 会补齐，body 修改后删除旧 Content-Length 交给底层重算。

原有 Codex 预设现在会移除全部 X-Stainless-* 头。Node 在 fetch 以下自动生成的 Accept-Language、Sec-Fetch-Mode 等仍可能残留，不能把上层清除动作误报为线上完全没有这些头。

同时修复了会妨碍实际使用的问题：Request 头注入原来会丢失 Authorization 和 Content-Type；插件卸载原来没有移除自己的中间件；适配器在 next() 或迭代器工厂构造时立即 fetch 原来拿不到 provider/session 作用域。字节视图读取也按 byteOffset / byteLength 截取，避免把缓冲区外的前后内容当作 JSON。

## HTTP 元数据与真实逐轮状态

补缺省的 `x-codex-exclude=tools` 与 `x-codex-exclude-stream-fields=delta.sequence_number,reasoning.added.encrypted_content`；显式配置优先，不默认宣告 `remote_compaction_v2` 等未知能力。真实 pi-ai 1.9.0 解码器及离线适配器回放确认：added 省略密文、done 保留密文和 delta 省略 sequence_number，不破坏工具或推理历史回放。

`client_metadata` 是字符串 map，保留调用方键，并补真实 session/thread、Originator 和生效的安装/窗口/父线程/子代理头。公开 DSH `session/event` 的 turn/start 提供数字 turn、seq 与 epoch time；插件将实际会话和轮次映射成稳定 UUID，生成最小 turn JSON。工具续请求和 retry 保持同一 ID，新 turn 换 ID；它不是原生 Codex UUID 生成策略。无已观测 start、恢复 seed 或显式辅助 purpose 时，省略逐轮字段。

成功 SSE 响应的首个 `x-codex-turn-state` 只固定在该 DSH turn 的 provider、endpoint、affinity 与认证归属内。换认证归属会替换状态，旧请求不能回填新状态；已有显式 token 不污染自动缓存。turn/end、session/disposed 与插件卸载清理；活动 turn 上限 256，每轮路由上限 16，超限变为未知而不造状态。响应流和取消信号保持原有适配器路径。

根/父轮、原生 context/window、sandbox、安装身份未提供时省略。已安装 llm-pi-ai 0.3 有专用 request-headers hook；fetch 仍用于覆盖后加 SDK 指纹、body 与跨 provider 请求，不再把宿主描述成完全没有头部 hook。

## 仍存在的共享管道边界

原有“wrapper 捕获当前 fetch 再赋值”递归缺陷已经修复。每次赋值创建固定的 transport facade；captured previous 委托只走原 transport，中间件按新请求实时快照。异步与并发调用使用独立作用域，不使用进程级布尔锁。最后一个中间件卸载会恢复仍归本管道持有的原描述符，并保留之后添加的 wrapper；第三方 defineProperty 接管不被覆写。每次注册有独立卸载责任，即使传入同一 registration 对象，旧 disposer 也不会删除新注册。

仍有一个不可自动判别的边界：wrapper 内调用 captured previous 可能代表委托，也可能意图发一个独立请求。两者参数和上下文可以完全一样，因此本实现明确把它解释为 transport delegation；独立请求需使用当前 globalThis.fetch。中间件内部独立请求正常进入管道。活跃旧版 symbol state 丢失原描述符与固定 transport 节点，升级需重启；未安装的旧 state 可原地升级，闭包始终绑定返回的同一对象。

原有 URL 重写还有一个边界：已被消费的 Request 配合 init.body 覆盖时，withUrl 会先用旧 Request 构造新请求，可能在应用替换 body 前抛错。本次没有修改 URL 重写模块。

provider 白名单按请求作用域匹配，不是 host 白名单。同一 LLM scope 内的附带网络请求也可能进入原有身份头中间件；新增 JSON 增强另有 endpoint、method 和 payload 检查。上述边界进一步说明本版本不能称作完整模拟。

## 使用方式

provider 必须已经配置为流式 Responses 协议。此配置不自动修改 provider 的协议、base URL 或认证方式。

```yaml
dsh-custom-header:
  profile: codex_tui
  providers:
    - your-provider-route
  codexResponses: true
  # 如需跟随某个客户端版本，单独指定；这不会升级其余协议行为。
  codexCliVersion: 0.180.0
```

设置页的“身份与网关”页提供“Codex Responses 兼容”开关。保持已有 Save / Discard 暂存机制，保存后更新运行时配置。

只有 Request 内部 body 的流、已压缩 body、非流式请求、其他协议、其他预设、未勾选 provider 和作用域外请求不会进入新增补丁。传输层取消信号和响应流不由新增中间件替换。

## 验证与交付状态

使用本地 HTTP 捕获服务器验证实际 fetch 管道，不连接真实模型服务，也不使用真实账号凭证。

npm run check 包含类型检查、宿主与浏览器 bundle 构建、声明生成、22 组共享管道组合测试与原有本地 smoke。覆盖 wrapper 安装前后顺序、await、并发与拒绝隔离、独立子请求、重复对象注册、同名替换、卸载后的旧 facade、只读或缺席属性、原 setter、外部接管、跨模块共享、旧 state 升级与错误回滚。Request 头保留、协议门控、字节视图、会话隔离、请求前取消和 eager 适配器测试仍保留。传输中取消与 SSE 消费中取消尚未作为原生等价性验收通过。

已完成本机 Codex 0.180.0 的受限离线 wire 基线，以及已安装 DSH 的真实 PiAiAdapter 0.3.0-rc.3 / pi-ai 1.9.0 对照：同一用户轮内两次 POST，工具调用后执行本地 echo，再把实际结果回传并解析最终 SSE。DSH 侧使用一个观察到的 fixture 工具，不运行完整 DSH agent loop，也不修改正在运行的 provider 或账户配置。对照包括关闭增强、TUI 兼容、实测 exec 身份和实测身份加显式 SSE Accept 四种情况；增强后的七项参数在固定样本中一致，完整元数据、工具 inventory、指令投影和传输自动头仍有差异。

Windows Codex 即使独立 CODEX_HOME 仍会发现用户全局 skills。含宿主信息的首次捕获已丢弃；有效基线关闭 skills 指令注入，拒绝持久化宿主路径或 skills 块，stdout/stderr 原文不保存。报告明确 fullFilesystemIsolation=false，因此不能称作完全文件系统隔离。测试使用假凭证与 localhost，没有调用真实模型接口或读取账户 auth 文件。

尚未验证目标网关识别、Cloudflare 边缘、真实 TUI 入口、已运行设置页视觉交互、桌面端闭源网络行为，以及 TLS/HTTP2/WebSocket 等价性。改动只在本地源码与构建输出，未发布或安装新版本。

## 达到更高模拟精度的实现方向

保留本插件承担 provider 门控、身份头和诊断。请求投影、SSE 解码、历史回放和工具调用优先复用 DSH 当前 provider 适配器及其 pi-ai 能力，不重新实现一套通用 LLM 基础设施。

若目标包含 WebSocket 与逐轮状态，需要在该适配器内实现或复用原生连接状态机，并把真实 turn 信息传入。TLS 级一致性则需要匹配目标客户端的原生传输实现，或直接桥接真实 Codex 客户端；它不属于新增 JSON 补丁能解决的范围。

验收时固定一个版本与认证路径，在自有本地捕获服务器上记录原生客户端和 DSH 的请求，比较原始头、JSON 字段与工具 schema，再验证两轮工具调用、错误响应、取消和断线续传。只有这些独立证据通过，才有依据把某条具体路径称为接近原生。
