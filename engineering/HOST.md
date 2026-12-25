# Host 与服务架构

Host 拥有服务安装、应用启动、catalog、运行意图和资源关闭，复用 Core 的 graph/lifecycle。应用用法见 [Host services](../docs/host/services.md)，整体分层与 Core 设施 / Host Service / Plugin 的选型边界见 [Plugin 系统](PLUGIN_SYSTEM.md#能力归属边界)。

`defineHostApplication(factory)`（Node 入口）与 `defineApplication(factory)`（跨平台入口）返回工厂本身，由驱动在启动时求值。Node 应用可用 `servicesPreset()` 和 `vitePreset()` 组合运行时服务及开发附件，使用 `@pluxel/rolldown` 的 `pluxelApplication()` 构建交付。

嵌入式应用拥有 JS 引擎和插件文件，Host 拥有一次启动的 catalog、服务与根。宿主先排空并关闭根，再释放引擎；下一次冷启动从已安装制品重建 catalog。示例同时验收内建能力和通过服务借用的原生能力。 [示例索引](../projects/README.md#cross-platform-host-examples)

## 权限目录与引擎

[`definePluginPermissions`](../packages/services/src/permissions/define.mts) 与 [Commands](COMMANDS.md) 共用 Core 的 `PluginRef` 作为静态归属（经 `owner.definitionAddress()` 读取）。声明表按属性描述符读取，拒绝访问器和隐藏字段。声明、动作、插件维度和模式共用冻结的 `definition` 地址，维度在声明时确定 `scopeId`（`formatPermissionScopeId(address)` 与 `parsePermissionScopeId` 严格互逆）。私有 WeakMap 记录声明和动作的归属键、维度的身份与 codec。登记仍须核对当前运行代的归属。管理查询和 `PermissionEngine.Catalog` 接收任意 `PluginDefinitionTarget`，独立于声明入口。[构建产物隔离回归](../packages/rolldown/tests/permissions-published-contract.test.ts) · [契约入口](../docs/plugin-development/contracts.md#只导入插件契约)

`permissions({ scopes })` 在 Host 装配时安装权限目录和全局维度（`defineRootPermissionScope({ key, type, label?, description? })`）。`Perm` 与 `PermissionEngine` 均声明 `static readonly access = 'owner' as const`。`Perm.register` 与 `PermissionEngine.provide` 均强制校验 `isPluginInitializing(owner)`（仅允许在 `init()` 窗口内调用）；`Perm.register` 支持同代 `init()` 内跨 Plugin 与多个 `PluginPart` 增量合并互不相交的动作与维度（重复定义报错），Part 和 caller-view 使用同一运行代的 `Perm`。登记和目录以声明表的属性名作为所属插件下的稳定标识。可信入口用静态维度定义构造 `Perm.Context`（`ScopeCatalog.contextFromDto(subjectKey, { scopes?, signal? })` 对齐 `createPermContext`），业务方法用它裁决。上下文保存规范维度与原生值，各提交目录按 `scopeId` 和类型投影自己的维度序号，并复用共享作用域值的查表结果。[权限用法](../docs/plugins/permissions.md)

目录按 Core 最终提交的 `started`、`stopped` 发布，撤回未接纳候选的登记。冲突检查限于候选涉及的定义，发布只重建贡献方有变化的动作分组。公开目录变化时，每次提交递增一次 `catalogRevision`。维度序号在提交时分配，已提交的维度类型和序号在 root 寿命内稳定。插件替换可在提交时更新维度的展示文字，并存的声明必须一致。动作在 owner 开始停止时关闭接纳，最后一个贡献方停止后下线。[目录实现](../packages/services/src/permissions/directory.ts) · [Core 提交钩子](CORE_LIFECYCLE_SEMANTICS.md#transition-边界)

`provider` 模式安装仅 owner 可用的 `PermissionEngine`。提供方调用 `slot.provide(runtime)` 预留插槽，激活策略后随运行代提交。返回的 `PermissionEngine.Decisions` 可在本代引擎活动时按地址裁决。停止引擎会取消并排空本代在途读取。权限服务统一校验动作名和通配符语法。官方插件负责模式匹配、SQLite 策略、写入恢复、解释和 Workbench 管理。[策略提供方](../plugins/permissions/DESIGN.md)

业务检查以静态动作定义解析当前目录。管理入口还可用结构化地址查询。调用者运行代撤回或目标动作离线时，业务检查返回拒绝，静态定义会在目标重新提交后解析到最新登记。引擎实现 `can` 和 `access`，也可通过 `cached.can` 或 `cached.access` 在原始上下文中同步裁决。`false` 表示拒绝，`undefined` 才回到常规异步读取并合并调用方、消费插件和提供方的取消信号。同步缓存命中在复核取消、运行代和目录后直接交付结果，无需额外微任务或排空租约；未注册的合法管理地址直接返回 `false`。同步接口返回非法值会抛 `TypeError`，误返 Promise 的拒绝由 Host 接收。[引擎契约](../packages/services/src/permissions/token.ts)

`Perm.Access<A>` 在绑定时捕获策略修订号和截止时间。`PermissionEngine.View` 的 `isFresh` 和 `can` 必须是无副作用同步读取；Host 在单次 `can` 入口和批量首尾及用户回调后校验取消、运行代、目录、策略新鲜度与截止时间，并逐项校验批量动作。[视图实现](../packages/services/src/permissions/access.ts) · [服务回归](../packages/services/tests/services/permissions-service.test.ts)

## 应用工厂与运行寿命

`@pluxel/host/application`（及 `/embedded`、`/cloudflare`）统一导出 `defineApplication(({ env }) => …)` 与 `plugin(...)`（编译期禁止 `fromFile`）及服务安装函数，类型名为 `PortableApplication` / `PortableApplicationFactory`。工厂为每个根返回插件、服务与完整的 `coreConfig`。直接启动的输入是部署变量与已解析的 Vault 记录。每个根用冻结的部署变量选择插件和服务，完成 catalog、fork 和服务依赖校验。`@pluxel/host` 的 Node 入口导出 `defineHostApplication<TBindings>`（类型名为 `HostApplication` / `HostApplicationFactory`），其工厂参数为 `HostStartupContext<TBindings>`（`env` 接通 `HostEnvironmentVariables`），可直接读取启动路径、模式和部署信息；Node、Embedded 与 Cloudflare 三入口通过内部 `shared-exports.ts` 统一共享公共类型与错误类导出。`PortableApplicationFactory` 是 `HostApplicationFactory` 的严格子类型，Node 的 `startHost` / `runHostApplication` 直接兼容两者。Node 托管加载器另外解析动态来源、文件与环境绑定。Node 的 `startHost(application, { env?, root?, mode?, bindings?, signal? })` 和嵌入式的 `startEmbeddedHost(application, inputs?)` 返回已验收的根，调用方持有并关闭它。三端共用准备、启动验收和发布钩子。默认验收只在失败时投影完整状态，自定义 `acceptStartup` 始终收到完整快照。 [应用工厂](../packages/host/src/application.ts) · [直接启动](../packages/host/src/embedded-application.ts) · [启动判定](../packages/host/src/application-start.ts)

Cloudflare 的两个入口共用 `startApplicationRoot` 和事件驱动。`await startWorkerHost(application, { env })` 在模块求值期间启动固定内存根。平台在此期间持有执行期限，覆盖验收和失败回滚。驱动发布前恢复本根的生命周期计时，其他根始终按各自策略执行。配置和策略存储首次读取管理版本号时才创建随机命名空间。初始文档采用和文件观察跳过管理回执构造。

`createWorkerHost(application)` 在首个事件进入 `worker.run({ env, ctx }, callback)` 时启动根，当前事件通过 `ctx.waitUntil` 持有冷启动任务。相同部署变量的并发事件等待同一次启动，后续事件复用已启动的根、服务和插件。部署变量按字符串键值比较。新快照启动成功后接替原根，已接纳的旧事件结算后再关闭原根。新快照启动失败会使等待它的事件失败，下次同配置事件可以重试。平台回收 isolate 后由下一实例重新启动。 [Worker 驱动](../packages/host/src/cloudflare.ts) · [workerd 回归](../packages/host/tests/cloudflare/runtime-and-state.test.ts)

每次 `run` 建立独立的 SDK scope，持有本次取消信号、插件借用和 effects。原生 Request、事件 bindings 和请求产生的流由 handler 显式传入业务方法。默认在回调结束时释放 scope。依赖插件的响应体以 `responseBody: 'scope'` 和请求 signal 把借用延长到读完、取消或异常。其他事件继续使用常驻根。HTTP 响应完成或客户端断连后，平台为同次事件的全部 `waitUntil` 工作合计最多保留 30 秒。 [Market HTTP 与 Cron](../projects/plugin-market/src/worker.ts) · [Workers 执行上下文](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)

## 服务与资源

`createHost({ plugins, externalPlugins, policy, config, services, coreConfig })` 的准备顺序：

1. 捕获输入，校验 root 创建前的固定安装计划。
2. 创建唯一 root，解析文档 factory，读取保存输入，组合八项 policy，一次绑定四项执行参数。
3. 创建 PluginService/coordinator，按 `requires` 顺序准备服务。

`PluginHost` 严格区分预启动（`pre-start`）与已启动（`started`）阶段：在 `host.start()` 完成之前，只读查询（`status`、`catalog`、`policy.get`、`config.get`、`config.validate`、`deployment.status`、`deployment.previewPending`）直接读取已准备的初始状态，绝不静默启动插件；变更与节点控制操作（`startNode` / `stopNode` / `restartNode` / `updateCatalog` / `config.patch|apply|reset` / `policy.patch|reset|set*` / `forks.*` / `deployment.reload`）则明确 fail-fast 报错提示先执行 `host.start()`。异步生命周期方法统一支持 `{ signal?: AbortSignal }`。`host.config.*` 与 `host.forks.ensure` 在传入具体类、`PluginFork` 或 `/control` 描述符时按目标泛型推导强类型配置。策略单点修改收口为 `host.policy.{setAutoStart, setProviderDefault, setDependencyOverride}` 并统一返回 `HostPolicyResult`；声明期策略 `policy.defaultAutoStart` 仅在 `snapshotHostDeclarations` 阶段展开为 `plugins` 中省略 `autoStart` 且未设 `deploy: false` 条目的默认自启（不持久化，不作用于 `sources` 或 `externalPlugins`）。部署文档状态与重载配套类型统一为 `HostDeploymentState` / `HostDeploymentReloadOptions` / `HostDeploymentReloadResult` / `HostDeploymentReloadApplication`。

Core 直接装配时立即绑定执行配置；Host 的内部延迟绑定保持 Context shape 不变。同步 service factory 惰性构造 view，异步资源通常由 `prepare({ ctx, dependencies, effects })` 获取。内建 FS/托管状态/Vault 首次操作共享各自准备任务，独立于服务顺序。准备失败沿同一个 root 清理路径，保留原错误和清理错误。

每项 service effects 在准备失败或 Host close 时释放；Plugin effects 随 generation 释放。关闭先停止 admission、排空协调操作和 Plugin，再按依赖逆序释放服务。所有清理都会执行，错误聚合。`close()` 和 `Symbol.asyncDispose` 共用幂等任务及失败结果。Host 在 Core shutdown transaction 中先撤销当前 provider-default bindings，再删除节点，保留持久 policy。

service access 区分 `all`、真实 Plugin/Part `owner` 和真实 `root`。`ctx.service(Service)` 保留 missing/access/construction 错误。`ctx.root` 是受信任代码可持有的真实根引用；内部 graph/config/storage authority 留在 framework 入口，Core 固定能力通过 Context 属性提供，见 [Core](CORE.md#context-service-kernel)。

`servicesPreset(startup, options)` 是唯一官方应用组合，安装 HTTP、Commands、Node artifacts、Workers、Management 及可选 Workbench。`workbench: false` 保留管理能力；定制宿主与隔离测试直接组合单项安装器。Core 的 `coreConfig.logtape`、`coreConfig.zenfs` 和 `coreConfig.vault` 分别选择日志、文件与凭据配置。Commands 由 `@pluxel/commands/pluxel` 安装，目录发布接入 Core 提交阶段。[Commands 集成](COMMANDS.md) · [Pg 独立安装](DATABASE.md)未选择的服务不创建 backend、watcher、compiler、route 或状态。

部署清单决定 Node 制品 owner：standalone 使用应用固定目录；modules 保留已加载模块 owner，Node 服务按各 owner inventory 读取，不能用应用目录覆盖外部 worker。详见[官方默认组合](../docs/host/services.md#官方服务预设servicespreset)。

Node 与嵌入式入口共享 ZenFS 装配，Node 入口额外接入 Undici 代理工厂。Cloudflare 默认使用根所有的会话文档，可用文档适配器接入持久存储。只读 Vault 使用绑定或内嵌密文。Worker 事件释放 scope 后排空已接纳的托管状态写入。请求日志可用 `ctx.logger.with({ requestId })` 关联到事件。[嵌入式 Host](../docs/host/configuration.md#嵌入式-host) · [Worker 持久文档](../docs/host/runtime-portability.md#cloudflare-持久文档)

## 应用、开发和部署

每次启动求值应用工厂，捕获插件、策略、配置、服务、Core 设施和生命周期函数。Node 托管加载器还捕获来源声明，再异步解析 bindings。服务声明复制能力和依赖集合，借用句柄保留 identity。各入口将解析后的声明交给 `createResolvedHost()` 建根。`prepare` 在服务和开发附件准备后、Plugin 启动前执行。

生产入口 `application-start.ts` 统一执行：

```text
prepare → host.start / 服务结算 → acceptStartup → launch
```

默认要求 Host status 中全部 desiredState=running 的节点都已 running；应用可显式接受降级。拒绝保留 report/status，异常及清理异常保留 cause，失败调用原 `host.close()`。launch 只在判定通过后发布。Node 的 Vite 托管入口执行 `prepare`，由开发服务器持有 listener、报告启动状态并管理更新。浏览器与 Cloudflare 的 Vite 示例直接使用各自的启动入口，照常执行启动验收和 `launch`。

固定 `plugins` 与声明式 `sources` 进入同一 catalog。policy/config/bindings 使用 canonical address，提前声明动态节点不会加载代码、创建 fork 或启动节点。Host 保持进程 cwd；入口和来源锚定 startup root，env 由 startup 显式传入。输入合并由 [Config](CONFIG.md#static-startup-config) 维护。

Native 与 Vite 将每个动态入口的物理路径登记在提交的 catalog provenance 中，同一个 constructor 可以由多个入口提供。`readPluginSourceImpact` 从协调器同步读取 catalog、策略、节点和 Core 的直接依赖边。已排队或正在执行的图变更返回 `HOST_GRAPH_BUSY`，以免等待一个正在排空调用者的事务。来源路径用于识别发布者，Plugin identity 仍取自声明地址。携带候选声明时，预检与运行接纳共同使用声明级的策略求解；运行接纳单独为选中的节点附加真实实现并生成 Core 操作。[动态来源](../docs/host/configuration.md#动态来源) · [安装预览](https://github.com/PluxelJS/plugins/blob/main/package-manager/DESIGN.md#准备与确认)

Vite 和生产 launcher 共用应用解析。开发时，[Vite 装配边界](HMR.md)把可独立替换的固定插件与来源插件一起提交给当前 Host。变更涉及装配时先求值新工厂，求值失败保留旧 Host。切换失败可用最近接纳的声明和启动快照创建补偿 Host，旧实例保持退役。启动前的配置观察和 start 共用初始 catalog，提交后读取当前 catalog 并释放初始实现。Services 和 Workbench 分别拥有自己的附件，database lowering 属于工具插件。

modules launcher 在全新 Node 进程、业务闭包首次求值前，调用 `runHostApplication({ entry, startup, sharedPackages?, signal? })`：先建立共享绑定，再求值工厂和 imports。standalone bootstrap 已内联闭包，无需再次发现模块。两者完成 Host/附件接线后共用 `startHostApplication`。应用在自身闭包静态导入 HTTP 服务并在 launch 调用，保持 Host 与服务声明身份一致。构建 variant 只选择资源交付方式；原生启动的求值前提见[生产构建](../docs/host/configuration.md#生产构建与启动判定)。

native loader 在本 scope 复用通过 owner/exports/ABI 检查的 namespace，新模块继续检查；失败或 owner 未确认时不缓存成功。共享包版本准入读取实际 manifest，不用跨 Host manifest cache。pending namespace 集合属于 loader；成功 entry 的累计闭包以本次 URL 顺序数组和前缀长度表示，后续加载不延长旧 entry 的范围，关闭后冻结数组供 Node cache 保留。

## 控制台 execution

控制台借用当前 Host/RootContext 执行普通 TypeScript export，不进入 Plugin graph，HMR 不重放操作。运行撤回、update barrier、取消和资源边界见 [Dev Console](DEV_CONSOLE.md)。

## HTTP 与管理页面

`ElysiaApp` 是 generation 拥有的真实 Elysia application，Plugin 与 Parts 共用。init 成功后 HTTP lifecycle 完成 finalize、settle、prepare、publish，再原子交换 directory；失败候选不发布路由。

公共 `/elysia` 提供 `ElysiaApp`、`elysia()` 和 `createElysiaHandler()`。Fetch 入口从 `@pluxel/host/application` 取得服务安装能力，`/elysia/node` 单独提供 srvx `listenElysia(host, { signals? })`（`signals` 默认 `true`，可关闭全局 `SIGINT`/`SIGTERM` 绑定）。`ElysiaRuntime` 是内部 root-only dispatcher。Node listener 登记到 root effects，公开 close 与 Host close 共用清理。Vite 自己拥有 listener。generation stop 只排空自身请求、stream、WebSocket lease。

每个提交快照用一个原生 Elysia HTTP 匹配器按声明的 method 和路径选出 owner，再交给该代插件的 `app.fetch` 执行 hooks、schema 和业务处理器。WebSocket 升级独立匹配。根服务 `ElysiaDirectory.matchesHttpRoute(pathname, method?)` 查询同一快照，省略 method 时检查已发布的方法。跨 owner 发布冲突按种类、method 和原始声明路径比较。

内部 dispatch 保留 Response/undefined，传输边界将未处理请求变为 404。静态文件和 SPA fallback 只接手 undefined，业务处理器返回的 404 保留原响应。公开 Fetch handler 始终返回 Response。

carrier `url` 保存物理监听地址；显式 `publicOrigin` 用于管理会话同源校验和终端展示。Vite/native launcher 在环境边界用 `resolveHostEnv(input)` 解析 `PLUXEL_PUBLIC_ORIGIN` > `PITCHFORK_URL`、`PLUXEL_HOST_BIND/PORT` > `HOST/PORT`；listener 只接收显式选项。默认 origin 来自物理地址，Forwarded/X-Forwarded-* 不参与信任判断。

Node 客户端断线由 srvx 原生 `request.signal` 传播，owner lease 合成关闭取消。Host handler 接收 root lease signal，同时保留原 ingress 的地址和 upgrade identity。

Management 拥有认证、状态投影和 RPC session（`ManagementAccess` 声明 `access = 'owner' as const` 且无公开 `.ctx`，`ManagementAccessRegistration` / `ManagementAccessAdmission` / `ManagementAuthenticationSession` 均实现 `Disposable`，端点使用唯一工厂 `createManagementEndpoint` + `type ManagementEndpoint`）；Workbench 拥有 publication、Shell 和页面。`managementHttp()` 唯一安装管理 endpoint，`workbenchShellHttp()` 只安装 Shell fallback。preset 用既有 bindings 组合 session/artifact handler，并以 `requires: { workbench: WorkbenchHost }` 声明准备顺序。业务 HTTP 的认证由业务自己选择。插件启停和状态查询通过 Management 或 Script SDK。

`pluginApplyReportOutcome()` 统一归约 Host 操作报告，保留持久化未知、生命周期/协调失败或完成结论及原报告。Script SDK 直接返回成功值，失败抛出携带领域信息的 `ScriptError`；Management 映射 DTO。生命周期失败仍返回操作后的 control 和 report，UI 据此刷新与展示诊断。配置、policy、fork 删除分别保留保存、采用和排空结果。Services `web/control-batch.ts` 共用于执行和 wire 校验；任一项 persistence unknown 使批量摘要为 unknown，逐项结果完整保留。

### 依赖选择与协调

构造 Host 时接纳初始 catalog 声明，启动时在同一份声明上捕获准备阶段提交的 provenance。Core 按已提交图的身份复用节点地址，依赖边在首次读取时投影。

[消费者详情和依赖图](../packages/services/src/management/api/usecases/pluginDependencies.ts)共用依赖选择规则。节点覆盖优先，继承值依次取直接依赖的默认节点、显式全局默认值、已应用图中的推定绑定。最后一个实现退出目录后，Host 仍保留已确认的抽象角色。提供方策略编辑器只显示显式选择，读取不写回推定结果。修改默认提供者时，在同一次排队操作内确认策略所属节点、校验修订号并提交。

[依赖图投影](../packages/services/src/management/api/usecases/pluginDependencyGraph.ts)逐项展示声明的需求。同一条 Core 连接可以满足多项需求。同一消费者对同一定义同时声明必需和可选依赖时，目标相同只显示必需边。必需依赖改绑到 fork 后，另保留指向默认节点的可选边。服务端核对已应用节点集合，并分别核对必需和可选连接。客户端先检查消息大小和字段，再与服务端[共用图校验](../packages/services/src/management/web/dependency-graph.ts)，检查规范顺序、端点、直接依赖目标和生效子图的无环性。

[协调计划](../packages/host/src/reconcile.ts)先校验所有显式绑定，再从自动启动和会话指定的节点展开必需依赖。无效的显式绑定会阻断直接或间接需要它的节点，直到绑定恢复或被清除。没有显式选择时才推定提供者。

Host 按最终节点集合向 Core 逐项提交增删，改绑只提交最终提供者。关闭时也按完整节点清单撤回。Core 在准备阶段检查最终图，按旧图先排空消费者，再停止提供者。单节点级联删除留给未提供完整撤回清单的 Core 调用方。

策略补丁按字段复用已校验的冻结选择，外部输入仍逐项校验。文件观察、预览和提交按规范顺序比较保存值，区分缺省、显式 `false`、清除覆盖的 `null` 与清空默认提供方的 `[]`。协调器用同一份字段差异决定是否持久化并填充回执的 `writtenFields`。[策略比较](../packages/host/src/policy-equality.ts) · [管理回归](../packages/host/tests/policy/management.test.ts)

### 目录与状态读取

[`status.ts`](../packages/host/src/status.ts) 统一判定目录成员和单节点是否存在。目录包括已接纳的默认节点、配置的 fork，以及仍被声明、策略、会话或已应用图引用的节点。节点可以留在目录中并标记为不可用。操作通过 `availablePluginCatalogEntry()` 判断可用性，fork 必须已登记且定义允许 fork。

协调器通过 `readCommitted()` 在变更队列中执行同步读取。回调内可用 `isRunning(address)` 查询选中的节点，依赖图和源码影响分析才调用 `readCommittedDependencyAdjacency()`。回调结束后保留的 Host 快照仍可读，访问实时 Core 的方法会抛错。插件读取自身配置前只检查队列是否空闲。Host、脚本和 Management 通过 `committedHostPluginStatusView()` 读取同一组生命周期诊断。

生命周期操作在一次 `runExclusive` 内检查存在性、提交变更并读取回执。`session.state()` 读取操作前或提交后的 Host 状态，`session.isRunning(address)` 只检查目标节点。控制回执无需遍历 Core 图或调用展示扩展。批量命令逐项排队，取消阻止下一项，已接纳项继续结算。自动启动批量操作保留整批修订号检查。

脚本分页和 Management 标签缓存共用 `captureHostPluginCatalogIdentity()`。它比较目录、声明节点、策略快照、会话意图、目标状态和已应用节点表的对象身份。脚本另外核对查询条件和策略修订号。Host 在目录收录时统一解析并冻结节点地址，脚本分页和 Management 直接复用这些地址。运行状态、诊断和最近更新均按次读取。

### 状态投影测量

[`indexHostGraphPolicy()`](../packages/host/src/state-helpers.ts) 按不可变策略快照缓存启动节点、fork、显式绑定及其引用的节点。首次读取建立索引。同一快照上的单节点查询、目录总览和依赖详情复用索引。完整 SDK 调用还会排队并读取目标节点的运行状态，因此单独测量投影和完整调用。

Host 的 `bench/status.bench.mjs` 比较 overview/find 与精确投影；Services 的 `bench/native/management-status.bench.mjs` 测实际 Management DTO。构建所属包后用 `vp exec node <path>` 执行，历史数值与范围见[测量记录](records/host-deployment.md#状态投影测量2026-11-15)。

回归入口是 Host `graph/status.test.ts`、Services `management/catalog-navigation.test.ts` 与 `management/control-receipts.test.ts`。它们分别验证状态投影、精确节点读取和并发操作回执。

## 资源边界与验证入口

| 主题                                 | 实现与回归入口                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| service plan、prepare rollback、关闭 | `packages/host/src/{services,host}.ts`；services/host/application tests                                                         |
| config/state 文档与事务              | Host [配置操作](../packages/host/tests/config/operations.test.ts)、[部署策略](../packages/host/tests/policy/deployment.test.ts) |
| catalog、candidate、commit           | Host `coordinator.ts`；[HMR](HMR.md)                                                                                            |
| 应用/native loading                  | Host `application.ts`、`application-start.ts`、`source-discovery.ts`、`native-source-loader.ts`                                 |
| HTTP lease、stream、WS               | `packages/services/src/elysia/`；[HTTP 用法](../docs/plugin-development/http.md)                                                |
| Node artifacts、Workers              | `packages/services/src/node/`、`workers/`；[Artifact Build](ARTIFACT_BUILD.md)                                                  |
| Management/Workbench                 | [Workbench](WORKBENCH.md)、[管理接入](../docs/host/management.md)                                                               |

Host 文档默认借用 Core 提供的存储，Node 和嵌入式入口使用 ZenFS，Cloudflare 使用根内会话文档。顶层 `document` 选择部署文档的 I/O、写权限和同步 root storage factory。pluxel.yaml 保存稀疏配置与策略输入；缺失文档不写种子，坏格式保留原文件并拒绝准备。关闭先取消观察、排空本域任务，再由 Core 关闭 backend，见 [Config](CONFIG.md#存储与创建边界)。

Worker caller result 与底层 execution settlement 分开；`settlement: 'execution'` 等到线程可复用或退出再发布结果，供调用方清理文件等资源。

Services 的可选 backend 和运行环境按叶入口隔离，`/internal` 只提供 framework owner/security helpers，`/internal/test` 提供白盒设施，driver 通过 package imports 私有加载。包内实现直接相对导入，不为单 consumer 增加 服务声明/resolve 转发层。

Node srvx/Vite 接线已有覆盖；Bun、Deno、Worker adapter、published Elysia peer admission 和工作区外下游迁移需各自验证。发行验证使用独立安装制品，在线状态从现有 [Dev Console](DEV_CONSOLE.md) 观察。

### 可移植 execution 协议

`@pluxel/host/internal/protocol` 组合浏览器/服务端共享 execution/update snapshots、操作报告及 parser。`report-protocol.ts` 校验 report、reconciliation、lifecycle summary、persistence 的字段与语义，地址沿用 Core codec。parser 带字段标签抛 TypeError；Management 在载体边界映射自己的协议错误、校验 envelope 与权限。

新增报告字段时，Host 的 producer、类型和 parser 同步更新；`graph/report-protocol.test.ts` 维护对照。Management 客户端消费 portable protocol，不加载 source/IO/lifecycle 编排。

## Vault 记录与宿主输入

插件通过 `ctx.vault` 读取本节点的 KV 和 blob。默认来源为部署绑定，`sealed` 读取可内嵌的 age 密文，`encrypted` 在选定的 Core FS 后端按命名空间提交。Host 在 admission 前解析并安装由 `plugin(..., { config, vault })` 声明的 env、file 和 code 输入。精确命中绑定可跳过密钥、磁盘和解锁事件。Worker 支持绑定和只读密文。 [部署输入](../docs/host/configuration.md#声明配置与凭据)

### 部署绑定的类型契约

`fromEnv()` 和 `fromFile()` 在引用类型中保留格式字面量。公开格式类型为 `EnvInputFormat = 'text' | 'json'` 与 `FileInputFormat = 'text' | 'json' | 'binary'`；省略 `format` 时由目标位置按 schema 推断读取方式（`'auto'` 不作为公开格式选项）。`fromFile` 的 `trimTrailingNewline` 仅适用于文本或省略格式的叶子引用，JSON 配置层和 `'json'` / `'binary'` 格式均禁止该字段。

| 绑定目标         | Env 格式                 | File 格式                                  |
| ---------------- | ------------------------ | ------------------------------------------ |
| 顶层文件配置层   | —                        | 省略（无 `trimTrailingNewline`）、`'json'` |
| 字符串           | 省略、`'text'`、`'json'` | 省略、`'text'`、`'json'`                   |
| Uint8Array       | —                        | `'binary'`                                 |
| 其他已知配置字段 | 省略、`'json'`           | 省略、`'json'`                             |
| 开放值、vault 键 | 任意合法格式             | 任意合法格式                               |

可选字段的绑定格式由它接受的实际值决定。仅接受 `undefined` 的字段没有外部绑定格式。凭据字段按 `secret()` 内层输入类型选择格式，也可通过 `inlineSecret(value)` 提供完整值。`inlineSecret()` 在声明时拒绝 `undefined` 实参和凭据值中的绑定引用。实际文件内容和解码值由 Host 和 schema 校验。

`plugins` 数组采用平铺形态，接受裸 `PluginConstructor`、裸 `PluginFork` 或 `plugin(target, options?)`（静态 `plugins` 中若声明 `P.fork(id)` 必须同时显式声明默认节点 `P`，拒绝重复同节点声明）；`externalPlugins` 同步平铺为 `{ target: PluginDefaultNodeTarget | PluginForkNodeTarget, ... }`。Node 入口的 `plugin()` 通过两个重载区分可移植声明和允许文件的声明，均按目标类或 `PluginFork<P>` 上的纯类型 `declare static readonly $spec` 检查配置对象（`PluginFork` 目标额外开放 `deploy?: boolean` 选项）。应用、Embedded 与 Cloudflare 入口导出同一个 `plugin()` 函数，只接受可移植选项。`PortableApplication`、Embedded Host 和 Worker Host 也只接纳可移植声明。配置层、嵌套字段、fork 与 vault 的文件绑定由 Node 入口接纳。 [Plugin 与 Part 的配置类型](CONFIG.md#typescript-声明与路径)

根管理入口 `requireVaultHost(root).admin` 提供解锁、范围元数据、`generateDeployKey` 和解锁通知（`VaultKvTransaction` 同步提供 `tx.read(key, schema)`，`blobs.list()` 返回冻结只读数组，订阅句柄实现 `Disposable`，`@pluxel/core/vault` 导出 `VaultErrorCode`）。一次根打开由所有调用方共享。管理面可按 owner（接受 `PluginNodeTarget`）、namespace、类别查询名称；KV 元数据只包含 key、存在性、来源、可写性和修订。`$` 前缀命名空间保留给框架，插件访问和 Vault inventory 拒绝该前缀。配置凭据使用 `$config`，由节点配置协调队列读写和投影。 [配置凭据](CONFIG.md#配置凭据)事务、订阅、格式和恢复的实现约束见 [Core Vault](../packages/core/src/vault/加密实现规范.md)，发布和运行用法见[插件指南](../docs/plugin-development/vault.md)。
