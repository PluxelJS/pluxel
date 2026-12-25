# Plugin 作者面与声明契约重构提案

本提案是 [Plugin 作者面、引用契约与平台 API 重构](README.md) 的插件内部作者面设计：**不以“当前用得少”为由删除能力**，而是针对现有设计中的概念割裂、阶段不诚实、双写样板、命名冲突与 DI 契约漏洞，给出正交、纯源码零 codegen、对人与 Coding Agent 均清晰可读的最终模型。

外部目标引用、fork 与地址契约见 [目标引用与地址契约](target-and-address.md)；跨包平台 API 提纯见 [平台 API 统一与提纯](platform-api-refinement.md)。相关现行机制见 [Plugin 系统](../../PLUGIN_SYSTEM.md)、[Core](../../CORE.md)、[Config](../../CONFIG.md)、[Toolchain](../../TOOLCHAIN.md)、[HMR](../../HMR.md) 与 [Commands](../../COMMANDS.md)。

---

## 1. 核心作者面：`BasePlugin` / `PluginPart` 四层正交收口

### 1.1 现状的 4 处结构性不清晰

在 [BasePlugin.ts](../../../packages/core/src/plugins/composition/BasePlugin.ts) 与 [PluginPart.ts](../../../packages/core/src/plugins/composition/PluginPart.ts) 上，作者目前面对多套分散入口与隐式状态：

1. **组合入口分散且存在遗留泛型**：必需依赖写在 `constructor`，可选依赖/接入挂在 `this.plugins`（`optional` / `attachTo`），子部件单开一个仅含 1 个方法的 `this.parts`（`use`），配置单开复数命名的 `this.configs`（`use` / `onUpdate` / `get` / `patch` / `reset`）。同时 `BasePlugin<C extends PluginContext = PluginContext>`、`PluginPart<Parent, C>` 与 `PluginContextOf<P>` 仍留着旧版可扩 Context 时代的遗留泛型槽位。
2. **两套重复且不同步的隐式 `init()` 窗口守卫**：`this.plugins` 与 `this.configs` 常驻在 `this` 上，TypeScript 无法阻止在普通业务方法中调用 `optional`、`attachTo` 或 `onUpdate`。Core 被迫同时维护 `state.initActive`（给 [OptionalPluginBindings.ts](../../../packages/core/src/plugins/composition/OptionalPluginBindings.ts)）和 [init-window.ts](../../../packages/core/src/plugins/composition/init-window.ts) 的 `WeakSet<Context>`（给 [ConfigUpdate.ts](../../../packages/core/src/plugins/composition/ConfigUpdate.ts)），且在 `BasePlugin` 启动时两者打开时机甚至不一致；而 `this.configs.use(...)` 在构造期外被误调甚至不报错，静默返回 `SENTINEL`。
3. **「每类最多 1 个配置」与复数 API 外形错位**：每类（Plugin 或 Part）最多 1 个 object config 在数据模型上是合理的（保证外部 YAML 始终是扁平根对象，避免「1 个扁平、2 个嵌套」破坏 YAML 或平铺合并引发键冲突与跨字段校验失效，也与 `PluginPart` 职责分明），但 API 仍暴露复数 `this.configs` 与常驻全套自写方法。
4. **`@Plugin` 位置重载语义不清且放行抽象类**：[PluginDecorator.ts](../../../packages/core/src/plugins/decorators/PluginDecorator.ts#L52-L57) 的 `@Plugin(Playwright, { displayName })` 隐藏了首个位置参数的角色，且 [types.ts](../../../packages/core/src/plugins/types.ts#L11) 的 `SubclassOf<B>` 使用 `abstract new`，未能在编译期拦截将 `@Plugin()` 误贴在 `abstract class` 上。

### 1.2 收敛后的四层职责边界

将 `BasePlugin` 与 `PluginPart` 的作者面按**真实生命周期阶段与可见性**正交划分，彻底移除 `this.plugins`、`this.parts`、`this.configs` 三个 `protected` getter，以及 `BasePlugin<C>`、`PluginPart<Parent, C>` 的遗留泛型 `C` 与 `PluginContextOf<P>`：

| 层级             | 载体                                   | 阶段与可见性                | 职责                                                                                                                                        |
| ---------------- | -------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **类级静态契约** | `static readonly [PLUXEL_SPEC]`        | 类声明期（唯一 Symbol 槽）  | `forkable?: true`、`config?: ObjectSchema`、`parts?: Record<string, PluginPartClass>`（无配置且不可 fork 时省略）                           |
| **必需依赖**     | `constructor(dep: DepPlugin)`          | 构造期（纯 DI 必需边）      | **只放强依赖插件**，保持 100% 纯粹                                                                                                          |
| **静态组成**     | `this.$use`（`protected`，构造完闭闸） | 类字段初值（静态 lowering） | `this.$use.config(Schema)`（直接返回冻结快照，**保留 `this.config.xxx` 直读**）、`this.$use.part(Part)`                                     |
| **启动装配**     | `init(init: PluginInit)`（局部形参）   | 仅 `init()` 一次性窗口      | `init.signal`、`init.optional(Ref)`、`init.attachTo(Ref, setup)`、`init.onConfigUpdate(this.config, fn)`、`init.configControl(this.config)` |
| **运行能力**     | `this.ctx`（`public`，可透传）         | 全代际                      | `logger`、`effects`、`signal`、`events`（`channel`/`group`/`bus`）、`service(...)`、`fs`、`state`、`vault`、`wretch`、`fetch`               |

典型写法对照：

```ts
import {
	BasePlugin,
	Plugin,
	PluginPart,
	PLUXEL_SPEC,
	type ConfigControl,
	type PluginInit,
} from '@pluxel/core'

class CachePart extends PluginPart<SearchPlugin> {
	static readonly [PLUXEL_SPEC] = { config: CacheConfig }
	private readonly config = this.$use.config(CacheConfig)

	protected override init(init: PluginInit) {
		init.onConfigUpdate(this.config, ({ desired }) => this.applyCache(desired))
	}
}

@Plugin({ displayName: 'Search' })
export class SearchPlugin extends BasePlugin {
	// 1. 唯一静态契约槽（有 forkable: true 时需 as const；普通只配 config/parts 无需 as const）
	static readonly [PLUXEL_SPEC] = {
		forkable: true,
		config: SearchConfig,
		parts: { cache: CachePart, retry: RetryPart },
	} as const

	// 2. 类字段期静态组成（唯一带 $ 的框架保留入口，规避与业务方法冲突；构造结束即闭闸）
	private readonly config = this.$use.config(SearchConfig)
	private readonly cache = this.$use.part(CachePart)
	private readonly retry = this.$use.part(RetryPart)
	private configControl?: ConfigControl<typeof SearchConfig>

	// 3. 必需依赖（100% 纯粹的 DI 必需边）
	constructor(private readonly db: DbPlugin) {
		super()
	}

	// 4. 启动期一次性装配窗口（与 attachTo(p, ctx) / KeyedReconciler(id, spec, itemCtx) 风格统一）
	protected override init(init: PluginInit) {
		// 90% 插件直接读 this.config.enabled，零 .current 开销
		this.ctx.logger.info('Search started', { enabled: this.config.enabled })

		const audit = init.optional(AuditRef)
		init.attachTo(MetricsRef, (metrics, ctx) => metrics.register(this))

		// 少数支持热更新的插件：保留现有 children-before-owner 事务与原地字段更新
		init.onConfigUpdate(this.config, ({ desired }) => {
			this.applyOptions(desired)
		})

		// 少数需业务方法自写配置的插件：按需获取强类型控制句柄（绑定 S 与 owner）
		this.configControl = init.configControl(this.config)
	}

	setLimit(limit: number, expectedManagedRevision: string) {
		return this.configControl!.patch({ set: { limit } }, { expectedManagedRevision })
	}
}
```

### 1.3 关键设计决策与否决理由

1. **为什么字段组合入口命名 `this.$use`，而不叫 `this.use`、`this.compose`、`this.pluxel` 或拆成两个方法**：
   - **否决 `this.use`**：官方插件 [Rates](../../../plugins/rates/src/index.ts#L77-L80)（`Rates extends BasePlugin`）已有公开方法 `abstract use(name: string, policy: RatePolicy): RateLimiter`，在 `BasePlugin` 上定义 `protected get use()` 会直接触发 TypeScript `TS2611` 硬冲突，且抢占生态高频动词；
   - **否决 `this.compose`**：渲染、邮件、消息、管道类插件同样可能定义 `compose()` 业务方法；
   - **否决 `this.pluxel`**：与 `this.ctx` 并存会制造认知尴尬（`ctx` 同样是 Pluxel 设施）；
   - **否决拆成 `this.useConfig` / `this.usePart` 或独立函数**：拆方法失去单一收口，独立函数则丢失 `PluginPart<Parent>` 宿主类型检查（除非每次手传 `this`）；
   - **选定 `this.$use`**：`$` 前缀明确标出这是受编译器 lowering 管理的框架组合原语，0 业务冲突、保持单一入口；同时控制 `$` 仅用于此唯一实例槽，不在类上到处扩散 `$`。内部直接复用每代已有的 `PluginPartsRuntime` 增加 `config(schema)` 方法（0 额外 facade 对象与 `ownerByFacade` WeakMap），在 `finalizePluginParts` 结束时闭闸（构造期外误调立刻 fail-fast，堵死 `SENTINEL` 泄漏），并从 [BasePlugin.ts](../../../packages/core/src/plugins/composition/BasePlugin.ts#L69-L82) 的 `captureCallerSurface` 排除 `BasePlugin.prototype` 的 `$use` 与 `init`，防止消费者经依赖 facade 反射访问。
2. **为什么把 `optional` / `attachTo` / `onConfigUpdate` / `configControl` 放进 `init(init: PluginInit)` 而非 `this.ctx`**：
   - `this.ctx` 是 `public` 且随处透传的运行期能力总线，挂在 `ctx` 上会导致外部 helper / 回调处处补全出无法静态提取的非法方法；
   - 放进一次性形参 `init(init: PluginInit)` 后，业务方法、constructor、helper、`attachTo` 回调天然拿不到 `init`；同时不新建 `init.config.*` 子命名空间（避免新手/Agent 误把 `init.config` 当成配置值直接读写）；
   - 合并消灭 [init-window.ts](../../../packages/core/src/plugins/composition/init-window.ts) 重复状态，但**运行时仍为每个 Plugin 与每个 Part occurrence 各自维护唯一一次性 `initActive` 闸门**（防止将 `init` 缓存到字段或异步回调逃逸出 `init()` 窗口，且保证 Part A 返回后其 `init` 句柄在 Part B 执行期间已失效）。
3. **为什么不把 `Config` 塞进 `constructor` 或改造成 `this.config.current` 句柄**：
   - 否决 `this.config.current`：90% 插件只读配置，强制 `.current` 普遍拉低日常直读体验；
   - 否决 `constructor(config)`：破坏 `constructor` 纯 DI 依赖图心智模型，且无法覆盖带配置 `PluginPart`。
4. **配置热更新与自读写契约收紧**：
   - 保留 [ConfigUpdate.ts](../../../packages/core/src/plugins/composition/ConfigUpdate.ts) 的 children-before-owner 通知顺序、全切片完整性检查、统一提交推进 `appliedRevision` 与原地更新字段语义；
   - `ConfigHandle<S>` 保留内部私有 phantom symbol 承载 `S`（以维持 `InferInput<S>`、`ConfigPath<S>` 与 `secret()` 推导），并**移除 `onConfigUpdate` / `configControl` 宽松的 `UnmarkedConfig<T>` 重载**（仅接受 `ConfigHandle<S>` 或 `S extends StandardSchemaV1`，传入普通对象编译期立刻红线）；
   - 传入非当前 owner 的配置（如父插件传入 `this.cache.config`）在调用 `init.onConfigUpdate` / `init.configControl` 时**当场同步抛错**；同一 `init()` 重复调用 `init.configControl(this.config)` 幂等返回同一冻结控制句柄；该代停止后调用 `get`/`patch`/`reset` 自动返回 `{ ok: false, code: 'generation_changed' }`。
5. **`init(init: PluginInit)` 的编译器 lowering 规格（[semantics.ts](../../../packages/rolldown/src/compiler/semantics.ts#L2000-L2083)）**：
   - **词法作用域追踪首参**：支持任意参数名（如 `init(setup: PluginInit)`），自动屏蔽方法体内嵌套块或子函数的同名局部遮蔽；
   - **精确区分静态原语与运行期成员**：`init.optional(Ref)` 与 `init.attachTo(Ref, setup)`（后者由编译器自动注入第 3 参 `site`）仍须为 `init()` 方法体顶层直接语句/常量初值，禁止解构或别名逃逸（如 `const { attachTo } = init` 或把 `init` 传给任意外部 helper）；`init.signal`、`init.onConfigUpdate`、`init.configControl` 允许在 `if` / `try` / 异步逻辑中任意使用；
   - **显式放行 `super.init(init)`**：兼容抽象能力基类复用启动逻辑（如 [plugins/otel/src/index.ts](../../../plugins/otel/src/index.ts#L268-L270) 的 `await super.init(init)`），同时继续禁止在 `abstract class` 中声明 `optional`/`attachTo` 边；
   - `PluginPart.init(init: PluginInit)` 与 `BasePlugin.init(init: PluginInit)` 共享完全相同的 `PluginInit` 类型与语义规则。

### 1.4 `@Plugin` 装饰器收口为单对象签名并拒绝抽象类

配合 `static readonly [PLUXEL_SPEC]` 承接 `forkable` / `config` / `parts`，将 `@Plugin` 统一为单一泛型对象签名：

```ts
export interface PluginOptions<B extends PluginToken = PluginToken> {
	readonly provides?: B
	readonly displayName?: string
	readonly startTimeoutMs?: number
}

export function Plugin<B extends PluginToken = typeof BasePlugin>(
	options?: PluginOptions<B>,
): <
	C extends Newable<InstanceType<B>> & {
		readonly [PLUXEL_SPEC]?: PluginSpecDeclaration
	},
>(
	ctor: C,
) => void
```

- 调用点 `@Plugin({ provides: Playwright, displayName: 'Playwright' })` 与内部 lowering 字段 `provides` 1:1 对齐；
- 省略 `provides` 时 `B` 默认为 `typeof BasePlugin`，`Newable<InstanceType<B>>` 在**编译期直接拒绝非 `BasePlugin` 类及 `abstract class`**；传入 `provides` 时继续约束 `extends B`；
- 同步在装饰器返回签名中校验 `ctor[PLUXEL_SPEC]` 合法性（例如忘了给 `{ forkable: true }` 加 `as const` 时当场在类定义处报错 `Type 'boolean' is not assignable to type 'true'`）；
- 消除位置重载与 `typeof a === 'function'` 分支，简化 `semantics.ts` 校验，并拒绝 `provides: undefined` 或非标识符表达式。

---

## 2. 类级静态契约：`static readonly [PLUXEL_SPEC]` + `pluxel lint --fix`

### 2.1 本质与硬需求边界

类级静态契约解决的是一个 TypeScript 语言层面的真实前提：**开发期通过 `@pluxel/hmr` 直接引用 `.ts` 源码（不跑 `vp pack` 生成 `.d.ts`）时，宿主装配 `plugin(MyPlugin, { config, forks })`、`MyPlugin.fork('east')`、测试 `host.start`/`config.patch` 与 `ScriptSdk.plugin(MyPlugin)` 必须开箱获得完整纯 TS 类型检查与补全**，且同时守住以下 8 项边界：

1. **纯源码零 codegen**：不依赖 `pluxel prepare` 生成磁盘 `.d.ts`（避免 CI/冷启动前置步骤、编辑滞后假报错、局部未导出测试类失效与 monorepo 路径映射脆性）；
2. **保护下游封装与静态面纯净**：其他插件 `constructor(auth: AuthPlugin)` 时不暴露 `auth.config` 或内部 Part；`AuthPlugin.` 静态点补全不混入 `$config`/`$forkable`/`configSchema` 等框架噪声；
3. **兼容抽象令牌单继承**：`class MemoryCache extends Cache` 不要求改写 `extends` 链；
4. **守住 `constructor` 纯粹性**：不在 `constructor` 混装非 DI 依赖参数；
5. **保留 `this.config.xxx` 直读**：不强迫日常读取写 `.current` 或 `this[CONFIG]`；
6. **支持 `PluginPart` 多层嵌套复合配置与键冲突检查**：无需再手写 `CompositeConfigSchema`；
7. **支持无配置插件与不可 fork 插件编译期自动拒绝**：消灭全仓 `: never` 样板，同时不误伤类型擦除态 `PluginConstructor`；
8. **兼容 `isolatedDeclarations`、Vite `?pluxel-assembly` 局部 HMR 剥离与零冗余包体**。

### 2.2 技术路线全景对比

| 方案                          | 代表写法                                                                                   | 源码直连 0 生成 | 静态面 0 噪声 / 0 冲突 | 支持内联 `v.object` | 无 `: never` & 无 `CompositeConfigSchema` | 局部测试类强类型 | 关键代价 / 结论                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------ | --------------- | ---------------------- | ------------------- | ----------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| **1. 现状**                   | `declare static readonly [CONFIG_SCHEMA]: typeof S \| CompositeConfigSchema<...> \| never` | ✅              | ✅                     | ❌                  | ❌                                        | ✅               | 导入 `/toolchain` 泄漏、双写最重、`: never` 与 `CompositeConfigSchema` 样板泛滥                                   |
| **2. 磁盘 codegen `.d.ts`**   | 只写 `this.$use.config(S)`，dev/prepare 生成 `.pluxel/types.d.ts`                          | **❌**          | ✅                     | ✅                  | ✅                                        | **❌**           | 强依赖 `prepare` 前置周期、编辑滞后给 Coding Agent 造假错、局部测试类吃不到、monorepo `declare module` 路径脆弱   |
| **3. 多个公开静态字符串属性** | `static readonly configSchema / configParts / forkable` 或 `$config / $forkable`           | ✅              | **❌**                 | ✅                  | ✅                                        | ✅               | 占类静态命名空间或导致类体 `$` 泛滥、污染 `MyPlugin.` 点补全                                                      |
| **4. 唯一 Symbol 槽（选定）** | `static readonly [PLUXEL_SPEC] = { forkable?, config?, parts? }`                           | **✅**          | **✅**                 | **✅**              | **✅**                                    | **✅**           | 唯一代价是需导入 `@pluxel/core` 的 `PLUXEL_SPEC` 并在类顶部写 1 槽；**可由 `pluxel lint --fix` 全自动补齐与同步** |

### 2.3 选定方案：`static readonly [PLUXEL_SPEC]` 完整契约

从 `@pluxel/core` 根入口导出 `PLUXEL_SPEC: unique symbol`（彻底移除 `@pluxel/core/toolchain` 的 `CONFIG_SCHEMA`），统一承接 `Plugin` 与 `PluginPart` 的类级静态结构规格：

```ts
export type PluginPartSpecDeclaration = Readonly<{
	readonly forkable?: never
	readonly config?: StandardSchemaV1
	readonly parts?: Readonly<Record<string, PluginPartClass>>
}>

export type PluginSpecDeclaration = Readonly<{
	readonly forkable?: true
	readonly config?: StandardSchemaV1
	readonly parts?: Readonly<Record<string, PluginPartClass>>
}>
```

覆盖全仓 5 种典型声明形态：

```ts
// 1. 无配置、不可 fork：零静态声明（无需 import PLUXEL_SPEC）
@Plugin({ displayName: 'Counter' })
export class CounterPlugin extends BasePlugin {}

// 2. 普通带配置插件（95%，具名或内联皆可；无需 as const）
@Plugin({ displayName: 'Auth' })
export class AuthPlugin extends BasePlugin {
	static readonly [PLUXEL_SPEC] = { config: AuthConfig }
	private readonly config = this.$use.config(AuthConfig)
}

@Plugin({ displayName: 'Worker' })
export class WorkerPlugin extends BasePlugin {
	static readonly [PLUXEL_SPEC] = {
		config: v.object({ concurrency: v.optional(v.number(), 4) }),
	}
	private readonly config = this.$use.config(WorkerPlugin[PLUXEL_SPEC].config)
}

// 3. 挂了带配置 Part 的插件（支持多层嵌套；仅列出参与配置的 Part；无需 as const）
class IngressGroupPart extends PluginPart<SearchPlugin> {
	static readonly [PLUXEL_SPEC] = {
		parts: { webhook: WebhookPart, polling: PollingPart },
	}
	private readonly webhook = this.$use.part(WebhookPart)
	private readonly polling = this.$use.part(PollingPart)
}

@Plugin({ displayName: 'Search' })
export class SearchPlugin extends BasePlugin {
	static readonly [PLUXEL_SPEC] = {
		config: SearchConfig,
		parts: { cache: CachePart, ingress: IngressGroupPart },
	}
	private readonly config = this.$use.config(SearchConfig)
	private readonly cache = this.$use.part(CachePart)
	private readonly ingress = this.$use.part(IngressGroupPart)
}

// 4. 可分叉插件（全仓极少数；含 forkable: true 时写 as const，漏写时 @Plugin 当场编译报错）
@Plugin({ provides: Playwright, displayName: 'Playwright' })
export class PlaywrightPlugin extends Playwright {
	static readonly [PLUXEL_SPEC] = {
		forkable: true,
		config: PlaywrightConfig,
	} as const
	private readonly config = this.$use.config(PlaywrightConfig)
}
```

### 2.4 编译器、类型推导与运行期不变量

1. **空类 vs 擦除态 `PluginConstructor` 精准区分**：
   - 在 [packages/core/src/plugins/types.ts](../../../packages/core/src/plugins/types.ts#L14-L17) 让 `PluginConstructor` 携带可选 `readonly [PLUXEL_SPEC]?: PluginSpecDeclaration`（具体类不允许写可选 `?`）：
     - `class CounterPlugin extends BasePlugin {}`（即使是空类）：`typeof PLUXEL_SPEC extends keyof P` 为 `false` → **严格拒绝 `config` 与 `forks`**；
     - `declare const Unannotated: PluginConstructor`（擦除态变量）：`typeof PLUXEL_SPEC extends keyof P` 为 `true` 且 `undefined extends P[typeof PLUXEL_SPEC]` 为 `true` → **自动识别为擦除态，安全回退到动态 `HostConfigDeclaration` 与允许 `forks`**；
     - 具体带 `[PLUXEL_SPEC]` 类：精确提取 `forkable`、`config` 与递归 `parts`（同时检测 owner 键与 Part 字段名重叠，给出清晰类型错误）。
2. **类级静态声明合法性矩阵与校验分工**：
   - **`abstract class` 能力令牌**：禁止声明 `[PLUXEL_SPEC]`（不可配 config，不可 fork）；
   - **`PluginPart` 子类**：仅允许 `{ config?, parts? }`，编译期与运行期均禁止 `forkable: true`；
   - **不沿原型链继承**：编译器（[semantics.ts](../../../packages/rolldown/src/compiler/semantics.ts)）与运行期（`consumePluginDefinitionCandidate`）仅读取 `Object.hasOwn(ctor, PLUXEL_SPEC)`，并逐层用 `Object.is` 核对 `ctor[PLUXEL_SPEC]` 与 lowered 树（`forkable`、`config` schema 引用、`parts` 映射）100% 一致；
   - **TS 类型层 vs 语义编译器校验分工**：`@Plugin()` 与 `PluginPartClass` 在纯 TS 层即时拦截 `forkable: boolean`（漏写 `as const`）、`PluginPart` 写 `forkable: true`、非 `StandardSchemaV1` 的 `config` 与非 `PluginPartClass` 的 `parts`；因 TS 结构子类型对类静态成员不做 excess property check，`[PLUXEL_SPEC]` 中的未知键、非 plain object schema 及非字面量表达式由语义编译器与 `pluxel lint` 显式拒绝。
3. **`ConfigSchemaSourceResolver` 扩展（[config-schema.ts](../../../packages/rolldown/src/compiler/config-schema.ts#L719-L880)）**：
   - 将类体静态成员 `ClassName[PLUXEL_SPEC].config` 纳入一等值解析与表单 `source` 渲染（同步支撑 Workbench 表单源码、`verifyStaticSecretPlacement`、`deploy-env` 分析与 `/control` 生成）；
   - 同时接受 `this.$use.config(AuthConfig)` 与 `this.$use.config(WorkerPlugin[PLUXEL_SPEC].config)`，后者自然消除内联 schema 被重复求值两次的问题。
4. **严格默认与测试内联插件**：
   - 编译期强制：凡调用 `this.$use.config(...)` 或挂载带配置 `PluginPart` 的具体类（含测试夹具内联类），必须声明匹配的 `static readonly [PLUXEL_SPEC]`；因支持内联 `{ config: v.object(...) }`，测试内联插件总行数与现状持平，且保证「未声明即无配置」100% 诚实、零例外。
5. **与 Vite `?pluxel-assembly` 局部 HMR 剥离正交**：[vite/application.ts](../../../packages/rolldown/src/vite/application.ts) 仅分析 `app.ts` 中的声明槽位，不读取类静态属性，零负面影响。

### 2.5 `pluxel lint --fix` 自动补全与防漂移规格

遵循 [工程不变量](../../DESIGN_PRINCIPLES.md#首要目标契约可读行为可观测修复可审查)（「修复只使用确定依据，提供可审查 diff」），在 `@pluxel/rolldown` 中新增/升级 `pluxel/plugin-spec-sync` 规则及确定性 `--fix`：

| 检测场景                                                                                                                | 自动 `--fix` 确定性动作                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 类调用了 `this.$use.config(Schema)` 或挂载了确定带配置的 `this.$use.part(Part)`，但缺少 `static readonly [PLUXEL_SPEC]` | 1. 若尚未导入且无局部标识符冲突，自动在 `@pluxel/core` import 中补入 `PLUXEL_SPEC`；2. 在类体顶部插入 `static readonly [PLUXEL_SPEC] = { ... }`（仅含实际存在的 `config` / `parts` 字段） |
| `this.$use.config(v.object(...))` 写了内联 schema 且类缺少 `[PLUXEL_SPEC]`                                              | 自动将内联表达式提升至 `static readonly [PLUXEL_SPEC] = { config: v.object(...) }`，并将字段初值改写为 `this.$use.config(ClassName[PLUXEL_SPEC].config)`                                  |
| 已有 `[PLUXEL_SPEC]`，但缺失新增的带配置 Part、残留已移除或无配置的 Part、或 `config` 绑定与 `$use.config(...)` 漂移    | 确定性就地同步更新 `[PLUXEL_SPEC]` 对象字面量中的 `config` 与 `parts`（保留已有的 `forkable: true` 与 `as const`）                                                                        |
| `[PLUXEL_SPEC]` 包含 `forkable: true` 但遗漏 `as const`，或遗漏 `static` / `readonly`                                   | 自动补齐 `static readonly` 与 `as const`                                                                                                                                                  |
| `[PLUXEL_SPEC]` 为空对象 `{}`（无 `forkable`、无 `config`、无带配置 `parts`）                                           | 自动移除冗余静态声明（若 `PLUXEL_SPEC` 不再被本文件引用一并清理）                                                                                                                         |
| 跨文件无法静态判定某 `Part` 是否有配置，或 `[PLUXEL_SPEC]` 初值不是直接对象字面量                                       | **仅报告清晰诊断与下一步，不盲目改写**                                                                                                                                                    |

开发者与 Coding Agent 日常只需按直觉写完 `this.$use.config(...)` 和 `this.$use.part(...)`，跑 `vp run pluxel lint --fix` 即可一键生成或同步精确、可审查的 `[PLUXEL_SPEC]` diff。

---

## 3. 静态契约与 Ref 归属模型统一

### 3.1 `workbench.define({ owner, moduleUrl, entries })` 对齐全系风格

- **现状缺陷**：[workbench/definition.ts](../../../packages/workbench/src/workbench/definition.ts#L528-L565) 目前签名为 `workbench.define(import.meta.url, entries)`，既未绑定 `owner: PluginRef<Owner>`（离线 `inspect` 必须反向追踪 `publish()`，运行期也未校验调用者所有权），又导致 `WorkbenchAttachment` 缺失 `Owner` 泛型，使 `attachment-placement` 的 `{ provider: BasePlugin }` 传错依赖插件在编译期完全漏检；同时整个 `workbench.*`（`view` / `content` / `attachment` / `action`）全系都是单对象参数，唯独 `define` 是双位置参数。
- **收敛方案**：
  - 统一为单对象入参，零构建依赖保留 `import.meta.url` 自描述能力：
    ```ts
    const PermissionsRef = definePluginRef<PermissionsPlugin>()

    export const PermissionsWorkbench = workbench.define({
    	owner: PermissionsRef,
    	moduleUrl: import.meta.url,
    	entries: {
    		manager: workbench.view<PermissionsWorkbenchApi>({
    			renderer: './ui/manager.tsx',
    			placement: {
    				kind: 'route',
    				path: '/permissions',
    				title: '权限',
    				navigation: { label: '权限' },
    			},
    		}),
    	},
    })
    ```
  - 读取 `owner.definitionAddress()` 写入元数据；`WorkbenchRegistry.publish()` 强制校验调用者 `definitionAddress` 与 `metadata.owner` 一致，并收紧仅允许在 `init()`（`isPluginInitializing`）期间调用且接入 `CorePluginLifecycleHooks.publishCommit`；
  - 将 `Owner` 泛型透传到 `WorkbenchAttachment<ProviderApi, ConsumerApi, Owner>`，使消费方的 `attachment-placement` 绑定在编译期校验 `provider: Owner`；
  - **暂不提前引入 `defineWorkbenchSpec`**：Workbench 的 `renderer` 相对路径与 MF2 producer 身份强绑定具体插件定义，目前无多插件复用同一 Workbench UI 规格的真实消费者，保持唯一默认入口。

### 3.2 `definePluginRef` 与 `defineServiceRef`：保持分立，各自补齐编译期约束

- `PluginRef<T extends BasePlugin = BasePlugin>` 服务 DI 图内零加载身份投影（`.definitionAddress()` / `.nodeAddress()` / `.forkNodeAddress(id)`）与 Commands / Permissions / Workbench / `optional` / `attachTo`；补齐 `T extends BasePlugin` 约束（[definition.ts](../../../packages/core/src/plugins/runtime/definition.ts#L627)），使误传 Service 或普通 interface 在 IDE 阶段立即报错；
- `ServiceRef<T, A extends ServiceAccess>` 保持独立服务图外能力，并在 `defineServiceRef<T>()` 与 `Context.service(ref)` 上补齐 `ServiceAccess`（`'root'` / `'owner'`）编译期守卫（详见 [platform-api-refinement.md §1.1](platform-api-refinement.md#11-serviceaccess-全链路编译期闭合wave-1)）。

---

## 4. `pluginMethodDecorator` DI 合规化与代际托管

保留 `@Cached()`、`@Memoized()` 及未来 `@RateLimit()`、`@Traced()` 等方法增强能力，彻底修正 [decoratorRuntime.ts](../../../packages/core/src/plugins/decorators/decoratorRuntime.ts) 与 [plugins/cache/src/index.ts](../../../plugins/cache/src/index.ts#L195-L250) 破坏 DI 与 caller facade 不变量的底层实现：

1. **穿透 `CallReceiver` 定位真 owner generation**：外部通过依赖调用被装饰方法时，[caller-view.ts](../../../packages/core/src/plugins/composition/caller-view.ts#L440-L453) 每次都会新建临时 `CallReceiver` 作为 `this`（且 `this.ctx` 是带 `caller` 的 `callerContext`）。Decorator runtime 绝不以 `this` 或 `this.ctx` 直接做 key，而是通过内部 `getPluginGenerationContext(this)` / `getPluginPartContext(this)` 还原当前 Plugin 或 `PluginPart` 自己的真 owner generation `Context`。
2. **按所属类 committed binding 精确解析依赖**：
   - 将 [PluginDefinitions.ts](../../../packages/core/src/plugins/runtime/PluginDefinitions.ts#L529-L545) 中的 `resolvedByRequirement` 映射留存在该 generation 状态上（不再构造完即丢弃）；
   - 同时支持装饰 `BasePlugin` 与 `PluginPart` 方法，按所属类自身声明的 `constructorRequires` / `part.requires` 校验 `depToken.definitionAddress()` 必须是必需构造依赖（不隐式挂接 `optional`），再复用该 generation 已解析的 provider generation 并通过 `createCallerGenerationView(provider, ownerCtx)` 返回缓存的 caller facade（自动遵循 `dependencyOverrides` 与 `providerDefaults`）；
   - 若所属类未在 `constructor` 声明该依赖，明确 fail-fast 报错提示补齐 constructor 依赖（同时文档注明搭配 `private readonly _cache: Cache` 或 lint 白名单避免 `noUnusedLocals` 噪声），彻底堵住隐式全局 `registry.getInstance(token)` service locator 后门。
3. **Core 托管 per-generation 方法状态槽**：`pluginMethodDecorator` 提供 `setup(provider, ownerCtx, method)` 惰性初始化钩子，状态按 `(ownerGenerationCtx, method)` 缓存并绑定到该代 `ownerCtx.effects`；**`setup` 抛错时不缓存失败态**；provider 或 consumer 换代时自动撤回释放，彻底替代手写 `WeakMap<this, ...>` 的漏命中与泄漏问题。

---

## 5. `this.ctx` 能力面精进

1. **`ctx.events.bus` 双轨分层**：[EventsService.ts](../../../packages/core/src/services/events/EventsService.ts) 将 10 个无 DI 边的宿主级全局广播方法（`on / once / many / at / when / waitFor / emit / emitAll / emitSettled / off`）收进 **`ctx.events.bus`**（保持 `this.ctx.caller ?? this.ctx` 归属语义），顶层只保留 `channel`、`group`、`bus`。
2. **`PluginContext.caller` 精确收窄**：[Context.ts](../../../packages/core/src/context/Context.ts#L33-L45) 将 `PluginContext` 上的 `readonly caller?: PluginContext` 收窄（消除 `Cache`、`Rates`、`Otel` 各自手写私有 `OwnerContext` 与 `as unknown as` 强转）。
3. **`PluginContext.signal` 暴露整代寿命信号**：在 `PluginContext` 上直接暴露只读 `readonly signal: AbortSignal`（复用已为每代创建的 `ownerInvocationSignal`），在 generation 停止/换代关闭 admission 时中止；明确与 `init.signal` 的关系——`init.signal` 为启动阶段取消信号（受 `startTimeoutMs` 超时与 `ctx.signal` 共同联动中止），`ctx.signal` 为整代运行寿命信号，消灭各插件重复手写 `private active = false` + `effects.defer` 守卫。
4. **保持不变的内建高频入口**：`ctx.fetch`、`ctx.wretch`、`ctx.fs()` 保持顶层直接形态不变，不增设无必要包装。

---

## 6. 影响范围与验证清单

### 6.1 本子提案直接影响的包与模块

| 包 / 领域                             | 关键改动                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/core`                        | `BasePlugin` / `PluginPart` 移除 `plugins` / `parts` / `configs`、遗留 `<C>` 泛型与 `PluginContextOf`，提供 `this.$use`（复用 `PluginPartsRuntime`，构造完闭闸，从 `captureCallerSurface` 排除 `$use`/`init`）与 `init(init: PluginInit)`（移除 `init-window.ts`，每 Plugin/Part 独立 `initActive`，移除 `UnmarkedConfig` 重载，保留 `ConfigHandle<S>` 私有 phantom symbol）；导出 `PLUXEL_SPEC` 并移除 `CONFIG_SCHEMA` / `CompositeConfigSchema` / `OptionalPluginBindings` / `PluginConfigs`；`@Plugin` 收口为单对象签名、`SubclassOf` 改为 `Newable` 并校验 `[PLUXEL_SPEC]`；`definePluginRef<T extends BasePlugin>()` 补约束；`pluginMethodDecorator` 改为穿透 `CallReceiver` + committed binding + generation 状态槽；`EventsService` 分离 `ctx.events.bus`；`PluginContext` 补充 `caller?: PluginContext` 与 `signal: AbortSignal` |
| `@pluxel/rolldown`                    | `semantics.ts` / `config-declarations.ts` / `config-schema.ts` / `lint/` 适配 `this.$use.config`、`this.$use.part`、`init(param)` 词法追踪（放行 `super.init(init)`）、`@Plugin({ provides })` 与 `static readonly [PLUXEL_SPEC]`（含 `ConfigSchemaSourceResolver` 解析静态槽、空对象与合法性检查、及 `pluxel lint --fix` 全自动补全同步）；更新 Lowering ABI                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `@pluxel/host` & `@pluxel/test`       | `node-declarations.ts`、`input-refs.ts` 与测试启动/配置入口切换为从 `[PLUXEL_SPEC]` 递归推导（精确区分空类与擦除态 `PluginConstructor`，保留源码直连零构建强类型）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `@pluxel/workbench`                   | `workbench.define({ owner, moduleUrl, entries })` 显式绑定 `PluginRef` 并向 `WorkbenchAttachment` 透传 `Owner` 泛型；`publish()` 校验 owner 一致与 `init()` 窗口并接入 `publishCommit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `plugins/*`、`projects/*`、模板与文档 | 随同 [target-and-address.md](target-and-address.md) 在 Wave 1 一次性迁移                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### 6.2 核心验证矩阵

1. **编译期类型测试（`.typecheck.ts`）**：
   - `@Plugin()` 贴在 `abstract class`、`static readonly [PLUXEL_SPEC] = { forkable: true }` 漏写 `as const`、`PluginPart` 写 `forkable: true`、空类 `CounterPlugin` 传 `config`/`forks`、owner 与 Part 键冲突、`init.onConfigUpdate({}, ...)`、`definePluginRef<Service>()`、`attachment-placement` 传错 `provider` 均须触发 `@ts-expect-error`；
   - 擦除态 `declare const Unannotated: PluginConstructor` 仍允许动态 `config` 与 `forks`；普通 `{ config: S }` 与 `{ config: S, parts: { ... } }` 不写 `as const` 精准推导。
2. **运行时与编译器测试**：
   - `this.$use.config/part` 在 `init()` 或业务方法误调立刻 fail-fast；`Reflect.get(depFacade, '$use')` 与 `Reflect.get(depFacade, 'init')` 不暴露；
   - `init` 参数改名、子作用域遮蔽、`super.init(init)` 继承（`OtelPlugin` 场景）、`init` 逃逸出 `init()` 窗口以及 Part A/Part B 独立窗口隔离；
   - `pluxel lint --fix` 覆盖缺失 `[PLUXEL_SPEC]` 自动补全 + 自动 import、内联 `v.object(...)` 自动提升、增删带配置 Part 同步、漏 `as const` 补齐与未知跨文件 Part 保守不改写；
   - `pluginMethodDecorator` 覆盖外部通过 `caller facade` 调用时缓存命中（穿透 `CallReceiver`）、`dependencyOverrides` / `providerDefaults` 遵循、`PluginPart` 装饰方法、缺失 constructor 依赖 fail-fast、以及 `setup` 抛错不缓存与换代自动清理；
   - `ConfigSchemaSourceResolver` 验证 `WorkerPlugin[PLUXEL_SPEC].config` 的 Workbench 表单源码渲染、`secret()` 静态校验与 `/control` 生成。
