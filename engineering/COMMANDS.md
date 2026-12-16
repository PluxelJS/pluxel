# Commands 集成边界

`@pluxel/commands` 持有命令内核、argv、清单、目录索引与传输适配。`/pluxel` 安装 Host 目录、提供 `defineCommandApi` 与传输无关的 `createCommandGateway`，并使用 Core 的 `PluginRef`、owner scope 与生命周期。独立入口、`/manifest` 与 `/mcp` 的依赖图均不加载 Core 或 Cap’n Web；`/capnweb` 仅按可选 peer 加载 Cap’n Web。`/control` 从服务声明生成 Agent 控制材料，服务身份为 `@pluxel/commands/pluxel#Commands`。[公开用法](../docs/plugin-development/commands.md) · [命令内核](../packages/commands/docs/DESIGN.md)

## 定义、登记与发布

`defineCommandSpec` 创建可复用的规格叶子，校验描述、可信上下文映射和领域错误类，并自动提取排序去重后的 `errorReasons` 写入 `PublishedCommandDescriptor`。领域标签保留给声明的错误，内置失败标签在声明时拒绝。`definePluginCommands` 统一接收 `PluginRef<Owner>`（由 `@pluxel/core` 的 `definePluginRef<T>()` 生成、运行期经 `@pluxel/core/internal#isPluginRef` 校验），将嵌套树归属到冻结的 `PluginDefinitionAddress`，用点连接树键生成命令名，支持单文件声明与零实现依赖的纯契约子路径（如 `./commands`）。静态定义和可复用 Part 的登记通过同一规格对象关联。

`commands()` 为每个 Core root 创建目录。Plugin 或 Part 在默认节点的 `init()` 中绑定单条定义、已归属的子树或带可选前缀的纯规格树。目录发现重名时回滚该批已暂存的成员。命令登记的返回值通过 `Symbol.dispose` 撤回该批。撤回关闭新调用的接纳，已接纳的调用仍由 owner lease 跟踪。代停止时取消在途调用并等待排空，再释放 owner 资源。

目录按定义和命令名索引，地址中没有 fork 维度，因此只接受默认节点登记。候选代单独暂存成员表。Core 的同步 `publishCommit` 移除已退出代并发布接纳的代。目录仅在可见描述变化时推进 revision。`snapshot()` 返回按定义和名称排序的冻结描述，`subscribe()` 观察可见变化。

`execute({ definition, name }, input, call?)` 查找当前已提交成员。静态调用 `execute(def, input, call?)` 还核对注册成员的规格身份。成员缺失返回 `CommandNotFoundError`，同名成员换成新规格时，旧静态引用返回 `PublicationGoneError`。命令内核在 lease 期间校验和复制输出。

### 登记身份与目录版本

审批或模型推理期间可能发生同契约重挂。目录可以沿用展示快照，已经选定的那次登记却已撤回。把 `revision` 当作登记身份会放行同名新实现，也会让其他命令的变动误伤这次选择。

[`CommandDirectory.capture`](../packages/commands/src/pluxel/directory.ts) 统一返回 `Result`：静态 `capture(def)` 返回 `Result<StaticCommandPublication<...>, CommandNotFoundError | PublicationGoneError>`，动态 `capture(address)` 返回 `Result<CommandPublication, CommandNotFoundError>`。内部直接捕获并比对私有的 `Member` 登记实例（`lookup() === member`），不依赖 `descriptor` 对象引用唯一性。对外只提供 `descriptor`、即时的 `current` 和延后执行的入口，不持有旧处理器、owner 或授权上下文。撤回与同名替换均拒绝旧调用，已经接纳的调用仍遵循原有结算规则。

[生命周期回归](../packages/commands/tests/pluxel-lifecycle.test.ts)同时检查展示快照复用、缺席与规格漂移区分、旧选择失效、按旧描述地址重新捕获新登记以及显式撤回。载体负责决定是否要求重新选择和授权。[公开调用方式](../docs/plugin-development/commands.md#延后执行选中的命令)

## 载体与输入

本地入口 `compileCommandInput()` 复用命令内核的 schema 校验与解码。需要自行管理授权与结算的载体用 `ArgvRoutes<T>` 将描述符挂到目标，`match()` 选择最长路径，`parse()` 在通过准入后才创建候选输入。已排队的匹配仍持有原目标，载体负责在撤销时取消。独立程序的 `createArgvRouter()` 基于同一语法表，一次返回命令与参数。

`describeCommand(def)` 读取该静态规格的冻结 wire 契约。投影只持有定义与宿主服务，每次调用用 `Commands.execute(def, input, call)` 核验当前发布代和可信上下文，输入解码与输出校验都在提供方的调用期内完成。[载体回归](../packages/commands/tests/carrier.test.ts)

## 可信上下文与取消

`defineCallContext<T>(name, options)` 在 Core 中定义可信值的键。`key.of(value)` 签发不透明条目。键对值类型保持不变性，同值类型且静态身份不同的键可声明字面量名称。静态命令在调用点检查条目元组，缺项诊断给出上下文属性名。动态调用及网关会话可提交普通数组。运行时按键对象身份验证签发条目，缺项返回 `ContextRequiredError`。[Core 实现](../packages/core/src/internal/call-context.ts)

取消与超时统一使用标准 `AbortSignal`（超时由调用方传 `AbortSignal.timeout(ms)` 或 `AbortSignal.any(...)`，不维护内置 `deadlineMs` 定时器）。执行信号合并调用、所属代与各入口的 `signal(value)` 钩子；`bind(value, { signal })` 用最终信号适配入口值。处理函数的上下文字段和 `get(key)` 读取适配后的值。`CommandInvocationEvent` 记录 Plugin 定义和命令名，`get(key)` 读取原入口值，完成事件的 `outcome` 为 `'ok'` 或失败的 `_tag`。

命令内核只校验输入和可信上下文。需要先查资源归属、组合多个动作或过滤批量结果时，由业务处理函数在取得实际目标后调用权限服务。权限服务用同一 Core 原语定义 `permContext`。其 `mapError` 将执行中的 `PermissionEngineError` 映射为 `DependencyError`。业务方法使用静态 `Perm.Scope` 扩展 `caller`，使用静态 `Perm.Action` 裁决。[权限指南](../docs/plugins/permissions.md) · [发行隔离回归](../packages/rolldown/tests/permissions-published-contract.test.ts)

## 传输无关网关、Cap’n Web 与 MCP

`defineCommandApi` 组合静态命令定义，强制每段匹配 `[A-Za-z0-9_-]+` 生成规范点分 `path`，并拒绝在同一公开 API 中重复挂载同一 `CommandDef`。`createCommandGateway(appApi, { catalog })` 独立于具体传输，编译不可变 `manifest`、`digest` 与可选的共享 `gateway.catalog`（`search`、`get`、`manifest`、`declarations`），并通过 `gateway.invoke(directory, path, input, session)` 执行、校验输出 wire 字段并投影公开失败。不同受众的可见面隔离通过多个 `defineCommandApi` / `CommandGateway` 静态组合完成，会话不提供 `allow` 过滤。

`commands.json` v5 用规范点分 `path` 标识叶子。方法 `contractHash` 覆盖 `path`、wire schema、`requiredContexts` 与 `errorReasons`，总 `digest` 按稳定次序汇总方法摘要。`renderCommandDeclarations` 直接从封闭 JSON Schema 词表（[wire-schema.ts](../packages/commands/src/wire-schema.ts)）纯确定性地渲染自包含 `.d.ts`（仅依赖 `capnweb` 类型，零 TS 编译器、零 Pluxel 依赖）；`catalog.declarations()` 对完整端点懒渲染并缓存一次，也可按 `{ paths }` 局部渲染。

`@pluxel/commands/capnweb` 的 `openCapnwebSession(gateway, directory, { context?, signal?, expectedDigest?, catalog? })` 在 `CommandGateway` 上打开极薄的 Cap’n Web `RpcTarget` 会话，仅暴露单一 `invoke(path, input)` 方法与按会话开关的正交 `catalog`（沙盒可传 `catalog: false` 最小授权），无需保留命令根段或动态生成多层 `Group` 类，完整支持原生 HTTP batch、字段 pipeline 投影与 `.map()`。TypeScript 消费方直接通过纯契约入口的 TypeBox 配合零运行时开销的 `createCommandClient<typeof appApi>(session)` 与 `CommandApiErrors` 推导类型，不再维护构建期 TS7 `.d.mts` 代码生成器。

跨进程边界上，声明式领域错误与普通业务拒绝统一投影为 `CommandRejectedError`（携带 `reason`、公开 `message` 与通过校验的 JSON `details`）；`InternalCommandError` 与 `DependencyError` 对外使用通用消息，原因留给服务端诊断。[传输投影](../packages/commands/src/adapters/failure.ts)

MCP 可直接用 `@pluxel/commands/mcp` 的 `createMcpCommandHandler(gateway, directory)` 复用同一 `CommandGateway` 完成工具投影与 `callTool` 执行，并在 MCP 协议边界处理非对象输出的 `wrapOutput`；静态清单投影继续保留 `projectCommandTools(manifest)`。程序化远程 CLI 由 `@pluxel/commands/capnweb` 的 `createRemoteCommandCli` 与 `discoverCommandManifest` 提供，`@pluxel/cli` 不承担远端业务命令调用。

## 设计提案

[静态定义与远程调用](proposals/COMMAND_DEFINITIONS.md)与[Commands 与 Agent 调用架构](proposals/AGENT_COMMANDS.md)记录本轮重构背景及后续沙盒执行、远端事件归因等未交付演进项。

## 实现与回归

| 契约                     | 实现与回归                                                                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 规格、编译与校验         | [声明](../packages/commands/src/pluxel/definition.ts)、[内核](../packages/commands/src/define.ts)、[发布校验](../packages/commands/tests/published.test.ts)                                         |
| 注册、捕获、调用、撤回   | [目录](../packages/commands/src/pluxel/directory.ts)、[Host 回归](../packages/commands/tests/pluxel-lifecycle.test.ts)、[并发权限](../packages/services/tests/services/command-permissions.test.ts) |
| 网关、目录索引与声明渲染 | [网关](../packages/commands/src/pluxel/gateway.ts)、[目录索引](../packages/commands/src/adapters/catalog.ts)、[声明渲染](../packages/commands/src/adapters/declarations.ts)                         |
| Cap’n Web、MCP 与清单    | [Cap’n Web](../packages/commands/src/adapters/capnweb.ts)、[Host HTTP batch](../packages/commands/tests/command-export.test.ts)、[清单与 MCP](../packages/commands/tests/manifest.test.ts)          |
| 入口隔离与安装冒烟       | [协议入口隔离](../packages/commands/tests/protocol-entries.test.ts)、[Vite 与 Node 脚本](../packages/services/tests/installed/commands.smoke.mjs)                                                   |
| 独立 argv 与聊天命令     | [argv](../packages/commands/src/argv/router.ts)、[CLI 用法](../packages/commands/README.md#cli-layout)、[Chimel](../docs/plugin-development/commands.md#向-chimel-机器人提供聊天命令)               |
