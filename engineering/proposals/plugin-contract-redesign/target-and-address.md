# Plugin 目标引用与地址契约统一提案

本提案是 [Plugin 作者面、引用契约与平台 API 重构](README.md) 的外部调用层设计：在**保留 Plugin fork 能力**的前提下，解决全仓 `.address()`、`.nodeAddress()`、Plugin 类、`PluginDescriptor` 与 `PluginRef` 入参割裂的问题。让调用方在持有实现类或控制描述符时**默认直接传目标本身**，由消费侧按需提取定义或节点地址；建立「`*Address()` = 100% 纯数据」与「`.fork()` = 100% 带证据目标」两条无例外铁律，同时守住模块加载、打包体积、Vite 局部 HMR 剥离与运行时性能边界。

相关现行机制见 [Plugin Identity](../../PLUGIN_IDENTITY.md)、[Plugin 系统](../../PLUGIN_SYSTEM.md)、[Plugin 控制](../../PLUGIN_CONTROL.md) 与 [Testing](../../TESTING.md)。插件内部作者面与 `static readonly [PLUXEL_SPEC]` 见 [作者面与声明契约](authoring-surface.md)；跨包平台 API 提纯见 [平台 API 统一与提纯](platform-api-refinement.md)。若未来经 [Plugin fork 的取舍](../REMOVE_PLUGIN_FORKS.md) 决定移除 fork，本方案只需移除 `.fork()`、`.forkNodeAddress()` 与 `forkable` 即可平滑收口，默认节点调用点零改动。

---

## 1. 现状诊断：入参分裂与隐性性能损耗

### 1.1 当前 6 类入口形态割裂

同一套测试、装配或脚本里，调用方必须记住多套不同形态的入参约定：

| 场景 / 入口                                                                                                                     | 当前接收形态                                                                                | 源码位置                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/test` 节点操作（`start` / `stop` / `restart` / `require` / `isRunning` / `config.patch` / `workbench.open`）           | 仅收 `PluginInstanceNodeAddress`（必须反复写 `CounterPlugin.nodeAddress()`）                | [test-primitives.ts](../../../packages/core/src/testing/test-primitives.ts#L22)、[service-host.ts](../../../packages/services/src/testing/service-host.ts#L105-L127)                     |
| `@pluxel/test` 目录/替换/默认提供方（`catalog.add` / `replaceDefinition` / `setDefault`）与 `@pluxel/host` 的 `plugin(P)`       | 直接收类本身 `PluginConstructor` / `PluginToken`                                            | [service-host.ts](../../../packages/services/src/testing/service-host.ts#L69-L102)、[node-declarations.ts](../../../packages/host/src/node-declarations.ts#L102-L120)                    |
| 生产 `PluginHost`、`HostDeclarations`、`VaultScope`、`StateHostService`、`Workbench` `initialShortcuts`                         | 收纯 `PluginNodeAddress` / `PluginDefinitionAddress`                                        | [host.ts](../../../packages/host/src/host.ts#L108-L148)、[policy.ts](../../../packages/host/src/policy.ts#L98-L107)、[vault/types.ts](../../../packages/core/src/vault/types.ts#L33-L36) |
| `ScriptSdk.plugin(target)`                                                                                                      | 收带证据或纯身份的 `PluginNodeAddress`（源码类和 `/control` 描述符都须写 `.nodeAddress()`） | [sdk-types.ts](../../../packages/host/src/agent/sdk-types.ts#L162)、[control-reference.ts](../../../packages/core/src/internal/control-reference.ts#L38-L49)                             |
| 领域查询与外部绑定（Permissions 过滤、`Commands` 动态调用、`d1`/`migrateD1`）                                                   | 权限插件私有 duck-typing；`Commands` 收纯地址；`d1`/`migrateD1` 甚至要求手拼字符串          | [contracts.ts](../../../plugins/permissions/src/contracts.ts#L33-L36)、[d1.ts](../../../packages/services/src/database/sqlite/d1.ts#L6)                                                  |
| 静态契约与非必需关系（`definePluginPermissions`、`definePluginCommands`、`workbench.define`、`init.optional`、`init.attachTo`） | 仅收 `PluginRef<T>`（`import type` 零加载）                                                 | [define.mts](../../../packages/services/src/permissions/define.mts#L206)                                                                                                                 |

### 1.2 根因：`nodeAddress()` 兼职两套职责的连锁缺陷

当前 `CounterPlugin.nodeAddress()` 被迫同时扮演**纯可序列化身份值**和**携带 constructor / control 证据的执行目标**（见 [definition.ts](../../../packages/core/src/plugins/runtime/definition.ts#L226-L238) 与 [plugin-address-evidence.ts](../../../packages/core/src/internal/plugin-address-evidence.ts#L20-L41)），引发了 5 个实际问题：

1. **打包再拆包的无意义往返**：测试或脚本手头已持有 `CounterPlugin`，却必须先调 `.nodeAddress()` 包装进带 `[evidenceMarker]` symbol 的对象，再由 [resolvePluginTestTarget](../../../packages/core/src/testing/test-primitives.ts#L101-L126) 或 [normalizePluginTarget](../../../packages/host/src/agent/control-target.ts#L11-L41) 拆包还原回 `CounterPlugin`。
2. **隐性 `canonicalNodeAddresses` 缓存 miss 与重复分配**：[createPluginNodeAddressEvidence](../../../packages/core/src/internal/plugin-address-evidence.ts#L26-L29) 构造了不在 `canonicalNodeAddresses` WeakSet 中的新对象，导致每次 [parsePluginNodeAddress](../../../packages/core/src/plugins/runtime/identity.ts#L282-L297) 都 miss 快速路径并重新冻结分配。
3. **纯数据边界被迫到处打去壳补丁**：[policy-input.ts](../../../packages/host/src/policy-input.ts#L350-L363) 和 [protocol.ts](../../../packages/host/src/agent/protocol.ts#L328-L335) 必须特判剥离证据；测试断言甚至要写 `parsePluginNodeAddress(BrokenProviderPlugin.nodeAddress())` 才能与 `lifecycleReport.issues` 做 `toEqual`（见 [testing.md](../../../docs/plugin-development/testing.md#L199-L214)）。
4. **破坏 `app.ts` 的 Vite 局部 HMR 剥离**：[vite/application.ts](../../../packages/rolldown/src/vite/application.ts#L73-L101) 只要在 `plugin(Provider)` 之外再引用一次 `Provider`（哪怕只为了在 `dependencyOverrides`、`providerDefaults` 或 `initialShortcuts` 里取地址），就会取消剥离，使局部热替换退化为整宿主重启。
5. **编译期守卫缺口与命名含糊**：[BasePlugin.address](../../../packages/core/src/plugins/composition/BasePlugin.ts#L158-L176) 未标明定义或节点地址；`nodeAddress` 的 `this` 约束是 `abstract new`，导致 `StorageToken.nodeAddress()`、`CounterPlugin.nodeAddress('east')` 与 `plugin(CounterPlugin, { forks: ... })` 全部通过 TypeScript 编译，拖到运行时才失败。

---

## 2. 核心设计原则与被否决的方案

### 2.1 四条硬原则

1. **执行目标（Target）与纯地址（Address）彻底分离**：
   - **目标**承载代码侧身份与执行证据（具体类本身、`.fork(forkId)` 目标、`/control` 描述符）；不可直接 `JSON.stringify`。
   - **地址**回归 100% 纯 `canonical*` 冻结数据（无 symbol 标记、无 WeakMap 证据），天然满足 `JSON.stringify`、RPC、持久化与深度 `toEqual`。
2. **命名两条铁律，零例外**：
   - 凡以 **`*Address()`** 结尾的方法（`.definitionAddress()` / `.nodeAddress()` / `.forkNodeAddress(forkId)`）**100% 返回纯可序列化 canonical Address**；
   - 凡 **`.fork(forkId)`** 方法**100% 返回带执行证据且经编译期 `forkable: true` 校验的不可变 Fork Target**（自带 `.definitionAddress()` 与 `.nodeAddress()`）。
3. **按 `import` 物理边界隔离加载成本（硬边界）**：
   - 模块本来就需要运行时实现（值导入 `import { Foo }`）→ 直接传 `Foo` 或 `Foo.fork('id')`；
   - 模块绝不能拉起目标实现与依赖树（类型导入 `import type { Foo }`）→ 只收 `PluginRef<T>`（或其纯地址投影）或无实现的 `/control` 描述符；
   - 禁止编译器悄悄擦除值导入来伪装统一。
4. **入口一次归一化，内核全路径单态（Monomorphic）**：
   - 联合目标类型只存在于公开 API 入口层；跨过边界立即归一化为 canonical `PluginNodeAddress` / `PluginDefinitionAddress` + 可选证据。Core 图计算、`PluginSlotRegistry`、CallerView、权限裁决与日志热路径保持 100% 纯 Slot / Address 单态路径。

### 2.2 为什么不拆 `BasePlugin` / `ForkPlugin` 双基类，也不改名叫 `.id` / `.nodeId`

1. **不拆 `BasePlugin` 与 `ForkPlugin` 两个基类**：
   - **单继承与抽象能力令牌冲突**：`@Plugin({ provides: AbstractToken })` 要求实现类继承抽象基类（如 `PlaywrightPlugin extends Playwright`），拆双基类会破坏单继承；
   - **“fork 与 `default` 通信”违背平行节点模型**：`default` 与 `fork('east')` 是对等部署节点（可只启 `east` 不启 `default`）。
2. **不将 `.definitionAddress()` / `.nodeAddress()` 改名为 `.id` / `.nodeId(forkId?)`**：
   - 在 Pluxel 全仓中 `*Id` 均指代可 `===`、可作 `Map` key 与字符串插值的原始标量，而此处返回结构化 `Address` 对象，命名 `.id` 会破坏 [PLUGIN_IDENTITY.md](../../PLUGIN_IDENTITY.md#规范词汇) 词汇体系；
   - 方法而非 getter：TS 禁止 getter 声明 `this` 参数（`TS1054`），无法在编译期拦截抽象类；调试器展开未 lowering 类时触发 getter 也会意外抛错；
   - 不再给 `.nodeAddress()` 保留 `forkId?`：有证据对象的 fork 走 `.fork(forkId)`，零加载 `PluginRef` 的纯地址 fork 走 `.forkNodeAddress(forkId)`，绝不混语义。

---

## 3. 统一目标与地址模型（Public Contract）

### 3.1 声明可分叉：`static readonly [PLUXEL_SPEC] = { forkable: true } as const`

将可分叉能力从 `@Plugin` 装饰器选项移至唯一类级静态契约槽 `static readonly [PLUXEL_SPEC]`（与 `config` / `parts` 共享同一 Symbol 槽，详见 [authoring-surface.md §2](authoring-surface.md#2-类级静态契约static-readonly-pluxel_spec--pluxel-lint---fix)）：

```ts
import { BasePlugin, Plugin, PLUXEL_SPEC } from '@pluxel/core'

// 普通插件（99%）：无任何静态声明
@Plugin({ displayName: 'Counter' })
export class CounterPlugin extends BasePlugin {}

// 可分叉插件：兼容 extends BasePlugin 与 extends AbstractToken；漏写 as const 时 @Plugin 当场编译报错
@Plugin({ provides: Playwright, displayName: 'Playwright' })
export class PlaywrightPlugin extends Playwright {
	static readonly [PLUXEL_SPEC] = {
		forkable: true,
		config: PlaywrightConfig,
	} as const
	private readonly config = this.$use.config(PlaywrightConfig)
}
```

**编译期与运行期规则**：

- **移除 `PluginOptions.forkable`**，避免装饰器与 `[PLUXEL_SPEC]` 双写漂移；
- **编译器语义分析（[semantics.ts](../../../packages/rolldown/src/compiler/semantics.ts)）**：只检查类体自身的 `static readonly [PLUXEL_SPEC]`（不继承父类），`forkable` 只允许字面量 `true`（`false`、宽 `boolean`、在 `abstract class` 或 `PluginPart` 上声明均编译期报错，`pluxel lint --fix` 可自动补全 `as const`）；
- **lowering ABI（[definition.ts](../../../packages/core/src/plugins/runtime/definition.ts#L35-L43)）**：`PluginDefinitionLoweringPayload` 新增 `readonly forkable?: true` 并存入 `addressByConstructor`；`consumePluginDefinitionCandidate` 核对 `Object.hasOwn(ctor, PLUXEL_SPEC)` 中 `forkable === true` 与 lowered 事实一致；
- **生成控制材料（[control-manifest.ts](../../../packages/core/src/internal/control-manifest.ts) & [catalog.ts](../../../packages/host/src/catalog.ts)）**：
  - `PluginControlDescriptorData`（升级为 format 3 / manifest format 5）新增 `readonly forkable: boolean`；
  - [generate.ts](../../../packages/rolldown/src/control/generate.ts#L1124) 发射 `PluginDescriptor<I, O, S, true | false>` 并将其纳入 `contracts` 哈希；
  - `assertPluginControlContract` 运行期显式校验 `descriptor.forkable === declaration.forkable`，防止旧版 `/control` 包对已取消 forkable 的宿主漏过控制契约检查。

### 3.2 全系同构的方法面

| 持有对象                                   | 角色与证据级别                       | `.definitionAddress()`    | `.nodeAddress()`                               | Fork 入口                                                                      |
| ------------------------------------------ | ------------------------------------ | ------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------ |
| `CounterPlugin`（具体不可分叉类）          | 默认节点目标 + 构造器证据            | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（0 参）             | ❌ 编译期拒绝                                                                  |
| `InvoicePlugin`（具体可分叉类）            | 默认节点目标 + 构造器证据            | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（0 参）             | `.fork(id)` → `PluginSourceForkTarget<typeof InvoicePlugin>`（保留构造器类型） |
| `StorageToken`（抽象类）                   | 抽象定义令牌                         | `PluginDefinitionAddress` | ❌ 编译期拒绝（`this: Newable`）               | ❌ 编译期拒绝                                                                  |
| `InvoicePlugin.fork('east')`               | Fork 节点目标 + 构造器证据           | `PluginDefinitionAddress` | `PluginForkNodeAddress`                        | —                                                                              |
| `Counter` / `Invoice`（`/control` 描述符） | 默认节点目标 + 控制证据              | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`                     | 仅 `Forkable = true` 存在 `.fork(id)` → `PluginControlForkTarget<I, O, S>`     |
| `Invoice.fork('east')`                     | Fork 节点目标 + 控制证据             | `PluginDefinitionAddress` | `PluginForkNodeAddress`                        | —                                                                              |
| `ExternalRef`（`definePluginRef<T>()`）    | 零加载静态定义引用（**无执行证据**） | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（纯地址，惰性创建） | `.forkNodeAddress(id)` → `PluginForkNodeAddress`（纯地址，一眼区分于 Target）  |

**架构复杂度与权衡透明说明**：

- **零额外运行时开销**：`BasePlugin` 静态方法在原型链上，0 字节每类/每实例内存；`PluginSourceForkTarget`、`PluginControlForkTarget` 与 `PluginRef` 各自共用冻结 prototype（`Object.create(proto)` + 私有 `WeakMap`），**0 闭包分配**；`PluginRef.nodeAddress()` 惰性缓存 `defaultNode`，编译器 `resolveTypeAddress` 保持 O(1) 不变；
- **为什么 `PluginRef` 用 `.forkNodeAddress(forkId)` 而非 `.fork(forkId)`**：
  - `definePluginRef<T>()` 接收实例类型 `T` 且不加载实现，无法在编译期判定 `T` 是否抽象或可 fork，也不携带执行证据；
  - 命名为 `.forkNodeAddress(forkId)` 后，与 `.nodeAddress()` 严格构成纯数据坐标对，而 `.fork(forkId)` 100% 专属带证据、经编译期 `forkable: true` 校验的 Target，且 `PluginRef` **不进入 `PluginNodeTarget`**（零加载指向外部默认节点必须显式写 `Ref.nodeAddress()`，防止 `PluginRef<AbstractToken>` 误传 `provider` 位逃过视觉与意图审查）。

### 3.3 `@pluxel/core` 公开类型与签名

```ts
// 1. BasePlugin 静态方法（纯数据地址投影 + 编译期受控 fork）
export abstract class BasePlugin {
	/** 返回该 Plugin 声明（含抽象令牌）的纯 canonical 定义地址；无证据标记，可直接序列化。 */
	static definitionAddress(): PluginDefinitionAddress {
		return pluginDefinitionAddressOf(this)
	}

	/** 返回具体 Plugin 默认节点的纯 canonical 节点地址；抽象类在编译期拒绝，不接受 forkId。 */
	static nodeAddress<P extends Newable<BasePlugin>>(this: P): PluginDefaultNodeAddress {
		return pluginDefaultNodeAddressOf(this)
	}

	/** 返回携带构造器证据的不可变 fork 目标（保留完整类类型 P）；抽象类与未声明 forkable: true 的类在编译期拒绝。 */
	static fork<P extends ForkablePluginConstructor>(
		this: P,
		forkId: string,
	): PluginSourceForkTarget<P> {
		return pluginSourceForkOf(this, forkId)
	}
}

// 2. 可分叉构造器、Fork 目标（保留构造器类型 P 以打通强类型配置）与零加载 PluginRef
export type ForkablePluginConstructor<P extends PluginConstructor = PluginConstructor> = P &
	Readonly<{ readonly [PLUXEL_SPEC]: Readonly<{ readonly forkable: true }> }>

declare const PLUGIN_FORK_TARGET: unique symbol

/** 携带源码构造器证据的不可变 fork 目标；协变保留构造器类型 P 供测试与 ScriptSdk 推导配置与实例类型。 */
export interface PluginSourceForkTarget<out P extends PluginConstructor = PluginConstructor> {
	readonly [PLUGIN_FORK_TARGET]: Readonly<{
		readonly kind: 'constructor'
		readonly constructor: () => P
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginForkNodeAddress
}

/** 零加载静态引用（import type + definePluginRef<T>()），无执行证据；协变保留实例类型 T，全部 *Address() 投影返回纯 canonical 地址。 */
export interface PluginRef<out T extends BasePlugin = BasePlugin> {
	readonly [PLUGIN_REF]: () => T
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginDefaultNodeAddress
	forkNodeAddress(forkId: string): PluginForkNodeAddress
}

// @pluxel/core/internal/control-reference 中的生成控制符与 fork 目标
export interface PluginControlForkTarget<
	I = RawConfig,
	O extends object = RawConfig,
	S extends object = object,
> {
	readonly [PLUGIN_FORK_TARGET]: Readonly<{
		readonly kind: 'control'
		readonly signature: PluginTypes<I, O, S>
		readonly invariant: (value: PluginTypes<I, O, S>) => PluginTypes<I, O, S>
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginForkNodeAddress
}

export type PluginDescriptor<
	I = RawConfig,
	O extends object = RawConfig,
	S extends object = object,
	Forkable extends boolean = boolean,
> = Readonly<{
	readonly [PLUGIN_DESCRIPTOR]: Readonly<{
		readonly signature: PluginTypes<I, O, S>
		readonly invariant: (value: PluginTypes<I, O, S>) => PluginTypes<I, O, S>
		readonly forkable: Forkable
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginDefaultNodeAddress
}> &
	(Forkable extends true
		? Readonly<{ fork(forkId: string): PluginControlForkTarget<I, O, S> }>
		: unknown)

// 3. 面向多态入参边界的纯地址归一化函数（给框架与生态插件复用，取代各处 duck-typing）
export type PluginDefinitionTarget =
	| PluginToken
	| PluginDescriptor<any, any, any, any>
	| PluginRef
	| PluginSourceForkTarget
	| PluginControlForkTarget<any, any, any>
	| PluginDefinitionAddress
	| PluginNodeAddress

export type PluginNodeTarget =
	| PluginConstructor
	| PluginSourceForkTarget
	| PluginDescriptor<any, any, any, any>
	| PluginControlForkTarget<any, any, any>
	| PluginNodeAddress

export type PluginDefaultNodeTarget =
	| PluginConstructor
	| PluginDescriptor<any, any, any, any>
	| PluginDefaultNodeAddress

export type PluginForkNodeTarget =
	| PluginSourceForkTarget
	| PluginControlForkTarget<any, any, any>
	| PluginForkNodeAddress

export function resolvePluginDefinitionAddress(
	target: PluginDefinitionTarget,
): PluginDefinitionAddress
export function resolvePluginNodeAddress(target: PluginNodeTarget): PluginNodeAddress
```

**关键失败边界（Fail-Fast）**：

- `CounterPlugin.fork('east')`：TS 编译期拒绝；JS / `as any` 调用在 `pluginSourceForkOf` 内立即校验 `addressByConstructor.get(ctor)?.forkable === true` 与 `readForkId(forkId)`，当场抛 `TypeError`；
- `StorageToken.nodeAddress()` / `StorageToken.fork('east')`：抽象类不满足 `Newable<BasePlugin>`，编译期拒绝，运行期同步校验 `facts.kind === 'plugin'`；
- **拷贝 / 跨 Realm 防护**：目标对象（`PluginSourceForkTarget`、`PluginControlForkTarget`、`PluginDescriptor`）携带跨 realm 标记 `Symbol.for('@pluxel/core/plugin-target')`。展开复制（`{ ...east }`）或来自其他 Core 副本的对象因不在本 realm 私有 `WeakMap` 中，归一化入口一律 fail-closed 抛 `DetachedPluginTargetError`；
- **协变安全性说明**：`PluginSourceForkTarget<out P>` 与 `PluginRef<out T>` 采用协变输出函数签名 `() => ...`，既阻止父类引用伪装成子类（`PluginRef<BasePlugin>` 不可赋给 `PluginRef<AuthPlugin>`），又允许任意具体目标直接赋给默认参数类型 `PluginSourceForkTarget` / `PluginRef`，避免消费方被迫写 `<any>`。

### 3.4 全系统 6 类 API 输入边界矩阵

| 消费域                                                                                                                                                                          | 入口类型约束                                                                                                                                                                | 编译期拒绝                                                                                                       | 运行期能力                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@pluxel/test`** (`start` / `stop` / `restart` / `require` / `isRunning` / `config.patch` / `workbench.open` / `commit`)                                                      | `PluginTestTarget = PluginConstructor \| PluginSourceForkTarget`；`forks.ensure/remove` 收 `PluginSourceForkTarget`                                                         | 抽象类、非 forkable fork、纯地址（含 `ExternalRef.nodeAddress()` / `.forkNodeAddress()`）、`/control` 描述符     | 直接持有精确 `implementation` 构造器与构造器类型 `P`（`initialConfig` / `seed` / `patch` 均获完整 `[PLUXEL_SPEC]` 强类型校验）；`replaceDefinition` 后旧类或旧 `.fork()` 均被 stale 校验拒绝                                                                                                                                                                                    |
| **`ScriptSdk.plugin(target)`**                                                                                                                                                  | `PluginControlTarget = PluginNodeTarget`                                                                                                                                    | 抽象类、非 forkable fork、`PluginRef`、无效联合写配置                                                            | 源码类/fork → 强类型 `instance()` + **与 `/control` 等价的强类型 `config`**（无配置不暴露 `.config`）；`/control` 描述符/fork → 强类型 `instance()` + 强类型 `config`；擦除 `PluginConstructor` 或纯 `PluginNodeAddress` → 动态 `config`（纯地址无 `instance()` 且运行期不挂 stub）；`ref.address` 恒为纯 `PluginNodeAddress`（注：`sdk.plugin(ref.address)` 降级为纯发现地址） |
| **生产 `PluginHost` & `HostDeclarations`** (`startNode` / `stopNode` / `config.*` / `policy.*` / `forks.*` / `externalPlugins` / `vaultInventory` / `StateHostService.recover`) | 节点位收 `PluginNodeTarget`；`providerDefaults.provider` 收 `PluginDefaultNodeTarget`；fork 位收 `PluginForkNodeTarget`；definition / `token` 位收 `PluginDefinitionTarget` | 抽象类传节点位、fork 传 `providerDefaults.provider`、默认节点传 `forks.*`、非 forkable 传 `plugin(P, { forks })` | 入口第一时间归一化为纯 canonical 地址，持久层与 Coordinator 零改动；依赖键全仓统一命名 **`token`**（消灭 `requirement` vs `token` 分裂）                                                                                                                                                                                                                                        |
| **生态扩展与数据库/Workbench 绑定** (`WorkbenchServiceOptions.initialShortcuts`、`d1`、`migrateD1`、`sdk.vault.provision`)                                                      | `target` / `owner` 均收 `PluginNodeTarget`                                                                                                                                  | 抽象类、手拼字符串                                                                                               | 复用 Core `resolvePluginNodeAddress(target)`，彻底消灭 `formatPluginNodeReference` 手拼字符串                                                                                                                                                                                                                                                                                   |
| **本地领域查询 / 动态调用**（`PermissionsPlugin` 过滤、`PermissionEngine.Catalog`、`Commands.capture/execute`）                                                                 | `PluginDefinitionTarget`                                                                                                                                                    | 无关对象                                                                                                         | 复用 Core `resolvePluginDefinitionAddress(target)`，删除权限插件私有 duck-typing 与原始 `definitionKey` 暴露                                                                                                                                                                                                                                                                    |
| **静态零加载声明**（`init.optional`、`init.attachTo`、`definePluginPermissions`、`definePluginCommands`、`workbench.define`）                                                   | **只收 `PluginRef<T>`**                                                                                                                                                     | 任何类本体、描述符、纯地址                                                                                       | 100% `import type` 擦除，零模块加载、零打包依赖、零 HMR 传染；统一通过 `ref.definitionAddress()` 读取身份                                                                                                                                                                                                                                                                       |

---

## 4. 端到端使用对照（Before / After）

### 4.1 `@pluxel/test` 单元测试

```ts
// Before
const counter = await host.start(CounterPlugin.nodeAddress())
await host.stop(CounterPlugin.nodeAddress())
expect(host.isRunning(CounterPlugin.nodeAddress())).toBe(false)

const east = RegionPlugin.nodeAddress('east')
await host.start(east, { initialConfig: { region: 'east' } }) // initialConfig 无类型检查

expect(failure.lifecycleReport.issues).toContainEqual(
	expect.objectContaining({
		plugin: parsePluginNodeAddress(BrokenProviderPlugin.nodeAddress()),
		kind: 'start_failed',
	}),
)
```

```ts
// After（零额外 helper 导入 + 全链路强类型配置与 token 统一！）
// 1. 默认节点：直接传类（StorageToken 等抽象类编译期直接报错）
const counter = await host.start(CounterPlugin)
const [a, b] = await host.start([PluginA, PluginB])
await host.stop(CounterPlugin)
expect(host.isRunning(CounterPlugin)).toBe(false)
await host.config.patch(WorkerPlugin, { set: { concurrency: 8 } }) // 强类型检查字段！
await host.workbench.open({ target: CounterPlugin, entry: myView, principal })

// 2. 分叉节点：仅对 [PLUXEL_SPEC]: { forkable: true } 的类合法，且保留强类型 initialConfig
const east = RegionPlugin.fork('east')
await host.start(east, { initialConfig: { region: 'east' } })

await host.commit((change) => {
	change.catalog.add([MockStoragePlugin, ConsumerPlugin])
	change.dependencies.setDefault({ token: StorageToken, provider: MockStoragePlugin })
	change.dependencies.setOverride({
		consumer: ConsumerPlugin,
		token: RegionToken,
		provider: east,
	})
	change.start(ConsumerPlugin)
})

// 3. 断言纯地址：默认节点与 fork 目标方法名 100% 一致，零去壳样板
expect(failure.lifecycleReport.issues).toContainEqual(
	expect.objectContaining({
		plugin: BrokenProviderPlugin.nodeAddress(),
		kind: 'start_failed',
	}),
)
expect(forkFailure.lifecycleReport.issues).toContainEqual(
	expect.objectContaining({
		plugin: east.nodeAddress(),
		kind: 'start_failed',
	}),
)
```

### 4.2 `ScriptSdk`（源码类、`/control` 描述符、动态发现完全对称）

```ts
// 源码类（同项目开发脚本：直接具备与 /control 同等的强类型 config 与 instance()！）
import { CounterPlugin } from '../src/counter'
import { InvoicePlugin } from '../src/invoice'

const counter = sdk.plugin(CounterPlugin)
const { instance } = await counter.instance()
const east = sdk.plugin(InvoicePlugin.fork('east'))
await east.config.patch({ set: { currency: 'USD' } })

// 生成控制入口（无源码 / 强类型 config，用法 100% 同构）
import { Counter, Invoice } from '@acme/app/control'

const typedCounter = sdk.plugin(Counter)
const typedEast = sdk.plugin(Invoice.fork('east'))
await typedEast.config.patch({ set: { currency: 'USD' } })

// 动态发现（纯 JSON 地址，无 instance()，仅状态/启停/动态配置）
const page = await sdk.plugins.list()
const discovered = sdk.plugin(page.items[0]!.address)
await discovered.restart()

// Vault 供给也直接收 PluginNodeTarget
await sdk.vault.provision({
	owner: InvoicePlugin.fork('east'),
	kind: 'kv',
	action: 'set',
	key: 'apiKey',
	value: '...',
})

// 脚本返回纯 JSON：ref.address 天然是纯 canonical PluginNodeAddress
return { node: typedCounter.address }
```

### 4.3 应用装配 `app.ts`（兼顾易写性与零额外加载/HMR）

```ts
import { definePluginRef } from '@pluxel/core'
import { defineApplication, plugin } from '@pluxel/host'
import type { CacheBackend } from '@pluxel/plugin-cache'
import type { DynamicPlugin } from '@acme/dynamic-plugin'
import type { ExternalCache } from '@acme/external-cache'
import type { ExternalRegion } from '@acme/external-region'
import { RedisCacheBackendPlugin } from '@pluxel/plugin-redis'
import { ReportPlugin } from './report'

// 只需身份、不想拉起实现或避免 mixed import 破坏局部 HMR 时，使用 import type + definePluginRef
const CacheBackendRef = definePluginRef<CacheBackend>()
const DynamicPluginRef = definePluginRef<DynamicPlugin>()
const ExternalCacheRef = definePluginRef<ExternalCache>()
const ExternalRegionRef = definePluginRef<ExternalRegion>()

export default defineApplication(() => ({
	plugins: [
		plugin(RedisCacheBackendPlugin),
		plugin(ReportPlugin, {
			// 已装配插件直接写类；跨包零加载节点显式用 .nodeAddress() / .forkNodeAddress('east')
			dependencyOverrides: [
				{ token: CacheBackendRef, provider: RedisCacheBackendPlugin },
				{ token: ExternalCacheRef, provider: ExternalCacheRef.nodeAddress() },
				{ token: ExternalRegionRef, provider: ExternalRegionRef.forkNodeAddress('east') },
			],
		}),
	],
	externalPlugins: [{ definition: DynamicPluginRef, autoStart: true }],
	vaultInventory: [{ owner: ReportPlugin, kv: true }],
	policy: {
		startTimeoutMs: 30_000,
		providerDefaults: [{ token: CacheBackendRef, provider: RedisCacheBackendPlugin }],
	},
}))
```

---

## 5. 硬边界深度设计：模块加载、打包体积与 Vite HMR

### 5.1 契约子路径与可选依赖零泄漏

- `definePluginPermissions`、`definePluginCommands`、`workbench.define`、`init.optional`、`init.attachTo` **绝不放宽为接收类本体**，只收 `PluginRef<T>`；
- TypeScript `verbatimModuleSyntax` 与现有 `use-type-import-for-plugin-ref` lint 规则保证跨包声明只产生 `import type`，构建后经 `assertContractExports` 验证 `./commands` / `./permissions` / `./workbench` 子路径绝不触发根入口加载。

### 5.2 修复 `app.ts` 的 Vite 局部 HMR 剥离

在 [packages/rolldown/src/vite/application.ts](../../../packages/rolldown/src/vite/application.ts#L73-L119) 中，当前只要在 `plugin(Provider)` 之外再出现任何 `Provider` 标识符，就会取消从 `?pluxel-assembly` 剥离该导入。在纯地址不再携带 constructor 证据之后，`splitApplication()` 可精确放行纯身份声明槽位：

- **安全可保持剥离的白名单（严格限定在工厂函数直接返回的对象字面量内，禁止 getter/函数闭包及顶层提升变量）**：
  - `plugins[*]` 选项中的 `dependencyOverrides[*].{token, provider}`（及其子 `forks.*` 对应字段）
  - `policy.providerDefaults[*].{token, provider}`
  - `externalPlugins[*].definition`（及其中 `dependencyOverrides`）
  - `vaultInventory[*].owner`
  - 传入上述字段的 `Provider.fork('id')` / `Provider.definitionAddress()` / `Provider.nodeAddress()`
- **为什么 100% 安全**：`snapshotHostDeclarations()` 在启动时**同步**把上述字段归一化为纯 canonical `PluginDefinitionAddress` / `PluginNodeAddress`，不保留 constructor 引用；且工厂体外的顶层引用（如顶层 `const east = Provider.fork('east')`）与 `prepare` / `launch` / `acceptStartup` / `services` 闭包仍保守不剥离，杜绝 `ReferenceError` 或旧构造器泄漏；
- **抽象令牌的 HMR 边界提示**：抽象能力令牌（如 `Cache`、`S3`）不经过 `plugin(...)`，不会进入 `detached` 集合；且如果它与同文件的具体实现 `CachePlugin` 写在同一条 `import { Cache, CachePlugin } from '@pluxel/plugin-cache'` 中，会命中 `vite/application.ts` 的 mixed import 保守规则而阻止整条 import 剥离。因此在 `app.ts` 里引用抽象令牌（以及传入 `services` 的 `initialShortcuts` 等非声明字面量位置）**推荐统一用 `import type` + `definePluginRef`**，确保修改实现文件始终走局部 `updateCatalog` 热替换。

### 5.3 `externalPlugins` 与 `deploy-env` 静态分析防误加载

- 将 `pluginNodes` 更名为 **`externalPlugins`**，[packages/rolldown/src/compiler/deploy-env/analyze.ts](../../../packages/rolldown/src/compiler/deploy-env/analyze.ts#L345-L395) 同步扩展 `externalPlugins[].definition` 支持：
  1. `definePluginRef<T>()` 绑定的 `PluginRef`（**推荐默认**，零值导入，支持直接传 `Ref` 或 `Ref.definitionAddress()`）；
  2. 字面量 `PluginDefinitionAddress`；
  3. `Plugin.definitionAddress()` / `resolvePluginDefinitionAddress(X)` 或直接 `Plugin` 标识符（兼容已导入场景）。
- 新增 Oxlint 规则 `pluxel/external-plugins-no-unregistered-value-import`：若 `externalPlugins` 引用了通过**值导入**进来的 Plugin 类且该类未出现在同一文件的 `plugins: [plugin(...)]` 中，给出明确诊断建议改用 `import type` + `definePluginRef<T>()`，从源头防止把动态插件及依赖树误打进主应用 bundle。

---

## 6. 性能分析与零热路径损耗保证

### 6.1 逐路径运行时开销对比

核心内部提供单一归一化模块 `@pluxel/core/internal/plugin-target`（`resolveDefinitionTarget`、`resolveNodeTarget`、`resolveSourceTestTarget`）：

| 路径                                                                                      | 现状（`CounterPlugin.nodeAddress()`）                                                 | 本提案（直接传 `CounterPlugin`）                                                                        | 收益                                               |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 默认节点：`host.start(P)` / `sdk.plugin(P)`                                               | WeakMap ×3 + `canonicalNodeAddresses` **miss** + `Object.keys` + 2 次 `Object.freeze` | `typeof target === 'function'` → WeakMap ×1 直取预缓存 canonical `defaultNode` + `target` 即 `ctor`     | **消除 2 次 WeakMap、缓存 miss 与 2 次冻结分配**   |
| 复用 fork：`const e = P.fork('east')`                                                     | 每次消费重复 miss `canonicalNodeAddresses` 并重新冻结                                 | 创建时 1 次 `canonicalForkNodeAddress` + 共享冻结原型（0 闭包）+ 私有 WeakMap；每次消费 WeakMap ×1 命中 | **0 闭包分配、消除消费端重复解析与分配**           |
| 纯地址提取：`P.nodeAddress()` / `P.definitionAddress()` / `e.nodeAddress()`               | 返回带 `[evidenceMarker]` 对象，跨边界再去壳                                          | 直接返回已在 `canonical*` WeakSet 注册的纯冻结对象                                                      | **O(1) 零分配，后续校验与 key 查找 100% 缓存命中** |
| `PluginRef` 投影：`Ref.definitionAddress()` / `.nodeAddress()` / `.forkNodeAddress('id')` | 仅有 `.definition` 字段                                                               | 共用冻结原型（0 闭包），`defaultNode` 惰性缓存，零编译器额外成本                                        | **未调用 `.nodeAddress()` 时零额外内存**           |
| `policy-input` / `protocol` 边界校验                                                      | 每个对象节点都要 `try { readPluginNodeAddressEvidence(...) }`                         | 删除特判分支，纯地址按普通 canonical 对象处理                                                           | **简化校验逻辑**                                   |
| 运行期热路径（DI facade、权限 `can()`、Slot lookup、日志）                                | 只吃 `PluginNodeSlot` / `definitionKey`                                               | **完全不变**                                                                                            | **0 纳秒回退，零多态污染**                         |

### 6.2 内存与 GC 边界

- **默认节点**：`__setPluginDefinition` 时 1:1 预创建并存入 `addressByConstructor: WeakMap<PluginToken, PluginAddressProjection>`（含 canonical `definition`、canonical `defaultNode`、`forkable`）。大小严格 O(已加载插件类数量)，HMR 卸载旧模块后随 constructor 自动 GC；
- **Fork 目标**：不做按 `(ctor, forkId)` 的无界缓存（防动态/恶意 `forkId` 内存泄漏）。`P.fork(forkId)` 返回挂载在共享 prototype 上的小型冻结对象并写入 `WeakMap<object, TargetEvidence>`，调用方释放引用即可 GC；高频复用由调用方自行 `const east = P.fork('east')`。

### 6.3 TypeScript 类型检查性能控制

1. **联合止步于公开入口**：仅公开入口接受联合目标，所有内部函数、状态快照、coordinator 和 service 签名继续只使用单一 `PluginNodeAddress` / `PluginDefinitionAddress`；
2. **`@pluxel/test` 推导更轻**：`PluginConstructorOf<T>` 扁平提取 `T extends PluginConstructor ? T : T extends PluginSourceForkTarget<infer P> ? P : never`，同时服务 `InstanceType<P>` 与 `[PLUXEL_SPEC]` 配置推导，batch 元组推导更快、报错直观；
3. **`ScriptPlugin<T>` 扁平化分派**：在 [sdk-types.ts](../../../packages/host/src/agent/sdk-types.ts#L99-L138) 中将 `PluginControlTarget` 先映射为单一规范内部描述（`constructor` / `control` / `address` 三分支），避免对 5 种输入形态做两两笛卡尔积条件类型展开。

---

## 7. 影响范围与验证矩阵

### 7.1 受影响包与关键改动点

| 包 / 领域                                                                      | 关键改动                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/core`                                                                 | `BasePlugin.address` 更名为 `definitionAddress()`、`nodeAddress()` 改为 0 参纯数据方法（`this: Newable<BasePlugin>`）、新增 `static fork<P extends ForkablePluginConstructor>(this: P, forkId: string): PluginSourceForkTarget<P>`；移除 `PluginOptions.forkable`；`PluginDefinitionLoweringPayload` 新增 `forkable?: true` 并缓存纯 canonical `defaultNode`；升级 `PluginRef<T extends BasePlugin>` 共用原型提供 `.definitionAddress()` / `.nodeAddress()` / `.forkNodeAddress(id)`（移除 `.definition`）；新增 `resolvePluginDefinitionAddress`、`resolvePluginNodeAddress` 与 `internal/plugin-target.ts`（替代 `plugin-address-evidence.ts`）；更新 `control-reference.ts`（`PluginDescriptor<I, O, S, Forkable>`）与 `control-manifest.ts`（descriptor format 3 / manifest format 5）；更新 `testing/test-primitives.ts` 与 `VaultScope` / `StateHostService` 目标类型 |
| `@pluxel/rolldown`                                                             | `compiler/semantics.ts` 提取 `static readonly [PLUXEL_SPEC]` 的 `forkable` 并校验非法形态；`control/generate.ts` 发射 `PluginDescriptor<..., true \| false>` 与更新 `contracts` 哈希；`vite/application.ts` 白名单保留工厂返回字面量纯身份槽位的 HMR 剥离；`compiler/deploy-env/analyze.ts` 扩展 `externalPlugins` 支持 `PluginRef` / `definitionAddress()` / 类标识符；`lint/` 新增 `external-plugins-no-unregistered-value-import`                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `@pluxel/host` & `@pluxel/host-vite`                                           | `host.ts`、`config.ts`、`forks.ts`、`node-declarations.ts`、`policy.ts`、`policy-input.ts` 全入口接入 `resolveNodeTarget` / `resolveDefinitionTarget`、统一 `token` 命名、更名 `externalPlugins`、为 `plugin(P, { forks })` 启用编译期 `forkable` 守卫、移除 fork 静默继承默认节点 `config`、删除 evidence 去壳补丁；`catalog.ts` 的 `assertPluginControlContract` 校验 `forkable` 漂移；`agent/sdk-types.ts`、`sdk.ts`、`control-target.ts` 切换为统一 `PluginControlTarget`（源码类/fork 同步获强类型 `config`，`ref.address` 回归纯地址，纯地址不挂 `instance` stub，`vault.provision` 接 `PluginNodeTarget`）                                                                                                                                                                                                                                                           |
| `@pluxel/services` & `@pluxel/commands` & `@pluxel/workbench` & `@pluxel/test` | `permissions/define.mts` 与 `commands/pluxel/definition.ts` 切换为 `owner.definitionAddress()`；`Commands.capture/execute`、`PermissionEngine.Catalog` 接 `PluginDefinitionTarget`；`d1` / `migrateD1` 与 `WorkbenchServiceOptions.initialShortcuts` 接 `PluginNodeTarget`；`service-host.ts`、`test/src/index.ts`、`workbench` 测试驱动切换为 `PluginTestTarget` + 强类型 `[PLUXEL_SPEC]` 配置                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `plugins/*`、`docs/`、`engineering/`                                           | `plugins/permissions` 用 `resolvePluginDefinitionAddress()` 替换私有 `PermissionPluginFilter`；`plugins/browser/invoice` 等迁为 `static readonly [PLUXEL_SPEC] = { forkable: true, ... } as const`；全仓测试、模板与文档同步迁移                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### 7.2 验证矩阵

1. **类型边界（`.typecheck.ts`）**：
   - `host.start(AbstractToken)`、`AbstractToken.nodeAddress()`、`AbstractToken.fork('a')`、`CounterPlugin.fork('a')`、`plugin(CounterPlugin, { forks: { east: {} } })`、`host.start(CounterPlugin.nodeAddress())`、`host.start(ExternalRef.forkNodeAddress('a'))`、`providerDefaults: [{ token: Cache, provider: CachePlugin.fork('east') }]`、`sdk.plugin(plainAddr).instance()`、`sdk.plugin(CounterPlugin).config` 均须触发 `@ts-expect-error`；
   - `host.start([PluginA, ForkableB.fork('east')])` 精准推导 `[PluginA, ForkableB]`；`host.start(RegionPlugin.fork('east'), { initialConfig })` 与 `sdk.plugin(InvoicePlugin.fork('east')).config.patch(...)` 强类型校验字段；
   - `CounterPlugin.definitionAddress()` / `.nodeAddress()`、`east.definitionAddress()` / `.nodeAddress()`、`ControlDescriptor.definitionAddress()` / `.nodeAddress()`、`ExternalRef.definitionAddress()` / `.nodeAddress()` / `.forkNodeAddress('east')` 全系返回类型准确。
2. **运行时安全、控制契约与 HMR**：
   - 展开复制 `{ ...east }`、`{ ...ControlDescriptor }` 与跨 Core 副本目标 fail-closed 抛 `DetachedPluginTargetError`；
   - `replaceDefinition(Old, New)` 后 `Old` 与 `Old.fork('east')` 均被 stale 拦截；
   - `assertPluginControlContract` 拒绝 `descriptor.forkable !== declaration.forkable` 的过期 `/control` 材料；
   - `sdk.plugin(plainAddr)` 满足 `'instance' in ref === false`；`sdk.plugin(typedCounter.address)` 诚实降级为纯发现地址；
   - `host-vite` 集成用例验证：`app.ts` 工厂字面量中 `dependencyOverrides` / `providerDefaults` / `vaultInventory` 直接引用已装配 `Provider` 类（且抽象令牌使用 `definePluginRef`）时，`?pluxel-assembly` 保持 detached，修改 `Provider` 走局部热替换不重启宿主；
   - `assertContractExports` 验证 `./commands` / `./permissions` / `./workbench` 零根入口加载。
3. **性能对照**：
   - 运行 `packages/core/bench`（`pluginForkCost`、`pluginCallerView`、`pluginLifecycle`）与 `packages/host/bench/config-persistence.mjs`，确认零热路径回退，且 `parsePluginNodeAddress(P.nodeAddress())`、`parsePluginNodeAddress(east.nodeAddress())` 零重新分配。
