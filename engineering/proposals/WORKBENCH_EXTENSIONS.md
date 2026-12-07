# Workbench 前端扩展与官方页面重构提案

浏览器 Host 的目标设计和作者接口见 [Workbench 浏览器运行时提案](workbench-frontend/README.md)。这里保留 Vault 管理试点的设计背景。

建议让有独立业务职责的官方页面使用与第三方插件相同的 Workbench 接口，继续由 MF2 交付自定义 React 页面。首个试点是 Vault 管理。用户应当能从应用目录找到 Vault、完成管理操作，并在 Vault 页面插件停用后，仍能从内置安全页了解宿主的访问状态。

## 从 Cordis 借鉴的设计

Cordis WebUI 在浏览器中创建自己的 Context。内置首页通过 `root.use(home)` 安装，首页插件调用 `ctx.client.router.page(...)` 注册 Vue 页面。外部扩展经过动态导入，也交给客户端 Context 安装和释放。这里的首页扩展接口也对外开放。模块怎样送到浏览器，可以独立选择。[Cordis 启动入口](https://github.com/cordiverse/webui/blob/642ad36338646217eb9febc00ad21c432221420d/packages/client/app/index.ts#L12) · [首页插件](https://github.com/cordiverse/webui/blob/642ad36338646217eb9febc00ad21c432221420d/packages/client/app/home/index.ts#L4) · [扩展加载器](https://github.com/cordiverse/webui/blob/642ad36338646217eb9febc00ad21c432221420d/packages/client/client/plugins/loader.ts#L38)

Pluxel 分别管理入口和每次打开的文档。后端 Plugin 在 `init()` 中发布入口，Host 根据该代插件的运行状态决定能否打开，停用时撤回。Shell 持有认证会话和工作区布局。用户每打开一次 View，Workbench 都为这份文档创建独立的 RPC 句柄。MF2 按已接纳的 manifest 加载 renderer、共享 React，React Bridge 负责挂载和销毁。关闭一份文档只释放这次打开的资源。同一插件的另一份文档仍可工作。[Workbench 打开与撤回](../WORKBENCH.md) · [浏览器实现](../../packages/workbench/src/workbench/federation.ts)

官方页面按交互需要选择同样的形式。说明、状态和简单操作可以用 Shell 渲染的 Content，纯 Content 无需加载插件 JS。需要自定义交互时用 View。已有插件要把另一个插件提供的完整界面放进自己的标签页或面板时，可以使用 Attachment。[跨插件界面组合](../../docs/workbench/composition.md)

## Vault 管理试点

Vault 管理通过普通 View 发布，Shell 的安全页提供宿主访问状态和应用目录入口。[装配 Vault 管理页](../../docs/host/services.md#vault-管理页) · [Workbench 操作](../../docs/workbench/operations.md#管理-vault) · [测试入口](../WORKBENCH_FLEXLAYOUT_VALIDATION.md#vault-管理回归)

## 试点留下的问题

仓库的 WXT 扩展已经用 `@pluxel/host/embedded` 在页面里启停本地规则，页面关闭时释放 Host。Vault 试点仍由后端发布界面，浏览器每开一份文档就取得一个 Workbench RPC 句柄。浏览器 Host 提案将页面发布、前端插件依赖和它拥有的能力引用纳入同一个本地生命周期。服务端继续接纳业务调用。[WXT 页面 Host](../../projects/host-wxt/src/application.ts) · [浏览器运行时提案](workbench-frontend/README.md)
