---
title: 事件：提供方通道与全局广播
description: 通过提供方插件的具名 EventChannel 发布和订阅业务事件，或用 ctx.events.bus 广播宿主范围的通知。
---

业务事件有明确的提供方时，优先将它声明为该插件的具名 `EventChannel` 属性。像 `billing.invoicePaid` 这样的调用同时给出了发布方和事件名，从属性定义就能看到载荷类型。消费方通过插件依赖取得通道。宿主范围内、无需依赖特定提供方的通知通过 `ctx.events.bus.emit(name, ...)` 广播。

## 场景选型

| 场景                                                      | 推荐方案                                                                              | 机制说明                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 特定插件的业务事件（如支付成功、文件导出完成）            | `EventChannel`                                                                        | 挂载在提供方插件上，消费方需声明依赖该插件             |
| 松耦合状态通知（如用户登出、全局配置重载）                | `ctx.events.bus`                                                                      | 全局广播，任意插件均可监听或发布，不建立 DI 边         |
| 多个插件按顺序尝试处理同一请求                            | `EventChannel.chain()`                                                                | 第一个认领请求的处理器决定结果                         |
| 开放式动态能力注册与查询（如多平台适配器、模型 Provider） | [中心注册表 + `declare module`](./model.md#中心注册表与-declare-module开放式动态扩展) | 扩展向中心插件注册并增广类型，不触发中心与业务联动重启 |
| 由指定插件处理并返回结果的操作                            | 直接方法调用                                                                          | 通过构造函数依赖直接调用对方的方法                     |

## 提供方通道（`EventChannel`）

用 `this.ctx.events.channel<T>()` 创建通道，作为提供方插件的直接属性。每次调用都返回独立的 `EventChannel<T>`，即使载荷类型相同，各自的实例也只通知自己的监听器。消费方通过构造函数注入提供方，从该属性订阅，消费方停止时会自动退订。

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'

type Invoice = { id: string }
declare function recordPayment(invoice: Invoice): Promise<void>

@Plugin({ displayName: 'Billing' })
export class BillingPlugin extends BasePlugin {
	readonly invoicePaid = this.ctx.events.channel<readonly [invoice: Invoice]>()

	async pay(invoice: Invoice) {
		await recordPayment(invoice)
		this.invoicePaid.emit(invoice)
	}
}

@Plugin({ displayName: 'Invoice observer' })
export class InvoiceObserverPlugin extends BasePlugin {
	constructor(private readonly billing: BillingPlugin) {
		super()
	}

	protected override init() {
		this.billing.invoicePaid.on((invoice) => {
			this.ctx.logger.info('Invoice paid', { invoiceId: invoice.id })
		})
	}
}
```

### 将相关通道放在同一个属性下

一个提供方公开多个相关事件时，用 `this.ctx.events.group(channel => ({ ... }))` 声明这组通道。回调中的 `channel` 已绑定当前 Context，可以直接创建不同载荷的通道。提供方用 `this.events.invoicePaid.emit(...)` 发布，消费方用 `billing.events.invoicePaid.on(...)` 订阅。

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'

@Plugin()
export class Billing extends BasePlugin {
	readonly events = this.ctx.events.group((channel) => ({
		invoicePaid: channel<readonly [invoiceId: string]>(),
		invoiceVoided: channel<readonly [invoiceId: string, reason: string]>(),
	}))
}

@Plugin()
export class Audit extends BasePlugin {
	constructor(private readonly billing: Billing) {
		super()
	}

	protected override init() {
		this.billing.events.invoiceVoided.on((invoiceId, reason) => {
			this.ctx.logger.info('Invoice voided', { invoiceId, reason })
		})
	}
}
```

`group` 同步执行一次回调，用返回对象的自有通道字段固定成员。每个字段保留自己的参数和返回类型，回调也可以按协议名循环创建字段。消费方通过注入的依赖读取分组，停止时会自动移除自己的订阅，并取消自己的 `waitFor()`。通过 `attachTo` 注册的监听和等待随当次连接清理。

已有通道可以用 `this.ctx.events.group(() => ({ invoicePaid: this.invoicePaid }))` 组合。分组保留通道身份，同一消费方从直接属性或分组读到同一通道视图。普通对象里的通道仍按原归属订阅。

在一批业务操作中反复使用注入依赖时，可以在循环外取一次 `const channel = billing.invoicePaid` 或 `const events = billing.events`。只用分组中的一个字段时，也可以直接取 `const { invoicePaid } = billing.events`。通过 `attachTo` 接入可替换的提供方时，在每次连接的回调里从当前提供方取得通道。

## 全局广播（`ctx.events.bus`）

全局广播适用于没有固定依赖关系的通知，所有总线方法（`on`、`once`、`many`、`at`、`when`、`waitFor`、`emit`、`emitAll`、`emitSettled`、`off`）集中在 `ctx.events.bus`。在 `@pluxel/core` 的 `Events` 接口中声明事件名和参数后，订阅和派发都会检查参数类型。

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'

declare module '@pluxel/core' {
	interface Events {
		'catalog:invalidated': [catalogId: string]
	}
}

@Plugin({ displayName: 'Catalog observer' })
export class CatalogObserverPlugin extends BasePlugin {
	protected override init() {
		this.ctx.events.bus.on('catalog:invalidated', (catalogId) => {
			this.ctx.logger.info('Catalog invalidated', { catalogId })
		})
	}
}
```

同一宿主中的插件可以发布这项通知。

```ts no-twoslash
this.ctx.events.bus.emit('catalog:invalidated', 'cat_123')
```

通过 `this.ctx.events.bus.on()` 注册的监听器会自动登记到当前插件（或 `ctx.caller`）的作用域。调用返回的退订函数会立即释放这次订阅。插件停止或热重载时，仍然登记的监听器会自动注销。

## 异步派发与结果等待

`ctx.events.bus` 和 `EventChannel` 的有限次监听达到次数后都会释放订阅。`waitFor()` 在结算时释放，订阅方停止时取消归它所有的等待。

发布方根据需要的结果选择派发方式。`ctx.events.bus` 和 `EventChannel` 使用同一套语义。

- `emit(...)` 同步派发，返回本次快照的监听器数量。发布方可以立即继续自己的工作。
- `await emitAll(...)` 在全部成功时得到返回值数组。同步抛错会终止后续监听器的调用。已启动的异步监听器可以继续运行，其中一个拒绝就会使本次等待失败。
- `await emitSettled(...)` 尝试所有监听器并等待结算。即使有监听器失败，外层 `await` 仍会正常完成。需要诊断失败的发布方应读取 `rejected` 记录中的 `fn` 和 `reason`。

`emitAll()` 和 `emitSettled()` 按注册顺序收集结果。`.when(...)` 条件未命中的监听器不占结果位置，实际执行后返回 `undefined` 的监听器保留一个结果。因此结果数组可能短于 `emit()` 返回的快照长度。需要将结果关联到监听器时，使用 `emitSettled()` 记录中的 `fn`。

适配器先发布原始更新、再发布具名消息时，在原始更新结算后发起第二次派发。原始更新的监听器可以在 `await` 之后订阅本条消息，第二阶段应使用当时的监听器快照。

专门通过 `emitSettled()` 派发、由发布方统一报告失败的通道，可以在创建时设置 `captureRejections: 'none'`。`emitSettled()` 会把同步抛错和异步拒绝都放入回执，发布方可以带上消息标识记录一次。

```ts no-twoslash
// 在业务操作中等待所有下游监听完成

const outcomes = await this.invoicePaid.emitSettled(invoice)

for (const outcome of outcomes) {
	if (outcome.status === 'rejected') {
		this.ctx.logger.error('Invoice handler failed', {
			invoiceId: invoice.id,
			error: outcome.reason,
		})
	}
}
```

## 由一个处理器认领请求

提供方可以用 `EventChannel.chain()` 让多个插件依注册顺序尝试处理同一请求。监听器返回 `PASS` 或解析为 `PASS` 时继续尝试，普通返回值（含 `undefined`）则认领请求。抛错或 Promise 拒绝会结束本次派发并把错误传给调用方。

```ts twoslash
import { PASS, type EventChannel } from '@pluxel/core'

type Preview = (name: string) => string | typeof PASS | Promise<string | typeof PASS>
declare const previews: EventChannel<Preview>

const off = previews.on((name) => (name.endsWith('.txt') ? 'text/plain' : PASS))
try {
	const result = await previews.chain('notes.txt')
	const contentType = result.handled ? result.value : 'application/octet-stream'
	console.log(contentType)
} finally {
	off()
}
```

`chain()` 在已调用的监听器都同步返回时直接给出结果，遇到 Promise 才异步继续。使用 `await channel.chain(...)` 可以统一处理这两种情况。命中时 `result.fn` 是认领请求的原始监听器。派发开始时取得的快照跨越 `await` 仍然有效，消费方退订影响后续派发。

需要在自行筛选的监听器列表上派发时，显式依赖 Eventure 0.6，从 `eventure` 导入 `chainFrom` 等快照函数。

`once()` 和 `many()` 按回调开始执行的次数计数。若某类请求不应消耗次数，把条件放在 `.when(predicate)`。回调已经执行后返回 `PASS` 会让链继续，这次调用仍占一次。

`waitFor()` 按注册顺序观察派发，匹配后解析自己的 Promise，后续处理器仍可认领。排在认领者之后的 waiter 会继续等待下次匹配。通过 `clear` 或 `off` 移除等待中的监听器会取消该 Promise，并释放插件持有的清理项。

## 捕获异步错误

提供方通过 `channel<T>({ captureRejections, errorPolicy })` 配置单个通道，宿主用 `coreConfig.events` 配置全局广播。两者都默认用 `'native-async'` 包装原生 async 监听器。普通函数也可能返回 Promise 时可设为 `'all'`，自行处理 rejection 时可设为 `'none'`。同步监听器抛错时，`errorPolicy` 可取 `'log'`（默认）、`'throw'` 或 `'silent'`。事件诊断使用创建通道的 Context 的 logger，并附上 `service: 'eventure'`。

## 订阅的生命周期与注意事项

- 使用 `at('front')` 或 `at(index)` 选择插入位置，`when(predicate)` 限定触发条件。例如 `channel.at('front').when(isReady).once(handle, { signal })` 只处理第一次满足条件的通知。广播在 `at` 或 `when` 的首个参数传入事件名。
- 提前退订时，调用 `.on()` 返回的函数即可移除本次订阅。
- 当 bot 会话早于提供方插件结束时，在会话的停止逻辑中释放会话资源。提供方可以用 `channel.clear()` 移除专属通道上的全部监听并取消等待，共享通道的订阅方用退订函数或自己的 `signal` 释放本次订阅。
- 等待一次通知可用 `.once()` 注册监听器，或用 `.waitFor({ timeout, signal })` 取得 Promise。`timeout` 以毫秒为单位。传入的信号已中止或在等待中中止时，Promise 以原始的 `signal.reason` 拒绝。超时和手动 `cancel()` 各自保留对应的错误。
- **内存事件**：事件通道是进程内的内存通知机制，不包含持久化队列功能。如果应用需要保证消息绝对不丢失或在启动后重放历史消息，应配合数据库或消息代理（如 Redis）设计持久化日志。
