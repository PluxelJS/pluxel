# Host 脚本 SDK 与执行

作者通过 [`@pluxel/agent-sdk/host`](../packages/agent-sdk/src/host.ts) 编写 `Script = (sdk, run) => unknown | Promise<unknown>`，`run` 包含 `{ id, input, signal }`。Node 上传与 Vite 项目脚本使用同一 SDK。公开调用见[自动化脚本](../docs/development/scripts.md)，控制声明见 [Plugin Control](PLUGIN_CONTROL.md)，Vite 加载见 [Dev Console](DEV_CONSOLE.md)。

本文描述可信开发者脚本。模型生成代码的隔离与业务调用见[Commands 与 Agent 调用架构提案](proposals/AGENT_COMMANDS.md)。

## 所有者和调用路径

```text
pluxel → agent-sdk/internal/cli：参数、文件、终端
编辑器 / Node → agent-sdk：本地发现或显式连接、提交、receipt 恢复
  → Cap’n Web target：describe / submit / result / cancel / control
  → ScriptExecutor：接纳、队列、运行身份、取消、保留结果
      ├─ Vite ModuleRunner：目标项目模块
      └─ Node loader：作者侧编译的 JS 工厂
  → executeHostScript：创建并结算 ScriptScope
  → ScriptSdk → Host coordinator / config / policy / Core Logging
```

Host 拥有装配、catalog、运行意图和持久策略，coordinator 调用 Core 的 graph、配置事实和 generation；SDK 调用原用例并复用 Management 的报告投影。控制成功直接返回领域值，已知失败抛出 `ScriptError`，`details` 保留原领域联合；未知异常保持原对象。业务方法继续使用提供方的返回协议。SDK 在进程内直接调用 Host，跨进程 target 负责接纳和控制 run。

| 入口                                        | 职责                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `@pluxel/agent-sdk`                         | Node 查询源码和 control 材料、[部署 YAML 编辑与预检](CONFIG.md)、实例发现、脚本提交、HMR 和回执恢复 |
| `@pluxel/agent-sdk/host`                    | 唯一 Script/ScriptSdk、`ScriptError`、`createScriptScope` 和地址关联类型                            |
| `@pluxel/agent-sdk/internal/cli`            | 官方命令挂载与终端呈现                                                                              |
| `@pluxel/host/internal/agent/runtime`       | 可移植执行内核、材料读取和输入输出协议                                                              |
| Host `/internal/agent/node`                 | 可信 Node 工厂加载器与执行 owner                                                                    |
| Host `/internal/agent/transport`、`/socket` | 共享 target / Promise client 与本地 socket carrier                                                  |
| `@pluxel/rolldown/scripts`                  | 作者侧 TS 检查、依赖打包和 source map                                                               |
| Services management session                 | 远程认证、脚本权限与连接接线                                                                        |

根入口按实际操作加载源码分析、部署编辑或连接实现。源码发现按 import 图返回定义，运行列表按 committed catalog 返回节点，两者与部署文档使用同一套地址。 [源码分析](TOOLCHAIN.md#offline-plugin-inspection) · [部署文档](CONFIG.md) · [控制材料](PLUGIN_CONTROL.md)

`/host` 的运行时值来自 Host 的 `internal/agent/host` 命名空间。Node 工厂直接绑定它；Vite 单例解析映射到驱动采用的同一 Host 并核对版本。生成声明引用 Core 的 `internal/control-reference`，插件无需引入编译器或 Host。可移植 runtime 的闭包不含 Node builtin、Vite、Services、编译器和平台加载器，transport/socket 从各自叶子入口选择。没有 Services 的 Host 也可直接使用 `createScriptScope({ ctx, signal })`。

## 外部客户端

[`packages/agent-sdk/src/client/`](../packages/agent-sdk/src/client/) 的 `operations.ts` 提供普通函数；`dev.ts` / `remote.ts` 分别接本地 socket 和 Services session，共用 Host transport 校验与快照。输入先复制，每次操作关闭自己的连接；远程认证与上传编译按需加载。

提交前等待 `onPrepared`，响应丢失仍保留原 receipt，不自动重提。默认等待使用同一 `result` 的 `waitMs`（0–1000 ms），结算即唤醒，到界返回当前快照；target 等待后复核授权。控制引用关闭只终止该连接等待，原 run 继续由 executor 拥有。客户端 signal 中断 IO；取消 Host 工作须调用原 executor。查询固定原位置、实例和请求摘要。材料下载可取消，进入原子安装后等待结算，保留已经发布的结果。

CLI 通过 `/internal/client` 复用项目/profile/实例选择及错误上下文；Pitchfork 子进程仍由 CLI 管理。Agent SDK 的依赖方向为 Host 协议、Rolldown 编译和 Services 认证客户端。

## 终端适配与命令挂载

新增源码、配置或 Host 能力时，先提供脚本可以直接调用的 SDK 函数。常用且有独立结果的操作适合挂成终端命令，例如列出一组包的插件位置、为 CI 校验一份配置，或按 receipt 查询一次运行。已有结果包含所需字段时，调用方直接取字段。跨来源对照、按条件选节点、决定如何修改及是否保存，由普通脚本组合 SDK 函数。需要业务实例的部分交给 Host 执行的 `Script`。

`@pluxel/cli` 将 SDK 的终端操作统一挂载在 `pluxel agent`。离线查询和预检复用 Node SDK。Host 客户端的参数、receipt、阶段与领域错误由 SDK 终端适配处理。`sync-control` 和 `run-script` 通过目标选项区分本地实例与远端 endpoint。 [SDK 终端适配](../packages/agent-sdk/src/cli/) · [操作与 SDK 对照](../docs/development/agent-sdk.md#终端命令)

帮助路径仅加载 Gunshi 和轻量目录；lazy loader 返回执行回调，实际运行才导入主体及失败依赖。Node 根入口和 `/host` 直接返回值或抛错，CLI 负责终端输出和退出码。`@pluxel/cli` 拥有唯一 executable、总命令树、前台启动与 Pitchfork 管理；`agent show-dev-status` 对 Host 调用 `listHosts`，对 `scripts: false` 服务查询 Pitchfork。

命令侧 `receipt.ts` 复用客户端的 token 预算与校验，负责提交前保存及有界文件读取，文件用法见[保存和恢复 receipt](../docs/development/scripts.md#保存和恢复-receipt)。SDK 命令主体测试与 CLI executable 的挂载测试分属各自包；独立安装验收由 Services [独立安装 smoke](../packages/services/tests/installed/agent.smoke.mjs) 完成。

## scope 的接纳和结算

`createScriptScope` 借用 Host 和 signal，返回 SDK、`assertOpen`、`abort`、`dispose`、版本 `snapshot`。`dispose()` 与 `Symbol.asyncDispose` 共用幂等结算 Promise。`sdk.plugin(target)` 接受统一 `PluginControlTarget`（控制描述符、其 `.fork(id)`、源码类、其 `.fork(id)` 或纯 `PluginNodeAddress`）并同步检查 scope；工厂、引用、配置方法提取后仍检查接纳并跟踪异步工作。`plugin().{start,stop,restart}`、`logs.wait` 与 `ScriptControlClient.result` 均支持 `{ signal?: AbortSignal }` 取消。scope 结束只释放本次工作，Host/root 由应用拥有。

`executeHostScript` 在函数结束后关闭接纳、排空 SDK 工作，再读取 `revisions.after`。未捕获异常进入运行错误，清理异常单列 `cleanupError`。取消以 signal 原始 reason 的严格相等优先分类：先关闭接纳、传递 signal、释放日志订阅，再等待已接纳写入和生命周期操作真实结算。终态保留取消及同期 `executionError`，不把已提交操作报告成未发生。

`snapshot()` 关闭后仍可读取 catalog/runtime revision 与 config/policy managed revision。具体采用结果以领域报告为准。

`sdk.ctx` 返回受本次 run 控制的 `RootContext` 视图，直接使用 `logger`、`effects`、`events`（含 `channel`/`group`/`bus`）、`signal` 和可选 `logging`；`plugin.context()` 在 committed read 中捕获 running generation，返回带 `fs()`、`state`、`vault`、`signal`、`caller` 和 `pluginInfo` 的 `PluginContext` 视图。固定属性与缓存的能力方法都检查 run/generation admission；`root`、`parent`、`caller` 和业务实例的 `ctx` 继续返回受控视图。每个 run 与 Context 惰性创建自己的 effects 子 scope，run 关闭时释放登记资源，不能借此 dispose root 或 Plugin generation。

内建能力不参与 service 注册或控制材料。显式安装的扩展服务继续通过 `service` 读取；required 声明与 optional ref 使用同一安装身份，只有 optional 缺失返回 undefined，生成描述符额外核对已接纳声明契约。服务成员借用视图检查 run/generation admission 并保持原 API，失效后重新借用。业务方法返回的资源保持原所有权，由脚本 await、传递取消并释放。源码 constructor 的精确证据与实例视图见 [Dev Console](DEV_CONSOLE.md#操作-api-与资源)。

日志复用 Core 的 stream、cursor、retention、gap 和订阅：`streams()` 只列已配置历史流，`mark()` 可建立已配置空流，缺后端明确失败；单批最多 10000 条，等待必须有有限 timeout。

`plugins.list` 先按 package/完整 definition 过滤分页，再投影当前 committed 状态，默认 50、最大 200。cursor 绑定 coordinator、查询、catalog/runtime revision 和身份序列，可跨同一 Host 的 run 接续。每个 coordinator 只缓存最近筛选条件的身份清单；catalog、policy snapshot、session/desired maps 或 applied membership 引用变化后重枚举。状态/诊断不缓存；输入变化报 `cursor_stale`，从第一页重读。

## 代码交付和加载

`@pluxel/rolldown` 直接依赖 `rolldown`，脚本和命令 SDK 编译器共用该包。应用无需另装打包器。上传格式为 `pluxel-js-factory/5`。`compileScript({ file, exportName, signal })` 固定普通 TS/JS 输入，用 native TypeScript 检查、Rolldown 打包，产出函数体、导出名、摘要和 v3 source map。选中导出的可调用性复用同一次 checker；编译不求值应用工厂。TypeScript 失败以 `ScriptDiagnostic[]` 保留 code/message 与可选文件及 1-based 行列，跨 target、客户端与 CLI 传递。

工厂依次接收 Better Result、control-reference、Host 公共 API 三个共享命名空间。允许的共享绑定为 `@pluxel/core/better-result`、已验证 Plugin/Service 控制模块使用的 `@pluxel/core/internal/control-reference`、作者的 `@pluxel/agent-sdk/host`；加载器传入当前 realm 的真实值，保留 Result、目标证据和 `ScriptError` 身份。`defineServiceRef<FooInstance>()` 只从已验证服务控制声明 lowering 为带 `[SERVICE_ACCESS]` 约束的接收端 reference 工厂，不打包服务实现。其他框架运行时、独立 Better Result、Node builtin、远程协议、native 扩展和 dynamic import 拒绝打包；旧制品格式在输入校验时拒绝。

Rolldown 先生成 ESM；私有转换器处理标准 import/export，通过 renderChunk/MagicString 合成映射，并按 Script 语法复检函数体。工厂同步返回 exports，异步业务放在导出函数中。Node 用 `vm.compileFunction` 在原 realm 加载，每次 run 创建新模块局部状态；加载/执行错误映回作者文件。接收端无需源码、编译器、临时模块或实验 ESM VM API。

Node owner 固定 Host、instanceId 和 hostEpoch，关闭取消并等待结算。它执行受信任同进程代码；vm 不提供安全隔离，也不能强制中断同一事件循环中的同步无限循环。

Vite 输入是路径、导出名和源码摘要，保留项目的 `ModuleRunner` 缓存和共享身份。在更新屏障后绑定 Host，完成类型检查并核对实际缓存输入；replacement 撤回原 run。完整顺序见 [Dev Console](DEV_CONSOLE.md#vite-更新与执行边界)。

## 运行身份、失败和预算

脚本控制协议为 4，包含结果有界等待与结构化编译诊断；升级客户端与执行目标时保持版本一致，制品格式与 receipt 版本独立。接纳检查加载方式、摘要、主体和预算，异步 preparation 后复核授权。同主体的相同 run ID/摘要返回原运行，不同内容报 `request_conflict`；其他主体不能查询或取消。结果过期后保留 identity tombstone，旧 ID 不会重新执行。

v3 receipt 在首次发送前保存/输出，固定 instanceId、runId、requestHash 和 local root/serviceId 或 remote endpoint。查询重新认证原实例；无法连接、owner 消失、运行不存在与结果过期分别报告。进程重启后的业务变化由调用方核对。receipt codec 统一校验规范 UTF-8/base64 编码，payload 上限 8 KiB、token 上限 16 KiB，凭据/nonce/socket 不进入回执。

`run-script`、`get-script-result` 和 `cancel-script` 输出 `{ ok: true, value: { receipt, run } }`；`sync-control` 输出 `{ ok: true, value }`。命令失败为 `{ ok: false, error }` 并保留已准备 receipt，stdout 只写最终 JSON，stderr 写 prepared/accepted 阶段。领域 Err 可以是成功运行的 `run.value`；退出码由终态与等待策略决定。

执行阶段是 admission、load、execute、encode、cleanup。queued/preparing/running 最终进入 succeeded/failed/cancelled；取消中的活动任务保持 cancelling，直到脚本与 scope 结算。成功要求函数、编码和清理全部完成。SDK 失败的 `run.error.details` 保留持久化、配置和 lifecycle 报告；保存后尚未采用的 `application`、持久化 unknown 和部分变更保持原义。已提交修改继续有效，执行器不自动回滚或重试。

[`result-codec.ts`](../packages/host/src/agent/result-codec.ts) 仅在最终返回处按实际原型和 own data 识别共享 Ok/Err，用原生 `Result.codec` 交付 DTO；普通 status/value/error JSON 不触发识别。直接 scope 保留业务 Result 实例，跨进程不复活类。Result payload 继续经 [`protocol.ts`](../packages/host/src/agent/protocol.ts) 的 `snapshotJson` 验证，拒绝嵌套 Result、能力/其他 class、getter、循环、BigInt、函数和非有限数值，不执行 toJSON。

纯规范地址（`ref.address`、`*Address()`）本身就是无证据的纯 JSON 结构，`snapshotJson` 直接按普通对象校验并输出；控制描述符、源码类或 `.fork()` 目标对象包含函数、Symbol 或非普通原型，不能直接作为脚本结果返回，会报 `result_not_serializable`。编码错误用 `context.path`/`valueKind` 定位失败值，共享 Result 从 `$.value`/`$.error` 起算；不调用 getter/toJSON。错误 cause、Aggregate/Suppressed 子错误按有界深度/节点/消息读取 own data，跳过访问器，保留 Panic cause 文本而不交付业务 Error。

[`runtime.ts`](../packages/host/src/agent/runtime.ts) 维护运行保留与完整 envelope 预算：

| 项目                              | 上限                          |
| --------------------------------- | ----------------------------- |
| 单次输入、结果、工厂、source map  | 各 1 MiB                      |
| JSON 深度 / 节点                  | 64 / 100000                   |
| timeout（含排队、加载、协作执行） | 默认 30000 ms，最大 300000 ms |
| script / HMR 等待队列             | 各 16 项，分别串行            |
| 完成结果                          | 100 项，总计 16 MiB           |
| owner 内接纳身份                  | 100000 项，满后拒绝新 ID      |

## 授权和执行所有者

远程通过 Management `bootstrap.execution` 授予 target。使用 `managementHttp({ scripts: true })` 或 `servicesPreset(startup, { managementHttp: { scripts: true } })` 启用。普通管理权限与脚本开关分别检查，开启脚本时创建 Node loader 和执行队列。RPC target、接收端 client 和控制物料的类型从 `@pluxel/host/script-control` 导入。

Node owner 随 Host 存活。连接断开只释放控制引用，相同 provider/subject 可重新认证查询；退出认证、provider generation 或 authorization signal 撤回会取消主体工作。连接 signal 与授权 signal 独立，Host 先撤权、drain owner，再释放应用资源。

Vite owner 随开发实例存活，私有 socket 认证独立于 Management ready。脚本借用绑定 epoch，HMR 可在 Host 未 ready 时控制调度器。本地 socket 和远程 WebSocket 共用 target，各 carrier 只负责传输。

## 验证入口与已验证范围

| 边界                                              | 入口                                                                                                                                                     |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SDK 配置/CAS/采用、持久化失败、启停、日志、取消   | [`agent/operations.test.ts`](../packages/host/tests/agent/operations.test.ts)、[`agent/sdk.typecheck.ts`](../packages/host/tests/agent/sdk.typecheck.ts) |
| 客户端快照、提交前回执、中断、原 owner 与入口隔离 | [`client.test.ts`](../packages/agent-sdk/tests/client.test.ts)、[`entrypoints.test.ts`](../packages/agent-sdk/tests/entrypoints.test.ts)                 |
| 身份、编码、保留、失败、取消                      | [`agent/runtime.test.ts`](../packages/host/tests/agent/runtime.test.ts)                                                                                  |
| Node 制品、重复运行、原源码堆栈、关闭             | [`agent/node.test.ts`](../packages/host/tests/agent/node.test.ts)                                                                                        |
| TS/Rolldown、依赖、共享绑定、source map           | [`scripts.test.ts`](../packages/rolldown/tests/scripts.test.ts)                                                                                          |
| 可移植入口与 Workers 最小桥                       | [`agent/portability.test.ts`](../packages/host/tests/agent/portability.test.ts)                                                                          |
| Vite 与交付接收端                                 | [Dev Console](DEV_CONSOLE.md#实现与验证入口)、[Plugin Control](PLUGIN_CONTROL.md#验证入口)                                                               |

真实 Host 验证复用正常 lowering、schema 与 coordinator；独立交付需经过 SDK/CLI → 认证 → 无源码/编译器 Node 应用。

### Workers 的当前证据

portability 测试从真实 `/host` export 按 browser 条件生成 ESM，检查闭包没有 Node/Vite/Services/编译器。真实 Miniflare/workerd 通过 Dynamic Worker 的静态模块文本加载 compileScript 工厂；共享 Core Result，使用 WorkerEntrypoint RPC 的受控桥访问原 Host。两次运行验证 await/计算、实际配置采用、模块计数重置及 scope/workerd 关闭。

桥只公开发现、配置读取和条件写入，使用 `globalOutbound: null`，run signal 在 Worker 本地创建。机制参见 [Dynamic Worker Loader](https://developers.cloudflare.com/dynamic-workers/api-reference/) 与 [Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/context/#exports)。正式后端尚待部署验证，单次执行的寿命及跨请求回执的归属见 [Agent 执行提案](proposals/AGENT_WORKFLOW.md#cloudflare-执行后端)，存储证据见 [FS](FS.md)。
