# Plugin 目标引用与地址契约统一提案

本提案是 [Plugin 作者面与引用契约重构](README.md) 的外部调用层设计：在**保留 Plugin fork 能力**的前提下，解决全仓 `.address()`、`.nodeAddress()`、Plugin 类、`PluginDescriptor` 与 `PluginRef` 入参割裂的问题。让调用方在持有实现类或控制描述符时**默认直接传目标本身**，由消费侧按需提取定义或节点地址；将「代码执行目标」与「纯可序列化地址」彻底分离，同时守住模块加载、打包体积、Vite 局部 HMR 剥离与运行时性能边界。

相关现行机制见 [Plugin Identity](../../PLUGIN_IDENTITY.md)、[Plugin 系统](../../PLUGIN_SYSTEM.md)、[Plugin 控制](../../PLUGIN_CONTROL.md) 与 [Testing](../../TESTING.md)。插件内部作者面与 `@Plugin({ provides })` 单对象装饰器见 [作者面与声明契约](authoring-surface.md)；若未来经 [Plugin fork 的取舍](../REMOVE_PLUGIN_FORKS.md) 决定移除 fork，本方案只需移除 `.fork()` 与 `forkable` 即可平滑收口，默认节点调用点零改动。

---

## 1. 现状诊断：入参分裂与隐性性能损耗

### 1.1 当前 5 类入口形态割裂

同一套测试或脚本里，调用方必须记住多套不同形态的入参约定：

| 场景 / 入口                                                                                                               | 当前接收形态                                                                                | 源码位置                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/test` 节点操作（`start` / `stop` / `restart` / `require` / `isRunning` / `config.patch` / `workbench.open`）     | 仅收 `PluginInstanceNodeAddress`（必须反复写 `CounterPlugin.nodeAddress()`）                | [test-primitives.ts](../../../packages/core/src/testing/test-primitives.ts#L22)、[service-host.ts](../../../packages/services/src/testing/service-host.ts#L105-L127)  |
| `@pluxel/test` 目录/替换/默认提供方（`catalog.add` / `replaceDefinition` / `setDefault`）与 `@pluxel/host` 的 `plugin(P)` | 直接收类本身 `PluginConstructor` / `PluginToken`                                            | [service-host.ts](../../../packages/services/src/testing/service-host.ts#L69-L102)、[node-declarations.ts](../../../packages/host/src/node-declarations.ts#L102-L120) |
| 生产 `PluginHost` 控制与策略（`startNode` / `setAutoStart` / `setProviderDefault` / `dependencyOverrides`）               | 收纯 `PluginNodeAddress` / `PluginDefinitionAddress`                                        | [host.ts](../../../packages/host/src/host.ts#L108-L148)、[policy.ts](../../../packages/host/src/policy.ts#L98-L107)                                                   |
| `ScriptSdk.plugin(target)`                                                                                                | 收带证据或纯身份的 `PluginNodeAddress`（源码类和 `/control` 描述符都须写 `.nodeAddress()`） | [sdk-types.ts](../../../packages/host/src/agent/sdk-types.ts#L162)、[control-reference.ts](../../../packages/core/src/internal/control-reference.ts#L38-L49)          |
| Permissions 本地查询过滤（`PermissionPluginFilter`）                                                                      | 已在消费侧 duck-type 提取，同时接受类、`PluginRef`、描述符和纯地址                          | [contracts.ts](../../../plugins/permissions/src/contracts.ts#L33-L36)、[input.ts](../../../plugins/permissions/src/input.ts#L81-L91)                                  |
| 静态契约与非必需关系（`definePluginPermissions`、`defineCommandSpec`、`plugins.optional`、`plugins.attachTo`）            | 仅收 `PluginRef<T>`（`import type` 零加载）                                                 | [define.mts](../../../packages/services/src/permissions/define.mts#L206)                                                                                              |

### 1.2 根因：`nodeAddress()` 兼职两套职责的连锁缺陷

当前 `CounterPlugin.nodeAddress()` 被迫同时扮演**纯可序列化身份值**和**携带 constructor / control 证据的执行目标**（见 [definition.ts](../../../packages/core/src/plugins/runtime/definition.ts#L226-L238) 与 [plugin-address-evidence.ts](../../../packages/core/src/internal/plugin-address-evidence.ts#L20-L41)），引发了 5 个实际问题：

1. **打包再拆包的无意义往返**：测试或脚本手头明明已经持有 `CounterPlugin`，却必须先调 `.nodeAddress()` 把它包装进带 `[evidenceMarker]` symbol 的对象，再由 [resolvePluginTestTarget](../../../packages/core/src/testing/test-primitives.ts#L101-L126) 或 [normalizePluginTarget](../../../packages/host/src/agent/control-target.ts#L11-L41) 查 `evidenceByAddress` 拆包还原回 `CounterPlugin`。
2. **隐性 `canonicalNodeAddresses` 缓存 miss 与重复分配**：[createPluginNodeAddressEvidence](../../../packages/core/src/internal/plugin-address-evidence.ts#L26-L29) 通过 `{ ...address, [evidenceMarker]: ... }` 构造了一个不在 `canonicalNodeAddresses` WeakSet 中的新对象。每次调用 [parsePluginNodeAddress](../../../packages/core/src/plugins/runtime/identity.ts#L282-L297)（测试、Host、SDK、状态查询都会调）都会 miss 快速路径，走完 `Object.keys` + `assertExactKeys` + 重新 `Object.freeze` 分配新的默认节点对象。
3. **纯数据边界被迫到处打去壳补丁**：因为 `.nodeAddress()` 附带 symbol 标记，[policy-input.ts](../../../packages/host/src/policy-input.ts#L350-L363) 和 [protocol.ts](../../../packages/host/src/agent/protocol.ts#L328-L335) 必须特判剥离证据；测试断言甚至要写 `parsePluginNodeAddress(BrokenProviderPlugin.nodeAddress())` 才能与 `lifecycleReport.issues` 做 `toEqual`（见 [testing.md](../../../docs/plugin-development/testing.md#L199-L214)）。
4. **破坏 `app.ts` 的 Vite 局部 HMR 剥离**：[vite/application.ts](../../../packages/rolldown/src/vite/application.ts#L73-L101) 为了防止带 constructor 证据的 `nodeAddress()` 泄漏到启动快照，只要在 `app.ts` 中 `plugin(Provider)` 之外再引用一次 `Provider`（哪怕只为了在 `dependencyOverrides` 里写 `Provider.nodeAddress()`），就会放弃从 `?pluxel-assembly` 剥离该导入，导致局部热替换退化为整装配失效。
5. **编译期守卫缺口与命名含糊**：[BasePlugin.address](../../../packages/core/src/plugins/composition/BasePlugin.ts#L158-L176) 未标明是定义地址还是节点地址；`nodeAddress` 的 `this` 约束是 `abstract new`，导致抽象令牌调用 `StorageToken.nodeAddress()`、不可 fork 插件调用 `CounterPlugin.nodeAddress('east')` 都能通过 TypeScript 编译，拖到运行时才失败。

---

## 2. 核心设计原则与被否决的方案

### 2.1 三条硬原则

1. **执行目标（Target）与纯地址（Address）彻底分离**：
   - **目标**承载代码侧身份与执行证据（具体类本身、`.fork(forkId)` 目标、`/control` 描述符）；不可直接 `JSON.stringify`。
   - **地址**回归 100% 纯 `canonical*` 冻结数据（无 symbol 标记、无 WeakMap 证据），天然满足 `JSON.stringify`、RPC、持久化与深度 `toEqual`。
2. **按 `import` 物理边界隔离加载成本（硬边界）**：
   - 模块**本来就需要运行时实现**（值导入 `import { Foo }`）→ 直接传 `Foo` 或 `Foo.fork('id')`；
   - 模块**绝不能拉起目标实现与依赖树**（类型导入 `import type { Foo }`）→ 只收 `PluginRef<T>` 或无实现的 `/control` 描述符。
   - **禁止**让编译器悄悄擦除值导入来伪装统一：值导入就是运行时加载承诺，必须让人眼、TS `verbatimModuleSyntax` 和 bundler 看到的依赖图完全一致。
3. **入口一次归一化，内核全路径单态（Monomorphic）**：
   - 联合目标类型只存在于公开 API 入口层；跨过边界立即归一化为 canonical `PluginNodeAddress` / `PluginDefinitionAddress` + 可选证据。Core 图计算、`PluginSlotRegistry`、CallerView、权限裁决与日志热路径保持 100% 纯 Slot / Address 单态路径。

### 2.2 为什么不拆 `BasePlugin` / `ForkPlugin` 双基类，也不改名叫 `.id` / `.nodeId`

1. **不拆 `BasePlugin` 与 `ForkPlugin` 两个基类**：
   - **单继承与抽象能力令牌冲突**：`@Plugin({ provides: AbstractToken })` 强制校验实现类继承抽象基类（[PluginDecorator.ts](../../../packages/core/src/plugins/decorators/PluginDecorator.ts#L67-L69)，如 `PlaywrightPlugin extends Playwright`）。拆出 `ForkPlugin` 会导致具体实现无法同时继承抽象令牌与 `ForkPlugin`；把 `ForkPlugin` 压到抽象令牌上又会把部署特性强加给所有实现者；用 mixin 则破坏静态 AST 分析与 `isolatedDeclarations`。
   - **“fork 与 `default` 通信”违背平行节点模型**：`default` 与 `fork('east')` 是对等部署节点（可只启 `east` 不启 `default`）。在基类开通信侧门会制造 DI 图外的隐形依赖边；需要主从协调或共享连接池的场景应使用单插件内领域目录（如 Redis / S3）。
2. **不将 `.definitionAddress()` / `.nodeAddress()` 改名为 `.id` / `.nodeId(forkId?)`**：
   - **避免标量错觉**：在 JS/TS 与 Pluxel 全仓（`forkId`、`roleId`、`scopeId`、`groupId`、`rootId`、`bootId`）中，`*Id` 一律指代可 `===`、可直接作 `Map` key 与模板字符串插值的原始标量；而这里返回的是结构化 `Address` 对象，命名 `.id` 会诱导 `map.set(Foo.id, ...)` 或 `` `${Foo.id}` ``（输出 `[object Object]`）并破坏 [PLUGIN_IDENTITY.md](../../PLUGIN_IDENTITY.md#规范词汇) 词汇体系。
   - **方法而非 getter**：TS 禁止 getter 声明 `this` 参数（`TS1054`），无法在编译期拦截抽象类；调试器/断言工具展开未 lowering 类时触发 getter 也会意外抛错。
   - **不再给 `.nodeAddress()` 保留 `forkId?`**：fork 统一通过 `.fork(forkId)` 表达，避免同一类上出现两个传 `forkId` 却返回不同语义（纯地址 vs 执行目标）的入口。

---

## 3. 统一目标与地址模型（Public Contract）

### 3.1 声明可分叉：`static readonly forkable = true`

将可分叉能力从装饰器选项移至类自身的只读静态字段，作为**单一事实来源**（同时配合 [authoring-surface.md](authoring-surface.md) 将 `@Plugin` 收口为单对象参数）：

```ts
import { BasePlugin, Plugin } from '@pluxel/core'

// 普通插件（99%）：无任何 fork 声明
@Plugin({ displayName: 'Counter' })
export class CounterPlugin extends BasePlugin {}

// 可分叉插件：兼容 extends BasePlugin 与 extends AbstractToken
@Plugin({ provides: Playwright, displayName: 'Playwright' })
export class PlaywrightPlugin extends Playwright {
	static readonly forkable = true
}
```

**编译期与运行期规则**：

- **移除 `PluginOptions.forkable`**，避免装饰器与静态字段双写漂移。
- **编译器语义分析（[semantics.ts](../../../packages/rolldown/src/compiler/semantics.ts)）**：
  - 只检查类体自身的 `PropertyDefinition`（`static: true`、`key: 'forkable'`），**不继承**父类声明；
  - 要求必须写 `readonly` 且初值为字面量 `true`；写出 `static forkable = true`（TS 会拓宽为 `boolean`）、`static readonly forkable = false` 或在 `abstract class` 上声明 `forkable` 均在编译期报错。
- **lowering ABI（[definition.ts](../../../packages/core/src/plugins/runtime/definition.ts#L35-L43)）**：
  - `PluginDefinitionLoweringPayload` 新增 `readonly forkable?: true`，存入 `addressByConstructor`；
  - `consumePluginDefinitionCandidate` 直接读取 lowered `facts.forkable === true`，并核对 `Object.hasOwn(ctor, 'forkable')` 一致性，防止运行期篡改。
- **生成控制材料（[control-manifest.ts](../../../packages/core/src/internal/control-manifest.ts)）**：
  - `PluginControlDescriptorData`（升级为 format 3 / manifest format 5）新增 `readonly forkable: boolean`；
  - [generate.ts](../../../packages/rolldown/src/control/generate.ts#L1124) 发射 `PluginDescriptor<I, O, S, true | false>`，使源码类与 `/control` 描述符在 fork 权限上编译期/运行期完全对称。

### 3.2 全系同构的方法面：`.definitionAddress()` / `.nodeAddress()` / `.fork(forkId)`

所有 5 类引用对象对齐同一套方法名（与 Core 现行 [PluginNodeInfo](../../../packages/core/src/plugins/runtime/PluginDefinitions.ts#L62-L68) 与 [PluginSlotRegistry](../../../packages/core/src/plugins/runtime/identity.ts#L382-L392) 逐字一致），无需额外顶层 `pluginFork` 函数：

| 持有对象                                                 | 角色与证据级别                       | `.definitionAddress()`    | `.nodeAddress()`                               | `.fork(forkId)`                                                                                                    |
| -------------------------------------------------------- | ------------------------------------ | ------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `CounterPlugin`（具体类）                                | 默认节点目标 + 构造器证据            | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（0 参数）           | ❌ 非 forkable，TS 编译期拒绝                                                                                      |
| `InvoicePlugin`（具体可分叉类）                          | 默认节点目标 + 构造器证据            | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（0 参数）           | `PluginSourceForkTarget<InvoicePlugin>`                                                                            |
| `StorageToken`（抽象类）                                 | 抽象定义令牌                         | `PluginDefinitionAddress` | ❌ TS 编译期拒绝（`this: Newable`）            | ❌ TS 编译期拒绝                                                                                                   |
| `InvoicePlugin.fork('east')`（`PluginSourceForkTarget`） | Fork 节点目标 + 构造器证据           | `PluginDefinitionAddress` | `PluginForkNodeAddress`                        | —（已是 fork 目标）                                                                                                |
| `Counter` / `Invoice`（`/control` `PluginDescriptor`）   | 默认节点目标 + 控制证据              | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`                     | 仅 `Forkable = true` 存在 → `PluginControlForkTarget<I, O, S>`（同样含 `.definitionAddress()` / `.nodeAddress()`） |
| `ExternalRef`（`definePluginRef<T>()`）                  | 零加载静态定义引用（**无执行证据**） | `PluginDefinitionAddress` | `PluginDefaultNodeAddress`（纯地址，惰性创建） | `PluginForkNodeAddress`（**纯地址，无执行证据**）                                                                  |

**架构复杂度与权衡透明说明**：

- **零额外运行时开销**：
  - `BasePlugin` 静态方法挂在 `BasePlugin` 构造函数原型链上，0 字节每类/每实例内存；
  - `PluginSourceForkTarget`、`PluginControlForkTarget` 与 `PluginRef` 各自共用一个冻结 prototype 对象（`Object.create(proto)` + 私有 `WeakMap`），**每个实例分配 0 个闭包函数**；
  - `PluginRef.nodeAddress()` 惰性缓存 `defaultNode`，只用到 `definitionAddress()` 的 `PluginRef` 零额外对象分配，且编译器 [resolveTypeAddress](../../../packages/rolldown/src/compiler/semantics.ts#L2202-L2215) 保持 O(1) 纯语法解析、**完全不改动**，不读取任何第三方包源码。
- **已知的两处轻微边界（均安全且可控）**：
  1. **IDE 补全**：因为 `static fork` 定义在 `BasePlugin` 上，不可 fork 的 `CounterPlugin.` 补全列表仍会列出 `fork`，但一调用立刻触发 TS 编译错误（`/control` 描述符则仅在 `Forkable = true` 时才存在 `.fork` 字段）。
  2. **`PluginRef` 静态校验边界**：`definePluginRef<T>()` 接收实例类型 `T`（而非 `typeof T`），TypeScript 无法从实例类型静态区分 `StorageToken` 是否抽象或 `ExternalRegion` 是否可 fork，因此 `ExternalRef.nodeAddress()` / `ExternalRef.fork('east')` 的具体性/分叉性检查落在 Host 接纳边界。由于它们**只返回无执行证据的纯地址**，编译期与运行期都无法伪造传入 `@pluxel/test` 的 `host.start()` 或 `sdk.plugin().instance()`。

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

	/** 返回携带构造器证据的不可变 fork 目标；抽象类与未声明 static readonly forkable = true 的类在编译期拒绝。 */
	static fork<P extends ForkablePluginConstructor>(
		this: P,
		forkId: string,
	): PluginSourceForkTarget<InstanceType<P>> {
		return pluginSourceForkOf(this, forkId)
	}
}

// 2. 可分叉构造器、Fork 目标与零加载 PluginRef
export type ForkablePluginConstructor<T extends BasePlugin = BasePlugin> = Newable<T> &
	Readonly<{ readonly forkable: true }>

declare const PLUGIN_FORK_TARGET: unique symbol

/** 携带源码构造器证据的不可变 fork 目标；不可直接 JSON 序列化。 */
export interface PluginSourceForkTarget<T extends BasePlugin = BasePlugin> {
	readonly [PLUGIN_FORK_TARGET]: Readonly<{
		readonly kind: 'constructor'
		readonly instance: (value: T) => T
	}>
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginForkNodeAddress
}

/** 零加载静态引用（import type + definePluginRef<T>()），无执行证据；全部投影返回纯 canonical 地址。 */
export interface PluginRef<T> {
	readonly [PLUGIN_REF]: (_value: T) => T
	definitionAddress(): PluginDefinitionAddress
	nodeAddress(): PluginDefaultNodeAddress
	fork(forkId: string): PluginForkNodeAddress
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
	| PluginRef<any>
	| PluginSourceForkTarget<any>
	| PluginControlForkTarget<any, any, any>
	| PluginDefinitionAddress
	| PluginNodeAddress

export type PluginNodeTarget =
	| PluginConstructor
	| PluginSourceForkTarget<any>
	| PluginDescriptor<any, any, any, any>
	| PluginControlForkTarget<any, any, any>
	| PluginNodeAddress

export type PluginForkNodeTarget =
	| PluginSourceForkTarget<any>
	| PluginControlForkTarget<any, any, any>
	| PluginForkNodeAddress

export function resolvePluginDefinitionAddress(
	target: PluginDefinitionTarget,
): PluginDefinitionAddress
export function resolvePluginNodeAddress(target: PluginNodeTarget): PluginNodeAddress
```

**关键失败边界（Fail-Fast）**：

- `CounterPlugin.fork('east')`：TS 编译期直接报错（缺少 `readonly forkable: true`）；JS / `as any` 调用在 `pluginSourceForkOf` 内立即检查 `addressByConstructor.get(ctor)?.forkable === true` 与 `readForkId(forkId)`，当场抛 `TypeError`。
- `StorageToken.nodeAddress()` / `StorageToken.fork('east')`：抽象类不满足 `Newable<BasePlugin>`，编译期拒绝；运行期同步校验 `facts.kind === 'plugin'`。
- **拷贝 / 跨 Realm 防护**：目标对象（`PluginSourceForkTarget`、`PluginControlForkTarget`、`PluginDescriptor`）携带跨 realm 标记 `Symbol.for('@pluxel/core/plugin-target')`。展开复制（`{ ...east }`）或来自其他 Core 副本的对象因不在本 realm 私有 `WeakMap` 中，归一化入口一律 fail-closed 抛 `DetachedPluginTargetError`。

### 3.4 全系统 5 类 API 输入边界矩阵

| 消费域                                                                                                                                                                      | 入口类型约束                                                                                                                  | 编译期拒绝                                                                                        | 运行期能力                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`@pluxel/test`** (`start` / `stop` / `restart` / `require` / `isRunning` / `config.patch` / `workbench.open` / `commit`)                                                  | `PluginTestTarget = PluginConstructor \| PluginSourceForkTarget<any>`；`forks.ensure/remove` 收 `PluginSourceForkTarget<any>` | 抽象类、非 forkable fork、纯地址（含 `ExternalRef.nodeAddress()` / `.fork()`）、`/control` 描述符 | 直接持有精确 `implementation` 构造器；`replaceDefinition` 后旧类或旧 `.fork()` 均被 stale 校验拒绝                                                                                                                                                                  |
| **`ScriptSdk.plugin(target)`**                                                                                                                                              | `PluginControlTarget = PluginNodeTarget`                                                                                      | 抽象类、非 forkable fork、无效联合写配置                                                          | 源码类/fork → 强类型 `instance()` + 动态 `config`；`/control` 描述符/fork → 强类型 `instance()` + 强类型 `config`；纯 `PluginNodeAddress`（含发现地址与 `ExternalRef.fork()`）→ 动态 `config`、无 `instance()`；返回句柄的 `ref.address` 恒为纯 `PluginNodeAddress` |
| **生产 `PluginHost` & `HostDeclarations`** (`startNode` / `stopNode` / `config.*` / `setAutoStart` / `setProviderDefault` / `setDependencyOverride` / `forks.*` / `policy`) | 节点位收 `PluginNodeTarget`；fork 位收 `PluginForkNodeTarget`；definition 位收 `PluginDefinitionTarget`                       | 抽象类直接传入节点位、默认节点传入 `forks.*`                                                      | 入口第一时间归一化为纯 canonical `PluginNodeAddress` / `PluginDefinitionAddress`，持久层与 Coordinator 零改动                                                                                                                                                       |
| **本地领域查询 / 动态调用**（`PermissionsPlugin` 过滤、`Commands` 动态调用）                                                                                                | `PluginDefinitionTarget`                                                                                                      | 无关对象                                                                                          | 复用 Core `resolvePluginDefinitionAddress(target)`，删除权限插件私有 duck-typing 逻辑                                                                                                                                                                               |
| **静态零加载声明**（`plugins.optional`、`plugins.attachTo`、`definePluginPermissions`、`defineCommandSpec`、未来 `workbench.define`）                                       | **只收 `PluginRef<T>`**                                                                                                       | 任何类本体、描述符、纯地址                                                                        | 100% `import type` 擦除，零模块加载、零打包依赖、零 HMR 传染                                                                                                                                                                                                        |

---

## 4. 端到端使用对照（Before / After）

### 4.1 `@pluxel/test` 单元测试

```ts
// Before
const counter = await host.start(CounterPlugin.nodeAddress())
await host.stop(CounterPlugin.nodeAddress())
expect(host.isRunning(CounterPlugin.nodeAddress())).toBe(false)

const east = RegionPlugin.nodeAddress('east')
await host.start(east, { initialConfig: { region: 'east' } })

expect(failure.lifecycleReport.issues).toContainEqual(
	expect.objectContaining({
		plugin: parsePluginNodeAddress(BrokenProviderPlugin.nodeAddress()),
		kind: 'start_failed',
	}),
)
```

```ts
// After（零额外 helper 导入！）
// 1. 默认节点：直接传类（StorageToken 等抽象类编译期直接报错）
const counter = await host.start(CounterPlugin)
const [a, b] = await host.start([PluginA, PluginB])
await host.stop(CounterPlugin)
expect(host.isRunning(CounterPlugin)).toBe(false)
await host.config.patch(WorkerPlugin, { set: { concurrency: 8 } })
await host.workbench.open({ target: CounterPlugin, entry: myView, principal })

// 2. 分叉节点：仅对 static readonly forkable = true 的类合法
const east = RegionPlugin.fork('east')
await host.start(east, { initialConfig: { region: 'east' } })

await host.commit((change) => {
	change.catalog.add([MockStoragePlugin, ConsumerPlugin])
	change.dependencies.setDefault({ requirement: StorageToken, provider: MockStoragePlugin })
	change.dependencies.setOverride({
		consumer: ConsumerPlugin,
		requirement: RegionToken,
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
// 源码类（同项目开发脚本）
import { CounterPlugin } from '../src/counter'
import { InvoicePlugin } from '../src/invoice'

const counter = sdk.plugin(CounterPlugin)
const { instance } = await counter.instance()
const east = sdk.plugin(InvoicePlugin.fork('east'))

// 生成控制入口（无源码 / 强类型 config，用法 100% 同构）
import { Counter, Invoice } from '@acme/app/control'

const typedCounter = sdk.plugin(Counter)
await typedCounter.config.patch({ set: { step: 2 } })
const typedEast = sdk.plugin(Invoice.fork('east'))

// 动态发现（纯 JSON 地址，无 instance()，仅状态/启停/动态配置）
const page = await sdk.plugins.list()
const discovered = sdk.plugin(page.items[0]!.address)
await discovered.restart()

// 脚本返回纯 JSON：ref.address 天然是纯 canonical PluginNodeAddress
return { node: typedCounter.address }
```

### 4.3 应用装配 `app.ts`（兼顾易写性与零额外加载/HMR）

```ts
import { definePluginRef } from '@pluxel/core'
import { defineApplication, plugin } from '@pluxel/host'
import type { CacheBackend } from '@pluxel/plugin-cache'
import type { DynamicPlugin } from '@acme/dynamic-plugin'
import type { ExternalRegion } from '@acme/external-region'
import { RedisCacheBackendPlugin } from '@pluxel/plugin-redis'
import { ReportPlugin } from './report'

// 只需身份、不想拉起实现时，使用 import type + definePluginRef
const CacheBackendRef = definePluginRef<CacheBackend>()
const DynamicPluginRef = definePluginRef<DynamicPlugin>()
const ExternalRegionRef = definePluginRef<ExternalRegion>()

export default defineApplication(() => ({
	plugins: [
		plugin(RedisCacheBackendPlugin),
		plugin(ReportPlugin, {
			// 已装配插件可直接写类；跨包依赖或跨包 fork 直接用 Ref / Ref.fork('east')（零值导入）
			dependencyOverrides: [
				{ requirement: CacheBackendRef, provider: RedisCacheBackendPlugin },
				{ requirement: ExternalRegionRef, provider: ExternalRegionRef.fork('east') },
			],
		}),
	],
	pluginNodes: [{ definition: DynamicPluginRef, autoStart: true }],
	policy: {
		providerDefaults: [{ token: CacheBackendRef, provider: RedisCacheBackendPlugin }],
	},
}))
```

---

## 5. 硬边界深度设计：模块加载、打包体积与 Vite HMR

### 5.1 契约子路径与可选依赖零泄漏

- `definePluginPermissions`、`defineCommandSpec`、`plugins.optional`、`plugins.attachTo`（及未来 `workbench.define`）**绝不放宽为接收类本体**，只收 `PluginRef<T>`。
- TypeScript `verbatimModuleSyntax` 与现有 `use-type-import-for-plugin-ref` lint 规则保证跨包声明只产生 `import type`，构建后经 `assertContractExports` 验证 `./commands` / `./permissions` 子路径绝不触发根入口加载。

### 5.2 修复 `app.ts` 的 Vite 局部 HMR 剥离

在 [packages/rolldown/src/vite/application.ts](../../../packages/rolldown/src/vite/application.ts#L73-L101) 中，当前只要在 `plugin(Provider)` 之外再出现任何 `Provider` 标识符，`detached.delete('Provider')` 就会取消剥离。原因在于：

1. 旧 `nodeAddress()` 带 constructor 证据，可能被捕获进启动快照；
2. `prepare` / `launch` 中的任意代码可能把 `Provider` 闭包进长寿命回调（HMR 后会变成旧 constructor）。

在**纯地址不再携带 constructor 证据**之后，`splitApplication()` 可以精确区分这两类出现位置：

- **安全可保持剥离的位置（白名单）**：位于静态 `HostDeclarations` 声明字面量内的纯身份字段，具体包括：
  - `plugins[*]` 选项中的 `dependencyOverrides[*].{requirement, provider}`
  - `policy.providerDefaults[*].{token, provider}`
  - `policy.dependencyOverrides[*].{consumer, requirement, provider}`
  - 传入上述字段的 `Provider.fork('id')` / `Provider.definitionAddress()` / `Provider.nodeAddress()`
- **为什么 100% 安全**：`snapshotHostDeclarations()` 在启动时**同步**把上述字段归一化为纯 canonical `PluginDefinitionAddress` / `PluginNodeAddress`，不保留 constructor 引用；而插件的 canonical address（`entry + exportName`）在单文件 HMR 修改实现体时恒定不变。
- **保守不剥离的位置**：`prepare`、`launch`、`acceptStartup` 或工厂体中任意非声明语句若引用了 `Provider`，仍保持 `detached.delete('Provider')`，杜绝旧 constructor 泄漏到运行闭包。

这样在 `app.ts` 里既能直接写 `provider: RedisCacheBackendPlugin`（零样板），又能在修改 `RedisCacheBackendPlugin` 时继续走局部 `updateCatalog` 热替换，**不触发整宿主重启**。

### 5.3 `pluginNodes` 与 `deploy-env` 静态分析防误加载

- [packages/rolldown/src/compiler/deploy-env/analyze.ts](../../../packages/rolldown/src/compiler/deploy-env/analyze.ts#L345-L395) 同步扩展 `pluginNodes[].definition` 支持：
  1. `definePluginRef<T>()` 绑定的 `PluginRef`（**推荐默认**，零值导入，支持直接传 `Ref` 或 `Ref.definitionAddress()`）；
  2. 字面量 `PluginDefinitionAddress`；
  3. `Plugin.definitionAddress()` / `resolvePluginDefinitionAddress(X)` 或直接 `Plugin` 标识符（兼容已导入场景）。
- 新增一条 Oxlint 规则（如 `pluxel/plugin-nodes-no-unregistered-value-import`）：若 `pluginNodes` 引用了一个通过**值导入**进来的 Plugin 类，且该类**未**出现在同一文件的 `plugins: [plugin(...)]` 中，给出明确诊断建议改用 `import type` + `definePluginRef<T>()`，从源头防止开发者为了写一条配置无意间把整个动态插件及依赖树打进主应用 bundle。

---

## 6. 性能分析与零热路径损耗保证

### 6.1 逐路径运行时开销对比

核心内部提供单一归一化模块 `@pluxel/core/internal/plugin-target`（`resolveDefinitionTarget`、`resolveNodeTarget`、`resolveSourceTestTarget`）：

| 路径                                                                           | 现状（`CounterPlugin.nodeAddress()`）                                                                                                                                                         | 本提案（直接传 `CounterPlugin`）                                                                                                                                           | 收益                                                                                |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 默认节点：`host.start(P)` / `sdk.plugin(P)`                                    | WeakMap ×3（`addressByConstructor` → `evidenceByAddress` → `ctor.address()`）+ `canonicalNodeAddresses` **miss** + `Object.keys` + `Object.freeze` 新地址 + 字符串比对 + `Object.freeze` 结果 | `typeof target === 'function'` → WeakMap ×1（`addressByConstructor`）直取预缓存 canonical `defaultNode` + `target` 本身即 `ctor`                                           | **消除 2 次 WeakMap、消除缓存 miss 与 2 次对象冻结分配**                            |
| 复用 fork：`const e = P.fork('east')`                                          | 创建时 `parsePluginNodeAddress` + 拷贝挂 `[evidenceMarker]`；每次消费均重复 miss `canonicalNodeAddresses` 并重新冻结                                                                          | 创建时 1 次 `canonicalForkNodeAddress` + 共享 prototype 冻结对象（0 闭包）+ 注册私有 WeakMap；每次消费 1 次 WeakMap 命中直取已缓存 canonical `address` 与 `implementation` | **0 闭包分配、消除消费端重复解析与分配**                                            |
| 纯地址提取：`P.nodeAddress()` / `P.definitionAddress()` / `e.nodeAddress()`    | `nodeAddress()` 返回带 `[evidenceMarker]` 对象，跨边界时再触发去壳                                                                                                                            | 直接返回已在 `canonical*` WeakSet 注册的纯冻结对象                                                                                                                         | **O(1) 零分配，后续 `parsePluginNodeAddress` / `pluginNodeIndexKey` 100% 缓存命中** |
| `PluginRef` 投影：`Ref.definitionAddress()` / `.nodeAddress()` / `.fork('id')` | 仅有 `.definition` 字段                                                                                                                                                                       | 共用冻结 prototype（0 闭包），`defaultNode` 惰性缓存，零编译器额外成本                                                                                                     | **未调用 `.nodeAddress()` 时零额外内存**                                            |
| `policy-input` / `protocol` 边界校验                                           | 每个对象节点都要 `try { readPluginNodeAddressEvidence(...) }`                                                                                                                                 | 删除特判分支，纯地址按普通 canonical 对象处理                                                                                                                              | **简化热/温路径校验逻辑**                                                           |
| 运行期热路径（DI facade、权限 `can()`、Slot lookup、日志）                     | 只吃 `PluginNodeSlot` / `definitionKey`                                                                                                                                                       | **完全不变**                                                                                                                                                               | **0 纳秒回退，零多态污染**                                                          |

### 6.2 内存与 GC 边界（严守有界缓存）

- **默认节点**：在 `__setPluginDefinition` 时 1:1 预创建并存入 `addressByConstructor: WeakMap<PluginToken, PluginAddressProjection>`（含 canonical `definition`、canonical `defaultNode`、`forkable`）。大小严格 O(已加载插件类数量)，HMR 卸载旧模块后随 constructor GC 自动回收。
- **Fork 目标**：**不做**按 `(ctor, forkId)` 的无界缓存（避免动态/恶意 `forkId` 导致内存泄漏）。`P.fork(forkId)` 每次返回一个挂载在共享 prototype 上的小型冻结对象并写入 `WeakMap<object, TargetEvidence>`，调用方未持有引用时即可立即被 GC 回收；需要高频复用时由调用方自行 `const east = P.fork('east')`。

### 6.3 TypeScript 类型检查性能控制

为了避免放宽联合入口拖慢 IDE 与 `vp run verify:typecheck`：

1. **联合止步于公开入口**：只在 `TestHost`、`PluginHost`、`ScriptSdk`、`resolvePluginDefinitionAddress`、`resolvePluginNodeAddress` 入口接受联合目标；所有内部函数、状态快照、coordinator 和 service 签名继续只使用单一 `PluginNodeAddress` / `PluginDefinitionAddress`。
2. **`@pluxel/test` 类型推导更轻**：`PluginInstanceFor<T>` 从抽取深层 symbol phantom type 简化为直接的 `T extends Newable<infer S extends BasePlugin> ? S : T extends PluginSourceForkTarget<infer S> ? S : never`，字面量数组 batch `host.start([A, B, east])` 的元组推导更快、报错更直观。
3. **`ScriptPlugin<T>` 扁平化分派**：在 [sdk-types.ts](../../../packages/host/src/agent/sdk-types.ts#L99-L138) 中，将 `PluginControlTarget` 先映射为单一的规范内部描述 `TargetEvidence<T>`（`constructor` / `control` / `address` 三分支），避免对 5 种输入形态做两两笛卡尔积条件类型展开。

---

## 7. 影响范围与验证矩阵

### 7.1 受影响包与关键改动点

| 包 / 领域                                                 | 关键改动                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/core`                                            | 将 `BasePlugin.address` 更名为 `definitionAddress()`、`nodeAddress()` 改为 0 参数纯数据方法（`this: Newable<BasePlugin>`，去掉 `forkId` 与 evidence symbol）、新增 `static fork<P extends ForkablePluginConstructor>(this: P, forkId: string)`；移除 `PluginOptions.forkable`；在 `definition.ts` 的 `PluginDefinitionLoweringPayload` 增加 `forkable?: true` 并缓存纯 canonical `defaultNode`；升级 `PluginRef` 共用 prototype 提供 `.definitionAddress()` / `.nodeAddress()` / `.fork(forkId)`；新增 `resolvePluginDefinitionAddress`、`resolvePluginNodeAddress` 与 `internal/plugin-target.ts`（替代 `plugin-address-evidence.ts`）；更新 `control-reference.ts`（`PluginDescriptor<I, O, S, Forkable>`）与 `control-manifest.ts`（descriptor format 3 / manifest format 5）；更新 `testing/test-primitives.ts` |
| `@pluxel/rolldown`                                        | `compiler/semantics.ts` 提取 `static readonly forkable = true` 并校验非法形态；`control/generate.ts` 发射 `PluginDescriptor<..., true \| false>`；`vite/application.ts` 白名单保留纯身份声明槽位的 HMR 剥离；`compiler/deploy-env/analyze.ts` 扩展 `pluginNodes` 支持 `PluginRef` / `definitionAddress()` / 类标识符；`lint/` 新增 `pluginNodes` 误值导入检查                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `@pluxel/host` & `@pluxel/host-vite`                      | `host.ts`、`config.ts`、`forks.ts`、`node-declarations.ts`、`policy-input.ts` 入口接入 `resolveNodeTarget` / `resolveDefinitionTarget`，并删除 `policy-input.ts` 与 `agent/protocol.ts` 中的 evidence 去壳补丁；`agent/sdk-types.ts`、`agent/sdk.ts`、`agent/control-target.ts` 切换为统一 `PluginControlTarget`，`ref.address` 回归纯 `PluginNodeAddress`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `@pluxel/services` & `@pluxel/test` & `@pluxel/workbench` | `service-host.ts`、`test/src/index.ts`、`workbench` 测试驱动切换为新 `PluginTestTarget`；`packages/test/src/*.typecheck.ts` 补齐抽象类拒绝、非 forkable 拒绝、batch 元组推导与纯地址拒绝负例                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `@pluxel/commands` & `plugins/*`                          | `plugins/permissions` 用 `resolvePluginDefinitionAddress()` 替换私有 `PermissionPluginFilter` + `definitionKey` 逻辑；`plugins/browser/invoice` 等将 `@Plugin({ forkable: true })` 迁为 `static readonly forkable = true`；全仓测试与示例迁移                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `docs/` & `engineering/`                                  | 同步 `PLUGIN_IDENTITY.md`、`PLUGIN_CONTROL.md`、`TESTING.md`、`HMR.md`、`docs/plugin-development/testing.md`、`docs/development/plugin-control.md` 与模板项目                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### 7.2 建议的验证矩阵

1. **类型边界（`.typecheck.ts`）**：
   - `host.start(AbstractToken)`、`AbstractToken.nodeAddress()`、`AbstractToken.fork('a')`、`CounterPlugin.fork('a')`、`host.start(CounterPlugin.nodeAddress())`、`host.start(ExternalRef.fork('a'))`、`sdk.plugin(plainAddr).instance()` 均须触发 `@ts-expect-error`；
   - `host.start([PluginA, ForkableB.fork('east')])` 精准推导 `[PluginA, ForkableB]`；
   - `sdk.plugin(ControlDescriptor)`、`sdk.plugin(ForkableControl.fork('east'))` 与混合 union 分支保持原有 `config` 读写精度；
   - `CounterPlugin.definitionAddress()` / `.nodeAddress()`、`east.definitionAddress()` / `.nodeAddress()`、`ControlDescriptor.definitionAddress()` / `.nodeAddress()`、`ExternalRef.definitionAddress()` / `.nodeAddress()` / `.fork('east')` 全系返回类型准确。
2. **运行时安全与 HMR**：
   - 展开复制 `{ ...east }`、`{ ...ControlDescriptor }` 与跨 Core 副本目标 fail-closed 抛 `DetachedPluginTargetError`；
   - `replaceDefinition(Old, New)` 后 `Old` 与 `Old.fork('east')` 均被 stale 拦截；
   - `host-vite` 新增集成用例：验证 `app.ts` 中 `dependencyOverrides` / `providerDefaults` 直接引用已装配 `Provider` 类时，`?pluxel-assembly` 仍保持 detached，修改 `Provider` 不触发整宿主重启；
   - `assertContractExports` 验证 `./commands` / `./permissions` 零根入口加载。
3. **性能对照**：
   - 运行 `packages/core/bench`（`pluginForkCost`、`pluginCallerView`、`pluginLifecycle`）与 `packages/host/bench/config-persistence.mjs`，确认无任何热路径回退，且 `parsePluginNodeAddress(P.nodeAddress())`、`parsePluginNodeAddress(east.nodeAddress())` 零重新分配。
