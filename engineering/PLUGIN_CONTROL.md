# 插件控制材料与实例调用

控制材料把源码类型、标准地址和已接纳实现关联起来。生成器描述声明，Host 按原 identity/catalog/config/generation 验证和执行。公开调用见[插件控制](../docs/development/plugin-control.md)，脚本执行见 [Agent Workflow](AGENT_WORKFLOW.md)。

## 所有者与输入

| 所有者            | 实现                                                                                                                                       | 职责                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Core              | [`control-manifest.ts`](../packages/core/src/internal/control-manifest.ts)                                                                 | 格式、规范编码、文件验证、标准模板                   |
| Rolldown          | [`control/`](../packages/rolldown/src/control/index.ts)                                                                                    | semantic facts、固定 TS 输入、声明闭包、配置源码描述 |
| Host catalog      | [`catalog.ts`](../packages/host/src/catalog.ts)                                                                                            | 随候选接纳不可变材料及 available/unavailable 状态    |
| Native loader     | [`control-material.node.ts`](../packages/host/src/control-material.node.ts)、[`loaded-modules.ts`](../packages/host/src/loaded-modules.ts) | 绑定实际加载 owner，保留 constructor 第一次记录      |
| Vite              | [`control.ts`](../packages/host-vite/src/control.ts)                                                                                       | 实际求值输入比对、原更新批次、type-only 失效         |
| Script SDK        | [`sdk-types.ts`](../packages/host/src/agent/sdk-types.ts)、[`sdk.ts`](../packages/host/src/agent/sdk.ts)                                   | typed target、事务内检查、同进程成员视图             |
| 材料服务 / 客户端 | [Host materials](../packages/host/src/agent/materials.ts)、[client materials](../packages/agent-sdk/src/client/materials.ts)               | committed 快照、分块读取、完整验证、原子安装         |

Core 拥有规范身份（`PluginDefinitionAddress` / `PluginNodeAddress`）与带运行时证据的目标（Target）两层边界。`*Address()` 方法（`definitionAddress()`、`nodeAddress()`、`forkNodeAddress(forkId)`）一律返回 100% 纯可序列化的标准地址，不携带证据；需要保留控制证据或配置/实例类型时直接传递目标——`PluginDescriptor<I, O, S, Forkable>`、`PluginControlForkTarget<I, O, S>`（来自 `descriptor.fork(forkId)`，仅在 `Forkable = true` 时存在）、源码 Plugin 类及其 `PluginSourceForkTarget<P>`（来自 `MyPlugin.fork(forkId)`），或纯 `PluginNodeAddress`。SDK `sdk.plugin(target)` 接收统一 `PluginControlTarget = PluginNodeTarget`。证据不进入 equality、route 或持久化 key。

## 生成与声明

构建从 emit 后的声明提取公开业务成员名与已有类文档，在材料根写 `catalog.json`，与其他文件一起进入 manifest format 5（descriptor format 3，记录 `forkable: boolean`）校验。同步按 `kind` 和完整 definition 区分插件与服务，将选中的定义按实际导出名写入接收端目录。服务行保留访问范围。目录缺省时由清单提供身份和访问范围。显式目录按 `kind` 和引用逐条核对，缺行、重复或额外条目均拒绝。`openControl` 固定快照，先校验并读取这个目录文件；首次详细查询才读取完整材料并启动可复用的声明检查器。`inspectPlugin` 和 `inspectService` 查询成员和关联类型，`inspectConfig` 读取生成入口的配置输入、输出与按 Part 路径保留的 schema。长配置源码类型单独写入 `config.d.mts`，从原公共入口转导出。公开示例见[按需浏览业务接口](../docs/development/plugin-control.md#按需浏览业务接口)。

`controlPlugin` 接入唯一 `createPluginBuildPipeline`，在 generateBundle pre 阶段从本次 collector 的 sourceDefinitions/sourceContents 生成 `control/` 并登记 watch 依赖。tsdown exports hook 组合 customExports，同时生成开发/发布 `./control`；finalization 维护 `pluxel.control` 和原字段顺序。modules 与 standalone 使用相同格式。Standalone 按实际打包模块确定原生插件定义，从模块所属包读取并验证控制材料，再把原契约摘要与声明闭包写入应用的 `control/`。使用已安装插件 `/control` 编译的脚本可以在搬移后的制品中继续借用同一契约。[权限应用交付回归](../plugins/permissions/tests/host-delivery.test.ts)

`generatePluginControl` 固定 native TypeScript 的源码、声明与设置，在镜像文件系统中 declaration-only emit（未改动的已安装 `node_modules` 声明/JSON 以硬链或软链复用），再复用同一 native `API` 实例通过 `updateSnapshot` 切换至声明项目计算闭合图，不求值插件。构建期启用 `.pluxel/plugin-artifacts/control/` 内容寻址缓存，所有记录输入与 ambient 声明未变且材料校验通过时直接复用。Schema 类型见证只用于 emit。分析和 emit 继承作者 target/lib/类型配置及原路径基址；构建使用 tsdownConfigResolved 的配置路径或 false，直接调用的 `tsconfig` 省略时从 root 查找，确无配置才用默认环境。整批程序由构建 owner 选择，临时目录不能增加 DOM globals 或改变 types 解析。

emit 镜像从作者已有 `export type *`、随后已有 import 的模块中，为经 native checker 确认的原导出类型身份追加本地 type-only import，避免较大程序将生产者的推导返回类型写成无法从生产者解析的下游重导出包。见证保留 type-only 模块属性，带属性的普通值 import 保留原生处理；本地别名避开作者标识符，不新增导出或任意跨模块依赖。原星号声明、歧义诊断、stripInternal 和冻结来源检查仍由原路径执行。

实例 S 保留完整 class 声明：继承、private nominal identity、重载、this、泛型、递归关系。手写 Pick 会破坏 `self()`、`same(OriginalClass)` 等关系。`typeImports: 'package'` 引用原公开包，默认 closure 携带本地声明及 ambient roots；两者都保留公开外部类型引用，由作者提供依赖。模式由构建选择，另装原实现的物理声明拥有自己的 nominal identity。

emit 使用 `removeComments: false`，stripInternal 遵循作者配置；descriptor/Instance alias 取原 class Node.jsDoc（含装饰器前注释），成员/继承文档由原生 emitter 保留。配置 I/O 来自 Standard Schema 和 Part 树：input 保留 default 前可选项，output 表达验证/变换结果，无配置为 never。`ConfigDeclaration` 记录表达式、路径、本地源码和可选 documentation，环境引用保持表达式。注释改变材料 snapshot，结构摘要按下节规范化。

JSON 只有被公开类型引用才进入声明；配置引用原文进入源码描述与配置摘要，纯实现数据留在编译读集。消费 JSON 类型的项目需 `resolveJsonModule`。

分析、emit 或生成期间输入变化明确失败。构建拒绝产物；Vite 保留原应用更新语义并将控制材料标 unavailable，status/list issues 显示 `control_analysis_failed` 或 `control_source_changed`，修复接纳后清除。完整相关模块的公开声明必须可 emit；应用工厂若推导出无法命名的匿名服务类型，应标注 HostApplication 返回值。

原生 @ts-ignore/@ts-expect-error 允许的可选引用按真实注释和作用行保留，其他缺失引用仍失败。ambient module 取自 native symbol 和原 roots；skipLibCheck 不补齐未解析引用。例如 Elysia 的公开 bun 引用仍需作者安装可选 `@types/bun`。生成器不合成 any/unknown 或空声明掩盖缺失。

编译器在 `control/dependencies.json` 中为每个已知完整 Part 树的 Plugin 写入依赖事实。`requires` 和 `optional` 参与图计算，`attachments` 列出 `attachTo` 的目标，仅在存在接入时写入。一个目标可以同时出现在 `optional` 和 `attachments` 中。声明的具体源码位置由 inspect 提供。[源码查询](../docs/development/inspection.md)

## Service 声明与材料

Service 与 Plugin definition 共用 canonical entry + exportName 身份规则，服务没有node/fork地址。服务直接以普通/abstract class声明；安装点与 `ctx.service` 的具名导入由semantic pass定位原导出并绑定身份，`defineServiceRef<T>()` 生成指向同一身份的optional引用。包显式提供 `@pluxel/source` 声明入口时，声明证明从该入口读取，不以 Vite 运行时 bundle 的解析结果替代。服务安装集合由固定Context plan拥有，不伪装成Plugin catalog节点。Core 的 logger、effects、events、FS、托管状态和日志运行时直接由 Context 提供，不生成 Service 声明或控制材料。

manifest format 5 以 `services` 独立记录服务 definition、access 和 API contract。生成入口导出 required `ServiceDefinition<FooInstance, Access>`（携带 `[SERVICE_ACCESS]`）与原生 Instance 类型；Script 的 optional helper 只接受已校验入口的 FooInstance 类型。required/optional 引用都在 receiver realm 构造，由 SDK 定位当前已安装声明并校验 contract，返回原生 API 的受守卫借用视图。服务构造与业务异常不归并为缺失。

Host材料装载器将已验证material绑定到实际安装声明；同一Host只提供已安装的服务。材料查询和同步分别返回 `definitions` 与 `services`，共用不可变快照验证、筛选和原子current发布。未安装服务不因材料存在而可用。Service不需要Plugin实例typed evidence；选择owner Context仍捕获该节点的当前running generation与撤回规则。

## 文件与摘要

manifest format 5 材料包含 `index.mjs`、`index.d.mts`、声明闭包和 `manifest.json`（descriptor format 3，在 `PluginControlDescriptorData` 与 `contracts` 哈希中记录 `forkable: boolean`，并由 `assertPluginControlContract` 校验）。JavaScript 逐字匹配确定性模板，通过 Core [`internal/control-reference`](../packages/core/src/internal/control-reference.ts) 创建冻结控制描述符；清单为每个 definition 指定 module，导出名在模块内唯一。路径限安全相对路径，文件记录 UTF-8 字节数/SHA-256，snapshot 摘要来自规范编码的 unsigned manifest；原 Plugin 实现不进入材料。

生成的 JS 和 `PluginDescriptor` 类型都引用 Core 的同一叶子入口，Host SDK 共用 [`internal/plugin-target`](../packages/core/src/internal/plugin-target.ts) 的目标解析与证据表，接收端绑定本 realm 的控制描述符与服务注册表。构建在生成控制材料前验证插件包的必需 Core peer 和已声明的控制导出。

每个 definition 分别计算 config/instance 摘要，config null 表示无配置。输入包括格式、编译器版本、strictNullChecks、规范化可达声明；配置还包括 Schema 表达式和本地依赖，因此 validator/default 变化会失配。本地注释、位置和展示空白规范化；未携带的外部声明按原文计算，类型等价改写也可能保守失配。

一次 native emit 后按各 definition 可达闭包计算摘要；实现专用 import 不扩张其他定义摘要。definitionInputs 映回 watcher owner 索引；共享 ambient、metadata 和同文件多 class 可保守联动。

摘要验证声明兼容性，owner 绑定验证真实实现。Native 对 constructor 固定首次模块/包/材料；磁盘新版本不能重新标记 ESM 缓存里的旧 constructor。新求值 constructor 才能绑定新输出，standalone 从实际 bootstrap URL 登记。

Vite 将 `ModuleRunner`.evaluatedModules 中缓存代码的 source map 原始输入与生成程序逐项比对，防止磁盘 B 声明绑定缓存 A。type-only 依赖加入原 route 反向 owner 索引，经 watcher/driver 失效；材料随候选 provenance 提交，只从 committed catalog 读取。

开发模式由 Vite 为 Host 根安装控制材料准备回调。材料读取在进入 coordinator 读取之前调用，以便分析结果能更新 catalog。Management 上传脚本可能携带同步访问的服务契约，执行前也经过该入口。项目脚本只在检查器验证了实际控制入口时调用，普通 `index.d.mts` 文件名不足以触发。源码构造函数直接以现有 catalog 和运行代核对身份。

Vite 只保留已接纳候选的待分析输入。第一次请求检查是否有未处理批次，存在时拒绝按当前磁盘为旧版本补建材料。同版并发请求共用任务，取消单次读取不撤销其他使用者，换版或关闭才撤销任务。成功的类型分析补充声明依赖监听。已请求材料的暂停窗口还会在手动接纳时准备下一份快照。未请求的版本不启动声明发射。生产和显式 `controls: 'eager'`（开发默认 `'on-demand'`）保留候选接纳前的分析。

开发模式在独立 Worker 中分析快照。TS7 同步 API 启动的编译器进程会取消自身的事件循环引用，`close()` 只发送退出信号。Worker 通过本线程的 `child_process` 诊断通道跟踪子进程，等它们触发 `close` 后才回传结果。取消通过 AbortSignal 交给分析和声明发射流程，让它们释放快照、临时目录和子进程。同步分析期间的取消要等下一次让出事件循环，过期结果仍由 revision 检查拦截。

## typed 配置与实例

控制描述符 `PluginDescriptor<I, O, S, Forkable>` 代表默认节点目标，当 `Forkable = true` 时其 `.fork(forkId)` 返回带证据的 `PluginControlForkTarget<I, O, S>`；源码 Plugin 类同样直接作为默认节点目标，其 `.fork(forkId)`（在 `static readonly [PLUXEL_SPEC] = { forkable: true } as const` 时开放）返回 `PluginSourceForkTarget<P>`。Core WeakMap 将控制契约摘要或精确 constructor 绑定到原目标对象；同 identity 的新版本不覆盖旧证据。对目标做 spread、`Object.assign` 或跨 realm 复制后传给 SDK 或解析器会直接抛出 `DetachedPluginTargetError`；纯 `PluginNodeAddress`（含 `*Address()` 与 `ref.address`）与 JSON 反序列化对象只表达标准身份，不包含实例或配置证据，尝试访问实例报 `control_evidence_missing`。

所有 `sdk.plugin(target)` 返回的引用均有 `address`（纯 `PluginNodeAddress`）、`status`、`start`、`stop`、`restart`。控制描述符/其 `.fork()` 与源码类/其 `.fork()`（配置类型由 `[PLUXEL_SPEC]` 静态派生）都开放 `instance`，并在有配置时开放强类型 `ScriptPluginConfig<I, O>`；readonly 函数属性让提取/赋值后仍保持 I/O 约束。配置不同的联合只开放 `get`，无配置/已擦除关联不开放 `config`。源码类在未声明静态 `config` spec 时无强类型配置投影；纯 `PluginNodeAddress` 只有动态管理。`ref.address` 为纯规范地址，不保留控制证据；需要保留证据重新选择时保存原描述符、源码类或 `.fork()` 目标本身。SDK 引用和 view 限本 run，目标对象与地址可跨 run 保存。

工厂、引用和配置方法通过闭包固定目标，不依赖 receiver。scope 先检查接纳，异步控制成功返回值，已知失败抛 `ScriptError`，details 保留完整来源、revision、持久化、采用状态和 lifecycle report；未知异常保持原对象。Node/Vite describe 同时声明 plugin、plugin.config、plugin.instance。restart 后可重新取得新 generation view，旧 view 保持撤回。

配置摘要在原 lookup/transaction 内校验，保留 CAS 错误顺序，在 Schema/持久化前拒绝失配。preview 不写入；Host/Workbench 继续原领域协议，SDK 仅在返回处投影。持久化 unknown、保存后未采用的 application 状态保持原义。

instance 在 committed read 中验证 descriptor、当前实现和 generation，并在 Promise 接触业务实例前包装为冻结 `{ instance: view }`，避免读取业务 then。每 scope 缓存成员 view；方法/get/set 进入原 owner invocation，provider 作为 receiver，提取和显式 call 保持 JavaScript this，同 scope 直接实例参数可解包。

同步调用保持同步，native Promise 保留原对象、用旁路 reaction 跟踪；异常 species 抛原错误。自定义 thenable、流、迭代器、嵌套资源保留业务协议。同步 self 映回 view，异步/嵌套值不递归改写；重定义、删除、冻结和替换 view 原型不受支持。

SDK 加载时检查 `Promise.prototype.then` 对普通对象是否抛错。在标准实现中，这个方法也能识别来自其他 realm 的 Promise。若实现接受普通对象（例如示例所用的 Hermes），SDK 只跟踪当前 realm 的 Promise 实例及其子类。插件同步返回数组时会立即释放借用，脚本作用域可以正常关闭。

scope/generation 等待已接纳工作。为避免 provider 与 coordinator 互等，活跃业务调用期间拒绝 coordinator 操作，已有排队 Host 工作时拒绝新业务调用，报 `borrowed_generation_conflict`；日志仍可用。先 await 业务方法再修改配置/生命周期。Context/原生资源的释放和业务 Result 继续由原作者协议负责。

## 同步与脚本输入

Management 的 plugins.control-materials 与 Vite target 沿原连接读材料，独立于 scripts 开关。读取固定 committed catalog、已安装服务集合和所选 definitions/services；每连接最长缓存 5 分钟、128 份、共 64 MiB，索引分页、文件按 32 KiB UTF-8/base64 分块。过期报 `control_snapshot_expired`，重新同步。

`pluxel agent sync-control` 的本地和远端目标共用 SDK 客户端。packageName/完整 definition 互斥筛选在连接前校验，收齐索引后只下载选中 snapshot，仍完整验证该 snapshot 的声明闭包。无匹配定义报错且保留 current。验证后写 `.snapshots/<digest>`，再原子切换 current symlink。同步结果的 `snapshotRoot` 是刚发布的不可变材料目录的绝对路径。传给 `openControl` 后，声明读取和检查返回的导入路径都指向这一版。原始材料保留验证后的声明与数据，执行模块由标准模板生成。owner marker、内容和锁检查拒绝覆盖作者文件或被修改快照，旧快照由显式维护清理。

同步结果中的 `definitions` 和 `services` 按 canonical entry 暴露所选定义，保留原导出名并处理特殊名称冲突。其 `module` 和 `importStatement` 经过 `current`，供脚本在后续同步中继续从同一入口导入。

材料完整性覆盖交付的文件。package 和 closure 都可能引用作者侧安装的外部声明，须提供与生成环境匹配的版本。详细检查会比对本地声明中的公开成员和材料已有的成员索引。两者对本次查询的成员给出不同结果时抛出 `control_declaration_mismatch`，附带快照、定义引用、种类和成员名。未知成员沿用 `RangeError`。Host 摘要另行核对 descriptor 与已接纳实现。

上传与 Vite 类型检查共用 native TS 固定读取器：固定内容、缺失结果、目录 realpath，current 原子切换不改变同次编译输入。控制入口完整验证后才进入上传工厂，检查结束还验证 TS 实际读取对应声明；package exports 在两阶段切换明确失败。共享 namespace 和工厂格式由 [Agent Workflow](AGENT_WORKFLOW.md#代码交付和加载)拥有。Vite 使用原 `ModuleRunner`，比对实际缓存与受检输入，失败不调用导出；请求/receipt 保持原协议，读集属于本次加载证据。

## 验证入口

| 边界                                                  | 测试                                                                                                                                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| native emit、Part、源码/JSDoc、nominal 类型、独立消费 | [`control.test.ts`](../packages/rolldown/tests/control.test.ts)                                                                                                                        |
| typed API、无配置与联合                               | [`agent/control.typecheck.ts`](../packages/host/tests/agent/control.typecheck.ts)、tsconfig.control.json                                                                               |
| 成员 view、CAS/摘要顺序、取消/generation/then         | [`agent/control.test.ts`](../packages/host/tests/agent/control.test.ts)                                                                                                                |
| 生成→编译→Node/receipt→实际业务/配置                  | [`agent/control-delivery.test.ts`](../packages/host/tests/agent/control-delivery.test.ts)                                                                                              |
| 首次 constructor 与原 owner                           | [`agent/control-material.node.test.ts`](../packages/host/tests/agent/control-material.node.test.ts)                                                                                    |
| Vite 实际缓存和受检输入                               | [`environment-inputs.test.ts`](../packages/host-vite/tests/environment-inputs.test.ts)、[`dev-console-attachment.test.ts`](../packages/host-vite/tests/dev-console-attachment.test.ts) |
| 独立安装、TLS 认证、无源码接收、同步/调用             | [`installed/agent.smoke.mjs`](../packages/services/tests/installed/agent.smoke.mjs)                                                                                                    |
| 固定声明入口、snapshot/exports 竞争                   | [`script-inputs.test.ts`](../packages/rolldown/tests/script-inputs.test.ts)                                                                                                            |
| 同步稳定性、验证、作者文件冲突                        | [`script-sync.test.ts`](../packages/agent-sdk/tests/script-sync.test.ts)                                                                                                               |
| exports、作者定制、连续构建                           | [`plugin-build.test.ts`](../packages/rolldown/tests/plugin-build.test.ts)                                                                                                              |
| HMR、独立摘要、相同源码、generation 释放              | [`hmr-control.test.ts`](../packages/host-vite/tests/hmr-control.test.ts)、[`module-bytes.test.ts`](../packages/host-vite/tests/module-bytes.test.ts)                                   |
| 编码、预期/未知失败、取消排空                         | [`agent/runtime.test.ts`](../packages/host/tests/agent/runtime.test.ts)、[`agent/operations.test.ts`](../packages/host/tests/agent/operations.test.ts)                                 |
| 正式安装与生成项目交付                                | [`smoke-starter.ts`](../packages/create/scripts/smoke-starter.ts)                                                                                                                      |

节点声明与凭据输入类型的负例见 [Host 类型检查](../packages/host/src/bindings.typecheck.ts)。交付验收关注真实声明、领域报告、共享 namespace、原源码定位、独立认证、实际采用、原 receipt 和资源释放；一次运行计数由 Git 历史保存。

### 已知限制

- Elysia 2.0.0-rc.5 在 TypeScript 7.0.2 开启完整库声明检查时仍可复现 TS2536/TS2344。最小输入只导入 Elysia，Services 的独立安装检查用相同依赖对照诊断。[隔离复现](experiments/elysia-declarations/README.md)
- 既往交付检查中的嵌套 fixture 超时和 Typst 观察缺口见[验收记录](records/host-deployment.md#控制-sdk-交付观察2026-11-15)。
- 控制索引的首轮对照覆盖动态发现、HMR 恢复和按字段名定位配置，每项每组各有一个样本。[观测值与复核范围](records/agent-control-evaluation/README.md)
- 跨 isolate 的业务调用、持久任务和离线配置校验见 [Agent 执行与控制提案](proposals/AGENT_WORKFLOW.md)。
