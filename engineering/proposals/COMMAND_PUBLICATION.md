# 命令定义、挂载覆盖与 Cap’n Web 导出

插件在自己的节点登记命令。独立 CLI 和聊天各自挂载定义。需要向外部程序交付能力时，先选 Host 读取登记快照，再显式选择要导出的成员。调用方生成类型包，业务端点用同一份选择提供具名 RPC 方法。下表是已落地的入口。

| 场景                   | 入口与行为                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 插件发布命令           | 在 Plugin 或 Part 的 `init()` 调用 `ctx.service(Commands).register({ name, description, input, output, cli?, execute })`。Core 提交本代后对外可见。                                                     |
| 已登记命令的进程内调用 | 发布者用 `handle.execute(input, context)` 固定本次登记，`handle.dispose()` 撤回；其他调用方用 `commands.execute({ node, name }, input, context)` 找当前成员。同名 fork 各有节点地址。                   |
| 独立 CLI               | `defineCommand({ …, cli })` 定义，`router.bind(command, overrides?)` 挂载。移除 `toCli()`、`CliCommand`、`tail.text()` 和 `tail.json()`。                                                               |
| Chimel 机器人          | `defineChatCommand({ …, cli, execute })` 定义，`bot.register(definition)` 接入选中的机器人。文本、按钮和 slash options 共用输入校验及带身份的 ChatContext。两端退出均撤回并等待在途调用。               |
| 操作运行实例           | `pluxel script run ./dev/commands.ts` 选择本地项目、profile 和实例；`--endpoint` 切到远端。一次运行可以做多步操作，`script result/cancel` 使用原 receipt。插件治理归 `sdk.plugin(node)` 与 Management。 |
| 导出业务契约           | 脚本返回 `sdk.ctx.service(Commands).snapshot()`，得到 `{ revision, descriptors }`。调用方把已选的成员交给 `writeCommandPackage(members, { name, out })`，可用同一快照和选择离线重建。                   |
| 远程业务调用           | Host 用 `createCommandTarget(current, execute)` 开放方法。消费方从包导入 `AppCommands`，用原生 `api.weather().forecast({ city })`。外部 `pluxel cmd` 与 MCP tools 使用包里的公开描述及业务端点。        |

通用 command registry、逐命令 RPC/MCP 适配、Host 聊天 mount 和根 `plugin.*` 管理命令的调用方已迁往上述入口。手写领域 RPC 仍使用原生 `RpcTarget`。[API 示例](../../docs/plugin-development/commands.md) · [工程边界](../COMMANDS.md)

## 挂载覆盖

定义省略 `cli` 时，输入对象的字段生成长选项；写 `cli: { positionals: ['city'] }` 后即可直接输入城市。定义还可配置默认路径与别名、option 名与格式、文本或 JSON 尾参。

每次挂载可独立覆盖 `routes`、`description` 和整组参数布局。省略 `cli` 继承定义，`cli: {}` 恢复自动长选项。帮助与派发使用同一编译结果，释放一个 binding 只撤回它的路由。[覆盖示例](../../docs/plugin-development/commands.md#挂载独立-cli)

外部 CLI 的规范路径由公开 group 和 method 组成。快捷路由可以覆盖说明和布局；配置冲突保留上次有效配置，新快照使快捷路由失效时同时撤下帮助与派发并给出诊断。离线 group 保留首词，已解析的调用固定所选成员。[外部路由回归](../../packages/commands/tests/remote-cli.test.ts)

## 待设计的导出标准

| 开放问题                                                         | 已有机制                                                                                 |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 谁决定哪些节点和成员可导出？                                     | 每次显式给出所选成员。服务端在每次接纳时读取当前开放范围，业务方法通过会话身份裁决权限。 |
| 如何把节点、fork、带点的成员名映射为公共名字？快捷路由由谁维护？ | 生成器和 target 消费同一份已解析映射，检查静态名字、双向 schema 和结果投影。             |
| 部署变更后，怎样识别旧包与在线契约是否兼容？                     | 快照带目录 revision，写包失败保留上次完整产物。包文件的内容摘要用于原子替换。            |

具体配置语法、默认开放范围、命名规则及跨版本兼容策略留待该标准确定。调用方现在可以使用自己的显式选择。[从快照到消费方的完整示例](../../docs/plugin-development/commands.md#从登记快照导出契约包)

## 首次验收

- [真实 Host 的登记与撤回](../../packages/services/tests/services/commands-service.test.ts)覆盖初始化失败、同名 fork、旧句柄、身份、取消和在途调用。
- [两台 Vite 与独立 Node Host](../../packages/services/tests/installed/commands.smoke.mjs)执行同一个 snapshot 脚本，检查歧义、实例选择和 receipt。
- [独立消费方类型检查](../../packages/commands/tests/sdk.test.ts)和[真实 Host 的 HTTP 批次](../../packages/services/tests/services/command-export.test.ts)覆盖生成包、结果投影与拒绝传播。[具名方法实验](../experiments/README.md#命令调用链实验)另含三步调用及 WebSocket。
- [CLI 二进制](../../packages/cli/tests/command-cli.test.ts)通过已安装契约包查看帮助、按快捷路由发出已认证的请求。[聊天接入](../../docs/plugin-development/commands.md#向-chimel-机器人提供聊天命令)及其双端生命周期回归由 Chimel 维护。
- [包管理插件](../../plugins/package-manager/tests/native-materialization.test.ts)先返回可审核的计划，确认后返回逐项回执；丢失 HTTP 回复后用应用状态核对，重发同一计划得到 `INVALID_PLAN`。
