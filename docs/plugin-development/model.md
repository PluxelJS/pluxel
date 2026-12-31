---
title: 插件依赖与组成
description: 掌握 Pluxel 中的必需依赖、可选集成、拓扑关系与生命周期行为。
---

在复杂的应用中，一个功能模块往往需要与其他模块协作。Pluxel 提供了声明式的依赖管理机制：框架根据构造函数参数与显式引用构建依赖拓扑图，自动安排启动顺序、注入实例，并在依赖项更新或卸载时协调下游状态。

## 插件之间怎样协作

根据谁拥有状态和资源，选择对应的声明。跨包引用还需同步填写必需或可选 peer。[源码与清单对照示例](../development/plugin-package.md#声明插件与依赖)

| 组成方式                 | 适用场景                                                   | 声明方式                          |
| ------------------------ | ---------------------------------------------------------- | --------------------------------- |
| **必需依赖（Required）** | 缺少提供方功能便无法运行                                   | 构造函数参数 + 强类型值导入       |
| **可选依赖**             | 初始化时根据提供方构造本代状态，提供方变化时随之重建       | `const dep = setup.optional(Ref)` |
| **可选接入**             | 向运行中的提供方注册、订阅，消费方可持续运行               | `setup.attachTo(Ref, cb)`         |
| **子部件（PluginPart）** | 属于当前插件的内部实现，需要独立配置或资源，但随父插件启停 | `this.$use.part(MyPart)`          |

<span id="required-dependency"></span>

## 必需依赖（Required Dependency）

如果一个插件离开另一个插件就无法完成自身核心业务，请通过构造函数声明必需依赖。提供能力的插件称为**提供方（Provider）**，发起调用的插件称为**消费方（Consumer）**。

在消费方中直接值导入提供方插件的类，并作为构造函数参数声明：

```ts twoslash
// @filename: accounts.ts
import { BasePlugin, Plugin } from '@pluxel/core'

@Plugin({ displayName: 'Accounts' })
export class AccountsPlugin extends BasePlugin {
	listInvoices(): readonly string[] {
		return ['inv_001', 'inv_002']
	}
}

// @filename: billing.ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { AccountsPlugin } from './accounts.ts'

@Plugin({ displayName: 'Billing' })
export class BillingPlugin extends BasePlugin {
	// 在构造函数参数中声明依赖，框架自动注入对应实例
	constructor(private readonly accounts: AccountsPlugin) {
		super()
	}

	listInvoices() {
		return this.accounts.listInvoices()
	}
}
```

在实际多包工程中，通常从提供方包的公共入口导入：

```ts
import { AccountsPlugin } from '@acme/accounts'
```

### 启动顺序与故障传播

当宿主启动 `BillingPlugin` 时，框架会解析依赖图，确保 `AccountsPlugin` 先完成初始化并就绪。如果 `AccountsPlugin` 启动失败，`BillingPlugin` 将处于被阻塞（Blocked）状态，等待上游修复；但与它们无关的其他独立插件仍会正常启动。

### 代理视图机制与写法限制

框架注入到消费方构造函数中的不是裸实例，而是按每次调用切换 `this` 接收者的**代理视图（Facade）**。它使提供方无需在方法参数里透传上下文，即可自动获知调用方身份（`ctx.caller`）以隔离缓存、限流与日志归属，执行并发准入控制，并在任一方停止或热重载后立即撤回旧引用。

为保证代理视图能正确重绑 `this` 并保持稳定的属性结构，Plugin 继承链需遵守三条写法约束（普通辅助类不受此限制）：

> [!NOTE]
> **语法限制**
>
> 1. **使用 TypeScript `private` 代替 JS `#private`**：原生实例私有字段（`#field`）会做严格品牌检查，代理视图无法穿透（`plugin_caller_view_private_brand_unsupported`）。内部状态请使用常规 `private` 修饰。
> 2. **方法统一声明为原型方法，不用函数值实例字段**：箭头函数字段（如 `handler = () => {}`）或 `.bind(this)` 字段在构造时即锁死 `this` 指向原始实例，会绕过代理视图（无论 `public` 或 `private`，均报 `plugin_caller_view_callable_field_unsupported`）。类方法请直接写成标准原型方法 `method() {}`，事件回调可写在 `init()` 或方法体内部。
> 3. **显式初始化实例字段**：实例属性请在类定义中声明并赋初值，不要只使用纯类型 `declare field` 占位或在运行时动态挂载对外字段（`plugin_caller_view_declared_field_unsupported`）。

## 可选依赖与可选接入

`PluginRef` 表示静态插件身份。用模块顶层未导出的 `const` 声明 `definePluginRef<T>()`，类型参数可引用同模块的 Plugin 类，跨文件时直接用 `import type` 具名导入。用它[声明命令和权限归属](./contracts.md#只导入插件契约)不会创建运行时依赖。

`setup.optional` 和 `setup.attachTo` 只观察已装配且运行的具体 Plugin 默认节点。提供方可以缺席，宿主不会因为这条引用自动安装或启动它。

```ts twoslash
// @filename: audit.ts
import { BasePlugin } from '@pluxel/core'

export declare class AuditPlugin extends BasePlugin {
	openSession(): { record(value: string): void; dispose(): void }
	registerSource(name: string): () => void
}

// @filename: orders.ts
import type { AuditPlugin } from './audit.ts'
import { BasePlugin, definePluginRef, Plugin, type PluginInit } from '@pluxel/core'

const Audit = definePluginRef<AuditPlugin>()

@Plugin()
export class Ledger extends BasePlugin {
	private session?: ReturnType<AuditPlugin['openSession']>

	protected override init(setup: PluginInit): void {
		const audit = setup.optional(Audit)
		if (audit) {
			this.session = audit.openSession()
			this.ctx.effects.own(this.session)
		}
	}

	record(invoice: string) {
		this.session?.record(invoice)
	}
}

@Plugin()
export class Orders extends BasePlugin {
	protected override init(setup: PluginInit): void {
		setup.attachTo(Audit, (audit) => audit.registerSource('orders'))
	}
}
```

`Ledger` 在 `init(setup)` 同步得到 `AuditPlugin | undefined`。Audit 上线、下线或换代时，Core 重建 Ledger 及其必需下游。Audit 持续缺席时重试启动，Ledger 保持原实例。`setup.optional` 在 `init()` 顶层作为 `const` 初值或单独语句使用。

`Orders` 的注册在双方都通过宿主就绪检查后执行。任一方退出时，Core 等待本次接入清理完毕。Audit 回来后重新注册，Orders 与它的下游继续使用原实例。直接在 `init()` 顶层调用 `setup.attachTo`，传入同步内联回调。可返回清理函数、`Disposable` / `AsyncDisposable` / 带 `dispose()` 的对象，或用第二个参数 `ctx` 登记多项资源。清理可以异步。同一对实例的 setup 失败后会回收已经登记的资源，生命周期报告记录目标、声明位置与原因，双方仍可运行。若旧注册超过宿主的清理时限，报告会记录失败。旧注册仍在回收时，新一代尝试接入也会报告冲突，避免同时持有两份注册。

### 接入回调里的 Context

`setup.attachTo(Ref, (provider, ctx) => …)` 中的 `ctx.parent` 是声明所在 Plugin 或 Part 的 `this.ctx`。`ctx.effects`、事件订阅和经 `provider` 发出的调用归本次接入，`ctx.signal` 在任一方退出时触发。清理函数仍可以向旧提供方撤回注册，清理结束后旧视图失效。

`ctx.service(Service)` 依服务本身的契约工作。按 generation 安装的服务与父级共享，按 owner 提供的服务取得本次接入的视图。HTTP 路由仍在插件初始化时声明并由宿主发布，Workbench 条目由所属 Plugin 发布。一个插件既需要在初始化时读取某个提供方，又需要向它登记资源时，可以在 `init()` 顶层分别声明两项。此时 `setup.optional` 仍会触发整代重建，只做注册时单独写 `setup.attachTo` 就够了。

## 抽象令牌与可替换实现（Abstract Plugin）

当多个插件提供同一套领域接口、而应用只需按环境或策略**选用其中一个实现**（例如切换内存缓存与 Redis 缓存，或切换不同认证后端）时，可以定义继承自 `BasePlugin` 的抽象类作为依赖令牌，由具体实现通过 `@Plugin({ provides: AbstractToken })` 声明提供关系：

```ts no-twoslash
// @filename: storage.ts
import { BasePlugin } from '@pluxel/core'

export abstract class ObjectStorage extends BasePlugin {
	abstract get(key: string): Promise<string | undefined>
}

// @filename: memory-storage.ts
import { Plugin } from '@pluxel/core'
import { ObjectStorage } from './storage.ts'

@Plugin({ provides: ObjectStorage, displayName: 'Memory Storage' })
export class MemoryStoragePlugin extends ObjectStorage {
	private readonly store = new Map<string, string>()

	override async get(key: string) {
		return this.store.get(key)
	}
}

// @filename: reports.ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { ObjectStorage } from './storage.ts'

@Plugin({ displayName: 'Reports' })
export class ReportsPlugin extends BasePlugin {
	// 消费方只依赖抽象令牌，由宿主装配决定实际注入哪个实现
	constructor(private readonly storage: ObjectStorage) {
		super()
	}
}
```

抽象令牌保留了必需依赖的全部保障（启动顺序、强类型检查与代理视图失效保护）；应用通过 `policy.providerDefaults` 或节点级 `dependencyOverrides` 指定默认实现与按节点覆写，详见[宿主配置中的插件装配与地址选择](../host/configuration.md#应用入口)。

## 架构选型与组合模式

从运行机制上看，跨插件协作直接取决于**依赖拓扑是否封闭已知**与**能否接受某一方上下线时联动重启另一方**。在实际工程中决定谁依赖谁、何时留在单包用 `setup.attachTo`、何时才拆桥接包或能力总线，还需结合契约稳定性、变更成本、运行时依赖传播与多消费面需求综合权衡，详见[插件架构与依赖选型](./architecture.md)。

| 协作模式                             | 依赖方向                 | 扩展/提供方启停或热更的影响              | 类型来源                          | 适用场景                                                              |
| ------------------------------------ | ------------------------ | ---------------------------------------- | --------------------------------- | --------------------------------------------------------------------- |
| **必需依赖（Required）**             | 消费方 → 提供方          | 消费方停止或进入阻塞                     | 值导入具体插件类                  | 缺之不可的核心能力（订单 → 账户）                                     |
| **可选依赖（Optional）**             | 消费方 → 提供方（弱）    | **消费方及其下游重启**，缺失时可降级运行 | `import type` + `definePluginRef` | 已知有限增强点，且能接受联动重启（如按已装配的后端构造渲染器）        |
| **可选接入（attachTo）**             | 贡献方 → 已知中心        | 中心变化时只撤回或重建本次注册           | `import type` + `definePluginRef` | 聊天指令、订阅、路由表贡献                                            |
| **抽象令牌多态**                     | 消费方 → 抽象基类        | 切换或重启当前实现时消费方重启           | 导入抽象基类                      | 1 对 1 可替换后端（缓存、存储、鉴权策略）                             |
| **桥接插件（Bridge）**               | 桥接 → 双方              | 仅桥接插件重启或阻塞，原双方不受影响     | 值导入双方插件类                  | 两个既有插件互不知晓时的胶合                                          |
| **中心注册表 + `declare module`**    | 扩展 → 中心；业务 → 中心 | **仅该扩展注销，中心与其他插件不重启**   | `declare module` 类型增广         | 开放式 1 对 N 动态扩展（Chatbot 平台适配器、通知渠道、模型 Provider） |
| **全局广播事件（`ctx.events.bus`）** | 无 DI 边                 | 互不影响                                 | `declare module '@pluxel/core'`   | 纯松耦合异步通知，无需查询或持有对方能力，见[事件通知](./events.md)   |

### 常规静态组合

- **基础调用**：消费方直接必需依赖提供方（例如订单依赖账户服务）。
- **封闭聚合**：当数据源集合有限且已知、且聚合插件允许随任一数据源变化而整体重建状态时，可以让聚合插件可选依赖各个数据源（例如系统监控插件通过多次 `setup.optional()` 接入 CPU、内存与磁盘采样插件）。
- **解耦桥接**：当系统已存在 `OrdersPlugin` 与 `AuditPlugin` 且双方互不知晓时，可编写独立的桥接插件 `OrdersAuditBridgePlugin`，在构造函数中同时必需依赖双方，把订单事件接入审计服务；原双方无需感知对方，各自启停时只影响桥接插件。

<span id="registry-pattern"></span>

### 中心注册表与 `declare module`（开放式动态扩展）

当架构属于 **1 对 N 的开放式扩展**（例如 Chatbot 接入 Telegram / Discord / OneBot 等平台适配器，或统一网关接入多个模型与通知渠道）时，不应让中心插件或业务插件去直接（或可选）依赖具体扩展插件。正确的做法是**反转依赖方向**：

- **中心插件（Registry / Hub）**维护运行时注册表与通用协议，并导出一个可供增广的类型字典接口；
- **具体扩展插件**必需依赖中心插件，在 `init()` 中向中心注册自身并返回注销函数，同时通过 `declare module` 扩展中心的类型字典；
- **业务插件**只必需依赖中心插件；需要访问某扩展的专有类型或能力时，仅引入类型声明（不写构造函数依赖，也不用 `definePluginRef`），运行期按名称从中心按需读取。

```ts no-twoslash
// @filename: packages/bot-core/index.ts — 中心注册表插件
import { BasePlugin, Plugin } from '@pluxel/core'

export interface BotAdapter {
	sendText(channelId: string, text: string, signal?: AbortSignal): Promise<void>
}

// 供各平台适配器包通过 declare module 扩展的类型字典
export interface BotPlatformMap {}

@Plugin({ displayName: 'Bot Hub' })
export class BotHubPlugin extends BasePlugin {
	private readonly adapters = new Map<string, BotAdapter>()

	registerPlatform<K extends keyof BotPlatformMap & string>(
		platform: K,
		adapter: BotPlatformMap[K] & BotAdapter,
	): () => void {
		if (this.adapters.has(platform)) {
			throw new Error(`Bot platform "${platform}" is already registered`)
		}
		this.adapters.set(platform, adapter)
		return () => {
			if (this.adapters.get(platform) === adapter) {
				this.adapters.delete(platform)
			}
		}
	}

	getPlatform<K extends keyof BotPlatformMap & string>(
		platform: K,
	): (BotPlatformMap[K] & BotAdapter) | undefined {
		return this.adapters.get(platform) as (BotPlatformMap[K] & BotAdapter) | undefined
	}
}
```

```ts no-twoslash
// @filename: packages/bot-telegram/index.ts — 具体平台扩展插件
import { BasePlugin, Plugin } from '@pluxel/core'
import { BotHubPlugin, type BotAdapter } from '@acme/bot-core'

export interface TelegramAdapter extends BotAdapter {
	sendSticker(channelId: string, stickerId: string, signal?: AbortSignal): Promise<void>
}

// 通过模块增广注册平台专有类型，不引入跨插件运行时依赖
declare module '@acme/bot-core' {
	interface BotPlatformMap {
		telegram: TelegramAdapter
	}
}

@Plugin({ displayName: 'Telegram Adapter' })
export class TelegramAdapterPlugin extends BasePlugin {
	// 反转依赖方向：扩展插件依赖中心插件
	constructor(private readonly hub: BotHubPlugin) {
		super()
	}

	protected override init() {
		const adapter: TelegramAdapter = {
			sendText: async (channelId, text, signal) => {
				const combined = signal ? AbortSignal.any([this.ctx.signal, signal]) : this.ctx.signal
				combined.throwIfAborted()
				// 调用 Telegram API ...
			},
			sendSticker: async (channelId, stickerId, signal) => {
				const combined = signal ? AbortSignal.any([this.ctx.signal, signal]) : this.ctx.signal
				combined.throwIfAborted()
				// 调用 Telegram Sticker API ...
			},
		}

		// 停机或热更时 this.ctx.signal 自动中止，并执行注销回调，不影响其他平台和业务插件
		return this.hub.registerPlatform('telegram', adapter)
	}
}
```

```ts no-twoslash
// @filename: packages/bot-greeting/index.ts — 业务插件
import { BasePlugin, Plugin } from '@pluxel/core'
import { BotHubPlugin } from '@acme/bot-core'
// 仅导入类型声明以启用 BotPlatformMap['telegram'] 推导，不建立 DI 边
import type {} from '@acme/bot-telegram'

@Plugin({ displayName: 'Greeting' })
export class GreetingPlugin extends BasePlugin {
	constructor(private readonly hub: BotHubPlugin) {
		super()
	}

	async greetOnTelegram(channelId: string) {
		const telegram = this.hub.getPlatform('telegram')
		if (!telegram) return false // 平台未安装或已停机时平滑降级
		await telegram.sendSticker(channelId, 'welcome_wave')
		return true
	}
}
```

在这种星型拓扑下，停用、重启或热更 `TelegramAdapterPlugin` 只会触发它自身的清理与注销，`BotHubPlugin`、`GreetingPlugin` 以及其他平台适配器均保持运行；只有中心协议插件 `BotHubPlugin` 自身重启时，上下游才会随协议中心统一换代。

使用中心注册表模式时，需要明确承担因去掉直接 DI 边而带来的三项契约责任：

1. **缺失与动态上下线是常态**：查询方法应返回 `T | undefined`（必要时配合中心插件的 `EventChannel` 通知平台上线/下线），消费方不得假定某扩展始终可用。
2. **注册清理必须幂等并绑定到扩展生命周期**：扩展在 `init()` 中完成注册后，应立即将注销函数通过 `init()` 返回值或 `this.ctx.effects.defer()` 托管，并在注销时按引用比对，避免重复注销误删新实例。
3. **扩展侧自行保护在途调用与失效状态**：业务插件通过注册表拿到的对象不是 Core 的依赖代理视图（Facade），扩展停机后框架不会自动拦截调用。暴露给注册表的异步方法或长生命周期句柄应结合 `AbortSignal` 或内部状态位拒绝已停机后的调用，详见[生命周期与资源清理](./lifecycle.md)和[契约、数据与资源](./contracts.md)。

## 使用 PluginPart 组织内部结构

如果插件内部逻辑较多（如包含独立的缓存管理、心跳探活与配置解析），但不适合拆分成全局独立的插件，可以使用 `PluginPart`。

`PluginPart` 拥有自己的生命周期 `init(setup: PluginInit)` 和独立的局部配置，并由所属插件通过 `this.$use.part(CachePart)` 声明所有权。它随所属插件一同启停，不会在全局依赖图中生成多余的插件节点。详细用法请参阅 [PluginPart 指南](./parts.md)。

## 插件身份、目标与地址

普通插件业务代码很少需要直接操作这些对象；它们主要用于宿主装配、测试、自动化脚本和多实例 `fork`。在日志、配置持久化与跨进程通信中，插件拥有确定的身份定位：

- **定义地址（Definition Address）**：由包名（或源码路径）与导出的类名唯一确定（如 `@acme/billing::BillingPlugin`）。
- **节点地址（Node Address）**：区分默认实例与多实例分叉（Fork）。如果一个插件支持多实例，在类体声明 `static readonly forkable = true`（无需 `as const`），它的不同分叉拥有独立的节点地址（例如 `...#fork=east`），各自管理独立的配置与运行生命周期。

外部调用严格区分**带证据的目标（Target）**与**纯可序列化地址（Address）**：

- 凡以 `*Address()` 结尾的方法均返回纯 canonical 地址（可直接 `JSON.stringify` 或做深度断言）：具体插件类、`/control` 描述符、`.fork('east')` 目标与 `PluginRef` 均提供 `.definitionAddress()` 和 0 参 `.nodeAddress()`（抽象令牌仅提供 `.definitionAddress()`）；零加载 `PluginRef` 还支持 `.nodeAddress('east')` 投影纯分叉节点地址。
- 凡 `.fork('east')` 均仅在声明了 `static readonly forkable = true` 的具体插件类或可分叉 `/control` 描述符上可用，返回带执行证据且保留完整类型的不可变分叉目标（`PluginFork<typeof P>`；泛型或动态构造器可用 `isForkablePlugin(ctor)` 做编译期与运行期收窄）。

在测试宿主、生产 `PluginHost` 与自动化脚本中，持有具体类或 `/control` 描述符时直接传目标本身（如 `host.start(PluginClass)`、`host.start(PluginClass.fork('east'))`、`sdk.plugin(PluginClass)`、`sdk.plugin(PluginClass.fork('east'))`），同时获得强类型 `instance()` 与强类型 `config`；从动态发现或 JSON 取得的纯 `PluginNodeAddress` 用于动态配置和生命周期管理。完整调用见[插件控制类型与实例调用](../development/plugin-control.md)。
