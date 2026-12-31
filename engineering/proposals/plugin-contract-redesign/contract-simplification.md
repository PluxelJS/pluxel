# Plugin 契约重构二轮提纯与重构前审计

> [!NOTE]
> **状态：已全仓落地**（覆盖主仓 `packages/*`、`projects/*`、`docs/`、`engineering/` 及 `plugins/` 子仓全部 16 个官方插件，通过 `vp run workspace:verify` 与 `--isolatedDeclarations` 专项回归验证）。本文保留作为二轮设计决策与审计记录；现行公开用法请查阅 `docs/` 与 `engineering/` 权威页。

本提案建立在 `25f293ab1` 已落地的 [Plugin 作者面、引用契约与平台 API 重构](README.md) 基础上，针对实操暴露出的**运行时双写税、工具链过度膨胀、`fork` 声明形态分裂、`app.ts` 样板冗余、Host/App 词汇不一致以及 `--isolatedDeclarations` 阻碍点**，做一轮定向瘦身与模式升级。

**核心边界保持不变**：保留 `Plugin fork` 一等能力，保留 `this.$use`、`init(setup: PluginInit)`、`ctx.events.bus`、`inlineSecret`、`document: 'session'`、`controls: 'on-demand' | 'eager'` 等已收口且更诚实的契约，**不破坏 Lowering ABI v4、Control Manifest v5 / Descriptor v3 与 `pluxel.yaml` 持久化格式**。

---

## 1. 一轮重构复盘：问题根因与本轮目标

`25f293ab1` 解决了 `.nodeAddress()` 混带 evidence、预启动静默 boot、`ServiceAccess` 漏洞、TC39 `Disposable` 等真实问题，但也在源码层引入了净增 `+6,531` 行复杂度，主要集中在 6 处结构性失衡：

1. **运行时 `[PLUXEL_SPEC] = { ... }` 税重于益且阻断 `--isolatedDeclarations`**：对 95% 插件仍需双写 schema，却额外引入每类运行时对象分配、核心运行期 `validatePluxelSpecTree`（~115 行）、编译器 `extractPluxelSpec`（~160 行）、`config-schema.ts` 静态槽解析（~230 行）、`as const` 陷阱以及 866 行的跨文件读盘 lint 修复器 [plugin-spec-sync.ts](../../../packages/rolldown/src/lint/rules/plugin-spec-sync.ts)；且计算属性名 `[PLUXEL_SPEC]` 在 `--isolatedDeclarations` 下必然触发 **TS9038**。
2. **`fork` 形态在 `app.ts` 与其余系统割裂**：`@pluxel/test`、`ScriptSdk`、`PluginHost` 都用平权的 `P.fork('id')`，唯独 `app.ts` 把 fork 塞进嵌套的 `plugin(P, { forks: { east: ... } })`，被迫造出 `WithForks`、`HostPluginForkOptions` 和 `deploy` 嵌套联合；同时 `PluginRef` 单独发明了 `.forkNodeAddress(id)`，公开导出膨胀到 16 个 Target/Address 相关类型。
3. **`app.ts` 噪音未降反留壳**：全仓已转向“默认直接传类”，唯独 `plugins: [...]` 强制每个裸插件套 `plugin(FooPlugin)`；又因缺乏声明级默认自启开关，像 [projects/plugin-host/src/app.ts](../../../projects/plugin-host/src/app.ts#L79-L146) 出现近 30 行重复的 `plugin(Xxx, { autoStart: true })`。
4. **Host / Application 命名分裂与同名异义**：`@pluxel/host`（Node 全能力）与 `@pluxel/host/application`（Portable）导出同名但签名不同的 `defineApplication` 和 `plugin`；[cloudflare.ts](../../../packages/host/src/cloudflare.ts#L110-L144) 同一文件内并存 `startWorkerHost` 与 `createWorkerApp(): WorkerHost`。
5. **Vite 局部 HMR 剥离静默退化 & 零碎半成品**：[vite/application.ts](../../../packages/rolldown/src/vite/application.ts#L70-L170) 的白名单对 `services` 内 `initialShortcuts` 静默取消剥离且零提示（[projects/plugin-host/src/app.ts](../../../projects/plugin-host/src/app.ts#L163-L169) 已有 5 个插件中招）；`validateWorkbenchPortableValue` 在 `plugins/*` 中未真正收简为单行；`@pluxel/host` 三个入口复制粘贴了上百行公共导出。
6. **外部开启 `isolatedDeclarations: true` 时存在硬阻碍**：除 `[PLUXEL_SPEC]` 的 TS9038 外，[deploy-env/analyze.ts](../../../packages/rolldown/src/compiler/deploy-env/analyze.ts#L778-L791) 强制要求 `export default defineApplication(...)` 直接导出调用表达式，而 `--isolatedDeclarations` 对该写法必报 **TS9037**，逼用户改为 `const app: HostApplicationFactory = ...; export default app` 后反被编译器拒收。

本轮重构目标：**保留 100% 类型安全与运行时不变量，净削减 ~1,200+ 行重复校验与样板，打通外部插件与应用开启 `isolatedDeclarations: true` 的全链路，使作者面、Fork 代数、`app.ts` 装配面和 HMR 行为达到长期稳定的最优形态。**

---

## 2. 插件静态声明：`static readonly forkable = true` + 纯类型 `declare static readonly $spec`

### 2.1 职责彻底正交（实例 `$use` ↔ 静态 `$spec` 成对收口）

| 事实               | 权威声明位置                                            | 特点                                                                                                                                                |
| ------------------ | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 行为元数据         | `@Plugin({ provides?, displayName?, startTimeoutMs? })` | 装饰器只承载插件角色与运行选项                                                                                                                      |
| 可分叉能力         | `static readonly forkable = true`                       | **单写一次**；同时作为运行时、编译器 lowering 与 TS 字面量收窄的唯一事实，**无需 `as const`**，原生通过 `--isolatedDeclarations`                    |
| 配置 / Part 类型桥 | `declare static readonly $spec: ...`                    | **100% 纯编译期类型**、**零 import**、零运行时值、零对象分配、零 `validatePluxelSpecTree`、**原生通过 `--isolatedDeclarations`**（彻底消灭 TS9038） |
| 运行时绑定         | `this.$use.config(Schema)` / `this.$use.part(Part)`     | 保持不变；编译器唯一配置/Part 事实来源                                                                                                              |

### 2.2 四种标准作者写法（已用本仓 `tsc --strict --verbatimModuleSyntax --isolatedDeclarations` 实测通过）

```ts
import { BasePlugin, Plugin, PluginPart, type PluginInit } from '@pluxel/core'

// 1. 无配置、不可 fork：零静态声明，零 : never
@Plugin({ displayName: 'Counter' })
export class CounterPlugin extends BasePlugin {}

// 2. 普通带配置插件（95%）：零额外 import，直接写 typeof Schema，免 { config: ... } 壳
@Plugin({ displayName: 'Auth' })
export class AuthPlugin extends BasePlugin {
	declare static readonly $spec: typeof AuthConfig
	private readonly config = this.$use.config(AuthConfig)
}

// 3. 带配置 Part 的插件：递归自动推导，消灭 CompositeConfigSchema
class CachePart extends PluginPart<SearchPlugin> {
	declare static readonly $spec: typeof CacheConfig
	private readonly config = this.$use.config(CacheConfig)
}

@Plugin({ displayName: 'Search' })
export class SearchPlugin extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof SearchConfig
		readonly parts: { readonly cache: typeof CachePart }
	}
	private readonly config = this.$use.config(SearchConfig)
	private readonly cache = this.$use.part(CachePart)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => this.applyOptions(desired))
	}
}

// 4. 可分叉插件：static readonly forkable = true 单写一次，零 as const；兼容 abstract token 单继承
@Plugin({ provides: Playwright, displayName: 'Playwright' })
export class PlaywrightPlugin extends Playwright {
	static readonly forkable = true
	declare static readonly $spec: typeof PlaywrightConfig
	private readonly config = this.$use.config(PlaywrightConfig)
}
```

### 2.3 关键类型设计（经 `tsc` 完整验证）

```ts
// @pluxel/core/src/plugins/spec.ts
export type PluginConfigSpec =
	| StandardSchemaV1
	| Readonly<{
			readonly config?: StandardSchemaV1
			readonly parts?: Readonly<Record<string, PluginPartClass>>
	  }>

// @pluxel/core/src/plugins/types.ts
export type PluginConstructor = Newable<BasePlugin> &
	Pick<typeof BasePlugin, 'definitionAddress' | 'nodeAddress' | 'fork'> & {
		readonly forkable?: true
		readonly $spec?: PluginConfigSpec
	}

export type ForkablePluginConstructor<P extends PluginConstructor = PluginConstructor> = P & {
	readonly forkable: true
}

/** 运行时 + 编译期联合守卫：不沿原型链继承，为动态 PluginConstructor 提供零强转窄化。 */
export function isForkablePlugin<P extends PluginConstructor>(
	ctor: P,
): ctor is ForkablePluginConstructor<P> {
	return Object.hasOwn(ctor, 'forkable') && ctor.forkable === true
}
```

**编译期与工具链守卫闭环**：

- **漏写 `readonly`（写成 `static forkable = true`）**：TS 将其放宽为 `boolean`，`@Plugin()` 的 `C extends { readonly forkable?: true }` 约束当场在类定义处编译报错；
- **`PluginPart` 写 `forkable`**：`PluginPartClass` 约束 `readonly forkable?: never`，编译期与编译器双拒；
- **`abstract class` 写 `forkable` 或 `$spec`**：编译器与运行时双拒；
- **禁止运行时误读 `.$spec`**：因 `$spec` 为纯 `declare` 声明（运行期为 `undefined`），编译器与 lint 增加轻量检查禁止值表达式访问 `<Class>.$spec`，且 `this.$use.config(undefined)` 运行期同样 fail-fast；
- **非法配置 Schema 或 Owner/Part 键冲突**：`@Plugin()` 上的 `PluginSpecGuard<NoInfer<C>>` 直接在 `declare static readonly $spec` 上生效，编译期即时报红；
- **空类 vs 擦除态 `PluginConstructor`**：继续通过 `IsErasedPluginConstructor<P>`（检查 `'$spec' extends keyof P` 且可选）精确区分；
- **无配置 `Part` 自动过滤（关键发掘）**：[spec.ts](../../../packages/core/src/plugins/spec.ts#L94) 的 `PartsConfigInput` 本身已用键重映射自动过滤无配置 Part。此前 `plugin-spec-sync.ts` 之所以被迫在 lint 里手写跨文件 `fs.readFileSync` 模块解析器，**完全是因为运行时 `validatePluxelSpecTree` 禁止列出无配置 Part**。一旦回归纯类型并删除 `validatePluxelSpecTree`，跨文件读盘解析器随之彻底退役！

### 2.4 编译器、运行时与 Lint 职责清晰切分

| 层级                                                                                                                                                                       | 删除内容                                                                                                                                                   | 保留 / 新职责                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Core 运行时**（[definition.ts](../../../packages/core/src/plugins/runtime/definition.ts)）                                                                               | 删除 `PLUXEL_SPEC` 导出与运行期 `Symbol`、删除 `validatePluxelSpecTree`（~115 行）                                                                         | 仅用 3 行核对 `(Object.hasOwn(ctor, 'forkable') && ctor.forkable === true) === facts.forkable`，禁止 `abstract class` 拥有 `forkable`                                                                                                               |
| **Rolldown 编译器**（[semantics.ts](../../../packages/rolldown/src/compiler/semantics.ts) & [config-schema.ts](../../../packages/rolldown/src/compiler/config-schema.ts)） | 删除 `extractPluxelSpec`（~160 行）、`ClassName[PLUXEL_SPEC].config` 静态槽解析（~230 行）、`inspectPluxelSpecInitializer` / `matchPluxelSpecMemberAccess` | 用 ~20 行 `extractForkableFlag` 校验并提取 `static readonly forkable = true`（拒 `false` / 非 `readonly` / `abstract` / `PluginPart`）；检查类上不得把 `$spec` 写成运行时赋值或值读取；不再对测试内联小类强制要求写 `declare static readonly $spec` |
| **Oxlint**（[plugin-spec-sync.ts](../../../packages/rolldown/src/lint/rules/plugin-spec-sync.ts)）                                                                         | 删除跨文件 `existsSync`/`readFileSync` 模块解析器、`import { PLUXEL_SPEC }` 注入/清理、`as const` 修复、内联 schema 提升逻辑                               | 瘦身至 ~150 行内：仅校验**导出插件及同文件 `PluginPart`** 的 `declare static readonly $spec` 存在性与 `parts` 键同步；**尊重已手写的显式 `StandardSchemaV1` 注解，不强制覆写回 `typeof`**                                                           |

---

## 3. `fork` 一等平权模型与 Target 公开面瘦身

### 3.1 统一节点代数（全系统零特例）

从测试、脚本、运行期 Host 到应用装配 `app.ts`，**默认节点与 Fork 节点在所有入口完全平权**：

| 持有对象                                             | 角色                     | `.definitionAddress()`    | `.nodeAddress(...)`                                                 | `.fork(id)`                                              | 典型使用位置                                                                                   |
| ---------------------------------------------------- | ------------------------ | ------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `CounterPlugin`（不可 fork 类）                      | 默认节点 + 构造器证据    | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（0 参）                                  | ❌ 编译期拒绝                                            | `plugins`、`host.start`、`sdk.plugin`、`provider`、`owner`                                     |
| `InvoicePlugin`（`static readonly forkable = true`） | 默认节点 + 构造器证据    | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（0 参）                                  | `PluginFork<typeof InvoicePlugin>`                       | 同上                                                                                           |
| `InvoicePlugin.fork('east')`                         | Fork 节点 + 构造器证据   | `PluginDefinitionAddress` | `PluginForkNodeAddress`（0 参）                                     | —                                                        | **`plugins` / `plugin(...)`**、`host.start`、`sdk.plugin`、`host.forks.*`、`provider`、`owner` |
| `Invoice`（`/control` 描述符）                       | 默认节点 + 控制证据      | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（0 参）                                  | `PluginControlForkTarget<I,O,S>`（仅 `Forkable = true`） | `sdk.plugin`、`PluginHost`、`externalPlugins`                                                  |
| `ExternalRef`（`definePluginRef<T>()`）              | 零加载定义引用（无证据） | `PluginDefinitionAddress` | `.nodeAddress()` → 默认节点；**`.nodeAddress('east')` → Fork 节点** | ❌ 无（零加载纯地址）                                    | `init.optional/attachTo`、`workbench.define`、`token`、`provider: Ref.nodeAddress(id?)`        |

### 3.2 三处关键精简

1. **改名 `PluginSourceForkTarget<out P>` → `PluginFork<out P>`**：IDE 悬停、错误诊断和用户代码更短更直白；`AnyPluginDescriptor` 与 `AnyPluginControlForkTarget` 等协变补丁类型退回 `@pluxel/core/internal`，不再暴露给普通用户。
2. **砍掉 `PluginRef.forkNodeAddress(forkId)`**：收口为 `PluginRef.nodeAddress()`（返回 `PluginDefaultNodeAddress`）与 `PluginRef.nodeAddress(forkId: string)`（返回 `PluginForkNodeAddress`）两个重载——方法数从 3 减到 2，依然严格遵守「凡 `*Address()` 皆返回 100% 纯可序列化 canonical 地址」。
3. **新增 `isForkablePlugin(ctor)`**：支持泛型工具或动态目录遍历中直接做控制流收窄后调用 `ctor.fork(id)`，零 `as any`。

---

## 4. `app.ts` 与 `@pluxel/host` 提纯

### 4.1 明确蓝图边界 & 统一 Host/App 词汇

核心词汇铁律：**无状态蓝图叫 `Application`，有状态运行实例叫 `Host`**；且 **Portable 蓝图是 Node 蓝图的严格子类型**。

| 子路径                        | 蓝图定义函数                    | 蓝图类型                                                                         | 创建 / 启动实例（均返回 Host）                                                                                            |
| ----------------------------- | ------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/host`（Node 全能力） | **`defineHostApplication`**     | `HostApplicationFactory`（支持 `root`/`mode`/`deployment`/`sources`/`fromFile`） | `createHost` / `startHost` / `runHostApplication`（**同时直接接受 `PortableApplicationFactory`**，零适配！）              |
| `@pluxel/host/application`    | **`defineApplication`**         | `PortableApplicationFactory`（仅 `{ env }`，禁 `fromFile`/`sources`）            | 仅纯声明导出                                                                                                              |
| `@pluxel/host/embedded`       | **`defineApplication`**（透传） | `PortableApplicationFactory`                                                     | `createEmbeddedHost` / `startEmbeddedHost` → `PluginHost`                                                                 |
| `@pluxel/host/cloudflare`     | **`defineApplication`**（透传） | `PortableApplicationFactory`                                                     | **`createWorkerHost`**（同步惰性，首次事件启动） / `startWorkerHost`（顶层 `await` 立即启动） → 统一返回 **`WorkerHost`** |

> 同步检查：`deploy-env/analyze.ts`、`external-plugins.ts` 与 `@pluxel/host-vite` 均同时识别 `@pluxel/host` 的 `defineHostApplication` 与 `@pluxel/host/{application,embedded,cloudflare}` 的 `defineApplication`，并支持 `const app: HostApplicationFactory = defineHostApplication(...); export default app` 形态（兼容 `--isolatedDeclarations`）。

### 4.2 平铺式 `plugins`、`externalPlugins` 与一等 `plugin(node, options)`

彻底删除 `WithForks`、`HostPluginForkOptions` 嵌套写法与 `forks: { ... }`：

```ts
export type HostPluginTarget = PluginConstructor | PluginFork

// 默认节点选项（无 deploy，无 forks）
export type HostPluginNodeOptions<
	Declaration = HostConfigDeclaration,
	AllowFile extends boolean = boolean,
> = Readonly<{
	autoStart?: boolean
	config?: ConfigLayers<Declaration, AllowFile>
	configMode?: HostInputMode
	policyMode?: HostInputMode
	startTimeoutMs?: number
	vault?: Readonly<Record<string, VaultInputRef<AllowFile>>>
	dependencyOverrides?: readonly Readonly<{
		token: PluginDefinitionTarget
		provider: PluginNodeTarget | null
	}>[]
}>

// Fork 节点选项（仅当 target 为 PluginFork 时生效，保留 deploy: false 预配置能力）
export type HostPluginForkOptions<
	Declaration = HostConfigDeclaration,
	AllowFile extends boolean = boolean,
> =
	| (HostPluginNodeOptions<Declaration, AllowFile> & Readonly<{ deploy?: true }>)
	| (Omit<HostPluginNodeOptions<Declaration, AllowFile>, 'autoStart' | 'dependencyOverrides'> &
			Readonly<{ deploy: false; autoStart?: false; dependencyOverrides?: never }>)

// plugins 数组接受裸类、裸 Fork 或 plugin() 配置包装
export type HostPluginEntry<AllowFile extends boolean = boolean> =
	| PluginConstructor
	| PluginFork
	| HostPluginDeclaration<HostPluginTarget, AllowFile>

// externalPlugins 同步平铺，消除 definition + nested forks
export type HostExternalPluginEntry<AllowFile extends boolean = boolean> =
	| (HostPluginNodeOptions<HostConfigDeclaration<AllowFile>, AllowFile> &
			Readonly<{ target: PluginDefaultNodeTarget }>)
	| (HostPluginForkOptions<HostConfigDeclaration<AllowFile>, AllowFile> &
			Readonly<{ target: PluginForkNodeTarget }>)
```

**运行时归一化规则（[node-declarations.ts](../../../packages/host/src/node-declarations.ts)）**：

1. `plugins[i]` 若为函数（裸类）或 `PluginFork`（裸 Fork），直接视为空选项节点；若为 `plugin(target, options)` 产物，读取 `target` 与选项；拒绝普通裸对象 `{ plugin: Foo }`。
2. **Fork 必须依附已注册的默认节点（消灭“幽灵默认节点”）**：
   - Pluxel 中一旦插件定义进入 catalog，其 `default` 节点在 `host.status()`、Workbench、`reconcile` 与 `Commands` 中天然存在；因此静态目录 `plugins: [...]` 中若出现 `P.fork(id)` / `plugin(P.fork(id), opts)`，**必须同时显式声明对应的默认节点 `P`（或 `plugin(P, opts)`）**，否则 `snapshotHostDeclarations` 立即报错提示先注册 `P`；
   - 若应用只想运行 fork 而不启动默认节点，只需显式写 `plugin(InvoicePlugin, { autoStart: false })` + `plugin(InvoicePlugin.fork('east'), { config })`，意图 100% 透明；
   - `catalog` 列表按默认节点声明顺序收集（天然唯一），并按 **node key** 拒绝重复声明同一个 default 节点或同一个 fork 节点；
   - 动态外部目录 `externalPlugins`（定义由 `sources` 提供）允许只声明 fork 节点配置而无需覆盖默认节点。
3. Fork 节点（`address.variant === 'fork'`）且未显式设置 `deploy: false` 时，自动写入 `declared.forks` 的 `{ node, deploy: true }`；设置 `deploy: false` 时沿用既有语义——不写入 `deploy: true`，允许只预声明 `config` / `vault` 供后续 YAML/Workbench 启用，同时拒绝 `autoStart: true` 与 `dependencyOverrides`。

### 4.3 `PluginHost` 强类型补齐与 `HostDeployment` 命名去重

1. **补齐 `PluginHost` 最后两处配置弱类型缺口**：
   - 抽取共享内部辅助类型 `PluginTargetConfigInput<T>` / `PluginTargetConfigOutput<T>`（对具体类、`PluginFork<P>`、`/control` 描述符精确推导，对纯 `PluginNodeAddress` 和擦除态回退 `Record<string, unknown>`）；
   - [host.config.{get,validate,patch,apply,reset}](../../../packages/host/src/config.ts#L175-L200) 与 [host.forks.ensure(fork, { config })](../../../packages/host/src/forks.ts#L150-L160) 全面升级为按目标泛型推导，与 `app.ts`、`@pluxel/test`、`ScriptSdk` 100% 对齐。
2. **消除 `deployment.previewPendingDeployment()` 命名复读与类型残留**：
   - `host.deployment.previewPendingDeployment()`、`sdk.deployment.previewPendingDeployment()` 与 Management client `client.deployment.previewPendingDeployment()` 统一精简为 **`previewPending()`**；
   - 配套类型同步对齐领域名：`HostConfigState` → `HostDeploymentState`、`HostConfigReloadOptions` → `HostDeploymentReloadOptions`、`HostConfigReloadResult` → `HostDeploymentReloadResult`、`HostConfigReloadApplication` → `HostDeploymentReloadApplication`。

### 4.4 `policy.defaultAutoStart` 声明期默认自启策略

```ts
export type HostPolicyOptions = Readonly<
	CoreExecutionConfig & {
		/**
		 * Default `autoStart` applied during declaration snapshotting to entries in `plugins`
		 * that omit explicit `autoStart` and do not set `deploy: false`.
		 * Does not affect dynamically discovered `sources` or `externalPlugins`, and is not a persisted policy field.
		 * @defaultValue false
		 */
		defaultAutoStart?: boolean
		mode?: HostInputMode
		modes?: HostPolicyModes
		providerDefaults?: readonly HostProviderDefaultInput[]
	}
>
```

- **纯声明期展开，零持久化侵入**：在 `snapshotHostDeclarations` 阶段展开为 `declared.autoStart` 条目，`HostPolicyStore` / `state-store.ts` / `HostPolicySnapshot` / `pluxel.yaml` 格式 0 改动；完全兼容 `saved-first` / `code-first` / `reset`；
- **安全边界**：绝不自动启动 `sources` 新装第三方包或 `externalPlugins`；
- **测试边界守卫**：[service-root.ts](../../../packages/services/src/testing/service-root.ts) 在 `createTestHost` 中显式拒绝 `options.policy?.defaultAutoStart === true`。

### 4.5 Vite `?pluxel-assembly` HMR 剥离增强与性能说明

升级 [packages/rolldown/src/vite/application.ts](../../../packages/rolldown/src/vite/application.ts)：

1. **支持全部 4 种平铺 `plugins` 元素形态**：裸 `Identifier`、裸 `Identifier.fork(id)`、`plugin(Identifier, opts?)`、`plugin(Identifier.fork(id), opts?)`；
2. **默认节点作为唯一构造器目录 + 工厂内局部 `const` 追踪**：
   - 默认节点声明直接确定唯一去重的构造器参数列表 `[...names]`（重复默认节点仍按非法拒绝），同一类的 `P.fork(id)` 节点只需将选择器 AST 节点加入 `whitelistedRefs` 即可，与 `snapshotHostDeclarations` 的 catalog 1:1 匹配；
   - 追踪工厂顶层不可变 `const alias = Identifier.fork(...)` 绑定，若 `alias` 仅出现在白名单纯身份槽位（`plugins` / `dependencyOverrides` / `providerDefaults` / `vaultInventory`），保持 `Identifier` 剥离；若逃逸至闭包或 `services`，保守取消剥离；
3. **支持 `--isolatedDeclarations` 的默认导出变量形式**：识别 `const app = defineHostApplication(...); export default app` 并只剥离该局部绑定；
4. **退化可观测性**：对未剥离的已声明插件在 dev 日志输出一次去重提示（类名 + 行列号，建议用 `definePluginRef`）；同时修复 [projects/plugin-host/src/app.ts](../../../projects/plugin-host/src/app.ts#L163-L169) 的 5 个 `initialShortcuts` 恢复局部 HMR。
5. **性能**：仅在 dev 下对单一入口文件 `app.ts` 执行单遍 O(N) AST 遍历（< 0.05 ms 增量），零跨文件 I/O，生产构建零开销；避免误退化为整宿主重启带来秒级 → 几十毫秒的正向提速。

### 4.6 `@pluxel/host` 共享导出收口

新增内部模块 `packages/host/src/shared-exports.ts`，统一承接 [index.ts](../../../packages/host/src/index.ts)、[embedded.ts](../../../packages/host/src/embedded.ts) 与 [cloudflare.ts](../../../packages/host/src/cloudflare.ts) 共用的 ~100 行类型与错误类导出。

---

## 5. `isolatedDeclarations: true` 全链路兼容审计与清扫

目标：**外部插件与应用只使用 Pluxel 官方 API 时，开启 `"isolatedDeclarations": true` 能够 0 阻碍通过 `tsc` 与 Oxc 极速 `.d.ts` 构建**（[dts-cache.ts](../../../packages/rolldown/src/tsdown/dts-cache.ts#L1522) 已为 `isolatedDeclarations: true` 保留 Oxc 毫秒级原地快路径）。

| 官方能力 / 写法                                              | 原阻碍                                                                                                                                                        | 本轮清扫方案                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 静态配置槽 `[PLUXEL_SPEC]`                                   | **TS9038**（计算属性名硬禁令）                                                                                                                                | **已消灭**：改用 `declare static readonly $spec`                                                                                                                                                                                                                                                                                                                                                                          |
| 可分叉声明                                                   | 原 `[PLUXEL_SPEC] = { forkable: true } as const` 触发 TS9038 + TS9013                                                                                         | **已消灭**：改用 `static readonly forkable = true`（原生通过 ID）                                                                                                                                                                                                                                                                                                                                                         |
| 插件配置 Schema                                              | `declare static readonly $spec: typeof S` 本身零框架阻碍；若用户用的 schema 库（如未标注的 `v.object(...)`）触发 TS9010，属于 schema 侧注解职责               | **不新增框架包装类型**：用户只需按自身 schema 库习惯给 schema 标类型（如 `v.GenericSchema<In, Out>` 或 `StandardSchemaV1<In, Out>`），类体 `declare static readonly $spec: typeof S` 一字不改；`plugin-spec-sync` 同样兼容已手写的显式 schema 类型注解                                                                                                                                                                    |
| 应用入口 `export default defineHostApplication(...)`         | **TS9037**（default export 表达式无法推导），改写成 `const app: HostApplicationFactory = ...; export default app` 后被 `deploy-env` / `vite/application` 拒收 | **已打通**：`readApplicationDeclaration`（[deploy-env/analyze.ts](../../../packages/rolldown/src/compiler/deploy-env/analyze.ts#L778)）、[vite/application.ts](../../../packages/rolldown/src/vite/application.ts) 与 [external-plugins.ts](../../../packages/rolldown/src/lint/rules/external-plugins.ts) 统一支持 `const app: ... = defineHostApplication(...); export default app`                                     |
| Workbench / Commands / Permissions / Node / Workers 契约导出 | `export const X = define*(...)` 需要可手写的显式返回类型（TS9010）                                                                                            | **已逐包核验**：`NodeModuleDeclaration`、`WorkerTaskDeclaration`、`ProductDescriptor`、`Perm.PluginDeclaration`、`CommandGroup` / `CommandDef`、`WorkbenchDefinition` / `WorkbenchView` / `WorkbenchStateView` / `WorkbenchContent` / `WorkbenchAttachment` 均已导出；**补导 `@pluxel/workbench` 遗漏的 `WorkbenchContentSchema` / `WorkbenchContentSlot` / `WorkbenchContentSlotMap`**，确保所有工厂返回类型 100% 可手写 |
| `BasePlugin` 子类字段与 `init`                               | 公开 `readonly config = this.$use.config(...)` 报 TS9012；`override init(...)` 缺返回类型报 TS9008                                                            | 规范示例统一使用 `private readonly config = this.$use.config(...)`（天然不进 `.d.ts`）与显式 `protected override init(setup: PluginInit): void`（或 `: Promise<void>`）                                                                                                                                                                                                                                                   |

---

## 6. 其他作者面与半成品收尾

1. **保留 `this.$use`**、`ctx.events.bus`、`inlineSecret`、`document: 'session'`、`controls: 'on-demand' | 'eager'`。
2. **修复 `pluginMethodDecorator` 销毁竞态**（[decoratorRuntime.ts](../../../packages/core/src/plugins/decorators/decoratorRuntime.ts#L118-L130)）：在调用 `handler.setup(...)` 前先校验 `ownerCtx.signal.aborted`，防止 generation 已释放时先执行 `setup` 分配资源再在 `ownerCtx.effects.defer` 抛错泄漏。
3. **统一 `init(setup: PluginInit)`**：文档、脚手架模板与示例中的 `init(init: PluginInit)` 统一改为 `init(setup: PluginInit)`，无启动参数时写 `protected override init(): void`。
4. **兑现 `validateWorkbenchPortableValue` 收益**：将 `plugins/` 中 30+ 处 3 行样板（`package-manager`、`auth`、`permissions`、`render/fonts`）收简为单行 `return validateWorkbenchPortableValue(result)`。

---

## 7. 重构前深度审计清单（Pre-Refactor Audit）

| #   | 审计项                                                                      | 核查发现与对策                                                                                                                                                                                                                                                                                                                                   | 风险级别  |
| --- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| 1   | **`plugins/` submodule 指针与分支核对**                                     | 已核实 `plugins/` 当前已位于 `feat/host-permission-service`（`5436201`，与主仓 `25f293ab1` 指针一致）；本轮与主仓同步迁移整理，最终更新主仓子模块指针。                                                                                                                                                                                          | 🟢 已对齐 |
| 2   | **Vite HMR 多 Fork + 局部 `const` + `export default app`**                  | [vite/application.ts](../../../packages/rolldown/src/vite/application.ts#L83) 结合「fork 必须伴随默认节点」规则，默认节点直接构成唯一去重参数列表，fork 节点并入白名单；补充工厂内局部 `const` 追踪、默认导出变量支持与 dev 退化提示。                                                                                                           | 🔴 高     |
| 3   | **`createTestHost` 对 `policy.defaultAutoStart` 的拦截**                    | [service-root.ts](../../../packages/services/src/testing/service-root.ts#L35-L61) 须删 `entry.forks` 检查、兼容裸类/裸 fork，并补充拒绝 `options.policy?.defaultAutoStart === true`。                                                                                                                                                            | 🟠 中     |
| 4   | **`deploy: false` 与「fork 依赖默认节点」的精确语义**                       | [node-declarations.ts](../../../packages/host/src/node-declarations.ts#L317) 保留 `deploy: false` 仅预声明 config/vault 语义并跳过 `defaultAutoStart`；静态 `plugins` 中若出现无对应默认节点的 fork，直接 fail-fast 报错。                                                                                                                       | 🟠 中     |
| 5   | **`deploy-env/analyze.ts`、`external-plugins.ts`、`host-vite.ts` 同步适配** | 同步支持 `@pluxel/host` → `defineHostApplication`、`@pluxel/host/{application,embedded,cloudflare}` → `defineApplication`、`const app = ...; export default app`、平铺 `plugins` 四形态以及 `externalPlugins[].target`。                                                                                                                         | 🟠 中     |
| 6   | **禁止值表达式读取/赋值 `.$spec` 与运行时兜底**                             | `semantics.ts` 与 lint 拦住 `<Class>.$spec` 运行期值读取及非 `declare` 赋值；Core `consumePluginDefinitionCandidate` 补 1 行 `Object.hasOwn(ctor, '$spec')` 运行时兜底。                                                                                                                                                                         | 🟠 中     |
| 7   | **`deployment.previewPending()` 跨包同步范围**                              | 涉及 `@pluxel/host`（`config.ts` / `host.ts` / `agent/sdk*`）、`@pluxel/services`（Management target / client / validation）及测试与文档，需同步替换 `previewPendingDeployment` 与 `HostConfigState` / `HostConfigReload*` 命名。                                                                                                                | 🟡 低     |
| 8   | **`@pluxel/host` 跨平台子类型兼容 & `isolatedDeclarations` 全链路实测**     | 已用本仓 `tsc` 实测：`PortableApplicationFactory` 可直接传入 Node `startHost()`；完整 `AuthPlugin`（`$spec` + `static readonly forkable = true` + `private readonly config = this.$use.config(...)` + `const app: HostApplicationFactory = ...; export default app`）在 `--strict --isolatedDeclarations --verbatimModuleSyntax` 下 **0 报错**。 | 🟢 已验证 |
| 9   | **ABI / Manifest / 持久化格式零破坏**                                       | Lowering ABI v4、Control Manifest v5 / Descriptor v3、`pluxel.yaml` 与 `HostPolicyStore` 格式均无变化。                                                                                                                                                                                                                                          | 🟢 已验证 |

---

## 8. 分步执行路线与验证矩阵

### 8.1 实施顺序（6 步）

1. **Step 1 — `@pluxel/core`**：
   - 删除 `PLUXEL_SPEC` 符号及导出；`spec.ts` 改为读取 `$spec` 并支持 `StandardSchemaV1 | { config?, parts? }` 双形态；
   - `types.ts`、`PluginDecorator.ts`、`part-definition.ts`、`BasePlugin.ts` 切换至 `static readonly forkable = true` + `isForkablePlugin`；
   - `definition.ts` 删 `validatePluxelSpecTree`，改 3 行 `forkable` 运行时核对 + 1 行拒绝自有 `$spec` 属性，`PluginRef` 收口为 `nodeAddress(forkId?)`；
   - `decoratorRuntime.ts` 在 `handler.setup` 前增加 `ownerCtx.signal.aborted` 守卫；
   - `plugin-target-store.ts` / `plugin-target.ts` / `index.ts` 将 `PluginSourceForkTarget` 精简命名为 `PluginFork`，`Any*` 留在 `internal`。
2. **Step 2 — `@pluxel/rolldown`**：
   - `semantics.ts` / `plugin-ast.ts` / `config-schema.ts` 删 `extractPluxelSpec` 与静态槽解析，新增 `extractForkableFlag` 与 `$spec` 禁止运行时赋值/读取检查；
   - `lint/rules/plugin-spec-sync.ts` 瘦身为纯 `declare static readonly $spec` 规则（删跨文件读盘、删 import 改写、尊重已手写的显式 schema 类型）；
   - `compiler/deploy-env/analyze.ts`、`lint/rules/external-plugins.ts`、`vite/application.ts` 适配双蓝图入口、`const app = ...; export default app`、平铺 `plugins`/`externalPlugins`、默认节点 + 多 fork 剥离、工厂内局部 `const` 追踪与 HMR 退化提示。
3. **Step 3 — `@pluxel/host` & `@pluxel/host-vite`**：
   - `node-declarations.ts` / `bindings.ts` 实现裸类 + 裸 fork + `plugin(target, opts)` 平铺、强约束 fork 必须有对应默认节点、以及 `externalPlugins[].target`，删 `WithForks`；
   - `policy.ts` / `node-declarations.ts` 增加 `policy.defaultAutoStart` 声明期展开；
   - `config.ts` / `forks.ts` / `host.ts` / `agent/sdk*` 补齐 `host.config.*` 与 `host.forks.ensure` 强类型配置推导，并收口 `deployment.previewPending()` 与 `HostDeploymentState` / `HostDeploymentReload*`；
   - `node-application.ts` 导出 `defineHostApplication`，`cloudflare.ts` 统一 `createWorkerHost` / `startWorkerHost`；
   - 抽取 `shared-exports.ts` 消除三入口重复导出；`host-vite.ts` 同步适配。
4. **Step 4 — `@pluxel/services`、`@pluxel/test`、`@pluxel/workbench`、`@pluxel/commands`、`@pluxel/agent-sdk`、`@pluxel/cli`**：
   - `service-root.ts` 适配平铺 `plugins` 并拦截 `policy.defaultAutoStart: true`；
   - Management client / target / validation 同步 `previewPending()` 与 `HostDeployment*` 类型；
   - `@pluxel/workbench` 补导 `WorkbenchContentSchema` / `WorkbenchContentSlot` / `WorkbenchContentSlotMap`；
   - 全包替换 `PluginSourceForkTarget` → `PluginFork`、`forkNodeAddress` → `nodeAddress(id)`、`defineHostApplication` / `createWorkerHost`。
5. **Step 5 — `projects/*`、`packages/create/template`、`docs/`、`engineering/`**：
   - 迁移 `projects/plugin-host/src/app.ts`（裸类 + `defaultAutoStart: true` + `initialShortcuts` 修复 HMR）、`projects/plugin-market`、`projects/typst-agent-workspace`、模板与文档（统一 `init(setup: PluginInit)`）；
   - 同步更新 `engineering/` 权威工程页。
6. **Step 6 — `plugins/` 子仓同步迁移**：
   - 基于 `feat/host-permission-service`（`5436201`）全量迁移 16 个官方插件：`declare static readonly $spec`、`static readonly forkable = true`、单行 `return validateWorkbenchPortableValue(...)`、`init(setup: PluginInit)` 与相关测试；更新主仓子模块指针并验收。

### 8.2 必跑验证矩阵

- **编译期类型测试（含新增 `isolatedDeclarations: true` 专项 typecheck！）**：
  - `declare static readonly $spec`（`typeof Schema` 简写、嵌套 Part、Owner/Part 键冲突、非法 schema）；
  - `static readonly forkable = true`（自动窄化 `true`、忘写 `readonly` 报错、`PluginPart` 报错、`isForkablePlugin` 控制流收窄）；
  - 平铺 `plugins` / `externalPlugins`、`deploy: false` 约束、Portable `defineApplication` 禁 `fromFile` 且可直接传入 Node `startHost()`、`PluginRef.nodeAddress(forkId?)`、`host.config.*` 与 `host.forks.ensure` 强类型配置推导；
  - **专项 `tsc --isolatedDeclarations` 回归测试**：验证外部插件同时使用 `@Plugin`、`static readonly forkable = true`、`declare static readonly $spec`、`this.$use.config/part`、`workbench.define`、`definePluginCommands`、`definePluginPermissions`、`defineNodeModule`、`defineWorkerTask` 以及 `const app: HostApplicationFactory = defineHostApplication(...); export default app` 全部 0 报错通过。
- **编译器、Lint 与 HMR 测试**：
  - `semantics.ts`：`static readonly forkable = true` lower、拒绝非法 `forkable` / 运行时 `$spec` 赋值与值读取、测试内联带配置类免写 `$spec`；
  - `plugin-spec-sync`：自动补全 `declare static readonly $spec`、不覆写显式 `StandardSchemaV1` 注解；
  - `vite/application.ts`：裸类、裸 fork、默认节点 + 多 fork、工厂内 `const east = P.fork('east')`、`const app = ...; export default app` 均保持局部剥离，非白名单引用输出 dev 退化提示；
  - `deploy-env/analyze.ts`：双蓝图入口 + 默认导出变量 + 平铺 `plugins` / `externalPlugins[].target`。
- **Host 与端到端测试**：
  - `policy.defaultAutoStart: true` 配合 `saved-first` / `reset` / 显式 `autoStart: false` / `deploy: false` / `sources` 隔离 / `createTestHost` 拒绝；
  - 静态 `plugins` 中“有默认节点 + 多 fork”成功、“只有 fork 缺默认节点” fail-fast 报错、同节点重复报错；
  - `deployment.previewPending()` 全链路（`PluginHost`、`ScriptSdk`、Management RPC）；
  - `pluginMethodDecorator` 停用态不误调 `setup`；
  - 全仓受影响包测试 + `vp pack` `.d.ts` 产物验证 + `plugins/` 子仓验收。
