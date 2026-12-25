# HMR：候选、提交与失败恢复

HMR 以 definition replacement 切换模块、Core generation、effects 和制品。首次源码求值失败保留 watcher 恢复；Host 创建、服务/应用 prepare 的致命失败则清理资源并拒绝 configureServer，CLI 不发布 ready。运行中的更新按下述提交边界结算。

下文描述运行 Vite 的开发环境和显式采用 Vite 的托管 Node 服务。发布到浏览器、Cloudflare、LLRT 或 React Native 时，更新边界分别是应用版本、Worker 部署或嵌入引擎的重载。对应平台和验收入口见[跨平台宿主契约](../docs/host/runtime-portability.md#开发与交付)。

## 开发批次调度

每个 Vite 实例有唯一调度器，默认 auto，最多执行一批。后续事件按 canonical path 合入 pending；超过 4096 个不同文件折为 full rescan，仍经正常来源/候选验证。

- pause 关闭自动接纳，等待当前批次；watcher 继续观察。
- apply 等当前批次后取得一份 pending，保持 paused。
- resume 等当前批次后恢复 auto，应用一份 pending。
- 执行期间的新观察留给下一批；失败意图放回 pending，仅新观察或显式操作再次触发。
- close 停止接纳、丢弃未执行 pending，排空已经开始的工作。

屏障位于应用求值、制品准备和 lifecycle commit 之前。source watcher 观察来源入口，dependency watcher 观察其他已求值依赖，Vite hotUpdate 对它们让出接纳权；恢复/制品事件也进同一入口。watchChange 失效仅表示观察。client React/CSS HMR、config restart 与请求 transform 继续由 Vite 管理。

dev console 直接控制调度器，不经脚本 loader/Host ready/scope；模式跨 Host replacement 保留，随 Vite 关闭释放。状态提供 mode/running/有界 pending/观察与尝试 revision，候选结果由 `application.latestUpdate` 提供。attempted revision 仅代表尝试；脚本遇运行时 pending 报 `hmr_pending`，不越过暂停。用法见[批次控制](../docs/development/dev-console.md#hmr-批次控制)。

`host-vite.ts` 在源码筛选和模块失效后开始应用报告计时，候选结算时结束。开发模式接纳候选时同步固定不可变的已求值模块元数据快照（延迟内联 sourcemap 解析至真正需要时），`HostViteOptions.controls` 默认 `'on-demand'`（暂存本版控制分析任务，仅当使用者请求材料时启动 Worker；设为 `'eager'` 时在启动和更新前预先生成）。自动接纳新版本丢弃旧任务，保留上次分析的类型观察路径。已使用当前材料的暂停窗口在后续手动批次继续生成，恢复自动后结束。结果按 revision 进入原队列发布并刷新依赖观察。控制操作的等待边界见[批次控制](../docs/development/dev-console.md#hmr-批次控制)。

`onUpdateSettled` 订阅路由拥有的同一报告，首次接纳前可用；异步 observer 回调由会话追踪并在 `close()` 时排空。异步 observer 的失败由开发诊断记录，候选事务独立结算。

来源可能先求值最新字节、后收到 SDK 通知。仅普通 update 已对应被接纳入口，且 physical owner/完整 entry/模块及已知依赖摘要均未变时可消费通知；新增/删除/rescan/失败恢复仍重新验证，相同字节不能绕过失败后的重新接纳。

## Definition replacement

invalidation unit 是 `PluginDefinitionSlot`，同 definition 的 default/forks 在同一 graph plan replacement，保留 node address/config。producer build 按 definition/declaration 共享，不含 forkId；node publication/lease 仍独立，见 [Identity](PLUGIN_IDENTITY.md#各领域作用域)。

```text
module batch → immutable catalog candidate → coordinator prepare
  → stop old consumer/provider closure → drain effects
  → commit topology/Content/可复用 producer → start new generations
  → publish definitions → 后台构建缺失 producer
  → 验证并提交 producer inventory → 关闭 session epoch → 整页 reload
```

驱动每 namespace 消费唯一 candidate，提交整批 catalog。Host 在旧 admission 仍开放时验证 role/collision/forkability/bindings/combined graph；catalog/Host revision race 丢弃 overlay 重 plan。结构拒绝保留旧 revision；首次关闭旧 admission 是 PONR，之后 drain/init 失败记为新 lifecycle facts。optional provider 的增删/替换也走同一 consumer closure。

post-commit start/config 失败不写 session stop 或删 autoStart。下次有效 replacement 启动仍在 desired graph 的失败节点/required consumers；显式 Stop 移出 desired，源码修复不得覆盖。catalog no-op 不强开事务，不建立 timer retry。

### 更新报告：批次与节点事实

Host internal `PluginRecentUpdateTracker` 保存 route 的进程内历史，Host/Management 读取同一 reader，宿主替换继续沿用。batch 记录 scope/outcome/phase/sequence/duration，lifecycle 仅含 exact `CommitSummary` 中该 node（含 fork）的 phase/kind/message/blockedBy，未观察完整报告为 null。空 issues 只表示该批未报告错误。

| batch outcome/phase                    | 发生时点                                      |
| -------------------------------------- | --------------------------------------------- |
| retained-previous                      | PONR 前 evaluate/artifacts/inject/commit 拒绝 |
| applied-with-issues / commit           | catalog 已接纳后的 rejection                  |
| applied-with-issues / lifecycle        | commit 返回但有 lifecycle issue               |
| restored-previous / application-reload | fresh compensation Host 成功启动              |

批次错误不广播为全部节点失败，新 fork 不继承同 definition 的其他节点错误。attempt 在开始时分配 sequence，即使无 Plugin 提交也保留 latest。updates.snapshot/follow 复用 Management session，首帧当前值，慢消费者合并最新，dispose 撤观察。

记录器有 definition/node 上限，先验证整条记录；同 sequence 替换诊断不能带入旧 node 错误，后续运行状态不改历史。前端错误仅有界 message、相对文件和已观察 import 链，原异常写本地日志；影响不明仅报 application。UI 的 lifecycle 红色提示只取 node issue，历史 batch.error 不被新批原因覆盖。

### 失败候选的恢复输入

已提交图与失败候选恢复依赖分开。恢复插件仅在 `enforce: 'post'` 捕获未解析的 importer/specifier（不重入正常解析路径），失败后结合 Vite `moduleGraph` 重建已解析边并观察缺失候选、未构建目标与相关 manifest；忽略安装目录和 root 外缺文件用仅限候选的补充 watcher。扫描根合并 containment，精确路径过滤保持；提交后释放补充观察。

动态 entry 在 import 前加入恢复集合。已有 active Host 时，语法修复只失效受影响模块。首次求值失败后的重试重新求值已观察的模块，确保此前已求值的其他入口也重新生成随失败候选回滚的语义事实。关闭停止接纳并排空错误回调。Pg replacement 的 active instance/lineage 规则由 [Pg](DATABASE.md#schema-evolution)拥有。

接纳后，旧应用独有的依赖退出观察范围。拒绝后，候选独有的依赖只保留恢复所需的路径。两种情况下都要让这些文件的 Vite 转换、ModuleRunner 模块和字节摘要失效，以便再次导入时读取新版本。仍在已接纳应用中的共享依赖保留原有模块身份。回归见 [Vite 模块更新](../packages/host-vite/tests/vite.test.ts)。

## Workbench candidate inputs

附件读取本批 `HostViteCatalog` 的确切 module closure 和所选 definitions；source lowering/compiled ABI 都是正向证据。只为选中定义准备制品，预编译按确切 owner 读 dist/workbench 并校验；未选 export 不要求制品目录，第三方 raw source 不因此获得 lowering。

候选统一 prepare，graph 接纳时同步 commit，结构拒绝保留旧 tuple，移除统一撤回。补偿在失败 semantic generation rollback 后使用已接纳 catalog identity 缓存的旧 source/package plans，不读同路径新 inventory。缓存只存计划，旧 bytes 被删/改仍需校验并可导致补偿失败。

## Canonical Vite module graph

每 ViteDevServer 的 pluxel environment 只有一个 ModuleRunner/evaluated namespace，应用、fixed/source anchors、脚本和普通 ESM 都从这里求值。默认 SSR/ssrLoadModule 保持独立配置、缓存和寿命，不接 Host conditions/singleton/collector。

`invalidation.ts` 同时失效文件、控制材料记录的使用方与两张模块图中的 importer。普通更新命中当前声明输入且文件在已求值和失败恢复集合之外时，TypeScript 擦除的导入可能没有 Vite 节点。此时重求值所有参与当前声明生成的插件和服务入口及其 importer，保留无关普通模块。推导出的基础返回类型可能已经丢失原导入，单看输出声明会漏掉使用方。后台分析未完成或失败时，上一份索引只维持观察和已知使用方失效。缺失入口、未知依赖或需要重试解析时仍按应用集合恢复。回归见 [control.test.ts](../packages/host-vite/tests/control.test.ts)。

普通源码更新时，直接变动的模块与控制材料指定的入口总是重新转换。Host 编译器在预处理后标记无需跨文件分析的普通模块。若 Vite 已向这类 importer 传播失效，保留 Vite 选定的转换复用方式。声明与配置分析、失败恢复、增删文件及重新发布时发现的依赖变化继续重新转换。ModuleRunner 仍对整个受影响闭包重新求值。回归见 [vite.test.ts](../packages/host-vite/tests/vite.test.ts)。

Core/Host 是通用 singleton（`hostViteSingletons({ sharedPackages })` 支持显式追加共享包并校验未知键）。`serviceSingletons` 另外固定 Services/Workbench，并在核验消费者精确 peer、dev 声明和实际安装后将 Cap’n Web 绑定至 Host。插件通过 Core 的 `@pluxel/core/store` 入口共享其 Store 运行时。共享校验归 Host internal/shared-runtime，Workbench 启动时还核对[应用入口所属包的直接依赖](WORKBENCH.md#definition-与-publication)。public/internal/workspace path 按 import 条件命中 ESM，Context 仅在 Host 直接安装时 bridge。

物理分类顺序为 singleton→CJS/native/纯第三方 Node ESM 交 Node→workspace、Pluxel 包及受保护依赖 ESM 交 Vite。纯第三方 ESM 须物理位于 `node_modules/`、满足 Node 原生 ESM（`.mjs` 或最近 `package.json` 为 `type: "module"` 的 `.js`，排除资源 query 与 `exports.module` 等 bundler-only 入口），且直接与传递依赖均不涉及 `@pluxel/*`、`capnweb`、已注册 singleton 或工作区源码。bare、alias、/@fs 同用 classifier，Vite 拥有解析，Host 不另设 resolver 或可配置 bridge policy。factory 返回前装配 fetchModule，复用 Vite 已解析的模块图 URL 再分类；只登记 canonical 物理身份，保持公开 runnable 工厂/方法边界，不替换 server.close 或私有 transport。pluxel 工厂名由 Host 独占。

source conditions/noExternal 仅作用 Host environment。`resolve.tsconfigPaths` 默认开但尊重 false；browser builtin guard 按 Vite external 结果报错并允许显式浏览器实现，preprocessor/client decorator 配置见 [Toolchain](TOOLCHAIN.md#vite-与-typescript-配置)。React plugin 由应用显式安装一次；starter smoke 验证 refresh。反代转发同 listener/HMR socket，业务 SPA、Workbench/RPC/MF/HMR 同源，用各自 path/upgrade 仲裁。

### Source/built 分类的接纳与撤销

artifact classification 只有三态：exact raw lowering 得 source-module，active closure 中 exact ABI literal 得 built-module，其他/冲突为 unreported。扩展名、目录和未命中 transform 不产生证据。

transform/evaluate/classification 在候选 artifact generation 的异步 scope 内运行，接纳才 commit，失败 rollback。并发 ambient transform 独立；commit 按 module 的起始 ambient version 检查，不覆盖更新事实，rollback 也不撤它。已结束 generation 的 continuation 只能读 committed facts。

## 固定 catalog 与可选动态来源

开发时，`hostVite({ entry })` 用同一 ModuleRunner 加载应用。编译器在 TypeScript 擦除后复用已有的应用声明分析（`splitApplication()`），同时识别 `@pluxel/host` 的 `defineHostApplication` 与 `@pluxel/host/{application,embedded,cloudflare}` 的 `defineApplication`，并支持 `const app: ... = ...; export default app` 形态。对于内联箭头工厂直接返回对象字面量中平铺列出的全部四种 `plugins` 形态（裸 `Identifier`、裸 `Identifier.fork(id)`、`plugin(Identifier, opts?)`、`plugin(Identifier.fork(id), opts?)`，以及工厂顶层不可变 `const alias = Identifier.fork(...)` 别名），默认节点直接确定唯一去重的构造器参数列表，fork 节点选择器加入白名单；入口保留原始静态导入顺序并按列表顺序绑定当前构造器，原模块体和工厂由同文件的 `?pluxel-assembly` 模块持有。由于 `*Address()` 不再携带构造器证据且 `snapshotHostDeclarations()` 在启动时同步将声明槽位归一化为纯 canonical 地址，白名单放行同一返回字面量内的纯身份槽位（`dependencyOverrides[*].{token, provider}`、`policy.providerDefaults[*].{token, provider}`、`externalPlugins[*].target`、`vaultInventory[*].owner`，含直接类、`.fork(id)`、未逃逸 fork 别名及 `*Address()`）仍可保持剥离，只修改已装配插件实现即可走局部 `updateCatalog` 热替换。其他位置（顶层提升变量、`prepare`/`launch`/`acceptStartup`/`services` 回调、逃逸 fork 别名，以及与非剥离符号混在同一条 import 语句中的实现类）保守留在装配模块，并在开发日志输出一次去重提示（类名 + 行列号），推荐使用独立的 `import type` + `definePluginRef<T>()` 避免退化为整宿主重建。

直接编辑应用文件会使两个模块同时失效，两次预处理输入须一致。间接变化沿实际模块 ID 及当前导入关系传播。一条 `import` 同时引入装配所需的其他符号时，装配模块完整保留这条导入。同一文件的其他导入和重导出也会使该文件的变更触发装配重建。独立文件中仅用于注册的插件仍可单独换代。动态导入、计算列表或没有可分离导入时保留完整入口。

入口重新求值后，只有装配函数仍为同一对象、定义地址和顺序一致、换代插件没有按 schema 解码的外部配置或凭据时，才沿用启动快照并提交 `updateCatalog`。服务、来源声明或工厂依赖变化时按完整替换处理。每次接纳都保存最近的工厂与实现清单供补偿。生产入口保持原有求值方式。compiled local source-entry 由 modules inventory 证明 owner。

全 Host replacement 先成功求值候选工厂，再因 single-active logging root 停旧 Host。新服务/prepare/start 抛错时先清理失败 Host，再用上次成功 factory/startup 快照创建 fresh compensation Host；成功才报 restored，失败且无 active Host 报 failed/application-reload。start 正常返回的局部 issue 保留新 Host 并逐节点报告。

执行来源和更新能力分别报告。原生固定插件使用 built-module 或 application-bundle，原生来源插件使用 built-module，均为 next-start。Vite 提供 source-module 或 built-module。来源插件和可独立替换的固定插件报告 definition-hmr，其余固定插件报告 host-reload。batch scope 的 application 或 definitions 记录本次实际更新范围。

### 来源发现与资源所有权

初次启动时，`plugins` 提供的构造器和 `sources` 发现的实现提交到同一 catalog，图解析可见全部 required provider。应用工厂可以计算 `{ file }` 或 `{ directory, include }` 列表，Host 接纳时验证并快照，Vite 私有会话持有 watcher 并合并重复入口。来源文件变化按本次接纳的规则处理，工厂重求值可切换整组来源规则。按定义引用或地址预置的 `externalPlugins` 在实现缺席期间保留节点输入。

SDK 初始 epoch 收入口事件，ready 后在原队列验证完整来源。后续通知按路径合并最多 4096，25 ms 窗口，同来源单个校验；溢出比对 Chokidar 实际观察与已校验集合。raw/discovery 通知只请求校验，不凭它接纳 SDK 未观察文件。

校验失败合回该批并保留同路径新事件，只有新观察/显式读取再试。entries() 串行取得一批、重验 physical owner 后返回，期间新通知留后批；不等待全局空闲。工厂独立重评也须 await entries，不以缓存旧/空 catalog 掩盖坏发布。close 丢未开始 pending，释放 timer，drain 已接纳 IO。

Host discovery 拒绝声明根/命中 entry 的 symlink，不遍历 symlink 子目录；允许父别名，open 时固定 canonical path 并传覆盖事实。materialized ancestor 改指路径报 `plugin_source_path_changed/file`，同声明 Host replacement 不重新绑定；恢复原路径或重启 Vite 会话可恢复，fresh Native 可解析现有别名。

来源、已求值依赖和缺失包恢复共用 [文件监听策略](../packages/host-vite/src/internal/watch-policy.ts)。默认由 Chokidar 6 的 `auto` 选择原生监听，空闲时无需定期读取普通文件。连续保存时，Chokidar 会在 50 ms 合并窗口结束后补发观察到的不同文件状态。两种后端均显式开启 `atomic`，将短时间内的删除与重新创建合并为一次更新。监听器关闭时停止接纳，释放资源并等候已接纳的回调与发现操作。挂载目录需要轮询时使用 [Chokidar 环境变量](../docs/development/dev-console.md#hmr-批次控制)。

原生 `raw` 事件的文件名相对 `watchedPath`，省略时按对应目录请求校验。轮询事件带绝对路径。显式读取可以提前完成已排队的校验，此时同一份失败会通知观察者并拒绝读取。单独的显式读取失败只返回给读取方。回归入口见 [来源观察](../packages/host-vite/tests/sources-watch.test.ts) 与 [依赖观察](../packages/host-vite/tests/dependency-watch.test.ts)，后者在独立 Node 进程对照空闲读数和关闭后的资源释放。

resolution/扫描以 application root 为基准，不 process.chdir；Plugin 明确按 cwd 解释的路径仍属 launcher cwd，应通过绝对数据路径消除歧义。producer 自己拥有 acquisition/registry/lock/install/RPC/UI，只原子发布 ESM entry；接纳后的唯一 catalog 为 Host snapshot。

### 关闭与生产边界

关闭顺序：停止 watcher/batch/direct 接纳→等待已接纳 startup→丢未开始 debounce→drain batch/direct warmup/Content refresh 共享 lane→Core cleanup→Vite hooks→`ModuleRunner` close。已接纳 Content 可完成原子发布但不再 browser reload；关闭后才取得 lane 的 direct call 抛 `HmrClosedError`，不访问 baseline/semantic/executor。

附件 `prepareCandidate` 可异步，`commit/rollback/afterStart` 必须同步返回 undefined，`tracks` 必须同步 boolean。坏返回附附件/文件失败；已经产生的异步工作由原 effects 排空并保留 rejection。接纳时捕获方法/receiver，后来改方法别名不改变已接纳操作。

生产 /run 先关 Host，再插件 hooks 和 runner/server，持续清理并聚合原错，重复关闭同 Promise，startup/abort 同一路径。内部开发适配器通过 `@pluxel/host-vite/internal` 的 `closeHostViteSession(server)` 关闭同 owner，再关 Vite/借用 bindings；无会话返回 undefined。

Native 每次启动仅扫描预编译来源，next-start，无 watcher。Vite /run 为 live production profile，强制发布条件，HTTP 由 Services，不公开 Vite middleware；拒绝 dev console/source Shell。production 用 native config loader，保持 token 身份且不写 .vite-temp。browser HMR 关闭后 dependency watcher 继续覆盖已求值普通 ESM，不扫未知插件/改变来源；built public 由已验证 factory 的 Elysia dispatcher 提供。

## Workbench producer build

服务附件只在 Workbench enabled 时装 UI source provider，Node provider 独立。semantic pass 一次生成完整 plan；compiler 不重新发现或计算 revision，位于 packages/workbench/src/development/。

每 transform 在异步前取得更新身份，publication/import facts 随模块候选一起替换，ambient version 防迟到覆盖。失败保留 committed facts，解析 Promise 仅活本次；删除/改普通模块撤 publication。Bridge/projection 目录含 build revision，不能覆盖旧 plan 正在引用的文件。

Vite 将已解析 `#i18n` 的服务端包的设置和词条交给 Host 依赖 watcher，变动进入同一个 Host source 批次。接纳时按包完成编译，随后失效受影响的生成模块和其 importer，再执行候选评估。 `.pluxel/i18n` 的更新由该批次驱动。仅由 renderer 消费的词条作为 Workbench 制品输入走附件重建。 [Paraglide 编译](TOOLCHAIN.md#paraglide)

### 构建并发与发布权限

同 producer task 去重，新 plan supersede 旧 build。MF 当前进程两个 slots：同 application root 最多并发两个，不同 root 按到达顺序 cohort，切换前排空，后来的同 root 不能跨越等待中的其他 root。Node 独立两个 slots；同 output transaction 始终排序。

prepare 验 topology/Content，不改 current 或取消已接受后台工作。Core 接纳点同步激活，推进 publication epoch；初次启动时缺失 producer 先在 topology/status 标记为 `building`，待 `host.start()` 完成后再由 `afterStart` 释放后台构建（避免与宿主启动争抢主线程），热更新则直接启动缺 producer；后台完成复查 epoch，旧结果不可提交。初启/纯 Content 共用 prepare/commit；可用 producer 快速复用。日志只报实际 build 或 disk reused 的 revision/耗时，memory hit 静默，失败保留原错。

Manifest/Snapshot/exposes/assets/shared/Bridge 规则见 [Workbench](WORKBENCH.md#mf2-与-react-bridge)，开发 building/failed 保留 placement，production 要求 types。编译缓存、目录和产物由 [Artifact Build](ARTIFACT_BUILD.md#development-compiler)拥有。

## Browser update policy

producer inventory 或 publication epoch 改变后：server 失效 session→Shell destroy Bridge/dispose handles→完整刷新→新 socket 认证/layout→加载 pinned manifest 和 fresh roots。连续刷新递增等待，10 秒达 3 次暂停并保留手动入口。认证撤回/broken 不自动刷。

保留 URL/持久布局，未保存草稿由页面自行保存。Shell source 传播到 document entry 时先释放 root/session 再导航，普通组件仍走 Vite HMR。旧 document 不注册新 remote/fallback；failed candidate 不推进 producer inventory，已接纳 topology 的 building/failed 可由 registry revision 更新。

## Node module update

NodeModules.use 对 consumer 串行 staged setup，新 setup 成功才 cleanup previous，失败保留 last-known-good。owner stop 失效 pending，迟到 setup 立即 cleanup。Worker 新 dispatch 读 content-addressed 新 URL，已运行任务保持原 module；取消/stop 等真实 worker 退出。

Node 附件由 Host Vite watcher 观察源码和词条，包括 Vite root 外的工作区依赖。批次准备新 URL，图接纳时同步提交 URL，随后由附件的 `afterCommit` 等待保留 consumer 的 setup 和旧资源释放。切换错误进入批次报告，失败批次保留待处理变更。暂停且待处理或仍在结算时，Agent 脚本收到 `hmr_pending`。

## 验证

三端示例用同一份插件 tarball 验证运行时行为。Node、Dedicated Module Worker 与 Cloudflare 都在插件更新后向页面报告提交结果。浏览器 Worker 与 workerd 用更新前后的托管状态计数区分同根替换和入口重载。 [三端验收](../projects/host-targets/README.md) · [浏览器 Worker 与 Cloudflare](#浏览器-worker-与-cloudflare)

重点覆盖 structural reject、PONR 后真实 facts、definition-wide forks/required/optional closure、显式 Stop、候选 rollback、迟到 producer 和 fresh-host compensation。真实 Vite 验 namespace、来源恢复/provenance、watcher close/drain、暂停最终编辑、执行中新观察、失败修复、auto 合并和 pending 上界；控制命令不被自身 replacement 撤回。DTO 验相对诊断和节点归因，browser/Node 在各自真实资源边界验证。

具体入口：packages/host-vite/tests 的 hmr-control、initial-source-recovery、environment-inputs，以及 Services 的 `tests/installed/plugin.smoke.mjs`。后者验证运行时 wrapper 新增、传递依赖替换、删除、包安装/升级/失败保留/卸载；发现入口后仍服从 auto-start/session intent。

## Development console execution

项目脚本使用同 runner，经真实 watcher 确认依赖再等有限已接纳更新序列。paused pending 拒绝，执行不锁整个 coordinator；replacement 撤旧 scope，后续 run 取新 epoch，HMR 控制仍绑定 Vite。完整责任见 [Dev Console](DEV_CONSOLE.md)。

## 来源观察失败

watcher/recovery/watchChange 错误在同队列结算并记 application attempt，不改 Plugin lifecycle 历史；候选已报告的失败只记日志，避免重复 sequence。最新成功可替换记录，此记录不承担持续 watcher 健康或重建。

候选 semantic scope 计算 provenance，committed catalog 发布；补偿在 rollback 后使用旧 facts/制品输入，旧 bytes 消失则报告失败。物理 node_modules 只采正向 compiled ABI，不启第三方 lowering。Shell source 通过 workbenchSourceShell 显式接当前 Vite 图，entry/React/CSS 由应用提供，见 [Workbench](WORKBENCH.md#host-http-与-shell-开发)。

## 实现边界

host 内部拥有候选/失效/恢复，`HostVitePluginApi` 附件参与原生命周期。renderer semantic reject 报 retained-previous/artifacts；已接受 plan 的后台失败才报 producer failed，两者都保留原错。

wrapper 重发按实际文件摘要只失效变化模块/importers，共享未变依赖保留 namespace。摘要按批次限并发读取，同尺寸、同时间戳的写入仍核对字节。每次失效按整组文件处理 resolver/classifier，Vite graph/runner 闭包各共用 visited，防重复失效。

dependency watcher 覆盖且不属于恢复输入的普通更新，只有字节与已接纳应用快照相同才可忽略。[模块摘要](../packages/host-vite/src/module-bytes.ts)按完整模块 ID 记录，随已求值的模块身份复用。其他 Vite 请求在首次快照前读取新字节，也不能覆盖已求值版本的摘要。同一路径的多个查询版本冲突时保留更新。未知/缺失/读错仍正常处理，来源校验不跳过。

## 观察与生产配置的接纳边界

新 dependency watcher ready 才切观察集合，打开失败关候选/保旧，同集合可显式重试。close 同时释放 active/opening watcher 并 drain 回调。

production /run 在全部 config hooks 后验证 `middlewareMode`、browser HMR、`NODE_ENV` define，冲突拒绝启动；host 未知顶层字段也拒绝，保留用户配置与拼写诊断。

## 浏览器 Worker 与 Cloudflare

`@pluxel/rolldown/vite` 的 `pluxelVite({ root, environments })` 安装检查和降阶，在选定的 Vite 环境内分别编译插件及配置声明。Dedicated Module Worker 自己接受插件模块更新，串行执行 `host.updateCatalog(plugins, { onGraphCommitted })`。提交回调同步切换预先取得的构造器地址，之后检查生命周期回执并通知页面。页面的消息端口继续连到同一个 Worker。这个边界覆盖插件模块及其依赖；Host 装配或 Worker 入口的改变交给 Vite 的常规重载。Node 开发适配器也在同一提交点激活新的执行资源。 [三端回归](../projects/host-targets/scripts/smoke.mjs)

Chromium MV3 扩展的弹窗页也能使用 client environment。WXT 提供开发服务器，页面接纳静态插件目录的更新，并在同一 embedded Host 提交构造器。浏览器回归保持扩展页打开，验证业务输出变化、无关插件 generation 保留以及错误更新后的恢复。 [WXT 示例与验收](../projects/host-wxt/README.md)

Cloudflare 的 Vite 接纳回调将候选构造器交给 `worker.updateCatalog(({ env }) => selectPlugins(env), { onGraphCommitted })`。选择函数使用当前已验收根的部署变量。驱动串行处理更新，在途事件和借用插件的响应流结算后，才提交到常驻 Host 的 catalog。等待更新的新事件在提交结束后进入。提交回调同步发布对应地址，使后续请求借用已接纳的 generation。服务、根文档与无关的插件继续存活。首次冷启动之前的更新仅发布构造器引用，启动时由应用工厂按当次 env 选择并校验 catalog。接纳方检查完整更新回执中的 reconciliation 与生命周期结果。 [Cloudflare 接纳示例](../projects/host-targets/src/cloudflare/entry.ts) · [Market 应用](../projects/plugin-market/src/application.ts)

workerd 的排空依赖必须指向每个在途事件自己创建、自己结算的完成 Promise。控制事件等待这些 Promise，平台才能追踪各个生产者的 I/O。若控制事件自己创建一个只能由别的事件唤醒的 Promise，即使交给 `waitUntil`，workerd 也可能将该事件判定为挂起并中止。 [Worker 驱动](../packages/host/src/cloudflare.ts) · [原生并发与流回归](../packages/host/tests/cloudflare/runtime-and-state.test.ts) · [跨请求 Promise 兼容规则](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#handle-cross-request-promise-resolution-correctly)

装配模块在 `if (import.meta.hot)` 内调用 `await closeOnHotReload(import.meta.hot, host)`，由 `@pluxel/host-vite/hmr` 持有该模块的 Vite dispose 回调和 full reload 监听。遇到 Cloudflare 虚拟入口绕过 dispose 重新导入的情况，helper 从模块的 `hot.data` 找到上一代并等待关闭。插件依赖的 `import.meta.hot.accept(…)` 仍写在拥有接纳边界的模块中。装配或原生入口重载后，新的 Worker Host 在下一个事件中启动。生产部署由平台决定 isolate 的替换时间和请求路由。 [HMR 资源关闭](../packages/host-vite/src/hmr.ts)
