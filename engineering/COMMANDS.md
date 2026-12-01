# Commands 集成边界

`@pluxel/commands` 拥有 transport-neutral command kernel 和协议投影；Services 拥有 Host 集成、publication 和生命周期。公开用法见 [Commands](../docs/plugin-development/commands.md)，定义、parser 和性能设计见 [package design](../packages/commands/docs/DESIGN.md)，API 清单见 [package README](../packages/commands/README.md)。

## Host 命令目录

`@pluxel/services/commands` 的 `commands()` 为每台 Host 安装独立目录。Plugin 及其 Part 在各自的 `init()` 中登记，共享同一节点下的成员名空间。fork 各有自己的节点地址。命令内核在登记时编译输入、输出 schema 和可选 CLI 布局，成功结果在 owner invocation lease 内按输出 schema 校验并复制。

每个候选代有自己的成员表。Core 的 `prepareCommit` 给出最终进入运行态和已经退出的代，服务依此准备节点映射，`publishCommit` 同步将其发布。启动中或失败的登记均不进入快照。`snapshot()` 返回按节点、成员名排序的冻结描述与目录 revision。同一份快照可用于离线检查。

`execute({ node, name }, input, context)` 查找当前已提交成员，缺失时返回 `COMMAND_NOT_FOUND`。`register()` 返回的句柄固定本次登记，撤回后返回 `PUBLICATION_GONE`。手动 `dispose()` 保留在途调用和同节点的其他成员。代停止时关闭接纳，取消在途调用并等待其释放 lease，再清理 owner 资源。

业务入口提供原生 `permissionContext`。服务合成权限上下文信号、调用者信号、owner 信号与截止时间，同一信号传入 handler 的 `signal` 和 `permissionContext.signal`。权限引擎故障返回 `DEPENDENCY`。生命周期治理使用 Script SDK 的 `sdk.plugin(node)` 和 Management 服务。[业务调用](../docs/plugin-development/commands.md#在-host-发布业务命令) · [治理入口](../docs/development/scripts.md)

## 业务端点与生成包

应用将已提交的描述映射为具名的 group 和 method。调用方的 `writeCommandPackage()` 和服务端的 `createCommandTarget()` 接受相同的映射。包只含公开成员的声明及描述。生成器先完成 schema、引用和 Cap’n Web 保留字段检查，再写入按内容寻址的文件，最后原子更新包入口。具体部署的选择、命名和跨版本兼容规则由应用决定。[导出用法](../docs/plugin-development/commands.md#从登记快照导出契约包)

每个服务端会话在原生 `RpcTarget` 的 prototype 上安装具名方法。每次调用在接纳前读取当前导出范围，检查原目标及输入输出 schema，然后进入 Host 目录的执行边界。会话身份和权限由业务端点绑定。成功交付可投影的 JSON，失败通过 RPC 拒绝传播，公开的 `commandFailure` 移除本地 cause。MCP 和外部 CLI 使用同一份公开成员描述及业务端点。

| 契约                            | 实现与回归                                                                                                                                                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 命令定义、codec、输入与输出校验 | [内核](../packages/commands/src/define.ts)、[发布校验](../packages/commands/tests/published.test.ts)                                                                                                                   |
| 路由覆盖、帮助与派发            | [argv](../packages/commands/src/argv/router.ts)、[外部 CLI 回归](../packages/commands/tests/remote-cli.test.ts)                                                                                                        |
| 节点与代际提交、权限与撤回      | [目录](../packages/services/src/commands/directory.ts)、[Host 回归](../packages/services/tests/services/commands-service.test.ts)、[双 Vite 与 Node 脚本快照](../packages/services/tests/installed/commands.smoke.mjs) |
| 生成包与 Cap’n Web 调用         | [生成器](../packages/commands/src/sdk.ts)、[类型消费方](../packages/commands/tests/sdk.test.ts)、[真实 Host HTTP batch](../packages/services/tests/services/command-export.test.ts)                                    |
