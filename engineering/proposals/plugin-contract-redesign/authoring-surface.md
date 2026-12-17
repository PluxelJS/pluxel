# Plugin 作者面与声明契约重构提案

本提案是 [Plugin 作者面与引用契约重构](README.md) 的插件内部作者面设计：**不以“当前用得少”为由删除能力**，而是针对现有设计中的概念割裂、阶段不诚实、双写样板和 DI 契约漏洞，给出更正交、可直接落地的替代模型。

外部目标引用、fork 与地址契约见 [目标引用与地址契约](target-and-address.md)。相关现行机制见 [Plugin 系统](../../PLUGIN_SYSTEM.md)、[Core](../../CORE.md)、[Config](../../CONFIG.md)、[Toolchain](../../TOOLCHAIN.md)、[HMR](../../HMR.md) 与 [Commands](../../COMMANDS.md)。

---

## 1. 核心作者面：`BasePlugin` / `PluginPart` 阶段收口（已收敛）

### 1.1 现状的 4 处结构性不清晰

在 [BasePlugin.ts](../../../packages/core/src/plugins/composition/BasePlugin.ts) 与 [PluginPart.ts](../../../packages/core/src/plugins/composition/PluginPart.ts) 上，作者目前面对多套分散入口与隐式状态：

1. **组合入口分散且粒度不齐**：必需依赖写在 `constructor`，可选依赖/接入挂在 `this.plugins`（`optional` / `attachTo`），子部件单开一个仅含 1 个方法的 `this.parts`（`use`），配置单开一个复数命名的 `this.configs`（`use` / `onUpdate` / `get` / `patch` / `reset`）。同时 `BasePlugin<C extends PluginContext = PluginContext>` 仍留着旧版可扩 Context 时代的泛型槽位。
2. **两套重复且不同步的隐式 `init()` 窗口守卫**：`this.plugins` 与 `this.configs` 常驻在 `this` 上，TypeScript 无法阻止在普通业务方法中调用 `optional`、`attachTo` 或 `onUpdate`。Core 被迫同时维护 `state.initActive`（给 [OptionalPluginBindings.ts](../../../packages/core/src/plugins/composition/OptionalPluginBindings.ts)）和 [init-window.ts](../../../packages/core/src/plugins/composition/init-window.ts) 的 `WeakSet<Context>`（给 [ConfigUpdate.ts](../../../packages/core/src/plugins/composition/ConfigUpdate.ts)），在 `BasePlugin` 启动时两者打开时机甚至不一致（前者在 `startPluginParts` 前，后者在后）。
3. **「每类最多 1 个配置」与复数 API 外形错位**：每类（Plugin 或 Part）最多 1 个 object config 在数据模型上是合理的（保证外部 YAML 始终是扁平根对象，避免「1 个扁平、2 个嵌套」破坏 YAML 或平铺合并引发键冲突与跨字段校验失效，也与 `PluginPart` 职责分明），但 API 仍保留复数 `this.configs` 和常驻全套自写方法。
4. **`@Plugin` 位置重载语义不清**：[PluginDecorator.ts](../../../packages/core/src/plugins/decorators/PluginDecorator.ts#L52-L57) 的 `@Plugin(Playwright, { displayName })` 隐藏了首个位置参数的角色，且编译器需分别解析 1 参/2 参位置分支。

### 1.2 收敛后的四层职责边界

将 `BasePlugin` 与 `PluginPart` 的作者面按**真实生命周期阶段与可见性**正交划分，彻底移除 `this.plugins`、`this.parts`、`this.configs` 三个 `protected` getter 与 `BasePlugin<C>` 遗留泛型：

| 层级         | 载体                                 | 阶段与可见性                | 职责                                                                                                                                        |
| ------------ | ------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **必需依赖** | `constructor(dep: DepPlugin)`        | 构造期（纯 DI 必需边）      | **只放强依赖插件**，保持 100% 纯粹                                                                                                          |
| **静态组成** | `this.use`（`protected`）            | 类字段初值（静态 lowering） | `this.use.config(Schema)`（直接返回冻结快照，**保留 `this.config.xxx` 直读**）、`this.use.part(Part)`                                       |
| **启动装配** | `init(init: PluginInit)`（局部形参） | 仅 `init()` 执行期          | `init.signal`、`init.optional(Ref)`、`init.attachTo(Ref, setup)`、`init.onConfigUpdate(this.config, fn)`、`init.configControl(this.config)` |
| **运行能力** | `this.ctx`（`public`，可透传）       | 全代际                      | `logger`、`effects`、`events`、`service(...)`、`fs`、`state`、`vault`、`wretch`、`fetch`                                                    |

典型写法对照：

```ts
@Plugin({ displayName: 'Search' })
export class SearchPlugin extends BasePlugin {
	// 1. 类字段期（100% 构造期静态 lowering，统一归口到 this.use）
	private readonly config = this.use.config(SearchConfig)
	private readonly cache = this.use.part(CachePart)
	private configControl?: ConfigControl<typeof SearchConfig>

	// 2. 必需依赖（100% 纯粹的 DI 必需边）
	constructor(private readonly db: DbPlugin) {
		super()
	}

	// 3. 启动期装配（与 attachTo(p, ctx) / KeyedReconciler(id, spec, itemCtx) 统一上下文参数）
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

1. **为什么不把 `optional` / `attachTo` / `onConfigUpdate` 挂在 `this.ctx` 上**：
   - `BasePlugin.ctx` 是 `public` 且到处透传的运行期能力总线（传给 `createKeyedReconciler`、外部 helper 函数、`attachTo` 回调的 `PluginAttachmentContext`）。而 `optional` / `attachTo` 必须被编译器静态提取到 DI 图和 `optionalPeerDependencies`：挂在 `ctx` 上会导致 helper 中写 `ctx.optional(Ref)` 无法归属、外部和子回调处处补全出非法方法，也违背 Context 作为「与图声明解耦的运行期能力内核」的边界。
   - 放进一次性 `init(init: PluginInit)` 参数后，业务方法、constructor、helper、`attachTo` 回调里根本拿不到 `init`，**类型系统本身封死阶段误用**，两套隐式 `init-window` 状态机合二为一，且与 `attachTo(p, ctx)` / `KeyedReconciler(id, spec, itemCtx)` 的 `.signal` 风格完全统一（不需使用时仍可直接写无参 `protected override init() {}`）。
2. **为什么不把 `this.parts.use` 简单合并为 `this.plugins.part`**：
   - `PluginPart` 明确不是 DI 图里的独立 Plugin，挂在 `this.plugins` 命名不诚实；且把字段期 `part()` 和 `init()` 期 `optional/attachTo` 混在同一对象上仍会保留阶段混淆与双套 `init-window`。
3. **为什么不把 `Config` 塞进 `constructor` 或改造成 `this.config.current` 句柄**：
   - **否决 `this.config.current`**：绝大多数插件并不做配置热更新，强制每次读写多一层 `.current` 会普遍拉低直读体验；
   - **否决 `constructor(config: Config<typeof S>)`**：会破坏 Pluxel「`constructor` = 纯粹 DI 必需插件依赖图」的核心心智模型，把运行期值表达式挤进纯类型位置 `typeof`（禁止内联 schema、增加编译器特例），而且仍无法覆盖挂了带配置 `PluginPart` 的插件。
4. **配置热更新与自读写契约保持 100% 能力无损**：
   - [ConfigUpdate.ts](../../../packages/core/src/plugins/composition/ConfigUpdate.ts) 的 children-before-owner 通知顺序、全切片监听器完整性检查、统一提交推进 `appliedRevision` 与原地更新字段语义原样保留；
   - 极少数需要运行期 `get / patch / reset` 的插件，通过 `init.configControl(this.config)` 拿强类型 `ConfigControl<S>` 句柄，之后调用 `patch` / `reset` / `get` **不再重复回传 `this.config`**，也不再向 95% 只读插件的 `BasePlugin` 补全暴露这批方法。

### 1.4 `@Plugin` 装饰器收口为单对象签名（已收敛）

配合 [target-and-address.md §3.1](target-and-address.md#31-声明可分叉static-readonly-forkable--true) 将 `forkable` 迁至 `static readonly forkable = true`，将 `@Plugin` 统一为单一泛型对象签名：

```ts
export interface PluginOptions<B extends PluginToken = PluginToken> {
	readonly provides?: B
	readonly displayName?: string
	readonly startTimeoutMs?: number
}

export function Plugin<B extends PluginToken = typeof BasePlugin>(
	options?: PluginOptions<B>,
): <C extends SubclassOf<B>>(ctor: C) => void
```

- 调用点 `@Plugin({ provides: Playwright, displayName: 'Playwright' })` 与内部 lowering / declaration 字段 `provides` 1:1 对齐；
- 省略 `provides` 时 `B` 默认为 `typeof BasePlugin`，普通 `@Plugin()` 也在编译期拒绝非 `BasePlugin` 类；传入 `provides` 时继续约束 `extends B`；
- 消除位置重载与 `typeof a === 'function'` 运行时分支，简化 `semantics.ts` 的 AST 校验。

---

## 2. 配置静态契约：`static readonly configSchema` + `static readonly configParts`（已收敛）

### 2.1 本质与硬需求边界

原 `declare static readonly [CONFIG_SCHEMA]` 在运行期**零处读取**（Core 校验、Host 合并、Workbench 表单、`/control` SDK 均直接消费编译期 lowering 的真实 schema），它 100% 只服务于一件事：**开发期通过 `@pluxel/hmr` 直接引用 `.ts` 源码（不跑 `vp pack` 生成 `.d.ts`）时，宿主装配 `plugin(MyPlugin, { config: ... })`（及测试 `host.start` / `config.patch`）获得纯 TypeScript 静态类型检查与补全**（字段拼写、`fromEnv`/`fromFile`/`fromSecret` 格式匹配、`secret()` 防明文、无配置类拒绝 `config`）。

此前代价高，并非“提供类型提示”本身代价高，而是把「纯类型 `declare` 镜像」和「运行期声明」拆成两份不相连的事实，进而堆出了 `/toolchain` 私有 symbol 泄漏、`CompositeConfigSchema` 手写映射、无配置 `: never` 以及近百行防漂移 AST 校验。同时它必须遵守以下 8 项边界：

1. **源码直连 0 构建产物**：纯 TS 类型检查（IDE、`tsgo`、`vp run verify:typecheck`）直接生效；
2. **保护下游封装**：其他插件 `constructor(private readonly auth: AuthPlugin)` 时，`this.auth.` 补全绝不露出 `auth.config` 或内部 Part；
3. **兼容抽象令牌单继承**：`class MemoryCache extends Cache` 不能要求重写 `extends` 链；
4. **守住 `constructor` 纯粹性**：不在 `constructor` 里混装非 DI 依赖参数；
5. **保留 `this.config.xxx` 直读**：不强迫日常读取写 `this.config.current.xxx` 或 `this[CONFIG].xxx`；
6. **支持 `PluginPart` 多层嵌套复合配置**：推导嵌套键并拒绝 owner 键与 Part 字段名冲突；
7. **支持无配置插件拒绝传 `config`**（理想情况下无需每个无配置插件手写 `: never`）；
8. **兼容 `isolatedDeclarations: true`、Vite `?pluxel-assembly` 局部 HMR 剥离与零冗余包体**。

### 2.2 7 种技术实现全景对比

下面穷举 TypeScript + Pluxel 工具链下所有技术上可行的实现路线，逐一拆解能力与真实代价：

| 方案                                    | 代表写法                                                                                                                                      | 源码直连 0 生成 | 保护下游封装                                                      | `this.config.x` 直读        | 支持内联 `v.object` | Part 复合配置自动推导                                                           | 无配置零 `: never`                   | 兼容 `isolatedDeclarations`                                   | 关键代价 / 死穴                                                                                                                                    |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------- | --------------------------- | ------------------- | ------------------------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 现状（符号类型声明）**             | `declare static readonly [CONFIG_SCHEMA]: typeof S` + `this.use.config(S)`                                                                    | ✅              | ✅                                                                | ✅                          | ❌                  | ❌（手写 `CompositeConfigSchema`）                                              | ❌（须手写 `: never`）               | ✅                                                            | 导入 `/toolchain` 泄漏、双写最重、近百行 AST 漂移校验                                                                                              |
| **1'. 符号收正（移入 `@pluxel/core`）** | 同上，仅将 `CONFIG_SCHEMA` 移出 `/toolchain`                                                                                                  | ✅              | ✅                                                                | ✅                          | ❌                  | ❌（仍须手写 `CompositeConfigSchema`）                                          | ❌（须手写 `: never`）               | ✅                                                            | 仅消除 `/toolchain` 泄漏，双写、`: never` 与 `CompositeConfigSchema` 样板全在                                                                      |
| **2. 运行期静态字段（主推）**           | `static readonly configSchema = S`（+ 有 Part 时 `static readonly configParts = { ... } as const`）+ `this.use.config(MyPlugin.configSchema)` | ✅              | ✅                                                                | ✅                          | ✅                  | **部分自动**（声明 `configParts` 后递归自动推导，删掉 `CompositeConfigSchema`） | **✅**（严格默认：未声明即 `never`） | ⚠️ 内联表达式在开启 `isolatedDeclarations` 的包里需具名或注解 | 仍有静态+实例两行；占保留静态名 `configSchema`/`configParts`；测试内联插件需决定是否放宽                                                           |
| **3. 纯静态单写（不写实例字段）**       | 只写 `static readonly configSchema = S`                                                                                                       | ✅              | ✅                                                                | ❌                          | ✅                  | ✅                                                                              | ✅                                   | 同方案 2                                                      | **TS 硬限制**：实例方法里 `this.constructor` 类型是 `Function`，无法自动把 `static` 推导给 `this.config`；每次读都要写 `this.readConfig(MyPlugin)` |
| **4. 公开 `unique symbol` 实例字段**    | `readonly [CONFIG] = this.use.config(S)`                                                                                                      | ✅              | ✅（点补全隐藏 + caller-view 屏蔽）                               | ❌（须写 `this[CONFIG].x`） | ✅                  | ❌（Part 仍是 `private`）                                                       | ✅                                   | ❌（公开字段调用初值在 `isolatedDeclarations` 下须注解）      | 类内部写 `this[CONFIG].x` 极难用；仍要导入 symbol 且解不掉 Part                                                                                    |
| **5. 公开 `readonly` 实例字段**         | `readonly config = this.use.config(S)` + `readonly cache = this.use.part(CachePart)`                                                          | ✅              | **❌ 破裂**（下游 `this.auth.config` / `this.auth.cache` 全暴露） | ✅                          | ✅                  | ✅（全自动从实例类型递归扫描）                                                  | ✅                                   | ❌（公开字段在 `isolatedDeclarations` 下须手写返回类型）      | **致命伤**：破坏下游封装，逼所有消费方写 `PluginView<Auth>`，或类型可见运行期报错                                                                  |
| **6. 构造器注入**                       | `constructor(private readonly config: Config<typeof S>)`                                                                                      | ✅              | ✅                                                                | ✅                          | ❌                  | ❌（Part 无法进 constructor）                                                   | ✅（无 Part 时）                     | ✅                                                            | 污染 `constructor` 纯 DI 语义；schema 落入类型位置 `typeof`；有 Part 仍要回退静态声明                                                              |
| **7. 工具链生成 / TS Server Plugin**    | 只写 `private readonly config = this.use.config(S)`，靠插件或生成 `.pluxel/types/*.d.ts`                                                      | **❌ 违背前提** | ✅                                                                | ✅                          | ✅                  | ✅                                                                              | ✅                                   | ✅                                                            | `tsgo` 不支持传统 TS Server plugin；生成 `.d.ts` 带来缓存滞后、编辑抖动与非纯源码依赖                                                              |

### 2.3 选定方案：方案 2（`static readonly configSchema` + `static readonly configParts`）

排除存在硬伤的方案 3～7 后，**最终选定方案 2**，与 [target-and-address.md](target-and-address.md#31-声明可分叉static-readonly-forkable--true) 的 `static readonly forkable = true` 构成全仓统一的类级静态契约语法：

```ts
// 无配置插件：零配置样板，plugin(CounterPlugin, { config: ... }) 编译期自动拒绝
@Plugin({ displayName: 'Counter' })
export class CounterPlugin extends BasePlugin {}

// 普通带配置插件（具名常量或直接内联均可）
@Plugin({ displayName: 'Auth' })
export class AuthPlugin extends BasePlugin {
	static readonly configSchema = AuthConfig
	private readonly config = this.use.config(AuthPlugin.configSchema)
}

@Plugin({ displayName: 'Worker' })
export class WorkerPlugin extends BasePlugin {
	static readonly configSchema = v.object({
		concurrency: v.optional(v.number(), 4),
	})
	private readonly config = this.use.config(WorkerPlugin.configSchema)
}

// 挂了带配置 Part 的插件：递归推导嵌套配置，彻底删除 CompositeConfigSchema
class CachePart extends PluginPart<SearchPlugin> {
	static readonly configSchema = CacheConfig
	private readonly config = this.use.config(CachePart.configSchema)
}

@Plugin({ displayName: 'Search' })
export class SearchPlugin extends BasePlugin {
	static readonly configSchema = SearchConfig
	static readonly configParts = { cache: CachePart, retry: RetryPart } as const

	private readonly config = this.use.config(SearchPlugin.configSchema)
	private readonly cache = this.use.part(CachePart)
	private readonly retry = this.use.part(RetryPart)
}
```

**关键工程规则与收益**：

1. **彻底移除旧补丁栈**：删除 `@pluxel/core/toolchain` 的 `CONFIG_SCHEMA`、删除 `CompositeConfigSchema`、删除无配置插件的 `: never`，并将 [config-schema.ts](../../../packages/rolldown/src/compiler/config-schema.ts) 的复杂 `typeof` 镜像校验大幅收简；schema 本来就要进运行期校验，挂在 `static readonly configSchema` 上 **0 字节额外包体**，且 `consumePluginDefinitionCandidate` 可直接做 `ctor.configSchema === lowered.schema` 与 `configParts` 一致性核对。
2. **严格默认（省略即无配置）**：只要类体调用了 `this.use.config(...)` 或挂了带配置的 Part，`pluxel lint` 与编译期语义分析强制要求声明对应的 `static readonly configSchema` / `static readonly configParts`（提供 `pluxel lint --fix` 自动同步）。由此，未声明 `configSchema`/`configParts` 的类在 `@pluxel/host` 的 `plugin(P, { config })` 中默认推导为 `never`，全仓消灭 `: never`；同时可顺手把 `@pluxel/test` 的 `host.start(P, { initialConfig })` 与 `host.config.patch(P, ...)` 一起接入同一套强类型推导。
3. **键冲突报错时机**：编译期语义分析 + `pluxel lint` 在插件类声明处直接报 owner 键与 Part 键冲突，`@pluxel/host` 的 `ConfigDeclarationInput` 在装配消费处也会标出冲突。
4. **`isolatedDeclarations: true` 约束**：插件包默认不开 `isolatedDeclarations`，可直接内联 `static readonly configSchema = v.object(...)`；开启 `isolatedDeclarations: true` 的框架包按常规引用具名导出 schema 或补显式注解即可。
5. **与 Vite 局部 HMR 剥离正交**：[application.ts](../../../packages/rolldown/src/vite/application.ts) 仅按 `plugin(P, options)` 参数剥离装配导入，不读取类的静态属性，对 `?pluxel-assembly` 局部 HMR 零负面影响。

> 方案 1'（仅把 `CONFIG_SCHEMA` 移出 `/toolchain` 到 `@pluxel/core`）因保留全部双写、`: never`、`CompositeConfigSchema` 与 AST 镜像校验成本，本轮不采用。

---

## 3. 静态契约与 Ref 归属模型统一（已收敛方向）

### 3.1 `workbench.define(PluginRef, ...)` 对齐 Commands / Permissions

- **现状**：Commands（[ReportStudio.commands.ts](../../../projects/plugin-host/src/showcase/ReportStudio.commands.ts)）和 Permissions（[PermissionsShowcase.permissions.ts](../../../projects/plugin-host/src/showcase/PermissionsShowcase.permissions.ts)）已经统一为「独立契约文件 + `definePluginRef<T>()` 显式绑定归属」，而 [workbench/definition.ts](../../../packages/workbench/src/workbench/definition.ts) 仍未绑定 `PluginRef`，导致离线 `inspect` 必须沿插件里的 `publish()` 调用反向追踪定义文件（见 [TOOLCHAIN.md](../../TOOLCHAIN.md#offline-plugin-inspection)）。
- **收敛方案**：
  - 与 [target-and-address.md §3.4](target-and-address.md#34-全系统-5-类-api-输入边界矩阵) 对齐，`workbench.define(PluginRef, { ... })` 显式绑定归属并在 `publish()` 时校验调用者与 `PluginRef` 定义地址一致；
  - 若存在“多插件复用同一套 Workbench UI 规格”的场景，可参照 Commands 的 `defineCommandSpec` + `definePluginCommands(Ref, ...)` 模式，保留无归属的规格定义辅助函数，默认入口则要求显式绑定 `PluginRef`。

### 3.2 `definePluginRef` 与 `defineServiceRef`：保持分立，补齐编译前类型约束

- 结合 [target-and-address.md §3.2](target-and-address.md#32-全系同构的方法面definitionaddress--nodeaddress--forkforkid)：`PluginRef<T>` 升级为带 `.definitionAddress()` / `.nodeAddress()` / `.fork(forkId)` 的全系同构零加载引用，服务跨包装配、Commands、Permissions、Workbench、`optional` 与 `attachTo`；而 `ServiceRef<T>` 只服务 `ctx.service(ref)` 且带 `ServiceAccess`，没有节点和 fork 语义。
- **收敛方案**：**不合并为单一 `defineRef<T>()`**，保持两个明确概念，但为 [definition.ts](../../../packages/core/src/plugins/runtime/definition.ts#L627) 补上 **`definePluginRef<T extends BasePlugin>()`** 约束（全仓实际调用均满足 `extends BasePlugin`），使误传 Service 或普通 interface 在 IDE 阶段立即报错而非等到编译期。

---

## 4. `pluginMethodDecorator` DI 合规化与代际托管（已收敛）

保留 `@Cached()`、`@Memoized()` 及未来 `@RateLimit()`、`@Traced()` 等方法增强能力，修正 [decoratorRuntime.ts](../../../packages/core/src/plugins/decorators/decoratorRuntime.ts) 破坏 DI 不变量的底层实现：

1. **按节点 committed binding 解析依赖**：替换全局 `registry.getInstance(token)`，在 `PluginService` 提供按 `(consumerCtx, depToken)` 读取该节点已提交依赖绑定的内部入口——自动遵循 `dependencyOverrides` 并复用当前代 caller facade；若消费方未在 `constructor` 声明该依赖，明确 fail-fast 报错提示补齐 constructor 依赖，堵住隐式 service locator 后门。
2. **Core 托管 per-generation 方法状态槽**：`pluginMethodDecorator` 提供 `setup(provider, ownerCtx, method)` 惰性初始化钩子，状态按 `(generation, method)` 缓存并绑定到该代 `ctx.effects`，provider 或 consumer 换代时自动撤回释放，替代 [plugins/cache/src/index.ts](../../../plugins/cache/src/index.ts#L198-L206) 里手写闭包 `WeakMap` 的易漏模式，同时也便于后续衔接标准装饰器演进。

---

## 5. `ctx.events.bus` 分离（已收敛；保留 `ctx.fetch` / `ctx.wretch` / `ctx.fs()` 不变）

- **`ctx.events` 双轨分层**：[EventsService.ts](../../../packages/core/src/services/events/EventsService.ts) 当前将强拓扑的提供方通道（`channel` / `group`）与 10 个无 DI 边的宿主级全局广播方法（`on / once / many / at / when / waitFor / emit / emitAll / emitSettled / off`）平铺在同一对象上。将全局广播收进 **`ctx.events.bus`**（保留全部能力：`ctx.events.bus.emit(...)` / `.on(...)`），使 `ctx.events` 顶层只保留 `channel`、`group`、`bus`，调用点语义和 IDE 补全立刻分明。
- **不作无必要破坏的内建能力**：[Context.ts](../../../packages/core/src/context/Context.ts#L33-L45) 上的 **`ctx.fetch`、`ctx.wretch`、`ctx.fs()` 保持现状不变**，保留最直接的调用手感和现有生态兼容性。

---

## 6. 影响范围与待最终拍板项

### 6.1 与外部引用提案的协同落地清单

| 包 / 领域                             | 本提案关键改动                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/core`                        | `BasePlugin` / `PluginPart` 移除 `plugins` / `parts` / `configs` 与冗余 `<C>` 泛型，提供 `this.use`（`config` / `part`）与 `init(init: PluginInit)`（`signal` / `optional` / `attachTo` / `onConfigUpdate` / `configControl`）；合并消灭 `state.initActive` 与 `init-window.ts`；`@Plugin` 收口为单对象签名；`definePluginRef<T extends BasePlugin>()` 补约束；`pluginMethodDecorator` 改为节点 committed binding + generation 状态槽；`EventsService` 将全局广播收进 `ctx.events.bus`；移除 `CONFIG_SCHEMA` 与 `CompositeConfigSchema`，在 `consumePluginDefinitionCandidate` 核对 `static readonly configSchema` / `configParts` |
| `@pluxel/rolldown`                    | `semantics.ts` / `config-declarations.ts` / `config-schema.ts` / `lint/rules/` 同步适配 `this.use.config`、`this.use.part`、`init(param)` 的 `optional/attachTo`、`@Plugin({ provides })` 以及 `static readonly configSchema` / `configParts` 严格规则与 `--fix`；更新 lowering ABI                                                                                                                                                                                                                                                                                                                                                |
| `@pluxel/host` & `@pluxel/test`       | `node-declarations.ts`、`input-refs.ts` 与测试启动/配置入口切换为从 `static readonly configSchema` / `configParts` 递归推导（省略默认 `never`，保留源码直连零构建提示）                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `@pluxel/workbench`                   | `workbench.define(PluginRef, ...)` 显式绑定归属，`publish()` 校验 owner 一致，简化离线源码归属追踪                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `plugins/*`、`projects/*`、模板与文档 | 随同 [target-and-address.md](target-and-address.md) 在同一 breaking release 一次性迁移                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

### 6.2 后续进入实现前可继续细化的探索点

本提案核心方向已收敛，留待后续实施前或进一步探索时确认两处细节：

1. **Workbench 规格复用形态（第 3.1 节）**：`workbench.define(PluginRef, ...)` 是否需要同步保留无归属的规格辅助函数以支持多插件复用同一 UI 定义，还是先仅提供绑定 `PluginRef` 的单一入口。
2. **测试内联插件与 `static readonly configSchema` 的 ergonomics（第 2.3 节）**：评估测试夹具里快速声明未导出临时配置插件时，是否完全走统一严格规则（配 `lint --fix` 自动补齐）或在测试辅助层提供更顺手的写法。
