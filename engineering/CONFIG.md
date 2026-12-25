# 配置：声明、保存与运行中应用

配置以 Plugin node 为单位，Host 保存原始输入，Core 校验并向 generation 注入 output：

```text
declare static readonly $spec + this.$use.config(ObjectSchema) / this.$use.part(Part)
  → toolchain owner/path metadata
  → Host 合并声明与保存输入
  → Core composite validation / immutable output
  → Host 保存原始记录
  → Core 通知当前 generation
  → Management report / Workbench presentation
```

公开声明和 binding 见[配置指南](../docs/plugin-development/configuration.md)。Node 侧的部署文件查询、批量 patch 和候选预检见[Agent SDK](../docs/development/agent-sdk.md#预览校验和保存一批修改)。

## 第三方代码配置

应用装配保留上游配置和实例；可管理的 Plugin 记录使用可序列化 schema。可选 preset 提供默认值，原生高级配置继续由应用选择，设计规则见[第三方装配](../.agents/rules/library-api-design.md#should第三方装配保留上游配置)。

| 接入              | 当前入口与资源 owner                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ZenFS             | `coreConfig.zenfs` 快照原生 mount 声明，Core 拥有创建的 backend、隔离 mount table，传入 FileSystem 只借用；[FS](FS.md)                                                  |
| LogTape           | `coreConfig.logtape` 接收原生 Config/同步 root factory，Core 拥有安装、身份、policy、排空；[Logging](LOGGING.md)                                                        |
| PostgreSQL/PGlite | 原生 driver 配置或借用实例，Pg 拥有 owner schema、migration 和 scheduler；[Pg](DATABASE.md)                                                                             |
| OpenTelemetry     | `Otel` 接收原生 providers，`OtelPlugin` 提供可保存预设，generation 拥有交付 providers 的 flush/shutdown；[OTel](../docs/plugins/otel.md)                                |
| Playwright        | 原生连接 hook 保留 connect/connectOverCDP 参数，Plugin 拥有连接、caller 拥有 BrowserContext、部署者拥有浏览器进程；[Browser](../docs/plugins/browser.md)                |
| srvx/Elysia       | `listenElysia()` 保留 TCP/TLS、middleware、plugin 和 error options，Host 拥有 dispatch/关闭；[接线](../docs/host/configuration.md#独立轻量-host)                        |
| Vite/tsdown       | 原生配置文件和插件，Pluxel 增加 lowering/共享身份/制品检查；[Artifact Build](ARTIFACT_BUILD.md)                                                                         |
| Workers           | 原生 WorkerOptions，Services 拥有固定 entry、message/transfer、stdio、admission 和退出结算；[Node artifacts](../docs/plugin-development/node-artifacts.md#选择安装能力) |
| 出站 HTTP         | `coreConfig.http` 提供部署限制和传输，Core 持有已应用策略，插件借用原生 Wretch 或 Fetch。 [出站 HTTP](OUTBOUND_HTTP.md)                                                 |
| Redis/S3          | 原生 SDK client，保存设置只承担预算、凭据引用和部署选择。 [Redis](../docs/plugins/redis.md) · [Storage](../docs/plugins/storage.md)                                     |

Vault envelope/轮换和渲染预算属于各领域，不复制为 SDK 参数镜像。新增字段应有明确 owner，不以封闭实现白名单代替原生扩展点。

## Host 管理用例

`host.config` 提供单节点 `get`、`validate`、`patch`、`reset`、`apply`（对具体插件类、`PluginFork` 及 `/control` 描述符按目标泛型推导强类型配置，对纯地址/擦除态回退 `Record<string, unknown>`）；整份部署文档（`pluxel.yaml`）的 `status`、`previewPending`、`reload` 收口在 `host.deployment`（与 `sdk.deployment`、Management client 完全对称，配套类型为 `HostDeploymentState` / `HostDeploymentReload*`）。Host coordinator 统一节点可用性、fork 查询及读写队列，避免异步校验跨越 config/catalog 事务读取混合状态。在 `host.start()` 完成之前，只读查询直接读取已准备的初始状态而不静默启动插件，写入与重载操作则明确 fail-fast。

| 所有者             | 持有内容                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------- |
| HostConfigStore    | declaration、managedInput、managedRevision、输入来源与保存                                |
| Core ConfigService | 已验证 desired output、desired/applied revision、validation cache/ticket、generation 注入 |
| Management         | fieldPath 输入解析、presentation plan、transport DTO                                      |
| Workbench          | 编辑 managedInput、继承提示、展示 output 与采用结果                                       |

Host-vite 与 Management 委托同一 Host 用例。共享 report 投影将 Slot 转成 Address。存储策略拒绝统一使用 `ConfigMutationRejectedError`。

查询和成功修改返回 `HostConfigInputSnapshot`：mode、readonly、managedInput、effectiveInput、sources、shadowedPaths、managedRevision，另带 output、persistence 和 application/desired/applied revision。`managedInput: null` 表示无记录，显式 `{}` 仍是记录。validation_failed 带完整输入与错误；persistence_failed 带最后已接纳输入和 unknown 回执；早期 invalid_input/node_unavailable 不伪造 snapshot/output。Workbench 表单按变化路径提交，YAML 编辑器按节点原基线的全部保存键替换稀疏输入，effectiveInput 用于继承提示。管理传输对富类型字段编码并在客户端还原，普通记录中的传输判别字段可无损往返。Workbench 可直接编辑节点的 YAML 保存输入。

## 不变量

- 每个具体 Plugin/direct PluginPart subclass 最多一个普通 field 调用 `this.$use.config(ObjectSchema)`（构造结束即闭闸），且不能是 `#private`；导出插件及所挂带配置 Part 与本类纯类型 `declare static readonly $spec` 保持一致。
- Plugin schema 为 flat root，Part schema 按 occurrence field path 嵌套；owner output 不与直接 Part field 重名。
- schema 同时拥有默认值和展示 metadata。注入字段是 `ConfigHandle<S>`，值按 `ConfigSnapshot<InferOutput<S>>` 冻结或隔离复制。普通对象和 array/tuple 深冻结，富类型按原生值拷贝到各运行代与监听器。
- 配置在构造后、init 前注入；constructor/其他 field initializer 不读取配置值。
- metadata 由编译器产生，Core validation 不依赖 FS 或 Workbench。
- owner 是 canonical node address，ConfigService 以稳定 index key 索引，不创建 Core Slot。
- 原始输入与 normalized output 分开。output、defaults、声明和 env 不反写保存输入。
- `getRawConfig()` 复用同一 revision 的纯冻结数据；含可变原生对象时返回隔离副本。
- 任一 Part mutation 重新验证整个 composite record，共用 owner revision、保存和通知。
- 应用构建保留 factory 代码，启动时才求值，见 [Application Build](APPLICATION_BUILD.md)。

## 存储与创建边界

应用的 `document?: 'session' | { readOnly?, storage? }` 为所有节点和策略选择同一个后端。同步 storage factory 在 root 创建后、文档 I/O 前求值一次；插件配置和策略各自保留输入优先级。默认 Node/浏览器后端读写 ZenFS 的 `services/host/deployment/pluxel.yaml`，Cloudflare 默认使用根寿命内的会话文档。`'session'` 表示纯内存会话输入（关闭文档 I/O），`readOnly` 允许读取及采用外部更新。缺文件时按无保存覆盖准备，首次显式保存时才创建。 [文档存储](FS.md#host-文档与关闭)

`DeploymentFile` 持有已接纳的源文本、文档修订和持久化确认边界。重新读取的原文与已接纳文本完全相等时复用该修订。`HostConfigStore` 按 canonical owner 索引稀疏原始记录及验证输入，`HostPolicyStore` 管理原始策略、有效图及修订。根级 `policy` 保存执行参数及 `providerDefaults`，后者以定义引用为键、节点引用为值。YAML 中每个 `pluginNodes` 条目可含 `config`、`deploy`、`autoStart`、`dependencyOverrides`。依赖覆盖以 `token` 引用为键，值为 provider 引用或清除选择的 null。文件版本固定为 1。`vault-inventory.json` 由 Host 在独立写入队列中发布，可使用同一文档后端。Vault 清单以 root invocation lease 保持生命周期，已有枚举进行时，新请求等待一次后续枚举。

`js-yaml` 用 YAML 1.2 Core 和显式标签读取值。普通映射要求安全字符串键。八种扩展为 `!!timestamp`、`!!set`、`!!omap`、`!!binary`、`!bigint`、`!undefined`、`!blob` 和 `!file`。运行值仍经过原 schema。

第一次查询行列时，文档快照为自己的原文构造完整的 YAML 具体语法树。后续查询和编辑复用这棵树。直接保存已有节点时，如果仅修改一个既有的顶层 `config` 字段，编辑器优先处理该字段的块映射条目。单行标量的解析范围明确时，仅替换标量本身。缺文件时，首次保存可从 Host 的标准空文档直接生成候选。多节点文档也可按整个节点编辑。两种片段都从解析器取得原文边界，沿用整份原文的换行约定。边界不明确时使用完整语法树。离线批改按顺序验证每条修改，所有目标最终恢复原值时直接复用原文。确有变更时，写入前重新解析整份候选，核对所有节点和策略，并再次检查底层文档修订。成功后原子替换整个文件。候选和外部修改各自使用新原文的位置。 [部署编解码器](../packages/host/src/deployment-yaml.ts) · [源文编辑](../packages/host/src/deployment-edit.ts)

`host.forks.ensure(node, {config, autoStart})` 在图协调队列里验证整个 fork 输入，把初始配置和部署策略一次写入，再在图提交时发布确认快照。移除时先停止节点并结算其他服务的清理，随后一次写入 config 与策略的删除；声明的部署意图需要显式覆盖时，文件保留相应布尔禁用记录。创建或移除 fork 时，`expectedManagedRevision` 核验策略域（冲突返回 `policy_revision_conflict`），`expectedConfigManagedRevision` 核验通过 `host.deployment.status(node)` 取得的节点修订（冲突返回 `config_revision_conflict`），与已部署 fork 配置不匹配返回 `fork_config_mismatch`。两个条件在副作用前核对。其他服务的清理失败保留已停止的 fork，部署文档写入未确认时返回 `persistence_failed/unknown`。已部署 fork 的初始配置相同时可以重试，后续编辑使用配置用例。

## Static startup config

每次启动重新执行 `defineHostApplication(startup)`（或跨平台 `defineApplication(startup)`）工厂。startup 提供 mode、root、env、platform bindings 和 deployment facts，工厂据此选择完整应用。

每个节点在平铺 `plugins` 中以裸插件类、裸 fork 或 `plugin(target, options?)` 声明（静态 `plugins` 中出现 `P.fork(id)` 时必须同时显式声明默认节点 `P`）。Host 读取 Core 注册的 Plugin 和 Part schema，对 `config` 单层或数组中出现的 `fromEnv`、`fromFile`、`inlineSecret` 做路径分流。层从左到右合并。代码节点只在其所属作用域接纳，外部动态节点在平铺 `externalPlugins` 中通过 `{ target, ... }` 预置，在实现接纳后读取 schema。 [绑定格式与平台入口](HOST.md#部署绑定的类型契约)

### TypeScript 声明与路径

`this.$use.config(schema)` 通过 `ConfigHandle<S>` 在注入字段的类型上携带私有 phantom schema 标记。`setup.onConfigUpdate` 与 `setup.configControl` 仅接受 `ConfigHandle<S>` 或 `S extends ValibotSchemaV1`（传入非本 owner 配置同步抛错），`get` 和监听器收到干净的 `ConfigSnapshot`，`patch` 使用转换前的输入类型，`patch.remove` 和 `reset.paths` 使用 `ConfigPath<S>`。擦除 schema 的只读快照及按纯地址调用的 Host 操作由运行时校验字符串路径。

`ConfigPath<T>` 从 schema 输入或对象类型推导非空的属性元组。动态 record 键使用字符串。原子凭据、数组、元组和原生 Date、Map、Set、Uint8Array、Blob 只生成字段本身的路径。开放值及超过六层的对象子路径交给运行时校验。

可分叉性独立于静态配置类型。具体 Plugin 在类体用 `static readonly forkable = true` 声明一次，供编译器、运行时和 TypeScript 共用，无需 `as const`。该标记不沿原型链继承，PluginPart 与抽象类禁止声明。泛型构造器可用 `isForkablePlugin(ctor)` 收窄。

导出插件及其挂载的 Part 通过公开的 `declare static readonly $spec` 描述配置，运行时不分配值。只有自有配置时写 `typeof Schema`。有带配置的 Part 时，`config` 引用自有 Schema，`parts` 按实例字段名引用 Part 类，两者均用 `typeof`。缺项省略，已声明的键必须为必需键。[宿主推导](../packages/core/src/plugins/spec.ts)会忽略可选的 `config` 或 `parts`，因此同步规则拒绝可选键。Schema 常量可显式标注以满足 `isolatedDeclarations`。

自有配置输入键与 Part 字段名重名时类型检查报错。无配置 Part 由 `PartsConfigInput` 的键重映射过滤。具体无配置类省略 `$spec`，宿主拒绝 `config`。擦除具体类型的 `PluginConstructor` 只有可选的 `$spec?`，回退到动态 `HostConfigDeclaration`。 [插件作者写法](../docs/plugin-development/configuration.md#嵌套相关设置与-part-config)

每个 node mode 按 `节点.configMode → config.mode → declared-first` 选择：

| mode           | 选择规则               |
| -------------- | ---------------------- |
| declared-first | 声明优先，保存输入补缺 |
| saved-first    | 保存输入优先，声明补缺 |
| declared-only  | 只用声明               |

fork 不隐式继承默认节点的 `config`（显式共享公共层使用 `config: [shared, override]`），避免凭据或默认设置意外泄漏；其他节点字段、保存值和校验结果分别归属各自节点。`externalPlugins` 中的动态声明可以先于实现接纳，Host 保留输入并投影 unavailable。Part 归入所在节点的聚合输入。

原始来源先通过可移植数据树校验；普通对象递归合并，数组、Map、Set、日期及二进制字段整项替换。只有最终 effective input 执行完整 schema。被遮盖值仅验证结构，在取消遮盖或 definition 改变时重新验证。env/file 不建立管理写锁，mode、权限、文档 readOnly 独立。来源证明保存在内部 WeakMap，与 shadowedPaths 在同一协调查询投影。

`patch/validate({ set?, remove? })` 先按字符串属性路径删除 saved fields，再递归合并 set，最后校验一次。删除末尾子项会清理空祖先，需显式保存空对象时在同一 patch 的 `set` 写回 `{}`。`reset(owner)` 删除保存记录，带 paths 时只删指定嵌套字段，`[]` 只读。reset 恢复继承。路径非空、有界、安全、互不重叠，数组按整项写入。Core mutation 不能绕过 Host 事务。

Host 按节点选择自动启动与 fork 可用性，按 consumer 和 `token` 选择 provider override。单点策略写入统一收口至 `host.policy.{setAutoStart, setProviderDefault, setDependencyOverride}` 并返回一致的 `HostPolicyResult`。保存输入分别用 `false` 或 `null` 表达禁用或清除。原始 `patch` 按键写入，`reset` 删除目标，批量撤销可同时写入先前记录并删除原先缺失的键。有效策略再投影为协调器所需的启动根、可用 fork 和依赖覆盖，并核验 fork 引用。应用的 `providerDefaults` 整项选择，扁平化的四个执行字段（`startTimeoutMs`、`drainTimeoutMs`、`startConcurrency`、`stopConcurrency`）各自独立选择。节点级 `policyMode` 优先于 `policy.modes[field]` 和 `policy.mode`。原始策略编辑可以保存被遮盖值。要求实际生效的命令在副作用前报告 `policy_shadowed`。已保存但待切换的执行参数以 `requires-host-recreation` 报告。

协调器固定目录版本后，[按顺序校验并应用图操作](../packages/host/src/mutation.ts)。校验时维护的索引直接生成目标图。整份策略替换按地址索引计算差异，先满足新绑定所需的 fork，再撤回旧 fork。[图快照](../packages/host/src/state.ts)只复用 Host 已按字段冻结和排序的数组。批量清除节点策略会撤销该节点此前的自动启动与依赖覆盖选择，清除后的赋值继续生效。[策略存储](../packages/host/src/state-store.ts)据此准备稀疏保存输入并核对实际生效的图。用 `vp run @pluxel/host#bench:state` 复测批量清除与整份策略重读。

## 配置凭据

`secret()` 仅接受 Valibot schema，在类型输入打品牌，校验输出沿用原类型。`secret()` 和 `this.$use.config()` 通过 `ValibotSchemaV1` 的输入类型及 schema 结构检查凭据位置、嵌套和显式默认值，并在运行期拒绝非 Valibot schema。递归检查有十层上限，Core 注册与插件 lint 继续校验动态 schema 和能够绕过类型的组合。Host 以完整 Part occurrence 路径标识原子节点，并用 RFC 6901 JSON Pointer 作为 `$config` KV 键。外部绑定和 saved 凭据按普通配置的模式选择，管理查询只发送 `HostConfigSecret` 和遮盖路径。解锁状态由 `VaultAdminState` 提供。

协调队列先校验候选、条件修订和写入权限。纯凭据变更使用一次 Vault batch。混合变更先保存新凭据，再确认原子 YAML 写入，随后清理失效路径。YAML 失败时回滚已写入的凭据。Vault 变化推进同一节点的 managed revision，并由正常配置采用流程通知当前运行代。外部文档可独立重载普通输入，分支切换和记录删除后清理对应孤儿。

## 外部保存配置

Host 订阅部署文档后补读一次。同一时刻只运行一次观察，期间到达的通知合并为下一次读取。纯配置变化经统一独占队列校验，全部可用目标通过后发布，随后通知受影响运行代。未知定义保留原输入到接纳时处理。文件删除按清空保存输入处理。只改注释不推进配置修订。候选策略变化时，`host.deployment.previewPending()` 给出保存策略的前后值和受影响配置路径，`host.deployment.reload({ expectedRevision })` 重新核对来源并接纳。外部策略与已验证配置在图确认回调一起发布。 [文件观察](FS.md#共享文件与观察)

`host.deployment.status().document` 提供文件状态与源修订。运行中坏文件报告拒绝和诊断，保留最后接纳的输入。启动遇语法或结构错误时拒绝准备。选择 `config.startupValidation: 'isolate'` 时，保留 schema 校验失败节点的原始记录，Core 启动报告标记该节点及其依赖方，默认应用启动判定允许管理面继续运行。关闭先取消订阅，再排空在途观察和已接纳提交。

多个 Host 是否共享文件由实际 backend 决定。完整替换防止半文件读取，并发读改写仍可能丢失修改；expectedManagedRevision 只作用于本 Host，跨实例一致性业务使用数据库。公开说明见[共享文件](../docs/host/configuration.md#共享文件与外部修改)。

## 保存与应用

配置 patch、reset 与 fork、目录更新 共用 coordinator exclusive queue。配置的 `expectedManagedRevision` 在副作用前比较目标节点的保存版本。`reset([])` 同样核验修订和只读前提。只改被遮盖值只推进该节点的保存修订。写入前发现外部编辑时尝试观察新输入，已验证的纯配置变更可成为调用方的下一次编辑基线。

显式 `config.validate` 可带 `expectedManagedRevision`。Host 在同一队列中、构造候选和运行 schema 前检查版本，冲突返回 `revision_conflict`。预检结果描述候选配置，编辑器从保存回执或权威回读更新基线。

固定顺序为：

```text
validate once → stage raw input + immutable output → flush raw input
  → publish confirmed input/output → notify addressed generation
```

stage 对外不可见。文本构造或写前校验失败返回 `invalid_input/unchanged`。已调用存储写入后收到失败，返回 `persistence_failed/unknown` 并保留最后确认的运行态。首次 schema output 是保存前唯一结果，保存后复用输出。同修订和同候选身份的并发验证共用结果。Core 原始输入与已验证输出分别读取。

通知按 canonical node key 直接找 generation binding，不扫描 catalog、运行 reconciler 或 restart dependent closure。未运行为 deferred；listener 全部完成为 applied；缺失、失败或 generation 变化为 saved-not-applied。已保存 desired 不回滚，`host.config.apply(owner, expectedDesiredRevision)` 重用已验证的快照，已采用直接返回，过期修订返回 `revision_conflict`。fork 的记录、revision、listener 各自隔离。查询回传最近一次配置采用的来源，失败回传已定位的声明路径；部署文件、远端管理、插件自写与显式重试共用这一通知。获授权的 Management 会话可订阅特定节点的修订。启动、停止、提交和重试会更新该节点的采用状态，订阅元数据引导客户端重读有效值。

persistence 独立报告 unchanged、confirmed（session/declared-durable/unknown retention）或 unknown。Plugin 拥有业务状态、外部资源、幂等与 cleanup，listener 已发生的副作用不会自动回滚。HostPolicyStore 同 revision 复用 immutable snapshot；readonly 读取既有文档，不创建缺失文件或修复坏文件。

Management catalog.policy 附带同一 committed view 的 managedRevision。auto-start batch 在一次 exclusive session 检查基线，再逐项提交/投影，最后返回最终令牌；Workbench 撤销使用原操作令牌恢复修改前的原始输入。生命周期 batch/准入前拒绝不提供该令牌；批量仍保留逐项部分成功和 unknown。

## Running generation notification

Plugin/Part 在自己的 `init(setup: PluginInit)` 用 `setup.onConfigUpdate(this.config, listener)` 注册一次 generation-bound listener（需要业务方法自写时用 `setup.configControl(this.config)` 获取强类型 `ConfigControl`）。每个 owner 的注入字段有独立的顶层对象身份，包括 schema 返回同一份只读预设的情况。不可变的 Part 子键按声明复用；字段、listener 和撤回信号归属具体运行代。registration 随 rollback/stop/restart/replacement/shutdown 撤销。

Core 先计算变化 slices、检查 listener 齐全；缺少一个即全部不调用。齐全时 children-before-owner 顺序传入隔离的 applied/desired slice 和 generation withdrawal signal。全部 resolve 且 generation 有效后，统一替换 config fields、推进 owner applied revision。normalized slice 未变时仅确认 revision。

监听器可用 `createKeyedReconciler` 按配置键更新独立资源，`reconcile(desired, { signal })` 与 `retry(id, { signal })` 原生支持取消。整批比较成功后统一更新期望状态并撤回旧句柄，再发出 abort，确保同步回调能看到完整更新。每次尝试由插件的子 effects scope 托管，成功释放即撤销登记，失败留给插件排空时汇总。

`run` 的 spec 参数和返回值可提供 spec、handle 和 summary 的类型。需要在同一回调内用 `itemCtx.setStatus()` 上报类型化 summary 时，可在 `run` 的返回类型声明 summary 形状。

reject 或 `{ restartRequired: true }` 停止后续通知，保留 framework-confirmed fields 和 revision。已产生的外部副作用由 listener 负责。返回的原因包括 `listener_not_registered`、`listener_failed`、`generation_changed` 和 `restart_required`。命令集合等初始化资源随显式换代采用。listener 自己保持幂等并收敛 desired，避免在通知中重新申请 coordinator。

## 输入接纳与成本

RPC 从 unknown 校验 owner、mutation descriptor 和数组形式的 fieldPath。Core 统一检查原始树、YAML 值和 Management 编码，包括最多 64 层嵌套、最长 256 字符的键、日期范围、集合复杂键和 `<<` 等保留键。结构失败为 invalid_input，schema validation_failed 保留完整原始输入。未知 schema/programming error 继续 reject。

Core revision cache 按 owner 索引；Host 按节点索引代码声明。冷启动解析和每次确认落盘均随文档字节增长，已验证节点的普通配置查询复用缓存。附件读写须处理实际字节。每次明确 mutation 等待自身确认，不后台 debounce 或重试。部署文件预算为 8 MiB UTF-8，Base64 附件计入预算。[部署基准](../packages/host/bench/deployment.bench.ts) 对固定 1,000 个 fork 测量 Host 准备、启动和一次确认保存，允许调整活跃节点数与字段字节数。

## Schema 边界：Valibot 与 Standard Schema

插件和 Part 配置、`secret()`、Workbench 自动表单与离线部署分析都需要了解字段结构，使用 Valibot 1.x。只消费 `~standard.validate` 的运行时校验仍接受 `StandardSchemaV1`，包括 State、Vault 与 Core 内部的配置校验引擎。

`@pluxel/core` 用 `@standard-schema/spec` 定义结构类型 `ValibotSchemaV1`，运行时无需导入 Valibot。`this.$use.config()`、`$spec` 与 `secret()` 按该类型约束声明。`__setPluginConfig`、`__setPluginPartConfig` 和 `secret()` 在接纳时通过 `isValibotSchema()` 检查 `kind === 'schema'`、Standard Schema 版本 1、`vendor === 'valibot'` 和可调用的 `validate`。

读取 Valibot 节点的 `pipe`、`wrapped`、`entries`、`options` 等字段时，按职责集中在以下位置，便于升级时核对。

- [表单核心](../packages/valibot-form/src/core/) 提取字段并投影原始输入。
- [凭据校验](../packages/core/src/services/config/secret.ts) 检查凭据位置并按分支提取凭据。
- [离线部署分析](../packages/rolldown/src/compiler/deploy-env/schema.ts) 还原 schema 表达式。

Valibot schema 使用结构类型，凭据标记使用 `Symbol.for('@pluxel/core/secret')`。各包通过 `catalog:validation` 对齐版本，无需共享同一运行时实例。依赖声明见 [Governance](GOVERNANCE.md#发布图构建图与共享身份)。

## Toolchain metadata

`configSchemaPlugin()` 在 class field lowering 前直接从 `this.$use.config(...)` 写入 field name、schema object 和可选 diagnostic source；Plugin semantic pass 写入 Part occurrence paths 与 `extractForkableFlag` 提取的 `forkable` 布尔事实，并拒绝非法 `forkable` 以及任何运行期 `$spec` 赋值或值读取。Core 按 path 划分 raw input，分别执行 owner/Part defaults、transform 和 validation，冻结 aggregate，仅向各 field 注入所属 slice。

运行期 `consumePluginDefinitionCandidate` 核对 `(Object.hasOwn(ctor, 'forkable') && ctor.forkable === true) === facts.forkable`，并拒绝自有运行时 `$spec` 属性和抽象类上的 `forkable`。

[`pluxel/plugin-spec-sync`](../packages/rolldown/src/lint/rules/plugin-spec-sync.ts) 核对导出插件和同文件 Part。包级 `lintPluginPackage()` 在 `inspectPluginPackage()` 之后检查跨文件挂载。两者都从字段声明生成 `typeof` 引用。遇到内联 Schema 表达式或独立手写类型时，`--fix` 保留该声明并报告问题，避免在补齐其他条目时覆盖原类型。 [决策依据](records/plugin-declarations.md#为什么要求引用同一份-schema)

输入和 normalized output 均以普通对象为根。Core 递归复制并冻结普通对象和稠密数组，按值隔离原生日期、集合及二进制字段。Map/Set 比较顺序和递归值，Blob/File 比较字节与元数据；函数、symbol、访问器、自定义原型和循环引用在快照边界拒绝。文件标记及实际支持范围见[配置文件中的类型](../docs/plugin-development/configuration.md#配置文件中的类型)。

Management 从 owner 和每个 Part occurrence 的原声明生成 version 3 presentation plan，其中 `sections` 包含 `path`、`fieldName` 和 `fields`。通用字段读取由 `valibot-form` 的 `parseFormFields` 执行。无法表达的 node 带只读原因。General/Part sections 独立编辑并共用一次节点保存与验证。校验路径保留数字数组下标，Shell 以最长 occurrence 前缀定位分区。

`this.$use.config()` 与 `secret()` 要求 Valibot schema（由 `ValibotSchemaV1` 与 `isValibotSchema()` 守卫）。Workbench 读取 Valibot 的对象属性、原始类型、字面量和 transform 之前的输入约束，Host 用作者的原声明执行默认值、业务谓词和转换。`formMeta()` 补充标题、说明、分组和控件偏好。工具链定位配置使用处与离线解释部署绑定的职责见[工具链](TOOLCHAIN.md)。

配置页以稀疏的 `managedInput` 为基线。布尔属性区分缺键、`false` 和 `true`，有效值与来源由 Host 独立返回。写入和恢复继承共用同一可写范围。集合或分支包含隐藏、只读或未呈现的保存值时，整项替换会丢失这些数据，编辑器保留原值。Record 的键顺序属于本地展示，数组顺序参与保存。[配置表单所有权](../packages/workbench/shell/src/app/plugins/config/README.md)

## 实现入口

- `packages/core/src/services/config/`：output、revision、validation cache。
- `packages/core/src/plugins/composition/{PluginInit,ConfigUpdate}.ts`、`plugins/runtime/plugin-service/ConfigUpdate.ts`：声明与 generation listener。
- `packages/host/src/{config-store,config-records,config-paths,input-mode,persistence,input-bindings,config}.ts`：原始输入、事务、来源和保存。
- [离线文件编辑](../packages/host/src/deployment-file.ts)按 YAML 顺序建立节点快照，`nodes` 和按定义筛选的 `nodesFor` 返回同一组节点对象。Host 与离线编辑共用配置 patch 语义和部署文本编辑器。[SDK 预检](../packages/agent-sdk/src/validation.ts)可读取文件或草稿，装入应用时解析目标项目的 Host。整文件预检将已保存配置与有效部署策略对照，未部署 fork 的配置列为未验证，仅含停用策略的 fork 由策略报告覆盖。
- 离线 SDK 写入者在独占暂存文件后复查基线并原子发布。跨进程竞争和遗留暂存都使用 `revision_conflict`；后者的错误包含恢复路径。其他写入端的协调由部署方负责。 [写入与恢复](../docs/development/agent-sdk.md#预览校验和保存一批修改)
- `packages/valibot-form/src/core/{fields,fieldData,rawInput}.ts` 负责字段提取、字段读取和原始输入投影。
- [`compiler/config-schema.ts`](../packages/rolldown/src/compiler/config-schema.ts)、[`compiler/deploy-env/`](../packages/rolldown/src/compiler/deploy-env/) 和 [`tsdown/environment-output.ts`](../packages/rolldown/src/tsdown/environment-output.ts) 编译 metadata 和部署 bindings。

## 验证

Host 通过 [配置操作](../packages/host/tests/config/operations.test.ts) 验证读取、保存、采用与恢复。[文档输入](../packages/host/tests/storage/startup-inputs.test.ts) 覆盖冷启动拒绝及保留原文件，`config/deployment-inputs.test.ts` 与 `config/file-reload.test.ts` 分别验证部署输入和文件观察。

- [配置层集成](../packages/host/tests/config/layers.test.ts)：code/file/env/saved、动态节点、default/fork。
- [管理操作](../packages/services/tests/management/plugin-operations.test.ts)、[表单保存](../packages/workbench/shell/tests/plugins/config/plugin-configuration.test.tsx)：原始输入、CAS、保存/采用反馈。
- [借用文档](../packages/host/tests/storage/documents.test.ts)、[浏览器存储](../packages/host/tests/browser/storage.test.ts)：factory、IO 排空、backend owner、页面/Worker 恢复。
- [部署策略](../packages/host/tests/policy/deployment.test.ts)、[策略编辑](../packages/host/tests/policy/management.test.ts)、[执行参数绑定](../packages/core/tests/plugins/plugin-execution-binding.test.ts)：当前 Host 参数固定、重建采用新目标。

保存回归重点是冲突先于副作用、flush 失败不发布、schema 只执行一次、snapshot identity 正确；[监听器通知](../packages/host/tests/config/listeners.test.ts) 覆盖监听器缺失或拒绝、实例撤回、Part 先于 owner、fork 隔离及保留 desired。在线验证从现有 [devconsole](../docs/development/dev-console.md) 检查 persistence/application/applyFailure。

[Bot、配置和凭据联调](../packages/services/tests/management/vault.test.ts) 以 `secret()` 和 `createKeyedReconciler` 模拟多条目业务连接。某条配置缺少 token 时仅隔离该条目并保留健康连接，远端可停用条目或补齐凭据，插件自写也可轮换凭据并通过 `setup.onConfigUpdate` 增量收敛。刷新 Vault 清单、编辑其他 bot 和校验脱敏快照均保留健康连接与插件实例。

[部署文件回归](../packages/host/tests/config/deployment-yaml.test.ts)验证局部编辑时保留相邻节点、注释和流式映射。离线预检需要加载应用 schema 才能确认字段有效。

## 性能测量

[同机版本对比](TESTING.md#core-与-host-配置基准)覆盖小配置、单节点大值、宽对象的逐字段来源和多节点配置。[部署基准](../packages/host/bench/deployment.bench.ts)在 1,000 个 fork 中选择活跃节点，测量创建 Host、启动、单节点写入至确认采用的耗时及进程峰值 RSS。启动包含配置校验和图接纳，保存包含候选文档回读校验。内存后端与指定文件系统应分别测量。

复现时在 `packages/host` 运行 `vp test bench --run --silent=false --reporter=verbose bench/deployment.bench.ts`。用 `PLUXEL_BENCH_ACTIVE` 选择 10 或 1000 个活跃节点，`PLUXEL_BENCH_FIELD_BYTES` 选择每个字符串 768 或 8200 字节。指定 `PLUXEL_BENCH_FS_DIR` 为目标卷上已有目录即可测量内置 FS，每次运行后删除该次测试的临时目录。每个进程输出一条含原始计时和 RSS 的 JSON。
