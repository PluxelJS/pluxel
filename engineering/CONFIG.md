# 配置：声明、保存与运行中应用

配置以 Plugin node 为单位，Host 保存原始输入，Core 校验并向 generation 注入 output：

```text
configs.use(ObjectSchema) / owned PluginPart declarations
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
| srvx/Elysia       | `listenElysia()` 保留 TCP/TLS、middleware、plugin 和 error options，Host 拥有 dispatch/关闭；[接线](../docs/host/configuration.md#独立-http-host)                       |
| Vite/tsdown       | 原生配置文件和插件，Pluxel 增加 lowering/共享身份/制品检查；[Artifact Build](ARTIFACT_BUILD.md)                                                                         |
| Workers           | 原生 WorkerOptions，Services 拥有固定 entry、message/transfer、stdio、admission 和退出结算；[Node artifacts](../docs/plugin-development/node-artifacts.md#选择安装能力) |
| 出站 HTTP         | `coreConfig.http` 提供部署限制和传输，Core 持有已应用策略，插件借用原生 Wretch 或 Fetch。 [出站 HTTP](OUTBOUND_HTTP.md)                                                 |
| Redis/S3          | 原生 SDK client，保存设置只承担预算、凭据引用和部署选择。 [Redis](../docs/plugins/redis.md) · [Storage](../docs/plugins/storage.md)                                     |

Vault envelope/轮换和渲染预算属于各领域，不复制为 SDK 参数镜像。新增字段应有明确 owner，不以封闭实现白名单代替原生扩展点。

## Host 管理用例

`host.config` 提供 get、validate、patch、reset、apply、previewPendingDeployment、reload 和同步 status。Host coordinator 统一节点可用性、fork 查询及读写队列，避免异步校验跨越 config/catalog 事务读取混合状态。

| 所有者             | 持有内容                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------- |
| HostConfigStore    | declaration、managedInput、managedRevision、输入来源与保存                                |
| Core ConfigService | 已验证 desired output、desired/applied revision、validation cache/ticket、generation 注入 |
| Management         | fieldPath 输入解析、presentation plan、transport DTO                                      |
| Workbench          | 编辑 managedInput、继承提示、展示 output 与采用结果                                       |

Host-vite 与 Management 委托同一 Host 用例。共享 report 投影将 Slot 转成 Address。存储策略拒绝统一使用 `ConfigMutationRejectedError`。

查询和成功修改返回 `HostConfigInputSnapshot`：mode、readonly、managedInput、effectiveInput、sources、shadowedPaths、managedRevision，另带 output、persistence 和 application/desired/applied revision。`managedInput: null` 表示无记录，显式 `{}` 仍是记录。validation_failed 带完整输入与错误；persistence_failed 带最后已接纳输入和 unknown 回执；早期 invalid_input/node_unavailable 不伪造 snapshot/output。Workbench 表单按变化路径提交，YAML 编辑器按节点原基线的全部保存键替换稀疏输入，effectiveInput 用于继承提示。管理传输对富类型字段编码并在客户端还原，普通记录中的传输判别字段可无损往返。Workbench 可直接编辑节点的 YAML 保存输入。

## 不变量

- 每个具体 Plugin/direct PluginPart subclass 最多一个普通 field 调用 `this.configs.use(ObjectSchema)`，且不能是 `#private`。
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

应用的 `document?: false | { readOnly?, storage? }` 为所有节点和策略选择同一个后端。同步 storage factory 在 root 创建后、文档 I/O 前求值一次；插件配置和策略各自保留输入优先级。默认 Node/浏览器后端读写 ZenFS 的 `services/host/deployment/pluxel.yaml`，Cloudflare 默认使用根寿命内的会话文档。`false` 表示会话输入，`readOnly` 允许读取及采用外部更新。缺文件时按无保存覆盖准备，首次显式保存时才创建。 [文档存储](FS.md#host-文档与关闭)

`DeploymentFile` 持有已接纳的源文本、文档修订和持久化确认边界。重新读取的原文与已接纳文本完全相等时复用该修订。`HostConfigStore` 按 canonical owner 索引稀疏原始记录及验证输入，`HostPolicyStore` 管理原始策略、有效图及修订。根级 `policy` 保存执行参数及 `providerDefaults`，后者以定义引用为键、节点引用为值。每个 `pluginNodes` 条目可含 `config`、`deploy`、`autoStart`、`dependencyOverrides`。依赖覆盖以 requirement 引用为键，值为 provider 引用或清除选择的 null。文件版本固定为 1。`vault-inventory.json` 由 Host 在独立写入队列中发布，可使用同一文档后端。Vault 清单以 root invocation lease 保持生命周期，已有枚举进行时，新请求等待一次后续枚举。

`js-yaml` 用 YAML 1.2 Core 和显式标签读取值。普通映射要求安全字符串键。八种扩展为 `!!timestamp`、`!!set`、`!!omap`、`!!binary`、`!bigint`、`!undefined`、`!blob` 和 `!file`。运行值仍经过原 schema。

第一次查询行列时，文档快照为自己的原文构造完整的 YAML 具体语法树。后续查询和编辑复用这棵树。直接保存已有节点时，如果仅修改一个既有的顶层 `config` 字段，编辑器优先处理该字段的块映射条目。单行标量的解析范围明确时，仅替换标量本身。缺文件时，首次保存可从 Host 的标准空文档直接生成候选。多节点文档也可按整个节点编辑。两种片段都从解析器取得原文边界，沿用整份原文的换行约定。边界不明确时使用完整语法树。离线批改按顺序验证每条修改，所有目标最终恢复原值时直接复用原文。确有变更时，写入前重新解析整份候选，核对所有节点和策略，并再次检查底层文档修订。成功后原子替换整个文件。候选和外部修改各自使用新原文的位置。 [部署编解码器](../packages/host/src/deployment-yaml.ts) · [源文编辑](../packages/host/src/deployment-edit.ts)

`host.forks.ensure(node, {config, autoStart})` 在图协调队列里验证整个 fork 输入，把初始配置和部署策略一次写入，再在图提交时发布确认快照。移除时先停止节点并结算其他服务的清理，随后一次写入 config 与策略的删除；声明的部署意图需要显式覆盖时，文件保留相应布尔禁用记录。创建或移除 fork 时，`expectedManagedRevision` 核验策略域，`expectedConfigManagedRevision` 核验通过 `host.config.status(node)` 取得的节点修订。两个条件在副作用前核对。其他服务的清理失败保留已停止的 fork，部署文档写入未确认时返回 `persistence_failed/unknown`。已部署 fork 的初始配置相同时可以重试，后续编辑使用配置用例。

## Static startup config

每次启动重新执行 `NodeApplication(startup)`。startup 提供 mode、root、env、platform bindings 和 deployment facts，工厂据此选择完整应用。

每个节点以 `plugin(PluginClass, options?)` 声明。Host 读取 Core 注册的 Plugin 和 Part schema，对 `config` 单层或数组中出现的 `fromEnv`、`fromFile`、`fromSecret` 做路径分流。层从左到右合并。代码节点只在其所属作用域接纳，动态地址在实现接纳后读取 schema。 [绑定格式与平台入口](HOST.md#部署绑定的类型契约)

### TypeScript 声明与路径

`configs.use(schema)` 通过 `ConfigHandle<S>` 在注入字段的类型上携带 schema。`get` 和 `onUpdate` 从 schema 取得输出类型，监听器收到干净的 `ConfigSnapshot`。`patch` 使用转换前的输入类型，`patch.remove` 和 `reset.paths` 使用 `ConfigPath<S>`。具名 schema 和内联配置字段都能保留这些约束。擦除 schema 的只读快照及按地址调用的 Host 操作由运行时校验字符串路径。

`ConfigPath<T>` 从 schema 输入或对象类型推导非空的属性元组。动态 record 键使用字符串。原子凭据、数组、元组和原生 Date、Map、Set、Uint8Array、Blob 只生成字段本身的路径。开放值及超过六层的对象子路径交给运行时校验。

`[CONFIG_SCHEMA]` 可声明 `typeof OwnerSchema`、`CompositeConfigSchema<Owner, Parts>` 或 `never`。Composite 的 Owner 可为 `never`，Parts 的键取自 `this.parts.use()` 的字段名，类型取自相应 Part 类。Owner 输入键与 Part 键重名会在类型声明处报错。Host 递归推导配置层并略过声明为 `never` 的 Part。整个 Plugin 声明为 `never` 时，默认节点和 fork 都禁用 `config`。省略类型声明时，Host 接受通用配置对象。 [插件作者写法](../docs/plugin-development/configuration.md#嵌套相关设置与-part-config)

每个 node mode 按 `节点.configMode → config.mode → declared-first` 选择：

| mode           | 选择规则               |
| -------------- | ---------------------- |
| declared-first | 声明优先，保存输入补缺 |
| saved-first    | 保存输入优先，声明补缺 |
| declared-only  | 只用声明               |

fork 省略 `config` 时沿用默认节点的声明层，显式空对象从空输入开始。其他节点字段、保存值和校验结果分别归属各自节点。按地址声明可以先于实现接纳，Host 保留输入并投影 unavailable。Part 归入所在节点的聚合输入。

原始来源先通过可移植数据树校验；普通对象递归合并，数组、Map、Set、日期及二进制字段整项替换。只有最终 effective input 执行完整 schema。被遮盖值仅验证结构，在取消遮盖或 definition 改变时重新验证。env/file 不建立管理写锁，mode、权限、文档 readOnly 独立。来源证明保存在内部 WeakMap，与 shadowedPaths 在同一协调查询投影。

`patch/validate({ set?, remove? })` 先按字符串属性路径删除 saved fields，再递归合并 set，最后校验一次。删除末尾子项会清理空祖先，需显式保存空对象时在同一 patch 的 `set` 写回 `{}`。`reset(owner)` 删除保存记录，带 paths 时只删指定嵌套字段，`[]` 只读。reset 恢复继承。路径非空、有界、安全、互不重叠，数组按整项写入。Core mutation 不能绕过 Host 事务。

Host 按节点选择自动启动与 fork 可用性，按 consumer 和 requirement 选择 provider override。保存输入分别用 `false` 或 `null` 表达禁用或清除。原始 `patch` 按键写入，`reset` 删除目标，批量撤销可同时写入先前记录并删除原先缺失的键。有效策略再投影为协调器所需的启动根、可用 fork 和依赖覆盖，并核验 fork 引用。应用的 provider defaults 整项选择，execution 独立选择各字段。节点级 `policyMode` 优先于 `policy.modes[field]` 和 `policy.mode`。原始策略编辑可以保存被遮盖值。要求实际生效的命令在副作用前报告 `policy_shadowed`。已保存但待切换的执行参数以 `requires-host-recreation` 报告。

协调器按顺序[接纳图操作](../packages/host/src/mutation.ts)，整份策略替换则按地址索引计算差异，先满足新绑定所需的 fork，再撤回旧 fork。[图快照](../packages/host/src/state.ts)只复用 Host 已按字段冻结和排序的数组。批量清除节点策略会撤销该节点此前的自动启动与依赖覆盖选择，清除后的赋值继续生效。[策略存储](../packages/host/src/state-store.ts)据此准备稀疏保存输入并核对实际生效的图。用 `vp run @pluxel/host#bench:state` 复测批量清除与整份策略重读。

## 配置凭据

`secret()` 在类型输入打品牌，校验输出沿用原类型。`secret()` 和 `configs.use()` 通过 Standard Schema 的输入类型及 schema 结构检查凭据位置、嵌套和显式默认值。递归检查有十层上限，Core 注册与插件 lint 继续校验动态 schema 和能够绕过类型的组合。Host 以完整 Part occurrence 路径标识原子节点，并用 RFC 6901 JSON Pointer 作为 `$config` KV 键。外部绑定和 saved 凭据按普通配置的模式选择，管理查询只发送 `HostConfigSecret` 和遮盖路径。解锁状态由 `VaultAdminState` 提供。

协调队列先校验候选、条件修订和写入权限。纯凭据变更使用一次 Vault batch。混合变更先保存新凭据，再确认原子 YAML 写入，随后清理失效路径。YAML 失败时回滚已写入的凭据。Vault 变化推进同一节点的 managed revision，并由正常配置采用流程通知当前运行代。外部文档可独立重载普通输入，分支切换和记录删除后清理对应孤儿。

## 外部保存配置

Host 订阅部署文档后补读一次。同一时刻只运行一次观察，期间到达的通知合并为下一次读取。纯配置变化经统一独占队列校验，全部可用目标通过后发布，随后通知受影响运行代。未知定义保留原输入到接纳时处理。文件删除按清空保存输入处理。只改注释不推进配置修订。候选策略变化时，`previewPendingDeployment()` 给出保存策略的前后值和受影响配置路径，`reload({ expectedRevision })` 重新核对来源并接纳。外部策略与已验证配置在图确认回调一起发布。 [文件观察](FS.md#共享文件与观察)

`host.config.status().document` 提供文件状态与源修订。运行中坏文件报告拒绝和诊断，保留最后接纳的输入。启动遇语法或结构错误时拒绝准备。选择 `config.startupValidation: 'isolate'` 时，保留 schema 校验失败节点的原始记录，Core 启动报告标记该节点及其依赖方，默认应用启动判定允许管理面继续运行。关闭先取消订阅，再排空在途观察和已接纳提交。

多个 Host 是否共享文件由实际 backend 决定。完整替换防止半文件读取，并发读改写仍可能丢失修改；expectedManagedRevision 只作用于本 Host，跨实例一致性业务使用数据库。公开说明见[共享文件](../docs/host/configuration.md#共享文件与外部修改)。

## 保存与应用

patch/reset/field mutation 与 fork/catalog mutation 共用 coordinator exclusive queue。配置的 `expectedManagedRevision` 在副作用前比较目标节点的保存版本。`reset([])` 同样核验修订和只读前提。只改被遮盖值只推进该节点的保存修订。写入前发现外部编辑时尝试观察新输入，已验证的纯配置变更可成为调用方的下一次编辑基线。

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

Plugin/Part 在自己的 `init()` 用 `configs.onUpdate(this.config, listener)` 注册一次 generation-bound listener。每个 owner 的注入字段有独立的顶层对象身份，包括 schema 返回同一份只读预设的情况。不可变的 Part 子键按声明复用；字段、listener 和撤回信号归属具体运行代。registration 随 rollback/stop/restart/replacement/shutdown 撤销。

Core 先计算变化 slices、检查 listener 齐全；缺少一个即全部不调用。齐全时 children-before-owner 顺序传入隔离的 applied/desired slice 和 generation withdrawal signal。全部 resolve 且 generation 有效后，统一替换 config fields、推进 owner applied revision。normalized slice 未变时仅确认 revision。

监听器可用 `createKeyedReconciler` 按配置键更新独立资源。整批比较成功后统一更新期望状态并撤回旧句柄，再发出 abort，确保同步回调能看到完整更新。每次尝试由插件的子 effects scope 托管，成功释放即撤销登记，失败留给插件排空时汇总。

`run` 的 spec 参数和返回值可提供 spec、handle 和 summary 的类型。需要在同一回调内用 `itemCtx.setStatus()` 上报类型化 summary 时，可在 `run` 的返回类型声明 summary 形状。

reject 或 `{ restartRequired: true }` 停止后续通知，保留 framework-confirmed fields 和 revision。已产生的外部副作用由 listener 负责。返回的原因包括 `listener_not_registered`、`listener_failed`、`generation_changed` 和 `restart_required`。命令集合等初始化资源随显式换代采用。listener 自己保持幂等并收敛 desired，避免在通知中重新申请 coordinator。

## 输入接纳与成本

RPC 从 unknown 校验 owner、mutation descriptor 和数组形式的 fieldPath。Core 统一检查原始树、YAML 值和 Management 编码，包括最多 64 层嵌套、最长 256 字符的键、日期范围、集合复杂键和 `<<` 等保留键。结构失败为 invalid_input，schema validation_failed 保留完整原始输入。未知 schema/programming error 继续 reject。

Core revision cache 按 owner 索引；Host 按节点索引代码声明。冷启动解析和每次确认落盘均随文档字节增长，已验证节点的普通配置查询复用缓存。附件读写须处理实际字节。每次明确 mutation 等待自身确认，不后台 debounce 或重试。部署文件预算为 8 MiB UTF-8，Base64 附件计入预算。[部署基准](../packages/host/bench/deployment.bench.ts) 对固定 1,000 个 fork 测量 Host 准备、启动和一次确认保存，允许调整活跃节点数与字段字节数。

## Toolchain metadata

`configSchemaPlugin()` 在 class field lowering 前写入 field name、schema object 和可选 diagnostic source；Plugin semantic pass 写入 Part occurrence paths。Core 按 path 划分 raw input，分别执行 owner/Part defaults、transform 和 validation，冻结 aggregate，仅向各 field 注入所属 slice。

构建和 `pluxel lint` 对 Plugin 和 PluginPart 核对显式 `[CONFIG_SCHEMA]`。Owner 的 `typeof` 引用须指向同一份 `configs.use()` schema，`never` 对应没有自身配置。Composite 的 Parts 以内联对象类型列出直接 Part 字段及其 `typeof PartClass`。校验器沿源码定位带配置的 Part，检查声明已覆盖这些字段并匹配实际类。

输入和 normalized output 均以普通对象为根。Core 递归复制并冻结普通对象和稠密数组，按值隔离原生日期、集合及二进制字段。Map/Set 比较顺序和递归值，Blob/File 比较字节与元数据；函数、symbol、访问器、自定义原型和循环引用在快照边界拒绝。文件标记及实际支持范围见[配置文件中的类型](../docs/plugin-development/configuration.md#配置文件中的类型)。

Management 从 owner 和每个 Part occurrence 的原声明生成 version 3 presentation plan，其中 `sections` 包含 `path`、`fieldName` 和 `fields`。通用字段读取由 `valibot-form` 的 `parseFormFields` 执行。无法表达的 node 带只读原因。General/Part sections 独立编辑并共用一次节点保存与验证。校验路径保留数字数组下标，Shell 以最长 occurrence 前缀定位分区。

Core 的 `configs.use()` 接受 Standard Schema。Workbench 读取 Valibot 的对象属性、原始类型、字面量和 transform 之前的输入约束，Host 用作者的原声明执行默认值、业务谓词和转换。`formMeta()` 补充标题、说明、分组和控件偏好。工具链定位配置使用处与离线解释部署绑定的职责见[工具链](TOOLCHAIN.md)。

配置页以稀疏的 `managedInput` 为基线。布尔属性区分缺键、`false` 和 `true`，有效值与来源由 Host 独立返回。写入和恢复继承共用同一可写范围。集合或分支包含隐藏、只读或未呈现的保存值时，整项替换会丢失这些数据，编辑器保留原值。Record 的键顺序属于本地展示，数组顺序参与保存。[配置表单所有权](../packages/workbench/shell/src/app/plugins/config/README.md)

## 实现入口

- `packages/core/src/services/config/`：output、revision、validation cache。
- `packages/core/src/plugins/composition/{PluginConfigs,ConfigUpdate}.ts`、`plugins/runtime/plugin-service/ConfigUpdate.ts`：声明与 generation listener。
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

[Bot、配置和凭据联调](../packages/services/tests/management/vault.test.ts) 以 `secret()` 和 `createKeyedReconciler` 模拟多条目业务连接。某条配置缺少 token 时仅隔离该条目并保留健康连接，远端可停用条目或补齐凭据，插件自写也可轮换凭据并通过 `configs.onUpdate` 增量收敛。刷新 Vault 清单、编辑其他 bot 和校验脱敏快照均保留健康连接与插件实例。

## Agent 离线编辑实测

在 1,000 个相邻 fork 的 215,929 字节样本中，编辑 agent 按完整地址定位 `east`，读取 19 行上下文，用一次文本补丁修改高精度游标、删除继承覆盖并新增 `east-backup`，再读取 19 行核对。逐字节比较确认原有 999 个其他节点、行尾注释和未修改字段保留，包含地址前缀相同的 `east-standby`。随后只读 CLI 预检识别 1,001 个节点。该次未加载应用 schema，节点均标记为 `unverified`。这是单次任务记录。文件块范围、注释和流式映射另由[局部编辑回归](../packages/host/tests/config/deployment-yaml.test.ts)覆盖。

## 性能测量

PR 的[同机版本对比](TESTING.md#core-与-host-配置基准)覆盖小配置、单节点大值、宽对象的逐字段来源和分布在多节点的配置。以下独立基准测量接近文件预算及大批活跃节点时的成本。每个样本启动一个新的 Vitest 进程，创建 Host、启动指定节点，再修改一个正在运行的节点的字符串字段并等待采用回执。1,000 个 fork 来自同一个已注册的 Bot 定义，每个节点保存一个字符串和一个带 `!bigint` 标签的游标。基准检查实际运行数、写后的游标、回执及其余 999 个节点的原文。节点的初始化仅注册更新监听器。

在 Linux x86-64、Intel Core i5-11400H、Node.js 24.22.2、Vitest 5.0.5 上，每个后端轮换运行四种场景各 5 次。表格记录中位数 [最小值–最大值]，耗时单位为毫秒。准备对应 `createHost()`，就绪累计到 `host.start()` 完成，保存对应 `host.config.patch()` 到确认采用。RSS 是截至保存完成时测试进程的峰值，包含 Vitest、模块和测试输入。

| 文档后端    | 文件字节数 | 活跃节点 |       准备 ms |       就绪 ms |       保存 ms |  峰值 RSS MiB |
| ----------- | ---------: | -------: | ------------: | ------------: | ------------: | ------------: |
| 内存        |    928,904 |       10 | 157 [147–206] | 200 [188–257] |    84 [80–99] | 187 [186–188] |
| 内存        |    927,914 |    1,000 | 176 [165–206] | 309 [295–335] |   94 [91–101] | 200 [200–202] |
| 内存        |  8,360,904 |       10 | 219 [199–221] | 262 [239–265] | 159 [154–163] | 218 [218–219] |
| 内存        |  8,359,914 |    1,000 | 213 [206–237] | 332 [324–364] | 154 [151–171] | 232 [232–233] |
| Node / ext4 |    928,904 |       10 | 168 [154–199] | 233 [216–270] | 117 [105–154] | 219 [219–220] |
| Node / ext4 |    927,914 |    1,000 | 185 [169–194] | 334 [301–369] | 129 [120–710] | 269 [265–271] |
| Node / ext4 |  8,360,904 |       10 | 229 [223–255] | 271 [266–305] | 211 [191–262] | 313 [300–331] |
| Node / ext4 |  8,359,914 |    1,000 | 247 [230–268] | 366 [347–393] | 219 [203–231] | 333 [331–341] |

大输入约占 8 MiB 文档预算的 99.7%。内存后端通过 Map 保存字符串。Node 后端使用内置 FS 文档存储，在 NVMe 的 ext4 挂载上读写，同目录临时文件关闭后原子替换；输入在每次计时前刚写入，读取可命中 OS 页缓存。两组均排除 Node 启动、模块导入、样本构造和 Host 释放。每个组合保留五次观测的跨度。真实部署中的冷盘、网络挂载、多个不同插件的模块发现和业务初始化需要在目标部署上另测。

复现时在 `packages/host` 运行 `vp test bench --run --silent=false --reporter=verbose bench/deployment.bench.ts`。用 `PLUXEL_BENCH_ACTIVE` 选择 10 或 1000 个活跃节点，`PLUXEL_BENCH_FIELD_BYTES` 选择每个字符串 768 或 8200 字节。指定 `PLUXEL_BENCH_FS_DIR` 为目标卷上已有目录即可测量内置 FS，每次运行后删除该次测试的临时目录。每个进程输出一条含原始计时和 RSS 的 JSON。

### 同一输入的编解码成本

固定一份逻辑对象 `{ version: 1, pluginNodes }`，分别测量旧 Host 使用的 SuperJSON 2.2.7 的 `stringify/parse`、现行 `dumpDeploymentYaml/loadDeploymentYaml`，以及 js-yaml 5.5.0 Core Schema 加字段转换。后者在写入前将已知路径 `config.cursor` 转成十进制字符串，在读回后检查类型并调用 `BigInt()`，两次转换均计时。三个编码器各自产生输入文本，各自解码，核对所有 1,000 个节点的字段值、策略和游标类型。

复核数据可令 `i = 0…999`，节点键取 `package:@bench/config::Bot#fork=<i>`，节点值为 `{ deploy: true, autoStart: i < 10, config: { reply: "x".repeat(宽度), cursor: 9007199254740993n + BigInt(i) } }`。每个组合以 5 个新 Node 进程交错测量，每进程先校验并预热两个往返，再取 5 次完整编码和 5 次完整解码的各自中位数。表格为 5 个进程中位数的中位数 [最小值–最大值]，运行环境同上，直接调用编码器。

| 字符串宽度 | 编码器               | 文件字节数 |            解码 ms |             编码 ms |
| ---------: | -------------------- | ---------: | -----------------: | ------------------: |
|        768 | SuperJSON 2.2.7      |    964,834 |      4.9 [4.2–6.8] |       5.7 [4.3–7.4] |
|        768 | 部署 YAML            |    911,903 |   24.5 [19.1–31.9] |    46.0 [34.8–58.7] |
|        768 | 普通 YAML + 字段转换 |    903,904 |   19.9 [14.9–29.1] |    41.8 [28.9–55.2] |
|       8200 | SuperJSON 2.2.7      |  8,396,834 |    12.8 [8.6–18.3] |    17.2 [12.7–26.8] |
|       8200 | 部署 YAML            |  8,343,903 | 124.5 [87.7–167.0] | 208.3 [145.3–253.7] |
|       8200 | 普通 YAML + 字段转换 |  8,335,904 | 102.4 [82.6–105.7] | 205.9 [163.2–237.1] |

在这份以长字符串和 BigInt 为主的数据上，SuperJSON 编解码更快，部署 YAML 的文本更短。大输入的 SuperJSON 输出超过 8 MiB，表中测的是独立编解码调用。普通 YAML 的转换依赖预先知道游标字段类型；部署 YAML 由标签恢复类型。两种 YAML 的差值还包含映射处理和写出规则的差异，不能单独归因于标签。生产 Host 的启动还要验证配置并接纳图；一次字段保存复用原文并重读验证完整候选文档，耗时见上表。
