# 待讨论与待验证的设计

本目录记录仍会改变实现选择的问题。当前契约见[工程索引](../README.md)，使用方式见[公开文档](../../docs/index.md)，已执行验收的环境和范围见[工程记录](../records/README.md)。

当前行为见 [Commands 集成边界](../COMMANDS.md)。后续设计分为[插件包导出](COMMAND_DEFINITIONS.md)、[Agent 调用](AGENT_COMMANDS.md)与[执行后端](AGENT_WORKFLOW.md)。

| 提案                                                   | 待判断的问题                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| [插件分发与市场](plugin-distribution/README.md)        | 自建 registry 能否恢复同一发行的制品，带 provenance 的发行如何收录，安装预检还缺哪些事实，私有目录需要哪些读取权限 |
| [跨平台 Host](PLATFORM_NEUTRAL_RUNTIME.md)             | 跨 isolate 的状态写入与恢复、平台服务及远程 Workbench 会话由谁持有                                                 |
| [Workbench 浏览器运行时](workbench-frontend/README.md) | 浏览器 Pluxel 如何管理插件、Cap’n Web 能力和页面贡献，停用时如何局部撤回                                           |
| [Agent 执行与控制](AGENT_WORKFLOW.md)                  | 远端 Vite 如何定位脚本，Cloudflare 如何持有一次执行，离线校验能覆盖哪些输入                                        |
| [源码工作区归档的跨平台验收](SOURCE_WORKSPACE_CI.md)   | 原生扩展按哪些平台分别打包，复用旧缓存的独立 runner 是否得到对应产物                                               |
| [表单适配器与远程校验](schema-form/README.md)          | 哪些真实调用方需要自有控件、独立源码投影或失焦时的服务端校验                                                       |
| [Plugin fork 的取舍](REMOVE_PLUGIN_FORKS.md)           | 哪些实际部署依赖独立节点，收缩身份后现有持久数据和控制调用如何处理                                                 |
| [Elysia 外部承载](NATIVE_ELYSIA_APPLICATION.md)        | 等价路由冲突、包版本准入和外部应用生命周期各需要什么依据                                                           |
| [插件包如何导出命令契约](COMMAND_DEFINITIONS.md)       | 公开命令树的导出范围、纯契约子路径和跨包验证                                                                       |
| [Agent 调用 Commands](AGENT_COMMANDS.md)               | 按需发现、沙盒回连、传递 RPC 引用与多步调用归因                                                                    |
