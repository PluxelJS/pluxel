# Commands 集成边界

`@pluxel/commands` 负责命令定义、校验、argv 路由和 Cap’n Web 导出。`@pluxel/services/commands` 管理每台 Host 上由插件节点登记的业务命令。Chimel 的机器人独立持有聊天命令的挂载和回复。[各场景的 API](../docs/plugin-development/commands.md) · [命令内核实现](../packages/commands/docs/DESIGN.md)

## Host 命令目录

`@pluxel/services/commands` 的 `commands()` 为每台 Host 安装独立目录。Plugin 及其 Part 在各自的 `init()` 中登记，共享同一节点下的成员名空间。fork 各有自己的节点地址。命令内核在登记时编译输入、输出 schema 和可选 CLI 布局，成功结果在 owner invocation lease 内按输出 schema 校验并复制。

每个候选代有自己的成员表。Core 的同步 `publishCommit` 给出最终进入运行态和已经退出的代。目录在此时提交仍有效的登记，只有可见描述变化时才推进 revision。启动中或失败的登记均不进入快照。`snapshot()` 返回按节点、成员名排序的冻结描述与目录 revision。同一份快照可用于离线检查。精确节点的导出规则在目录生成的快照中定位该节点的连续区间，外部提供的快照按传入顺序匹配。

`execute({ node, name }, input, run?)` 查找当前已提交成员，缺失时返回 `COMMAND_NOT_FOUND`。`register()` 返回的句柄固定本次登记，撤回后返回 `PUBLICATION_GONE`。手动 `dispose()` 保留在途调用和同节点的其他成员。代停止时关闭接纳，取消在途调用并等待其释放 lease，再清理 owner 资源。

命令目录分别接纳普通实现、仅消费可信主体的实现和原生保护操作。`bindCommandCaller` 在绑定时验证原生调用者，目录提供绑定后的调用函数及其命令返回类型。每次调用重新验证主体，独立查找当前成员并获取 lease。直接执行 `Perm.protect` 的公开声明只依赖 Core 与 Services 自有的调用协议。

权限操作按本次解码资源读取当前策略视图，验证有效性后同步进入业务函数。业务操作、命令发布和动作同属一个 Plugin generation。调用者、身份、owner 和截止时间的取消共同传入检查和业务执行。主体只通过可信执行路径传入，CLI 原文属于该次命令上下文。权限引擎故障在受保护命令边界映射为 `DEPENDENCY`。[业务调用](../docs/plugin-development/commands.md#在-host-发布业务命令) · [治理入口](../docs/development/scripts.md)

## 业务端点与生成包

应用将已提交的描述映射为具名的 group 和 method。部署拥有选择规则，`selectCommandExports` 提供节点和 fork 的显式成员映射。`writeCommandPackage()` 和 `compileCommandExports()` 消费同一映射。生成器校验 schema、引用和 Cap’n Web 保留字段，在独占写锁下更新包入口并回收旧制品。工具通过 `commands.json` 的契约摘要检测旧包漂移。摘要涵盖方法名、wire schema 和成员访问要求，描述、CLI 参数布局及安全注解可以独立修订。[导出用法](../docs/plugin-development/commands.md#从登记快照导出契约包)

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
