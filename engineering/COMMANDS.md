# Commands 集成边界

`@pluxel/commands` 持有命令内核、argv、清单、目录索引与传输适配。`/pluxel` 导出 `abstract class Commands`（`static readonly access = 'all' as const`，不暴露公开 `.ctx` 字段）、重导出 `Result` 与 `AnyTaggedError`、安装 Host 目录、提供 `defineCommandApi` 与传输无关的 `createCommandGateway`，并使用 Core 的 `PluginRef`、owner scope 与生命周期。独立入口、`/manifest` 与 `/mcp` 的依赖图均不加载 Core 或 Cap’n Web；`/capnweb` 仅按可选 peer 加载 Cap’n Web。`/control` 从服务声明生成 Agent 控制材料，服务身份为 `@pluxel/commands/pluxel#Commands`。[公开用法](../docs/plugin-development/commands.md) · [命令内核](../packages/commands/docs/DESIGN.md)

## 定义、登记与发布

`defineCommandSpec` 创建可复用的规格叶子，校验描述、可信上下文映射和领域错误类，并自动提取排序去重后的 `errorReasons` 写入 `PublishedCommandDescriptor`。领域标签保留给声明的错误，内置失败标签在声明时拒绝。`definePluginCommands` 统一接收 `PluginRef<Owner>`（由 `@pluxel/core` 的 `definePluginRef<T>()` 生成，内部调用 `owner.definitionAddress()` 并经运行期校验），将嵌套树归属到冻结的 `PluginDefinitionAddress`，用点连接树键生成命令名，支持单文件声明与零实现依赖的纯契约子路径（如 `./commands`）。静态定义和可复用 Part 的登记通过同一规格对象关联。

规格在声明时取得独立的冻结数据快照。schema 按属性描述符复制，保留 TypeBox 符号和 codec 回调。CLI 和注解复用命令内核的 JSON 复制与注解校验。上下文键和领域错误类只复制容器，保留实例或类的身份。首次描述或登记时编译 schema 和 CLI 布局，静态叶子缓存执行计划。调用方对原 schema 的后续修改不会改变声明或校验结果。[快照与执行回归](../packages/commands/tests/pluxel-lifecycle.test.ts)

`commands(options?)` 校验纯对象与未知键并为每个 Core root 创建目录。Plugin 或 Part 在默认节点的 `init()` 窗口内（运行时检查 `isPluginInitializing(owner)`）通过 `Commands.register` 绑定经 `definePluginCommands()` 归属的单条 `CommandDef` 或 `CommandGroup` 子树；`init()` 之外登记会被拒绝。目录发现重名时回滚该批已暂存的成员。命令登记的返回值通过 `Symbol.dispose` 撤回该批。撤回关闭新调用的接纳，已接纳的调用仍由 owner lease 跟踪。代停止时取消在途调用并等待排空，再释放 owner 资源。

目录按定义和命令名索引，地址中没有 fork 维度，因此只接受默认节点登记。候选代单独暂存成员表。Core 的同步 `publishCommit` 移除已退出代并发布接纳的代。目录仅在可见描述变化时推进 revision。`snapshot()` 返回按定义和名称排序的冻结描述，`subscribe()` 观察可见变化。

[`execute` 和 `capture`](../packages/commands/src/pluxel/service.ts) 共用[目录解析逻辑](../packages/commands/src/pluxel/directory.ts)。已知的静态定义直接提供冻结地址和规格身份；动态目标接受 `CommandTarget`（`{ definition: PluginDefinitionTarget, name }`，经 `resolvePluginDefinitionAddress` 规范化）。查不到已提交成员时返回 `CommandNotFoundError`。只有静态定义还要核对规格对象，同名登记换了规格会返回 `PublicationGoneError`。直接执行在提供方的调用期内完成输入解码、输出校验与复制。

### 登记身份与目录版本

审批或模型推理期间可能发生同契约重挂。目录可以沿用展示快照，已经选定的那次登记却已撤回。把 `revision` 当作登记身份会放行同名新实现，也会让其他命令的变动误伤这次选择。

`capture(def)` 和 `capture(target)` 成功时返回指向本次登记的引用。静态捕获保留输入、输出、可信上下文和领域错误类型。引用持有冻结的描述符和指向私有登记对象的 `WeakRef`。目录强引用当前登记，旧选择不会阻止被撤回的处理器和 owner 回收。

`current` 和延后调用都会检查该登记是否仍是已提交表中的同一对象。撤回立即生效，无需等待垃圾回收。延后调用失败时返回 `PublicationGoneError`，已接纳的调用仍由原 owner 跟踪。捕获本身不取得调用租约，也不保存授权。

[生命周期回归](../packages/commands/tests/pluxel-lifecycle.test.ts)同时检查展示快照复用、缺席与规格漂移区分、旧选择失效、按旧描述地址重新捕获新登记以及显式撤回。载体负责决定是否要求重新选择和授权。[公开调用方式](../docs/plugin-development/commands.md#延后执行选中的命令)

## 载体与输入

本地入口 `compileCommandInput()` 复用命令内核的 schema 校验与解码。需要自行管理授权与结算的载体用 `ArgvRoutes<T>` 将描述符挂到目标，`match()` 选择最长路径，`parse()` 在通过准入后才创建候选输入。已排队的匹配仍持有原目标，载体负责在撤销时取消。独立程序的 `createArgvRouter()` 基于同一语法表，一次返回命令与参数。

`describeCommand(def)` 读取该静态规格的冻结 wire 契约。投影只持有定义与宿主服务，每次调用用 `Commands.execute(def, input, call)` 核验当前发布代和可信上下文，输入解码与输出校验都在提供方的调用期内完成。[载体回归](../packages/commands/tests/carrier.test.ts)

## 可信上下文与取消

`defineCallContext<T>(name, options)` 在 Core 中定义可信值的键。`key.of(value)` 签发不透明条目。键对值类型保持不变性，同值类型且静态身份不同的键可声明字面量名称。静态命令在调用点检查条目元组，缺项诊断给出上下文属性名。动态调用及网关会话可提交普通数组。运行时按键对象身份验证签发条目，缺项返回 `ContextRequiredError`。[Core 实现](../packages/core/src/internal/call-context.ts)

取消与超时统一使用标准 `AbortSignal`（超时由调用方传 `AbortSignal.timeout(ms)` 或 `AbortSignal.any(...)`，不维护内置 `deadlineMs` 定时器）。执行信号合并调用、所属代与各入口的 `signal(value)` 钩子；`bind(value, { signal })` 用最终信号适配入口值。处理函数的上下文字段和 `get(key)` 读取适配后的值。

[`commands({ onInvoke })`](../packages/commands/src/pluxel.ts) 在安装时创建观察者，按调用分配 `invocationId`，同一调用的开始与完成事件共享编号。计数器只属于这次安装，编号不进入传输协议。未安装观察者时跳过计时和事件分配。观察者的异常只进入诊断，执行流程不等待异步观察者。`CommandInvocationEvent` 记录 Plugin 定义和命令名，`get(key)` 读取原入口值，完成事件的 `outcome` 为 `'ok'` 或失败的 `_tag`。

命令内核只校验输入和可信上下文。需要先查资源归属、组合多个动作或过滤批量结果时，由业务处理函数在取得实际目标后调用权限服务。权限服务用同一 Core 原语定义 `permContext`。其 `mapError` 将执行中的 `PermissionEngineError` 映射为 `DependencyError`。业务方法使用静态 `Perm.Scope` 扩展 `caller`，使用静态 `Perm.Action` 裁决。[权限指南](../docs/plugins/permissions.md) · [发行隔离回归](../packages/rolldown/tests/permissions-published-contract.test.ts)

## 公开 API 与网关

`defineCommandApi` 组合静态命令，每段匹配 `[A-Za-z0-9_-]+`，每个叶子对应唯一的点分路径。同一公开 API 内不能重复挂载同一个 `CommandDef`。[网关](../packages/commands/src/pluxel/gateway.ts)编译一次路径表、清单和可选的检索索引。不同受众可以各自组合 API。同一端点的检索不查询 caller 或 Host 登记表，临时下线不改变公开契约。

`gateway.invoke(directory, path, input, options)` 检查取消信号与可选的 `expectedDigest`，按公开路径解析静态定义，交给 `Commands.execute` 核对当前登记与可信上下文。它返回 `Promise<Result<…>>`。声明式领域错误和普通业务拒绝统一投影为 `CommandRejectedError`，保留 `reason`、公开消息和通过校验的 JSON 详情。`InternalCommandError` 与 `DependencyError` 使用通用消息，原因留给服务端诊断。[失败投影](../packages/commands/src/adapters/failure.ts)

网关只在解析出静态命令后为公开失败写入 `path`。路径来自应用挂载，MCP 工具名、Plugin 内部名称和错误对象自带的同名字段无法覆盖它。Cap’n Web 的序列化和读取过程验证并保留该路径。上游拒绝经 pipeline 传播时保留原始来源。目录失败、未知路径和接纳前的摘要不匹配没有命令来源。`InputValidationError.issues[].path` 仍表示输入字段。[错误与调用链回归](../packages/commands/tests/capnweb.test.ts)

### 清单与检索成本

`commands.json` v5 的 `contractHash` 覆盖规范路径、wire schema、`requiredContexts` 与 `errorReasons`。端点 `digest` 按稳定次序汇总方法摘要。描述变化可能不影响摘要。摘要适合检查契约漂移，不能标识具体登记或替代业务确认。

- [清单](../packages/commands/src/adapters/manifest.ts)按路径段排序，使整个分组连续。[目录索引](../packages/commands/src/adapters/catalog.ts)使用同一比较器二分定位分组起点，按完整段限定候选。`alpha` 不包含 `alpha-x`。
- 未分组的文本检索走倒排索引。符合路径字符集的查询额外检查任意子串，最坏仍需扫描所有路径。按词覆盖、精确匹配、匹配分数、汉字回退和稳定路径顺序排名。索引保留完整标题和各条标签，避免将相邻的两个标签拼成一个短语。排序只保留取页需要的候选，额外一项用于判断 `hasMore`。
- 精确查询按路径查表，先给所有状态预留字节，再依请求顺序加入放得下的详情。索引预先计算 JSON 字节数，避免查询时反复序列化 schema。[公开预算和错误](../docs/plugin-development/commands.md#按需发现命令)
- [声明渲染器](../packages/commands/src/adapters/declarations.ts)按[封闭的 schema 词表](../packages/commands/src/wire-schema.ts)生成只依赖 `capnweb` 类型的声明。全量声明首次请求时渲染，超限只缓存字节数。按路径请求不缓存组合，返回端点原摘要。

在 `packages/commands` 运行 `vp test bench bench/catalog.bench.ts --run --reporter=verbose`，分别复测建索引、浏览末尾分组、子串、中文、常用词和精确查找。工作负载覆盖 100、1,000 和 10,000 个路径，不含网关编译与网络。

### Cap’n Web、MCP 与 CLI

[`openCapnwebSession`](../packages/commands/src/adapters/capnweb.ts) 为每个会话创建可释放的 `RpcTarget`。根方法 `invoke(path, input)` 解包网关的 `Result`。客户端 `rpc.invoke` 保留原生 `RpcPromise`，字段投影和数组 `.map()` 可在同一批中建立依赖。服务端按照依赖等待，上游失败时跳过依赖它的调用。独立调用不会自动回滚。

网关构建了索引时，会话默认挂载 `rpc.catalog`。传 `catalog: false` 只移除发现入口，`rpc.invoke('catalog', input)` 仍可调用名为 `catalog` 的公开命令。`createCommandClient<typeof appApi>(stub)` 直接返回原 stub，路径类型来自静态契约，发现能力来自 stub 类型。未声明发现能力时只推导业务调用。[HTTP batch 与类型回归](../packages/commands/tests/capnweb.test.ts)

[`createMcpCommandHandler`](../packages/commands/src/mcp.ts) 复用同一网关，在 MCP 边界处理非对象输出的 `wrapOutput`。只需投影工具清单时用 `projectCommandTools(manifest)`。程序化远程 CLI 由 `@pluxel/commands/capnweb` 的 `createRemoteCommandCli` 与 `discoverCommandManifest` 提供。

## 后续设计

[插件包命令导出](proposals/COMMAND_DEFINITIONS.md)讨论如何验证跨包契约。[Agent 调用 Commands](proposals/AGENT_COMMANDS.md)讨论沙盒接入、运行归因和业务回执。

## 实现与回归

| 契约                     | 实现与回归                                                                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 规格、编译与校验         | [声明](../packages/commands/src/pluxel/definition.ts)、[内核](../packages/commands/src/define.ts)、[发布校验](../packages/commands/tests/published.test.ts)                                         |
| 注册、捕获、调用、撤回   | [目录](../packages/commands/src/pluxel/directory.ts)、[Host 回归](../packages/commands/tests/pluxel-lifecycle.test.ts)、[并发权限](../packages/services/tests/services/command-permissions.test.ts) |
| 网关、目录索引与声明渲染 | [网关](../packages/commands/src/pluxel/gateway.ts)、[目录索引](../packages/commands/src/adapters/catalog.ts)、[声明渲染](../packages/commands/src/adapters/declarations.ts)                         |
| Cap’n Web、MCP 与清单    | [Cap’n Web](../packages/commands/src/adapters/capnweb.ts)、[Host HTTP batch](../packages/commands/tests/command-export.test.ts)、[清单与 MCP](../packages/commands/tests/manifest.test.ts)          |
| 入口隔离与安装冒烟       | [协议入口隔离](../packages/commands/tests/protocol-entries.test.ts)、[Vite 与 Node 脚本](../packages/services/tests/installed/commands.smoke.mjs)                                                   |
| 独立 argv 与聊天命令     | [argv](../packages/commands/src/argv/router.ts)、[CLI 用法](../packages/commands/README.md#cli-layout)、[Chimel](../docs/plugin-development/commands.md#向-chimel-机器人提供聊天命令)               |
