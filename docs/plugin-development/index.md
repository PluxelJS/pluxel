---
title: 插件开发指南
description: 掌握 Pluxel 插件的核心模型、依赖注入、生命周期管理、配置与测试方法。
---

在 Pluxel 中，业务功能以插件为单元进行封装。每个插件都是一个普通的 TypeScript 类，通过框架提供的上下文（Context）和生命周期管理基础设施，能够优雅地组织依赖、处理配置、管理异步任务并进行单元测试。

## 核心机制

插件通过 Context 使用框架内建能力。跨平台插件通过 `ctx.runtime` 读取宿主运行拓扑，或用 `(import.meta.pluxel?.target ?? 'node')` 在构建期裁剪平台专属分支；移植前先核对目标宿主提供的网络、存储和日志后端。 [跨平台宿主契约](../host/runtime-portability.md) · [构建期分支剪枝](../development/plugin-package.md#构建期分支剪枝)

- **[依赖与拓扑](./model.md)**：通过构造函数注入必需依赖、在 `init(setup: PluginInit)` 中用 `setup.optional` 读取初始化所需的可选依赖、用 `setup.attachTo` 登记独立回收的资源，并按生命周期耦合度在抽象令牌、桥接插件与中心注册表（`declare module`）等协作模式间选型。
- **[生命周期与清理](./lifecycle.md)**：通过 `init(setup: PluginInit)` 钩子启动后台任务，结合 `setup.signal` / `ctx.signal` 与 `ctx.effects` 登记资源释放回调，确保热重载与退出时无泄漏。
- **[配置模型](./configuration.md)**：使用 Valibot Schema、`declare static readonly $spec` 与 `this.$use.config()` 统一定义配置类型、默认值、运行时校验与 Workbench 管理表单。
- **事件通知**　用 `ctx.events.channel()` 或 `ctx.events.group(...)` 声明提供方的具名通道。宿主范围的通知用 `ctx.events.bus.emit(name, ...)` 广播。 [事件指南](./events.md)
- **[结构化日志](./logging.md)**：使用 `ctx.logger` 输出携带上下文的结构化日志，方便本地调试与运维排查。
- **[受管出站 HTTP](./outbound-http.md)**：通过 `ctx.wretch` 或 `ctx.fetch` 请求外部服务，沿用宿主的代理和出站限制。
- **插件状态与文件**　用 `ctx.state` 保存节点状态，用 `ctx.fs()` 读写文件。需要跨重启恢复时，在打开资源时请求持久后端。 [插件状态](./state.md) · [文件系统](./fs.md)
- **部署凭据**　用 `ctx.vault` 读取部署方注入的记录。需要在运行中修改凭据时，由宿主提供可写的加密后端。 [Vault](./vault.md)
- **[拆分内部逻辑（PluginPart）](./parts.md)**：对于逻辑庞大的插件，使用 `PluginPart` 拆分子模块与局部配置，随父插件统一启停。
- **[插件测试](./testing.md)**：借助 `@pluxel/test` 在纯内存测试宿主中进行端到端隔离验证。
- **[国际化](./i18n.md)**　用 Paraglide 生成类型化消息，在服务端与 Workbench 视图中传入本次使用的语言。

## 按需扩展服务

应用按业务需要安装以下服务。

- **网络接口**：[HTTP / WebSocket](./http.md) 将路由挂载到宿主的 Elysia 引擎中。
- **业务命令**　插件在自己的节点登记命令，应用读取快照并选择要通过 Cap’n Web 导出的成员。独立 CLI 和聊天机器人各自挂载命令。[Commands 用法与示例](./commands.md)
- **关系型数据**　通过宿主安装的数据库服务执行 SQL 查询与迁移。 [SQL 数据库](./database.md)
- **Node 任务与 Worker**：[Node 制品与任务](./node-artifacts.md) 执行后台工作线程与计算密集型逻辑。
- **可视化界面**：[Workbench 工作台](../workbench/index.md) 为插件定制可视化管理面板与交互视图。

## 设计建议与模式

在设计较复杂的业务交互时，建议参考以下设计模式：

- [插件架构与依赖选型](./architecture.md)：按契约稳定性、扩展拓扑、生命周期隔离、运行时依赖传播与演进成本选择单包、可选接入、桥接插件或中心注册表。
- [API 契约设计](./contracts.md)：明确插件对外暴露的方法签名、参数校验与对象所有权。
- [错误处理与 Better Result](./better-result.md)：在预期失败、可恢复分支与领域错误较多的场景下优雅处理返回结果。
- [本地缓存与异步工具](./kit.md)：管理内存缓存、并发排队、合并请求（singleflight）、超时重试与取消信号。
- [上线前检查清单](./review.md)：快速核对资源释放、配置默认值与测试覆盖情况。
