# 工具链：声明分析与 Plugin 构建

Rolldown 拥有 Plugin 源码分析、lowering ABI、静态查询和插件包构建。应用装配见 [Application Build](APPLICATION_BUILD.md)，Workbench/Node 制品见 [Artifact Build](ARTIFACT_BUILD.md)，CLI/跨仓库编排见 [CLI Workspaces](CLI_WORKSPACES.md)。

## Offline plugin inspection

`@pluxel/agent-sdk` 的源码查询实现与类型由 Rolldown `inspect/` 拥有。每次调用建立有界读取快照，复核文件后返回冻结结果。取消统一为 `InspectionError`。公开用法见[源码查询](../docs/development/inspection.md)。

`findPluginSources` 与 CLI `pluxel agent find-plugin-sources` 共享一次定向查询。包使用编译器的公开入口，包内目录再按声明的真实路径筛选。应用目录按给定源码根与映射批量分析作者源码，可发现尚未导入的声明。默认内建 `app` 空间使用观察根，当实际发现的应用内声明属于嵌套包时，要求调用方选择源码根或提供应用入口。显式应用可拥有跨包源码。CLI 对源码地址显示所选根目录，`--json` 与 SDK 返回同一结构。

条目将绝对观察根与显式应用选择放在 `context` 中，额外的 source-space 各自记录实际根目录。`inspectPlugin(row)` 用它重建查询并核对物理声明，序列化后的条目与当前进程内条目用法一致。具体声明返回普通默认节点地址，抽象 token 返回 `nodeAddress: null`。已配置的 fork 来自部署文件，运行实例采用的节点由 Host 报告。

`listPlugins` 适合分页查询工作区，指定应用时沿 source-spaces 中的静态 import 图查定义，动态来源保留 gaps。源码位置和地址描述查询进程观察到的磁盘，运行实例接纳的定义由 Host catalog 确定。

构建与查询共用以下分析入口：

- [`compiler/semantics.ts`](../packages/rolldown/src/compiler/semantics.ts) 的 `analyzeSemanticModule` 生成 definition、direct dependency、Part/mount 和源码范围，`lowerModule` 生成注入代码。
- [`compiler/config-schema.ts`](../packages/rolldown/src/compiler/config-schema.ts) 的 `extractConfigDeclarationFacts` 校验声明并确定 field/schema 范围，构建时生成运行时元数据。
- [`compiler/deploy-env/analyze.ts`](../packages/rolldown/src/compiler/deploy-env/analyze.ts) 解析 `@pluxel/host` 的 `defineHostApplication` 与 `@pluxel/host/{application,embedded,cloudflare}` 的 `defineApplication`（含兼容 `isolatedDeclarations: true` 的 `const app = ...; export default app`）、shadowing、binding helper、平铺 `plugins` 节点与 `externalPlugins[].target`（支持 `PluginRef.nodeAddress(id?)`、`/control` 描述符与类标识符）。构建以原始表达式及引用出处解析目标路径，再用 `projectRawInput` 投影 transport。
- Workbench 源码查询沿 `workbench.define({ owner, moduleUrl, entries })` 与当前插件的 `publish` 追踪定义与条目。查询结果属于作者源码，实际被绑定的节点由 Workbench 在消费方发布时校验。见[查询 Workbench 入口](../docs/development/inspection.md#查询-workbench-入口)。

有 application 的查询在单次调用中固定 root/entry/sourceSpaces。package target 按该 entry 的上下文解析；source target 按正式 package、最具体 source root、native realpath/containment 选择。无 application 时 workspace 包优先。同 canonical definition 的物理来源冲突使查询失败；离线 resolver 不运行 Vite/custom hooks，定向 source-entry 查询也不扩张 plugins/file 的 workspace 发现范围。

inputs 返回 Plugin 的 env/file bindings 和应用配置表达式位置，不读取部署值或执行工厂。可静态确认的 fork 记录 forkId，其他关系保留诊断及源码位置。configPath 表达 input mapping，root 是 []，Part 按 occurrence path 展开；dependency aggregate 与 inputs 属于整个 Plugin，partPath 仅筛选 parts/config/dependency origins。未知关系保留 gap，schema 符号也不能替代 Host 的运行时同对象检查。

离线 config/Vault 投影沿原始表达式追踪 Valibot 工厂、真实重导出和目标字段。能覆盖目标的动态 spread、字段赋值和传给未知函数的可变对象，均在无法证明输入形状的位置报告。生成器复用 `projectRawInput` 的输入类型和失败分类，并把诊断关联到声明的源码位置和 binding 使用处。静态读取的文件进入 watch，修改依赖会更新 `.env.example`。可证明的封闭 Vault record 键在构建期核对，带业务 check 或 fallback 的键由 Host 验证。Control SDK 从原声明取得 input/output 类型。

供离线部署使用的 schema 在构造后应保持不变。解析器检查所追踪模块中针对字段表及别名的操作，其他模块运行时对已构造 schema 的改写超出了构建时可观察的范围。

同次查询共享已读文件和总预算，返回前复核成功读取内容。revision 标记观察内容与显式解析选择；它不是 Host revision，也不覆盖原子文件系统状态或全部负向候选。分页 cursor 绑定查询/结果。预算、取消、source_changed 穿过 resolver 恢复路径，以查询级失败结束。可选 sections 见[源码查询](../docs/development/inspection.md#结构与依赖)，Vault 用法、RPC 类型展开和运行时影响分析另有边界。

验证需要同源码/同解析上下文的构建与查询一致，另保留已知独立预期；覆盖多 entry、实际 package、symlink/source-space、动态 gap、重复 Part 和无求值。构建后的入口还须在普通 Node 中查真实源码，确认位置可用于下一步修改。

## Package source inference

package provenance 来自显式 exports 和唯一根 named export。推断 package plan 与读取 public entries 共用 source selector，优先 `@pluxel/hmr`、`@pluxel/source`、development；plain/import/default 仅在指向可执行 TypeScript 时成为 source entry，显式 source condition 可指 JavaScript。built JS、types 和声明文件不触发源码推断。

自动 plan 仅覆盖根导出 marked Plugin 的包，普通源码库的本地 Plugin 仍按 source-space 定位；显式 package build 要求至少一个 marked Plugin。已建 plan 仍检查无条件 JS 导出，嵌套条件适用相同规则。Plugin-bearing subpath、重复根导出、跨包 re-export 的规则见 [Identity](PLUGIN_IDENTITY.md)。

OXC 对未安装包/相对文件返回正常未命中；已发现物理包时，坏 manifest、exports 拒绝、缺入口附 importer/specifier/conditions/清单路径/cause 报错，最近损坏清单也不会被父包替代。OXC 的部分失败没有稳定错误码，无物理目录时 alias/tsconfig 失败仍可能与未命中混淆，空值不能直接推断为缺安装。

细分 alias/tsconfig 失败需要稳定的上游错误类型，或能用输入事实区分两种结果的回归样本。诊断保留原始 cause，错误文案的措辞不能作为分类依据。

## Database migrations

`pluxel database generate` 从 `definePgDatabase` 或 `defineSqliteDatabase` 的导入确定 `postgresql` 或 `sqlite`，在临时目录运行对应的 Drizzle Kit。SQL、journal 和 snapshots 属于 Drizzle，Pluxel 清单只记录 lineage。校验器检查 journal 方言、SQL 文件覆盖和时间戳顺序。PG 根据 snapshot 调整生成的外键、枚举和序列的默认 schema 限定名，保留字面量、注释与已发布历史。SQLite 保留 Kit 输出。

追加迁移和 `rebase --lineage <id>` 都在新历史通过校验后更新源文件。rebase 只替换迁移文件，保留同目录的其他内容。`check` 在隔离副本重新生成以检测 schema drift，`check --against <上一版迁移目录>` 核对同 lineage 已发布前缀的 tag、时间戳、breakpoints 和 SQL 原文哈希。

Vite 和生产 compiler 都从声明所在包读取迁移，将 `readMigrationFiles()` 的结果嵌入所选方言的服务端声明调用。独立包从这次读取的数据生成 `dist/database/migrations`，保留 journal 和 SQL 原文及已捕获的 snapshots。插件代码和发布目录对应同一份历史。浏览器图不携带 SQL 或 Drizzle。开发服务器跟踪声明使用的 journal、lineage 清单与 SQL 文件。

`reset-on-schema-change` 从空历史生成一个 baseline，以除去随机 identity 的规范化 Drizzle snapshot 计算 lineage。发布制品包含 SQL 和单条时间戳为 0 的原生 journal。临时目录在读取后释放。[服务端迁移](DATABASE.md#schema-evolution)

## Versioned Plugin lowering ABI

生成模块只从 `@pluxel/core/toolchain` 导入 ABI v4：`__setPluginDefinition`、`__setPluginConfig`、`__setPluginParts`、`__setPluginPartConfig`、`__setPluginPartRequires`、`__setPluginPartOptional`，payload 均携带相同 numeric `abiVersion`。ABI v4 在 `PluginDefinitionLoweringPayload` 中携带 `forkable?: true`，在 `consumePluginDefinitionCandidate` 时以 `(Object.hasOwn(ctor, 'forkable') && ctor.forkable === true) === facts.forkable` 核对一致性（并拒绝抽象类 `forkable` 与自有运行期 `$spec` 属性），在服务定义上通过 `[SERVICE_ACCESS]` 传递访问级别。Core/Host/Rolldown 需成套升级并重构 Plugin；旧版本 ABI 按不支持版本拒绝。

helper 将 sealed immutable facts 放入求值期 WeakMap staging。canonical namespace 求值后，route 调 `consumePluginDefinitionCandidate`，一次合并 marker/definition/config/reachable Part，验证、删除 staging 并缓存唯一 frozen candidate。后续读取返回同对象，HMR 由新 constructor 创建新 candidate。Part facts 可跨 definition 复用，候选接纳后不可再修改。

ABI v4 分开 constructor 顺序与 graph：root `constructorRequires` 只含 direct ordered 参数，`candidate.requires` 是 root 后接 Part depth-first first-seen 的 definition 去重全集，每个 `PartNode.requires` 保留该 Part direct order。Part 参与 occurrence 构造与诊断，共用 owning Plugin 的图和 override。

| 诊断                                          | 拒绝条件                                                                   |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| plugin_lowering_abi_unsupported               | ABI 不支持                                                                 |
| plugin_declaration_missing / invalid          | 声明缺失，或 payload/identity/Part 不一致                                  |
| plugin_caller_view_private_brand_unsupported  | Plugin 继承链含 ECMAScript instance #private 成员                          |
| plugin_caller_view_callable_field_unsupported | 跨节点 callable 是 arrow/function/bind 实例 field；应使用 prototype method |
| plugin_caller_view_declared_field_unsupported | type-only declare field 无 construction-time descriptor                    |

accessor 可返回普通数据或有独立 receiver/撤回规则的 handle；无法静态判断的 callable field/accessor-returned function 仍由 Core 运行时拒绝。

## Plugin package build

`@pluxel/rolldown/config` 的 `pluginPackage()` 原生懒加载并直接注册在 `vite.config.ts` 的 `pack.plugins` 数组中，使 `vp pack` 成为插件包的唯一构建入口。它强制要求显式 `pack.entry`（不省略、不扫描磁盘猜测）、默认关闭自动 `pack.exports` 改写并拒绝已废弃的旧 tsdown 依赖键，固定 `legacy: true` 装饰器不变量，默认从 `tsconfig` 继承 `emitDecoratorMetadata` 并允许调用方通过 `inputOptions.transform` 覆盖默认 transform 选项，同时保留调用方的其他选项与钩子。预设以包根的 `package.json` 为包身份，在 `tsdownConfigResolved` 中执行只读包检查，核对 `@pluxel/hmr` JS/TS 导出、`hasAuthorTypeExports` 与 `pack.dts`、`pluxel.artifactRoot` 与实际 `outDir`，并验证控制导出。预检出错早于 tsdown 清理旧输出。[插件包构建](../docs/development/plugin-package.md#构建与发布检查清单)

`pluginPackage()` 同时负责生成前的目标分析（按目标模拟 `import.meta.pluxel.target` OXC 常量折叠剪枝并识别分支内受保护的动态 `import('node:...')`，作者侧由强制规则 `plugin-runtime-meta` 校验并自动修复 `(import.meta.pluxel?.target ?? 'node')` 与 `(import.meta.pluxel?.catalog ?? 'open')`）、保留目标中立的 `import.meta.pluxel` 表达式、可选包级 AOT 预构建片段产出（`pluginPackage({ prebuild })` 在 `generateBundle` 保持目标中立——若顶层声明直接依赖 `import.meta.pluxel` 则快速失败——并生成带 sha256 完整性校验的 `<outDir>/prebuild/manifest.json` 与纯 JSON 片段）、每项输出的最终 chunk 目标审计和 `build:done` 的制品声明核对。下游应用构建（`pluxelVite({ target, catalog?, prebuild })` 与 `pluxelApplication({ delivery, prebuild })`）及 `vite dev`（`pluxel:runtime-meta-dev`）按环境注入 `import.meta.pluxel`（同时定义叶子键与对象字面量以支持可选链在 `resolveId` 前折叠消除）；`pluxel:prebuild` 在 Vite 下通过 `perEnvironmentPlugin` 按环境隔离，仅对全部从 `<artifactRoot>` 已构建产物加载的依赖包经 `readPackageFragments` 直接读取纯 JSON 片段（避免 monorepo 源码联调时被陈旧 `dist/` 片段遮蔽，且按发起方目录解析传递外部依赖），再对剩余本地或源码包在带超时保护的隔离 Node `Worker` 中经 `evaluateDeclarations`（支持跨模块与 `export *` 桶文件工厂传播、纯声明模块零切片与非静态调用 fail-fast 诊断，按完整 `HostRuntime` 折叠）求值；经 `PrebuildKey.parse`、JSON 往返校验与 HTML 安全转义后，以 `/*#__PURE__*/ __decodePrebuildPayload(...)` 按键惰性 `JSON.parse` 绑定应用工厂，并通过 `augmentChunkHash` 保证 chunk 哈希随预构建产物确定性失效。一次性构建的多个输出共用预检得到的源码引用链。未被目标分支剪除的静态 import 或 require 引入不兼容目标时，报告 chunk 并阻止成功钩子。制品核对失败时本轮输出可能已写入。直接使用预设的调用方通过 tsdown 观察相同失败阶段。

watch 启动和配置重载时先做完整包检查。每轮构建用当前清单和可达源码重算目标，在读取时登记 watch 路径。tsdown 看到已监听清单变更会重载配置。如果由清单触发的重载只遇到目标检查失败，本轮在重新登记引用图后报告冲突，保留下一次更新的机会。首次启动的预检失败，以及配置或本包清单无法加载，修正输入后须重新启动。本轮加载的作者源码由 transform 检查。修复已监听文件会触发重建，变更安装或新增监听外的解析候选后需要重启。要检查模块图之外的作者文件，可运行完整包检查。[目标平台](../docs/development/plugin-package.md#插件目标平台)

目标分析、Workbench 依赖图、独立 Node 制品和脚本的生成文件共用 [OXC 导入分析](../packages/rolldown/src/compiler/imports.ts)。扫描命中同路径、同源码的解析结果时直接复用。未命中时按需解析，扫描本身不向作者源码缓存写入条目。每个来源子句保留一条边，混合导入只要包含值就保留运行时边。动态导入、空重导出等需要判定原始语法时再读取完整 AST。动态导入识别字符串字面量和无插值模板，允许括号与类型断言。目标分析和独立 Node 制品还识别同样参数的 CommonJS `require` 及 TypeScript `import x = require(...)`，排除同名局部绑定和类型导入。含表达式的模板不推断。Workbench 另行收集 TypeScript 的 `import()` 类型引用。

`analyzePluginTargets` 从公开运行时源码入口按目标分别解析，复用同一物理文件的导入事实；工作区批量检查共用 `TargetAnalysisSession`，跨包复用目标 `ResolverFactory` 与只读 `node_modules` 边界结论，且第三方文件不污染作者源码 AST 缓存。初始上限为 3 个外部包跳数，每包每目标 200 个源码文件。应用构建在解析插件中读取声明，Node 安装预检共用 Core 的轻量 Schema。框架包若仅在 `./plugins` 暴露 `@pluxel/hmr`，且另外声明框架 `@pluxel/source` 入口，源码分析从该伴生入口开始，输出审计沿其 chunk 静态引用继续。生成的 i18n 与独立 Node 制品拥有各自构建流程。

semantic pass 在 TS 擦除前建立 root named export table并提取：

- concrete Plugin 地址、`@Plugin({ provides?, displayName?, startTimeoutMs? })` 单对象 marker（拒绝修饰 `abstract class`），以及 `extractForkableFlag` 提取的 `static readonly forkable = true`（拒绝 `false`、非 `readonly`、`abstract` 与 `PluginPart`）；同时拒绝类上的运行时 `$spec` 赋值与值表达式读取 `<Class>.$spec`；
- root/Part constructor direct value-import 的 ordered required，以及 module-level non-exported `definePluginRef` 的 direct type-import；
- `init(setup: PluginInit)` 第一参数词法追踪下的顶层 `setup.optional(Ref)` 重启边与 `setup.attachTo(Ref, cb)` 目标及声明区间（允许 `super.init(setup)`），以及类字段中 `this.$use.config(...)` 与 `this.$use.part(...)` 的有序挂载关系；
- 唯一 object config/source、Part config path、abstract token/provider 关系。

同一 pass 服务插件包、静态应用和 Vite。Part 参数采用与 Plugin 相同的 simple type/direct import/order/duplicate 规则，多个 occurrence 请求同 definition 合法。无法证明 provenance、多根名称、非法 subpath/re-export、条件分支中的可选声明或异步 attachTo setup、动态/abstract/inherited Part、@Plugin Part 和 containment cycle 在构建时拒绝。普通 dynamic import 不建立 Plugin 语义（普通非插件库及受 `import.meta.pluxel.target` 保护的条件导入仍可正常使用；运行期跨包动态加载插件须经预编译产物与 Host [动态来源](../docs/host/configuration.md#动态来源)接纳）；Part 变化沿静态图失效全部 owner，不独立 replacement。

package plan 将可信根映为 package entry，其余源码用 native realpath、最具体 containing source root 和 POSIX 相对路径。越界、symlink escape、重复 physical root、缺 mapping 失败；Core codec 仅解析身份，见 [Entry canonicalization](PLUGIN_IDENTITY.md#entry-canonicalization)。

provider 按同次 facts 保持 external peer。optional type import 不生成实现 import，缺 provider 的 catalog 仍可加载 consumer。生成 `pluxel.pluginPackages` mapping 只遍历具体 Plugin 可达的本地 Part：多个来源去重、required 优先；外部/预编译 Part 的 peers 由它自己的包拥有。包级依赖将接入目标归为 optional peer。control 的 `attachments` 单列这些目标，源码 inspect 保留每次声明及 Part 路径。ABI v4 把接入声明的源码偏移传给 Core，用于区分同目标的多次注册并定位失败。

### 作者规则

[规则目录](../packages/rolldown/src/lint/lint-groups.ts)定义 ID、分组和可配置项。[公开规则参考](../docs/reference/oxlint.md)列出各规则的检查范围与修复能力。同步配置入口只读目录，按需解析 Oxlint 插件路径，加载配置不引入编译器。[清单解析](../packages/rolldown/src/lint/manifest.ts)分别校验 `package.json#pluxel.lint` 和显式选项，同名组以显式值为准。Vite 按注册范围选择清单，工作区检查按包选择。

工作区模式按 `pnpm-workspace.yaml` 发现成员，支持 `--scope plugins|applications|all`。公开运行时导出含 `@pluxel/hmr` 且不直接依赖 Host 的包检查源码和插件清单。其余无 `@pluxel/source` 导出、依赖 Host 或 Host Vite 的包，以及无 exports 且依赖 Core 的包按应用检查。目录枚举排除依赖、嵌套包、软链接、生成目录、声明和 typecheck 文件，并遵守 `.gitignore`。清单入口的依赖图按解析条件展开。非 watch 构建只跳过预检已验证且原文完全相同的模块。

[规则注册表](../packages/rolldown/src/lint/rule-set.ts)将每个 ID 映射到实现。`pluxel lint` 对所选文件做语法检查，[解析器](../packages/rolldown/src/compiler/ast.ts)按需取出 JS AST。transform 可在解析前按启用规则的 `hints` 跳过无关文件。含反斜杠的输入可能藏有转义标识符或字符串，跳过文本筛选。[共享检查器](../packages/rolldown/src/lint/checker.ts)再按模块绑定筛选规则，只有需要子节点或配置声明时才执行主遍历。[规则测试](../packages/rolldown/tests/lint-rules.test.ts)用未筛选的同一规则集核对诊断、编辑与建议。

单文件事实绑定到只读 `Program`，缓存按文件、语言、解析模式和原文区分修订。插件规则和语义编译共享[类契约](../packages/rolldown/src/compiler/plugin-contracts.ts)。两条应用规则在同一轮调用表达式遍历中共享[工厂及装配条目](../packages/rolldown/src/compiler/application-ast.ts)。部署分析复用工厂来源和 Core 的 `readForkId`，独立处理默认导出与跨文件解析。[Oxlint 适配器](../packages/rolldown/src/lint/oxlint-plugin.ts)在 `Program` 收集实际启用的规则，在首次 `Program:exit` 运行一次检查，再按 ID 报告诊断和修复。

[原生修复器](../packages/rolldown/src/lint/fixer.ts)按组应用互不冲突的编辑，逐轮重解析并检查重复状态、无进展和轮数上限。候选文本语法有效且收敛后，[写入器](../packages/rolldown/src/cli/write-checked-file.ts)复核原文、保留权限并逐文件原子替换。插件包另用 `inspectPluginPackage()` 解析挂载目标。[`$spec` 检查](../packages/rolldown/src/lint/rules/plugin-spec-sync.ts)从导出根标记可达节点，再从直接声明配置的节点沿反向挂载边传播到所有上游，单文件和包级共用图算法与编辑逻辑。包级只写已通过本包源码检查且版本一致的文件，写后只读复检，最后独立校验并提交清单。

多格式输出共用一次 facts snapshot，buildStart 才重置；连续构建与 ESM/CJS 保持幂等，metadata transaction 失败则整次失败。

交付 owner 决定拓扑：插件包保留 runtime peer/dts/exports，modules 保留包 imports 并导出应用工厂，standalone 添加 runtime closure、residual tracing 和部署装配。共享 source pipeline 只处理声明与编译，装配见 [Application Build](APPLICATION_BUILD.md)。

### Paraglide

包根的 `project.inlang/settings.json` 决定语言、inlang 模块和翻译文件。编译器对设置和词条取快照，检查 inlang 加载诊断，按包的真实路径合并并发编译，并通过共享内容寻址缓存 `.pluxel/plugin-artifacts/i18n/` 跨进程复用已校验的 locale 产物、catalog 与 Rolldown `message-modules`。Pluxel 统一提供编译选项，并拒绝项目内的 `paraglide.config.*`。生成运行时使用 `baseLocale` 策略并关闭 AsyncLocalStorage，业务调用显式传入语言。[包级编译器](../packages/rolldown/src/i18n/compiler.ts) · [共享制品缓存](../packages/rolldown/src/cache/artifact-store.ts)

| 入口                                | 消息实现与类型                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Vite dev、Vitest、`pluxel i18n`     | 包内 `.pluxel/i18n/` 保存 `locale-modules` 和声明，供 Vite、脚本和独立 TypeScript 检查读取。内容相同的文件保留时间戳。             |
| Vite build（含 Workbench producer） | 官方 Vite 插件从同一份词条快照生成 `virtual-modules`。每次构建在内存中解析自己的消息实现，IDE 和脚本继续读取包内的实体模块及声明。 |
| `vp pack` 的 Rolldown 入口          | 编译器按默认 `message-modules` 输出逐词条 JS，Rolldown 直接从内存打包并裁剪未引用的词条。                                          |

Vite 启动时准备根包，其他包在首次解析各自的 `#i18n` 或 `#i18n/messages` 时准备。图前守卫验证包清单采用固定导入映射。原生 Vite 插件对直接从 `#i18n/messages` 导入的静态词条调用应用逐词条优化。Host 接纳翻译变更后更新生成文件并失效对应模块，Workbench 和 Node 将翻译输入纳入制品修订。[插件国际化](../docs/plugin-development/i18n.md) · [Host 热更新](HMR.md) · [Paraglide 编译选项](https://paraglidejs.com/en/compiler-options#outputstructure)

### Vite 与 TypeScript 配置

Host-vite 自动组合 `@pluxel/rolldown/vite` adapter。preprocessor 参与 client 与选定 Host environment，semantic/lint/config 仅参与 Host server，legacy decorators 由 Vite/OXC 转换（保留显式 `oxc.decorator.emitDecoratorMetadata`，省略时自动继承最近 `tsconfig.json` 的同名设置）。`configResolved` 在顶层注册，transform 用 `applyToEnvironment` 布尔过滤，读取 Vite 已解析 mode/env。

source conditions 添加 @pluxel/hmr/@pluxel/source，其余遵循 Vite client/server 默认与实际 development/production。`resolve.tsconfigPaths` 默认开、保留显式 false；浏览器 builtin guard 使用 Vite 的解析结果，允许用户提供浏览器实现，其他被 Vite externalize 的 builtin 附 import/importer 报错。Host 专用 pluxel environment、singleton/classifier、观察和关闭由 [HMR](HMR.md#canonical-vite-module-graph)拥有；默认 SSR 与第三方环境保持自己的配置/缓存。

production macro evaluator 只用于 Rolldown。当前 unplugin-macros serve adapter 安装进程级 sourcemap handler，会覆盖 `ModuleRunner` 映射；evaluator 隔离或上游有 cleanup 前，不装入开发服务。

根 tsconfig 维护共用 noEmit 选项；包配置包含 src/tests/benchmark/config，工作区 vite 配置/helper 由 scripts/tsconfig 检查。框架实现以 `@pluxel/source` 检查源码，具体插件默认 `@pluxel/hmr`，仅将其他插件切到源码，Core/Host/toolchain 用公开 dist 声明。声明输出按三层分治：

- **框架核心包与仓内 vendor 库（`packages/*`、`vendor/eventure`、`vendor/split-like-vscode`）**：通过 `tsconfig.build.json`（及内联跨包源码的根 `tsconfig.cli-build.json`、`tsconfig.rolldown-build.json`）启用 `isolatedDeclarations: true`，由 `rolldown-plugin-dts` 自动选择进程内 Oxc 生成器（毫秒级、无 `tsgo` 子进程），不输出未发布的 `.d.mts.map`。
- **对外发布的插件包（显式设置 `dts: true`）**：不强制插件作者启用 `isolatedDeclarations`（但官方作者面 `declare static readonly $spec`、`static readonly forkable = true`、`const app: HostApplicationFactory = defineHostApplication(...); export default app` 及各契约工厂返回类型均已全链路兼容 `isolatedDeclarations: true`，可作为零阻碍毫秒级 Oxc 快车道）；非 `isolatedDeclarations` 插件由 `pluginPackage()` 默认选择 `generator: 'tsrs'`，用 `tsconfig.build.json` 收窄到生产源码并排除独立的 `src/ui/` 与测试，`vp pack` 在 `tsdownConfigResolved` 先准备 Paraglide 翻译产物再在非 watch ESM 构建中经共享 `JsonArtifactStore`（`.pluxel/plugin-artifacts/{control,dts,i18n}/`，FIFO 写入顺序裁剪并清理超时残留 `.tmp-*`，可用 `PLUXEL_DISABLE_ARTIFACT_CACHE=1` 统一关闭）按内容寻址缓存声明、控制面与翻译产物，命中时直接回放验证过的资产并跳过冷启动编译；当配置包含自定义 Rolldown 插件或 `fromVite` 时自动旁路 DTS 缓存。`workspace:build`、`ci:build` 与 `plugins:build`（及独立任务 `emitted-declarations:check`）通过 `scripts/check-emitted-declarations.mjs --scope <scope>` 经 `tsrs/sync` 内存虚拟项目单遍校验全部已构建公开发布包的 `dist` 声明并拒绝缺失的声明目标。
- **应用内部私有插件与内部共享库（`"private": true`）**：工作区消费方直接经 `@pluxel/hmr` 或 `exports["."].types: "./src/index.ts"` 读取源码，`pluginPackage()` 默认 `dts: false`（`./control` 声明仍由 `pluxel:control` 独立维护）；若 `package.json` 声明了非 `./control` 的已构建类型导出而未显式设置 `dts: true`，预检阶段直接报错。

[Core 构建](../packages/core/vite.config.ts)给直接导入 `node:*` 或 `buffer` 的声明块补充 Node 类型引用。多个入口可以共用一份 ZenFS 声明，消费者只导入主入口时也能解析类型。[独立消费测试](../packages/rolldown/tests/permissions-published-contract.test.ts)在 `types: []` 下检查 NodeNext 声明。[入口身份测试](../packages/rolldown/tests/packaging-invariants.test.ts)在同一个 Node 进程中用 `import` 和 `require()` 加载发布入口，检查服务是否共享同一个 Context 内核。

构建顺序归 Vite Task。

tsdown entry 是 subpath 的作者输入。框架包使用 tsdown 的 `exports.devExports: '@pluxel/source'`（框架无关源码库用 `development`）生成 `main/module/types/exports` 与无源码条件的 `publishConfig.exports`，提交可审查生成物。插件包由 `pluginPackage()` 显式关闭 tsdown 自动 `exports` 改写（`config.exports = false`），由作者与 `pluxel lint --fix` 维护显式 `@pluxel/hmr` / `types` / `default` 与 `publishConfig.exports`，并在构建后核对一致性。开发解析顺序为 `@pluxel/hmr`、development、`@pluxel/source`；production external resolution 保留发布入口。

## 实现与验证

[`compiler/`](../packages/rolldown/src/compiler/) 拥有共享编译阶段，[`tsdown/`](../packages/rolldown/src/tsdown/) 拥有构建装配，[`targets/`](../packages/rolldown/src/targets/) 拥有目标解析与审计，[`artifacts/`](../packages/rolldown/src/artifacts/) 拥有独立制品构建，[`inspect/`](../packages/rolldown/src/inspect/) 拥有查询。控制声明和材料见 [Plugin Control](PLUGIN_CONTROL.md)。验证合法与非法声明、构建和查询一致、ABI 缺失或冲突、真实 Vite namespace 及构建后的公开入口。Metadata 还验证移除关系、连续构建和多格式幂等。
