# Workbench 浏览器运行时提案

在浏览器启动 Pluxel Host，用普通 Plugin 装配前端功能。前后端都用本地依赖注入、`init()` 和 `ctx.effects` 管理各自的插件与能力。浏览器插件用 `Workbench.publish()` 注册普通 React 页面，MF2 交付浏览器插件模块。页面从本地依赖取得业务能力。需要跨进程时，该依赖通过认证会话使用 Cap’n Web。

Workbench 的打开流程收敛到查找入口、加载所属插件、匹配参数和挂载组件。打开 View 不再向服务端申请一份 Workbench RPC root。页面也不再用 descriptor 传递 API 类型。作者接口见 [API](API.md)。

## 试点证明了什么

Vault 迁移证明官方管理页可以通过普通 View 交付。每次打开创建的 `RpcTarget` 是空的，查询和写入已经通过认证会话的 Management 客户端完成。在隔离 Chromium 中，停用一个只发布 Markdown 的插件仍然让 Vault 重载，未保存的部署接收者输入丢失。现有 Workbench 发布变化会使共享会话失效，全局 `layoutRevision` 也参与页面挂载。试点给出了可以删除的资源路径和要修复的用户行为。 [Vault 发布](../../../packages/services/src/plugins/vault/index.ts) · [会话失效](../../../packages/workbench/src/services/workbench.ts) · [Shell 激活](../../../packages/workbench/shell/src/workbench/runtime.tsx)

隔离 Host 中直接 `restartNode` 更换了插件实例，入口 DTO、`definitionRevisions` 和 MF 制品保持相同。服务端能力归属于实际运行的 generation，制品引用只标识代码。用仓库锁定的 Cap’n Web 0.13.1 在 MessagePort 上验证过，服务端执行 target 的 `Symbol.dispose` 后，已经持有 stub 的客户端仍能发起调用。调用入口校验 owner 状态后，旧引用被拒绝，同一连接上的其他调用仍然成功。独立的订阅释放验证也通过了，一个订阅的最后一份 `dup()` 引用释放时只回收该订阅。 [Core 定义记录](../../../packages/core/src/plugins/runtime/PluginDefinitions.ts) · [Cap’n Web target 释放](https://github.com/cloudflare/capnweb/blob/main/packages/docs/src/content/docs/concepts/rpc-target.mdx#listening-for-disposal)

## 两端的资源归属

| 所有者                 | 持有的事实与资源                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| 浏览器 Host 的会话服务 | 一条 Cap’n Web 连接及会话级能力，例如 Management。Host 根 effects 持有认证会话的释放。                |
| 浏览器 Pluxel Host     | 前端插件、依赖与共享服务。插件 generation 持有注册、该插件打开的能力引用及其长期订阅。                |
| Workbench 文档         | 一次页面挂载、参数、草稿与该次挂载创建的订阅。多个文档可以借用同一个前端 provider。                   |
| 服务端 Pluxel Host     | 业务状态、当前 provider generation、调用授权与已接纳工作。provider 持有它导出的能力以及实际业务订阅。 |

认证入口取得就绪会话后，以 `@pluxel/host/embedded` 启动浏览器 Host，将会话交给 Host 根 effects。正常关闭时先停用依赖插件，再释放连接。**会话级能力用 Host Service，独立启停的能力用 Plugin 依赖。** 后者的浏览器 provider 在 `init()` 中取得 stub，并将释放登记到自己的 `ctx.effects`。UI 插件用普通构造函数依赖它。本地实现也能提供同一业务接口。现有跨平台示例已共用 Node、浏览器 Worker 和 workerd 的 Plugin 类及依赖模型。 [能力归属](../../PLUGIN_SYSTEM.md#能力归属边界) · [三端 Host 示例](../../../projects/host-targets/README.md) · [现有浏览器会话](../../../packages/services/src/management/web/session/client.ts)

两端由应用显式装配。服务端只向已认证会话授予业务能力，跨端契约由业务包维护。会话传输业务数据和实际授予的 stub。组件 props 和插件依赖的类型由本地 TypeScript 推导。浏览器要调用某个独立启停的远端提供方时，其本地 provider 绑定明确的能力与服务端节点，含对应的 fork。撤回与替换跟随该能力的服务端 generation。只需要观察已装配的远端能力，其他服务端插件无需对应浏览器节点。

## Capability 的启停

1. **接纳。** 服务端在已认证会话上接纳当前 generation 的能力。浏览器 provider 获取该能力，将拥有的 stub 登记到 `ctx.effects.acquire()` 或 `defer()`，成功后才提交就绪。Vault 一类共享 Management 的页面直接借用已有会话服务，打开页面只调用业务方法。独立能力也可以等首次有本地依赖时取得。
2. **释放。** 获得短期传输结果时可用 `using`。独立所有者要保留借用的引用时调用 `dup()` 并登记自己的释放。一个标签只释放自己的订阅和显式拥有的引用。Cap’n Web 在同一导出引用及其副本全部退出后调用 target 的 disposer。服务端订阅把业务监听和 retained callback 登记到同一释放路径，订阅引用最后释放或 provider 提前停用都触发这条路径。 [Cap’n Web 释放约定](https://github.com/cloudflare/capnweb/blob/main/packages/docs/src/content/docs/concepts/disposal.mdx) · [Effects 接口](../../../packages/core/src/services/effects/EffectsService.ts)
3. **撤回。** 服务端 generation 停用时先关闭调用准入。该代根和派生句柄都按原 owner 和授权检查调用，由 Core 的 owner admission 管理已接纳操作的结算。独立启停的能力通过同一会话发送可用性变化，浏览器依据当前 generation 停用或替换对应的本地 provider，依赖插件随本地 Host 结算。旧引用固定原 owner，后来启动的新代取得新引用。同一连接继续承载其他能力。 [Core 调用准入](../../../packages/core/src/internal/owner-invocations.ts) · [已有能力的撤回契约](../../PROVIDER_WITHDRAWAL_AUDIT.md)

应用装配把有远端实现的浏览器 provider 关联到已授权的能力。动态能力共用认证会话的取得入口和一条变更订阅。取得时按当前会话授予的能力身份、节点和 generation 接纳。浏览器先订阅再读可用性快照，运行时合并变化，过期结果按会话与能力代丢弃。通知驱动浏览器更新，服务端调用入口独立执行准入。在认证失效或断线时结束浏览器会话及其插件图，新会话使用新引用。

`stub[Symbol.dispose]()` 释放本地引用。远端任务需要确认已停止时，由业务方法提供可等待的回执，再释放该引用。页面关闭后，已经接纳的写入按业务规则结算。晚到的结果由发起调用的所有者释放。 [Worksplit 关闭与协议释放](../../../vendor/split-like-vscode/docs/resource-lifetimes.md#protocol-release-remains-explicit)

## 发现与挂载

- **目录可先于代码。** 构建从浏览器插件的静态入口键和 `placement` 生成目录数据，绑定到已接纳的插件地址和 MF manifest。打开一个候选入口时按本地运行意图加载需要的 MF 模块并启动插件。入口在 generation 提交且发布与构建声明吻合后可以挂载。显式停用撤回该插件的入口。 [现有静态声明提取](../../ARTIFACT_BUILD.md#workbench-source-declaration)
- **本地挂载。** MF2 暴露浏览器 Plugin 模块，按需加载它的代码依赖。Workbench 在自己的 React 树中渲染该插件提供的元素，复用 React、Worksplit 文档和应用主题。宿主接纳 manifest 并核对实际共享的模块身份。独立构建的插件需要共享 Core 和实际跨 bundle 使用的服务 token。停用或重启复用已接纳制品，实际发布新制品时遵循浏览器的更新策略。 [MF2 Runtime](https://module-federation.io/guide/runtime/runtime-api) · [MF2 共享依赖](https://module-federation.io/configure/shared.html) · [现有更新策略](../../HMR.md#browser-update-policy)
- **局部关闭。** Workbench 将文档挂载的卸载登记到本地插件的 generation。关闭标签或撤回入口触发同一次卸载，浏览器 Plugin 的共享引用仍由 generation 持有。需要计入文档关闭回执的资源使用 Worksplit 原生的 `content.runEffect`，普通组件资源使用 React cleanup。关闭回执等待当时已登记的清理，异步 setup 晚到时由原 setup 释放。拒绝关闭保留原挂载。提供方撤回时只让相关入口和文档不可用，无关文档继续编辑。 [Worksplit 资源及关闭顺序](../../../vendor/split-like-vscode/docs/resource-lifetimes.md#stop-close-and-error-ownership)

稳定入口键和路由继续用于保存布局及连接其他界面。目录变化以入口身份应用，单纯的排序、标题与无关入口变化不会重挂文档。纯 Content 继续使用编译后的 Markdown 计划；需要业务数据或操作时，由浏览器插件将本地业务能力交给 Content 组件。Attachment 的提供方组件和消费方放置由浏览器内的普通插件依赖组合。 [现有 Content 制品](../../WORKBENCH.md#content-制品与原子提交) · [现有跨插件界面用例](../../../docs/workbench/composition.md)

## 验收

| 场景                                       | 可观察结果                                                                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 冷启动后从目录打开 Vault                   | 浏览目录不执行远程页面模块。开启 Vault 不分配 View target，也不发生 Workbench 打开的 RPC 往返。管理操作和只读模式可用。停用 Vault UI 后内置安全页仍可用。 |
| 内置和独立发行的 MF2 插件走同一条路径      | 真实发布包的浏览器 Plugin 可经本地依赖取得服务，提交后发布入口，停用时撤回。                                                                              |
| 打开两份带订阅的文档，关闭一份，含订阅晚到 | 只回收这一份的订阅。另一份继续收到更新，重复开关后引用和订阅回到基线。                                                                                    |
| 停用或重启业务 provider，含派生句柄        | 同一连接拒绝旧代调用，新代可重新接纳。无关文档、未保存输入和订阅保持可用。                                                                                |
| 认证失效、载入失败或制品更新               | 已结束的能力和晚到数据不进入新会话或新挂载。布局恢复与关闭决策沿用文档语义。                                                                              |

在同一 Chromium 条件下比较首屏请求与 JS 字节、首次进入页面的可交互时间、打开往返与活跃 RPC target/订阅数量。Vault 回归与 MessagePort 探针支持资源边界判断，浏览器 Host 与独立 MF 制品的整条路径仍需实现后验收。 [现有 Vault 回归](../../../projects/plugin-host/dev/workbench-vault.browser.mjs) · [发行验收](../../WORKBENCH_FLEXLAYOUT_VALIDATION.md#独立发行与浏览器边界)
