# Commands 集成边界

`@pluxel/commands` 负责命令定义、校验、argv 路由、清单与传输适配。`@pluxel/services/commands` 管理每台 Host 上由插件节点登记的业务命令。授权由业务方法和可信入口决定。Chimel 的机器人独立持有聊天命令的挂载和回复。[各场景的 API](../docs/plugin-development/commands.md) · [命令内核实现](../packages/commands/docs/DESIGN.md)

## Host 命令目录

`defineCommands.plugin(Owner, specs)` 创建以命令 ID 为键的静态定义。Plugin 和 Part 在各自的 `init()` 中将静态定义绑定到 `execute(input, ctx)`，共享所在节点的命令名空间。fork 可注册同一套定义，`.on(nodeAddress)` 将静态调用引用定向到同一 Plugin definition 的指定节点。

`commands()` 为每台 Host 安装独立目录。定义首次用于注册或离线导出时，内核编译输入、输出 schema 和可选 CLI 布局。`register(def, execute)` 返回本条句柄，`register(defs, handlers)` 返回按命令 ID 索引的句柄和整组的 `dispose()`、`[Symbol.dispose]()`。任一登记失败会撤回本批次已暂存的登记。成功结果在 owner invocation lease 内按输出 schema 校验并复制。

每个候选代有自己的成员表。Core 的同步 `publishCommit` 给出最终进入运行态和已经退出的代。目录在此时提交仍有效的登记，只有可见描述变化时才推进 revision。启动中或失败的登记均不进入快照。`snapshot()` 返回按节点、成员名排序的冻结描述与目录 revision。同一份快照可用于离线检查。精确节点的导出规则在目录生成的快照中定位该节点的连续区间，外部提供的快照按传入顺序匹配。

`execute({ node, name }, input, call?)` 查找当前已提交成员，缺失时返回 `CommandNotFoundError`。`execute(def, input, call?)` 还核对登记引用的是同一个静态定义，提供该定义对应的 wire 输入、上下文与返回类型。定义换代后的旧引用和撤回的登记句柄都返回 `PublicationGoneError`。手动 `dispose()` 保留在途调用和本次撤回范围之外的成员。代停止时关闭接纳，取消在途调用并等待其释放 lease，再清理 owner 资源。

## 可信上下文

可信入口用 `key.of(value)` 生成进程内 entry，通过 `call.context` 传递。Services 的 [共享协议](../packages/services/src/internal/call-context.ts) 使用 key 对象身份查找已签发的 entry，验证在创建 entry 和执行时各做一次。调用方可以复用 entry 数组。命令将上下文字段预编译为条目数组，按 key 线性查找，缺少声明所需的值时返回 `ContextRequiredError`。

`HostCommandContext` 提供 `signal`、`deadlineMs`、`cli` 和 `get(key)`。命名字段与 `get(key)` 读取该次适配后的上下文。`CommandInvocationEvent.get(key)` 读取入口提供的值，结束事件的 `outcome` 记录 `'ok'` 或失败的 `_tag`。取消信号合成后再绑定上下文，保留调用者、所属代和截止时间的取消语义。

Permissions 通过包内共享协议定义 `permContext`，将最终信号传给 `Perm.Context`。业务方法用 `caller.with(...)` 选取权限维度，同一个方法可供直接调用和命令调用。`permContext` 通过执行器提供的工厂把 `PermissionEngineError` 映射为 `DependencyError`。Permissions 入口可独立加载与打包。[权限指南](../docs/plugins/permissions.md) · [安装态回归](../packages/rolldown/tests/published-permissions.test.ts)

## 失败协议

执行返回 `better-result` 的 Result。内置失败为 `@pluxel/commands` 导出的 `TaggedError`。静态定义声明 `errors` 后，可在进程内直接转发对应领域错误实例，调用方按类的 `.is()` 或 `_tag` 分支。未知异常、无效 Result 和未声明的领域失败由执行器监督并保留诊断原因。

Cap’n Web 和 CLI 读取公开的 `_tag` DTO。领域错误投影为 `CommandRejectedError`，`reason` 取领域 `_tag`，`details` 取去掉 `_tag`、`name`、`message`、`cause`、`stack` 后的可枚举字段。公开详情通过严格 JSON 与 Cap’n Web 字段检查。`InternalCommandError` 和 `DependencyError` 使用通用公开消息，内部诊断留在执行进程。[失败类](../packages/commands/src/failures.ts) · [传输投影](../packages/commands/src/adapters/capnweb.ts)

## 业务端点与生成包

应用将描述映射为具名的 group 和 method。`selectCommandExports(rules)` 直接引用静态定义或整组，可离线生成契约包。`selectCommandExports(snapshot, rules)` 从已提交快照选择实际登记的节点、fork 和成员。`writeCommandPackage()` 和 `compileCommandExports()` 消费同一映射。生成器校验 schema、引用和 Cap’n Web 保留字段，在独占写锁下更新包入口并回收旧制品。

`commands.json` v3 的 `contractHash` 涵盖方法名、wire schema 和 `requiredContexts`。上下文名称排序、去重，空列表省略。整体 `digest` 汇总契约指纹。新增上下文要求改变契约，SDK 以 `Requires context` 注释提示服务端所需的上下文。描述、CLI 布局和注解可独立修订。[导出用法](../docs/plugin-development/commands.md#从登记快照导出契约包)

发布编译时构造原生 `RpcTarget` 的 prototype、分组属性、公共清单与契约指纹。会话绑定已认证的执行上下文，每次调用检查当前允许范围与登记事实。受限发现使用同一范围过滤清单。接纳向 Host 目录传递会话或分组的取消信号。成功结果在 wire 边界经过保留字段和深度检查，公开失败剥离本地诊断。目录的 `subscribe()` 用于更新后续会话的编译结果。配置控制的成员通过配置保存的 `restart_required` 和节点换代采用。[部署入口](../docs/plugin-development/commands.md#提供业务端点)

MCP 投影扩展操作者对已授权发布的只读观察，可转换工具名和自包含的 schema 引用。应用自己的 MCP server 拥有身份、工具选择和调用。发布继续采用 TypeBox 与严格 JSON 值。更换 Schema 生态等待稳定的 Standard JSON Schema 契约和具体消费方。

## 挂载与覆盖

独立 CLI 按 binding 持有路由。挂载时可改路径和帮助说明，省略 `cli` 继承参数布局，`cli: {}` 恢复自动长选项。Chimel 由机器人按贡献节点和成员名决定覆盖，挂载的存续同时受机器人和贡献节点的生命周期约束。[CLI 示例](../docs/plugin-development/commands.md#挂载独立-cli) · [聊天示例](../docs/plugin-development/commands.md#向-chimel-机器人提供聊天命令)

外部 CLI 的规范路径是公开 group 和 method。替换快捷路由配置时，配置冲突保留上次有效配置。成员清单变化时，失效的快捷路由同时退出帮助和派发，原因保存在 `diagnostics`。离线 group 保留首词，已解析的调用固定所选成员。

## 实现与回归

| 契约                            | 实现与回归                                                                                                                                                                                                                                                                                                |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令定义、codec、输入与输出校验 | [内核](../packages/commands/src/define.ts)、[发布校验](../packages/commands/tests/published.test.ts)                                                                                                                                                                                                      |
| 路由覆盖、帮助与派发            | [argv](../packages/commands/src/argv/router.ts)、[外部 CLI 回归](../packages/commands/tests/remote-cli.test.ts)                                                                                                                                                                                           |
| 节点与代际提交、权限与撤回      | [目录](../packages/services/src/commands/directory.ts)、[Host 回归](../packages/services/tests/services/commands-service.test.ts)、[并发授权与换代](../packages/services/tests/services/command-permissions.test.ts)、[双 Vite 与 Node 脚本快照](../packages/services/tests/installed/commands.smoke.mjs) |
| 生成包与 Cap’n Web 调用         | [生成器](../packages/commands/src/sdk.ts)、[类型消费方](../packages/commands/tests/sdk.test.ts)、[真实 Host HTTP batch](../packages/services/tests/services/command-export.test.ts)                                                                                                                       |
| 外部 CLI 与写入回执             | [CLI 二进制的离线帮助与认证调用](../packages/cli/tests/command-cli.test.ts)、[包管理插件确认回复丢失后的状态核对](../plugins/package-manager/tests/native-materialization.test.ts)                                                                                                                        |
