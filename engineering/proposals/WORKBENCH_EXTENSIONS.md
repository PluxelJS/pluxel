# Workbench 前端扩展与官方页面重构提案

建议让有独立业务职责的官方页面使用与第三方插件相同的 Workbench 接口，继续由 MF2 交付自定义 React 页面。首个试点是 Vault 管理。用户应当能从应用目录找到 Vault、完成管理操作，并在 Vault 页面插件停用后，仍能从内置安全页了解宿主的访问状态。

## 从 Cordis 借鉴的设计

Cordis WebUI 在浏览器中创建自己的 Context。内置首页通过 `root.use(home)` 安装，首页插件调用 `ctx.client.router.page(...)` 注册 Vue 页面。外部扩展经过动态导入，也交给客户端 Context 安装和释放。这里的首页扩展接口也对外开放。模块怎样送到浏览器，可以独立选择。[Cordis 启动入口](https://github.com/cordiverse/webui/blob/642ad36338646217eb9febc00ad21c432221420d/packages/client/app/index.ts#L12) · [首页插件](https://github.com/cordiverse/webui/blob/642ad36338646217eb9febc00ad21c432221420d/packages/client/app/home/index.ts#L4) · [扩展加载器](https://github.com/cordiverse/webui/blob/642ad36338646217eb9febc00ad21c432221420d/packages/client/client/plugins/loader.ts#L38)

Pluxel 分别管理入口和每次打开的文档。后端 Plugin 在 `init()` 中发布入口，Host 根据该代插件的运行状态决定能否打开，停用时撤回。Shell 持有认证会话和工作区布局。用户每打开一次 View，Workbench 都为这份文档创建独立的 RPC 句柄。MF2 按已接纳的 manifest 加载 renderer、共享 React，React Bridge 负责挂载和销毁。关闭一份文档只释放这次打开的资源。同一插件的另一份文档仍可工作。[Workbench 打开与撤回](../WORKBENCH.md) · [浏览器实现](../../packages/workbench/src/workbench/federation.ts)

官方页面按交互需要选择同样的形式。说明、状态和简单操作可以用 Shell 渲染的 Content，纯 Content 无需加载插件 JS。需要自定义交互时用 View。已有插件要把另一个插件提供的完整界面放进自己的标签页或面板时，可以使用 Attachment。[跨插件界面组合](../../docs/workbench/composition.md)

## 首个改动选 Vault 管理

`VaultAdminPlugin` 已经发布 `VaultWorkbench.overview`。它的 renderer 通过当前文档借用的 `host.management.security` 访问 Vault，授权和实际操作由服务端处理。内置 `/security` 页读取宿主访问策略、认证提供方和就绪状态，也提供了 Vault 操作。[发布插件](../../packages/services/src/plugins/vault/index.ts) · [Vault renderer](../../packages/services/src/plugins/vault/ui/overview.tsx) · [内置安全页](../../packages/workbench/shell/src/app/security/SecurityScreen.tsx)

两处表单都调用 `unlock()` 和 `setDeployRecipients()`。直接移除内置表单会丢失一种查找凭据的方式。安全页已经用 `vault.scopes()` 展示使用中或有存储记录的作用域，还能为其他插件预置凭据。插件页目前从插件目录选节点，再按命名空间读取元数据。插件清单和实际使用的作用域是两份不同的数据。[安全页的 Vault 控件](../../packages/workbench/shell/src/app/security/VaultSecuritySection.tsx) · [插件页的凭据面板](../../packages/services/src/plugins/vault/ui/panels.tsx)

1. 先在 `overview` 中用已有的 `host.management.security.vault.scopes()` 列出节点和命名空间。用户可以点选已有作用域，也可以从插件目录选择尚无记录的节点来预置凭据。列举失败应显示错误，成功返回空列表时才显示空状态。两条路径都沿用现有的元数据和写入接口。[View 可借用的管理接口](../../packages/workbench/src/workbench/management.ts)
2. 验证这两条路径以及解锁、维护部署接收方的成功、拒绝和只读状态后，把 Vault 操作集中到 `overview`，移除安全页内重复的表单。原位置提供通往“应用”目录的入口。认证入口和连接失败提示随 Shell 启动。完成认证后，用户即使打不开 Vault 页，也能查看宿主访问状态。
3. 需要 Web 管理 Vault 的应用显式装配 `VaultAdminPlugin`。需要默认直达的部署可在已有的 `initialShortcuts` 中指定 `VaultAdminPlugin.nodeAddress()` 和入口键 `overview`。Shell 用当前发布目录解析节点和入口，沿用用户已经保存的固定项。[Vault 入口定义](../../packages/services/src/plugins/vault/workbench.ts) · [固定常用应用](../../docs/workbench/operations.md#固定常用应用)

### 验收

- 从“应用”目录打开 Vault。浏览目录时无需加载 Vault renderer。进入页面后，能按命名空间找到一条已有记录，也能给尚无记录的插件预置一项测试凭据。用只读后端打开同一页时可以查看元数据，写入控件应体现后端的只读状态。若加载 renderer 失败，用户能看到打开失败，也能回到宿主的访问状态页。
- 分别打开两份 Vault 文档，关闭其中一份，再从另一份刷新。停用 `VaultAdminPlugin` 后，旧句柄失效，新打开被拒，Management 仍可读取 Vault 状态。重新启用后，从原入口能打开一份新文档。[Vault 插件回归](../../packages/services/tests/vault-plugin.test.ts) · [View 资源释放回归](../../packages/workbench/tests/workbench-federation.test.tsx)
- 关闭 Workbench、启用 Management，通过已认证的管理会话写入一项测试凭据，再由指定插件从对应的命名空间读回。实施时复用现有的无界面运行和 Management 测试，把新增的浏览器回归集中在“从目录打开、操作、停用后返回安全页”这一条用户路径上。[Management 会话回归](../../packages/services/tests/management/vault-metadata.test.ts)

## 何时再引入浏览器端 Host

仓库的 WXT 扩展已经用 `@pluxel/host/embedded` 在页面里启停本地规则，页面关闭时释放 Host。如果把每个 View 也登记为浏览器 Plugin，后端撤回入口或认证会话失效时，就得把同一次撤回同步到第二张插件图。是否值得，取决于关闭最后一份相关文档后还有哪些逻辑必须运行。[WXT 页面 Host](../../projects/host-wxt/src/application.ts)

例如，命令面板只需打开已发布页面时，目录中的入口就够了。若独立安装的前端插件需要在没有业务文档时响应快捷键、调用另一前端插件提供的命令，并在提供方停用时撤回注册，这才给浏览器 Host 带来明确的职责。届时可用一组实际插件验证本地依赖和资源回收。服务端继续裁决业务权限和入口可用性。
