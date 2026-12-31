# Workbench 架构

Workbench 将 Plugin 已有的业务能力发布为 Content、View 和 Attachment。后端拥有 publication、打开租约与制品接纳，Shell 拥有布局和浏览器 activation。公开用法见 [Workbench](../docs/workbench/index.md)，Shell 实现见 [Frontend](FRONTEND.md)，交互理由见 [交互设计](WORKBENCH_DESIGN.md)。

## 平台边界

Workbench 是可选 Host 服务。关闭时不安装服务，也不创建 backend、compiler、route 或 transport，业务 Plugin 继续运行。

| 路径       | 用途与所有者                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Content    | Shell 渲染 build-time portable Markdown plan、bounded latest state、短 action（`form?: 'dialog' \| 'embedded'`）和一次性表单 |
| View       | `workbench.view<Api>` 提供纯 RPC root，`workbench.stateView<State, Api = never>` 提供 Store + 可选 RPC 与完整 React renderer |
| Attachment | provider 拥有 renderer/API 与 `Owner` 类型参数；consumer 经 constructor dependency 决定 placement，可提供自己的 API root     |
| Placement  | 带 `kind` 的 tab / route / panel 数据；领域列表行保持为数据                                                                  |

普通 Plugin 配置使用 ConfigService/标准 UI。复杂交互、lossless stream、分页、progress/cancel 由 View 的领域 API 表达。启用后的交付采用 Cap’n Web over WebSocket、MF2 Manifest/Snapshot 和 React Bridge；Content-only definition 没有 MF producer。

## Definition 与 publication

Definition 是 flat、frozen、固定键集合。Canonical Plugin definition address 与 entry key 决定 identity；Attachment placement 另固定 consumer definition 和 provider descriptor。`workbench.define({ owner, moduleUrl, entries })` 显式绑定 `owner: PluginRef<Owner>`（读取 `owner.definitionAddress()` 并将 `Owner` 传入 `WorkbenchAttachment<ProviderApi, ConsumerApi, Owner>`），以 `moduleUrl` 持有所有本地来源。每个 View/Attachment 的 `renderer` 和 Content 的 `document` 都相对该模块解析，包括通过 helper 组合的声明。一个已归属的 descriptor 不能转移给另一份 definition，跨插件复用由已发布 Attachment 的 `.place(placement)` 表达。

Plugin 在 `init()` 窗口内最多 publish 一次（`WorkbenchRegistry.publish()` 强制校验 `isPluginInitializing(owner)`，且调用方 `definitionAddress` 必须与 `metadata.owner` 一致），bindings 精确覆盖需要绑定的 entries，纯 Markdown 无 binding。Part 由 owning Plugin 聚合。Context 决定 owner，publication 纳入 generation effects 并接入 `CorePluginLifecycleHooks.publishCommit`，在 owner committed/running 后才可见。

跨插件放置时，registry 用消费方直接必需依赖的实际节点核对 Attachment 的发布和 renderer 来源。绑定失败时，诊断指出消费方节点和入口、期望的 Attachment 声明以及可识别的实际 provider 节点。编写绑定前，可从[源码查询](../docs/development/inspection.md#查询-workbench-入口)定位入口和导出。

`publish()` 返回属于本次 publication 的句柄。`publication.link(key, params?)` 按已发布定义中的入口生成可序列化的 `WorkbenchEntryLink`，节点身份来自发布 Context。生成链接不打开条目，也不分配 RPC root。撤回后句柄失效。已发出的地址可以随业务数据传递，实际打开仍按当前目录、principal 和 revision 走 `openEntry`。来源注册、业务校验与草稿归领域插件。 [向中心插件注册来源](../docs/workbench/composition.md#向中心插件注册来源)

声明与编译器共用 placement 校验。面板声明为 `{ kind: 'panel', region, label, icon?, order? }`，region 限定为 left/right/bottom。它沿用 publication/openEntry，以 target node、entry key 和当前 layout revision 接纳；Panel 不进入 route directory。

`placement.icon` 与 `group.icon` 在作者面与协议中保持纯字符串，类型 `WorkbenchIcon` 覆盖 Tabler outline 规范集（排除 `-filled` 与别名）。运行时 `parseWorkbenchPlacement` 仅做 kebab-case 语法与非 `-filled` 校验，不携带图标字典；构建期由 `@pluxel/rolldown` 提取各定义实际引用的紧凑 `WorkbenchIconGlyph` 路径表（严格锁定 24×24，仅含 `{ paths }`，不允许自定义 `viewBox`），通过零平台依赖的内部通道 `@pluxel/workbench/internal/toolchain`（`__attachWorkbenchIcons`）附着到 `WorkbenchDefinition`。`WorkbenchRegistry.getLayout()` 按输出条目确定性聚合、去重并下发顶层可选字段 `WorkbenchLayout.icons`（全局布局不泄漏 panel 专属图标，无已降级字形时省略该字段）；`@pluxel/workbench/client` 在 `parseWorkbenchLayout` 中复核严格 `{ paths }` 字段、路径数（<= 32）、UTF-8 字节上限（<= 4096）、`d` 字符集、属性白名单（`fill: 'currentColor'`、`stroke: 'none'`、`opacity ∈ (0, 1]`）以及键集合为当前 `entries` 引用图标子集的不变量。

每次 View/Attachment open 创建 fresh roots，interactive Content 使用框架创建的 per-open root。Factory 取得已认证 principal、服务端重新匹配的 frozen params 和 lifetime signal；领域 observer、任务与缓存随 signal/disposer 释放。Factory 不取得 raw request、consumer Context 或 service locator。Attachment provider 只取得 exact consumer node address，可选 consumer root 保持自己的 owner、授权与 cleanup。

View/Attachment 的 `RpcTarget` 必须与 Host 使用同一 `capnweb` identity。准入先验证版本，再绑定 Host 选择的安装：

最终应用的直接依赖归实际入口所属包。Node 托管与 Vite 开发、生产入口将应用路径传入 service prepare；已选 Workbench 核对物理入口最近的 package.json、`dependencies.capnweb` 的精确版本和从该包解析的实际安装。支持版本来自当前执行的 Host。Standalone 和 modules 的 Workbench 制品在构建时使用目标 Host 核对源码入口，modules 清单携带已验证的精确版本。Headless 制品跳过该检查。直接传入工厂、构造器或内嵌 bundle 的 Host 由调用方负责装配，其包边界需在应用自己的构建流程验收。

| 阶段                  | 检查与接线                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------- |
| Plugin package build  | 语义分析确认 publication 后，检查 exact peer/dev 和实际安装版，生成 `pluxel.workbenchCapnweb` |
| Static build          | 检查上述发布事实，以及声明 exact peer 的 target 基础库的实际解析版                            |
| Native source         | Node resolve hook 调用 Host 共享准入规则，再接线                                              |
| Vite dev / production | 同一准入规则核对 peer、制品事实与实际版本，再通过 singleton 接线                              |

Management 和脚本控制也使用该 identity。Content-only 和私有 RPC 不触发桥接；绕过标准加载器仍会遇到 registry 的 `instanceof RpcTarget` 检查。

Factory 失败由服务端记录原始异常、node/entry 与 `diagnosticId`，客户端只收到 code 和该标识。超时、owner 撤回及重复使用已导出 target 分别报告，打开失败不自动重试。

## Host HTTP 与 Shell 开发

`workbenchService()` 拥有后端（`WorkbenchHost` 与 `@pluxel/workbench/server` 仅暴露稳定宿主边界，隐藏内部 `WorkbenchBackend` 子服务；`WorkbenchServerSession` 实现 TC39 `Disposable`），`workbenchShellHttp()` 挂载 Shell fallback，`managementHttp()` 拥有认证、管理 session 与受保护制品。组合层通过 bindings 接入 handler，并声明服务准备依赖；Management 可独立启用。

`@pluxel/workbench/vite` 的 `workbenchSourceShell({ entry })` 将源码 HTML 附加到现有 Vite 图，应用提供入口和 React/CSS 配置。组合示例见 [standalone host](../docs/workbench/standalone-host.md)。

打包 Shell 的 HTML、chunk、CSS 和 assets 统一使用 `UI_PUBLIC_BASE`。构建验证固定入口 `shell/src/client.tsx` 的静态/动态 import 闭包和引用文件，HTML 只预加载静态 import；复制至 `dist/public` 后再次验证发行入口。源码读取包根 `public`，发行入口读取 `dist/public`，自定义 `publicDir` 只读取指定目录。

Shell 服务首次静态请求才加载 packaged manifest，直接创建 packaged handler 则立即校验。后续每次 HTML 导航重新校验当前 manifest，重建产生无效 manifest 时明确失败。

Shell 内置安全页从 Management 读取宿主访问与认证状态，静态入口指向应用目录。Vault 管理页由 `VaultAdminPlugin` 发布为普通 View，按打开文档借用 `host.management.security`。停用该插件时撤回页面和该代已打开的句柄，Management 的宿主状态与 Vault 接口继续由会话提供。[安全页](../packages/workbench/shell/src/app/security/SecurityScreen.tsx) · [Vault 发布](../packages/services/src/plugins/vault/workbench.ts)

## Session 与打开流程

每个 browser document 只有一条 `/__pluxel/runtime/session` WebSocket。Authentication、ready bootstrap、Management、layout/openEntry、Content push、Plugin API 和 logs follow 共用同一 Cap’n Web object graph；Management 只借用 opaque Workbench target/disposer。

Same-origin single-use ticket POST 写入 HttpOnly cookie，MF 静态资源通过 HTTP 提供。代理需保留 cookie、Upgrade 和实例归属；HTTP 服务不从 forwarding headers 推断 physical TLS/locality。

`layoutDto({ target })` 返回 capability-free immutable snapshot：target、placement、descriptor、owner revision 和 pinned Content/MF reference。Content plan 在 open 时返回。`target: null` 返回全部 route/tab，包括无 navigation 的参数化或 standalone route；不含 panel/provider attachment，读取目录不调用 factory。短路径由完整目录计算，冲突的全部参与者使用 canonical node URL。

`workbenchService({ initialShortcuts })` 接受 `PluginNodeTarget` 随 layout 提供初始侧栏偏好，存储和交互由 [Frontend](FRONTEND.md#导航和目录) 拥有。

打开流程固定为：

1. `openEntry({ layoutRevision, target, descriptor, location? })` 校验 revision、identity、route 和 owner admission。
2. 静态 Content 返回 pinned plan，立即释放短 admission，不占 retained quota。
3. Interactive Content 返回 plan、portable presentation 和 fresh root；含 data 才订阅。
4. View/Attachment 创建 fresh roots。带 Store 的 View 同步建立订阅并返回首帧，客户端验证后创建只读镜像。随后加载 pinned manifest/expose 并验证 Bridge。
5. 创建 per-open host facade，激活 Bridge；候选全部成功后才成为 active。
6. 失败或关闭按 Bridge destroy → host facade close → opened handle dispose 释放。

每 session 最多 64 个 retained interactive entries，factory 默认超时 15 秒。可预期 admission failure 使用封闭 code，本地/客户端以 `WorkbenchOpenError`（含 `code: WorkbenchOpenEntryFailureCode`）与 `WorkbenchRendererError(code, message, options?: ErrorOptions)` 表达；编程和 transport failure 继续 reject。

认证、owner/publication、producer/Content inventory 或 socket epoch 失效会撤回 opened entries。Shell 销毁旧 UI 并完整 reload，刷新预算见 [HMR](HMR.md#browser-update-policy)。

### View Store 的首帧与撤回

`workbench.stateView<State, Api = never>` 对应的 `openEntry` 接纳 `{ api, store }` 或纯状态的 `{ store }`（`workbench.view<Api>` 标记 `hasState: false`，只接纳 RPC root）。状态租约先订阅再读取快照，经 `validateWorkbenchPortableValue()` 校验 portable 值与预算后，随根能力返回 revision 0。浏览器在 Bridge 挂载前通过 `consumeWorkbenchValue()` 接管首帧。内部 `attach` 接通前保存最新一帧，接通后以单飞推送合并中间版本。owner 撤回会释放原生订阅和保留的 RPC observer。无效投影、超预算或发送失败关闭本次租约并记录诊断。

浏览器忽略已应用的 revision，验证并冻结后续帧，通过 `replaceEqualDeep()` 复用相等子树。React Context 保持同一个原生只读 Store；`useSelector()` 只在所选切片变化时驱动组件。更新使用已有命令 RPC。Workbench React 入口重导出 `useSelector`，由既有 federation singleton 提供。

TanStack Store 0.11.2 在 `setState()` 或 `batch()` 的通知阶段重算已订阅的派生函数。此处的求值异常沿触发方抛出，框架只能在首帧读取、收到订阅错误通知或收到非法快照时将错误定位到对应租约。

## Content trust boundary

Markdown 构建为有界、immutable portable AST，浏览器再次验证后以 React semantic elements 渲染。每个 slot 恰好出现一次；unknown/missing/duplicate/nested slot、attributes、inline action 和不安全语法均拒绝。Shell 不执行 Markdown parser、raw HTML 或 Plugin JS。

Publication 从 Valibot schema 提取共用 `FieldNode`，并核对 artifact、声明和绑定。Action 从空对象起稿，发布时检查控件能否构造必填字段，按 slot 与字段路径报告不可填写的值。分支选择器可以提供同路径的字面量。必填数组行里的只读属性需要由 `defaultItem` 提供匹配的值，可省略的属性可交给服务端默认值。客户端检查消息预算和 pinned slot，再用 `parseFormFields` 读取字段。提交由服务端先检查 budget，再用原 schema 解析，成功后调用 handler。Data schema 使用无 transform 的展示校验。Schema、closure、handler 和 secret 留在服务端。

`load()` 的 detached readonly snapshot 经再次验证后投影为 portable value；action 取得 parse 后 fresh mutable `InferOutput`。确认框只防误触，授权仍由 handler 根据 principal 和当前业务状态判断。

Interactive Content 的 `{ store, actions? }` 由框架以原生 `get()` 和 `subscribe()` 实现。手写 `{ load, subscribe?, actions? }` 同样先订阅、再首次 load，并在关闭 root 时调用清理函数、`Symbol.dispose` 或 `unsubscribe()`。失败或取消的 factory 不注册。`changed()` 置 dirty，框架串行 load、合并通知，推送递增 sequence 的完整最新状态。Load/action 共用有界 lane，handler 开始后总做 post-load；action-only 返回 `data: null` 且无订阅。

首次 load 失败可在同一 lease 重试，后续失败保留最近值并标 stale，两者保留订阅。Observer failure 关闭本 entry lease、abort signal 并归还 quota。纯 Markdown 仍要求 owning Plugin running，但没有 binding、RPC root、retained lease、MF 或 Bridge。

## Content 制品与原子提交

Production plan 位于 `workbench/content/<definition-digest>/<content-set-digest>/content-plan.json`，由 `pluxel-workbench-content.json` 索引。加载复核 inventory、digests、canonical path 和内容，发行无需原 Markdown。

Static assembly、dynamic discovery 和 dev compiler 共用 artifact store。Mixed Content/MF candidate 作为完整 revision 原子提交：prepare/commit 失败保留完整 last-known-good tuple，成功才触发 session invalidation。

## MF2 与 React Bridge

一个 Plugin definition 的全部 renderers 合为一个 producer，每个 declaration 生成稳定 `./views/<key>` expose 和 Bridge wrapper。工具链拥有 remote name、shared、public path 与 manifest URL，构建实现见 [Artifact Build](ARTIFACT_BUILD.md#workbench-source-declaration)。

需要 RPC、Host 或托管资源的 renderer graph 由一个模块直接导入 definition，以模块级 `const scope = createWorkbenchRenderer(Exact.entry)` 绑定唯一条目。默认入口导出 `scope.render(Page)`，其他组件使用同一个 scope 或其资源。纯展示 renderer 可以直接默认导出零参数组件。Toolchain 将该边界改写为 browser-only descriptor projection，保留 View 的 `Api`、`State` 和 Attachment 的双方 API 类型，server definition 只进入类型图；indirect/dynamic/re-export 和跨 renderer scope 均拒绝。

Manifest 是浏览器模块信息的唯一来源，Snapshot 从标准 Manifest 生成。Host 只记录 definition/revision 到 immutable artifact root 的 inventory。Manifest、entry、exposes、types 和 shared versions 验证后才提交；HTTP 只提供冻结 regular-file digest inventory 中的文件，Manifest assets 字段本身不等于完整 import closure。

`@pluxel/core/federation` 拥有 fixed singleton set：React/ReactDOM 及其 subpaths、Mantine Core/Hooks、MF React Bridge、Workbench 根/client/react/internal/react。全部使用 exact versions、`loaded-first` 和 producer `import: false`。Shell 先建立 winner，producer 的其他库自行 bundle。

根 frontend catalog 固定 React/ReactDOM 为同一个稳定版本，公开 peer/dev 声明和发行模板沿用它；消费应用也须安装该精确版本。升级 shared 时同步安装声明，重建 Shell 和全部 producer。工作区 lock 只约束本次框架构建，不能约束消费应用的 fresh install。

Bridge ABI 位于 `@pluxel/workbench/internal/react`。每次 mount 创建独立 React root/Context，调用零 props renderer。Mantine renderer 自建 Provider，共享 module 来自 singleton，Core CSS 由 Shell 唯一加载。Remote 只通过 facade 访问宿主能力。

开发 producer 同样编译为 `jsx/jsxs`，兼容生产 Shell，不按宿主 `NODE_ENV` 生成依赖开发 React 的 `jsxDEV`。构建语义变化须更新 renderer revision。Dev 允许先提交 topology/Content、将缺失 producer 显示为 building；后台成功后 full reload，失败显示安全 message，后续更新可重试。Production 一次提交含 dynamic types 的完整候选。

## Renderer resource 与撤回

Scope/resource 是 frozen declaration。每次 Bridge mount 创建私有 renderer owner/QueryClient，同一 descriptor 的并行 opens 也分别持有 principal、params、session 和 generation。

Query result 进入 cache 前完成 portable-data 校验、transport metadata 清理、原地深冻结和一次 top-level result disposal，只接收有界 JSON-like plain tree。跨调用保存 callback 须 `dup()`，subscription disposer 释放 callback 与领域注册。

`createWorkbenchWatch()` 表达 latest-state invalidation：先订阅后读，支持 `Disposable | (() => void)` 订阅句柄，single-flight 并合并读取中的通知。Mutation 每 Hook single-flight；typed invalidation 在调用前验证，在 owner active 的 settle 后执行，包括 reject/consume failure。权威 watch 已覆盖的写入无需重复 invalidation。选项、默认值和错误码见 [renderer resources](../docs/workbench/renderer-resources.md)。

Owner 撤回先关闭 invocation admission、abort open signal，再等待已接纳 calls 并 drain。Bridge teardown 停用 Hook controls、QueryClient 和 subscription。不可取消 RPC 的晚到 DTO 仍 consume/dispose，不能更新 React。领域错误保持原义，框架 portable/scope/key/limit/closed 等错误使用稳定 code。

Shell 的 Worksplit content effect 拥有 activation 使用期限，SDK 执行 Bridge → facade → handle 的释放顺序。共享 session、草稿和业务任务由应用 owner 持有；关闭只等待固定的已知 cleanup 集合，不等待普通 setup Promise，RPC stub 本地 dispose 也不表示服务端完成。React 重放、编辑和关闭回执见 [Frontend](FRONTEND.md#动作与关闭)。

Host facade 提供 appearance、feedback、受限 relative navigation、document 状态和显式借用的 unary Management 操作（`WorkbenchShellFacade.management` 统一为 `WorkbenchManagementOperations | null`）。Detached/cached methods 同样绑定 View lifetime，不取得 session、socket 或 subscription 所有权。配置修订订阅 `config.follow` 由 Shell 创建并释放，View 只借用配置查询和写入方法。工作区布局与菜单由 [Frontend](FRONTEND.md#原生工作区与文档路由) 拥有。

## 实现与验证入口

| 边界                                   | 源码                                                                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Definition / protocol / client         | `packages/workbench/src/workbench/definition.ts`、`icon-glyph.ts`、`toolchain.ts`、`client-protocol.ts`、`client.ts` |
| Portable value / renderer owner        | 同目录 `portable-value.ts`、`renderer-scope.tsx`、`react-internal.tsx`                                               |
| Registry / admission / Content         | `packages/workbench/src/services/workbench/`                                                                         |
| Session auth / transport               | `packages/services/src/management/web/session/`                                                                      |
| Lowering / Content compiler / MF build | `packages/rolldown/src/workbench/`                                                                                   |
| Shell activation / Content UI          | `packages/workbench/shell/src/app/workbench/`                                                                        |

相关测试覆盖 exact identity、静态 Content 零 retained resource、fresh roots 与并行隔离、portable consumption/late results、Attachment 双 owner、Mixed artifact 原子提交、释放顺序和 disabled 零初始化。Socket、MF/browser 与发行制品的检查方法见 [Workbench 验收](WORKBENCH_FLEXLAYOUT_VALIDATION.md)。
