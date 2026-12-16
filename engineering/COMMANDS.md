# Commands 集成边界

`@pluxel/commands` 持有命令内核、argv、清单与传输适配。`/pluxel` 安装 Host 目录，并使用 Core 的 Plugin 定义、owner scope 与生命周期。独立入口的依赖图不加载 Core。`/control` 从服务声明生成 Agent 控制材料，服务身份为 `@pluxel/commands/pluxel#Commands`。[公开用法](../docs/plugin-development/commands.md) · [命令内核](../packages/commands/docs/DESIGN.md)

## 定义、登记与发布

`defineCommandSpec` 创建可复用的规格叶子，校验描述、可信上下文映射和领域错误类。领域标签保留给声明的错误，内置失败与 wire envelope 的标签在声明时拒绝。`definePluginCommands` 将嵌套树归属到一个 `PluginDefinitionAddress`，用点连接树键生成命令名。静态定义和可复用 Part 的登记通过同一规格对象关联。

`commands()` 为每个 Core root 创建目录。Plugin 或 Part 在默认节点的 `init()` 中绑定单条定义、已归属的子树或带可选前缀的纯规格树。目录发现重名时回滚该批已暂存的成员。命令登记的返回值通过 `Symbol.dispose` 撤回该批。撤回关闭新调用的接纳，已接纳的调用仍由 owner lease 跟踪。代停止时取消在途调用并等待排空，再释放 owner 资源。

目录按定义和命令名索引，地址中没有 fork 维度，因此只接受默认节点登记。候选代单独暂存成员表。Core 的同步 `publishCommit` 移除已退出代并发布接纳的代。目录仅在可见描述变化时推进 revision。`snapshot()` 返回按定义和名称排序的冻结描述，`subscribe()` 观察可见变化。

`execute({ definition, name }, input, call?)` 查找当前已提交成员。静态调用 `execute(def, input, call?)` 还核对注册成员的规格身份。成员缺失返回 `CommandNotFoundError`，同名成员换成新规格时，旧静态引用返回 `PublicationGoneError`。命令内核在 lease 期间校验和复制输出。

### 登记身份与目录版本

审批或模型推理期间可能发生同契约重挂。目录可以沿用展示快照，已经选定的那次登记却已撤回。把 `revision` 当作登记身份会放行同名新实现，也会让其他命令的变动误伤这次选择。

[`CommandDirectory.capture`](../packages/commands/src/pluxel/directory.ts) 从当前提交的成员表取出每次登记独有的冻结描述。对外只提供描述、即时的 `current` 和延后执行的入口。引用不持有旧处理器、owner 或授权上下文。执行时同步比对当前成员的描述身份，匹配后直接进入原有执行路径取得 lease。撤回与同名替换均拒绝旧调用，已经接纳的调用仍遵循原有结算规则。

[生命周期回归](../packages/commands/tests/pluxel-lifecycle.test.ts)同时检查展示快照复用、旧选择失效、按旧描述的地址重新捕获新登记以及显式撤回。载体负责决定是否要求重新选择和授权。[公开调用方式](../docs/plugin-development/commands.md#延后执行选中的命令)

## 载体与输入

本地入口 `compileCommandInput()` 复用命令内核的 schema 校验与解码。需要自行管理授权与结算的载体用 `ArgvRoutes<T>` 将描述符挂到目标，`match()` 选择最长路径，`parse()` 在通过准入后才创建候选输入。已排队的匹配仍持有原目标，载体负责在撤销时取消。独立程序的 `createArgvRouter()` 基于同一语法表，一次返回命令与参数。

`describeCommand(def)` 读取该静态规格的冻结 wire 契约。投影只持有定义与宿主服务，每次调用用 `Commands.execute(def, input, call)` 核验当前发布代和可信上下文，输入解码与输出校验都在提供方的调用期内完成。[载体回归](../packages/commands/tests/carrier.test.ts)

## 可信上下文

`defineCallContext<T>(name, options)` 在 Core 中定义可信值的键。`key.of(value)` 签发不透明条目。键对值类型保持不变性，同值类型且静态身份不同的键可声明字面量名称。静态命令在调用点检查条目元组，缺项诊断给出上下文属性名。动态调用及 RPC 会话可提交普通数组。运行时按键对象身份验证签发条目，缺项返回 `ContextRequiredError`。[Core 实现](../packages/core/src/internal/call-context.ts)

执行信号合并调用、所属代、`signal(value)` 钩子与截止时间。`bind(value, { signal })` 用最终信号适配入口值。处理函数的上下文字段和 `get(key)` 读取适配后的值。`CommandInvocationEvent` 记录 Plugin 定义和命令名，`get(key)` 读取原入口值，完成事件的 `outcome` 为 `'ok'` 或失败的 `_tag`。

命令内核只校验输入和可信上下文。需要先查资源归属、组合多个动作或过滤批量结果时，由业务处理函数在取得实际目标后调用权限服务。权限服务用同一 Core 原语定义 `permContext`。其 `mapError` 将执行中的 `PermissionEngineError` 映射为 `DependencyError`。业务方法使用静态 `Perm.Scope` 扩展 `caller`，使用静态 `Perm.Action` 裁决。[权限指南](../docs/plugins/permissions.md) · [发行隔离回归](../packages/rolldown/tests/permissions-published-contract.test.ts)

## 静态业务端点与 SDK

`defineCommandApi` 组合静态命令定义，每个叶子保留已编译描述和原定义引用。`createCommandEndpoint` 按公开路径生成原生 `RpcTarget`，每一层分组都是一个可释放的能力。会话可绑定可信上下文和可选的 `allow({ path })`。省略过滤器时公开整棵应用方法树。配置后，发现与调用检查同一个完整路径，执行仍经目录核对注册的规格。分组关闭传播到该分支的在途调用。启用摘要检查时，会话首次计算可见清单摘要，计算失败后可在下次调用重试。

`commands.json` v4 用非空的 `path` 序列标识叶子。方法摘要覆盖路径、wire schema 和 `requiredContexts`，总摘要按稳定次序汇总方法摘要。独立 CLI 逐段匹配路径，保留离线路径的首词，避免快捷路由在发布状态变化时占用规范前缀。失效的快捷路由退出帮助和派发，原因见 `diagnostics`。MCP 用路径生成工具名并投影自包含 schema，认证与调用由应用的 MCP server 完成。

同仓类型从 `CapnwebCommandApi` 与 `CapnwebCommandErrors` 推导。`commandSdk` 用原生 TypeScript 递归生成嵌套声明，并在独立子进程求值指定入口以生成清单。求值超过 15 秒会终止并报告契约入口及可能挂起的副作用或句柄。[SDK 用法](../docs/plugin-development/commands.md#构建客户端-sdk)

Cap’n Web 以 RPC 拒绝报告命令失败。已声明的领域错误投影为 `CommandDomainError`，`reason` 取领域标签，`details` 取公开且可编码的 JSON 字段。`CommandRejectedError` 保留自己的标签。`InternalCommandError` 与 `DependencyError` 对外使用通用消息，原因留给服务端诊断。[传输投影](../packages/commands/src/adapters/failure.ts)

## 设计提案

[静态定义与远程调用](proposals/COMMAND_DEFINITIONS.md)讨论导出和登记捕获。[Commands 与 Agent 调用架构](proposals/AGENT_COMMANDS.md)区分已交付的端点能力与拟议的按需检索、沙盒执行。

## 实现与回归

| 契约                 | 实现与回归                                                                                                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 规格、编译与校验     | [声明](../packages/commands/src/pluxel/definition.ts)、[内核](../packages/commands/src/define.ts)、[发布校验](../packages/commands/tests/published.test.ts)                                                                             |
| 注册、调用、撤回     | [目录](../packages/commands/src/pluxel/directory.ts)、[Host 回归](../packages/commands/tests/pluxel-lifecycle.test.ts)、[并发权限](../packages/services/tests/services/command-permissions.test.ts)                                     |
| 端点、CLI 与 MCP     | [端点](../packages/commands/src/adapters/capnweb.ts)、[Host HTTP batch](../packages/commands/tests/command-export.test.ts)、[CLI](../packages/cli/tests/command-cli.test.ts)、[清单与 MCP](../packages/commands/tests/manifest.test.ts) |
| SDK 发行与脚本       | [SDK 构建](../packages/rolldown/src/commands/sdk.ts)、[独立 SDK 消费方](../packages/rolldown/tests/command-sdk.test.ts)、[Vite 与 Node 脚本](../packages/services/tests/installed/commands.smoke.mjs)                                   |
| 独立 argv 与聊天命令 | [argv](../packages/commands/src/argv/router.ts)、[CLI 用法](../packages/commands/README.md#cli-layout)、[Chimel](../docs/plugin-development/commands.md#向-chimel-机器人提供聊天命令)                                                   |
