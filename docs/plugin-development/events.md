---
title: 事件：广播与提供方通道
description: 使用 Core 内建的事件机制在插件间传递异步通知，支持全局广播与强类型通道。
---

事件系统常用于插件之间的解耦通知。Pluxel 核心提供了两种事件机制：

1. **全局广播（`ctx.events`）**：适用于松耦合的宿主内事件广播，无需强绑定特定的事件提供方。
2. **提供方通道（`EvtChannel`）**：适用于特定插件暴露的强类型公开事件，消费方需要依赖该插件。

## 场景选型

| 场景                                                      | 推荐方案                                                     | 机制说明                                               |
| --------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------ |
| 松耦合状态通知（如用户登出、全局配置重载）                | `ctx.events`                                                 | 全局广播，任意插件均可监听或发布，不建立 DI 边         |
| 特定插件的生命期事件（如支付成功、文件导出完成）          | `EvtChannel`                                                 | 挂载在提供方插件上，消费方需声明依赖该插件             |
| 多个插件按顺序尝试处理同一请求                            | `EvtChannel.chain()`                                         | 第一个认领请求的处理器决定结果                         |
| 开放式动态能力注册与查询（如多平台适配器、模型 Provider） | [中心注册表 + `declare module`](./model.md#registry-pattern) | 扩展向中心插件注册并增广类型，不触发中心与业务联动重启 |
| 由指定插件处理并返回结果的操作                            | 直接方法调用                                                 | 通过构造函数依赖直接调用对方的方法                     |

## 全局广播（`ctx.events`）

全局广播适用于没有固定依赖关系的通知。通过扩展 `@pluxel/core` 的 `Events` 接口，可以为事件提供全方位的 TypeScript 类型推导：

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'

// 1. 扩展全局事件字典类型
declare module '@pluxel/core' {
	interface Events {
		'catalog:invalidated': [catalogId: string]
	}
}

@Plugin({ displayName: 'Catalog observer' })
export class CatalogObserverPlugin extends BasePlugin {
	protected override init() {
		// 2. 监听全局事件（订阅随插件生命周期自动回收）
		this.ctx.events.on('catalog:invalidated', (catalogId) => {
			this.ctx.logger.info('Catalog invalidated', { catalogId })
		})
	}
}
```

发布事件非常简单：

```ts no-twoslash
this.ctx.events.emit('catalog:invalidated', 'cat_123')
```

通过 `this.ctx.events.on()` 注册的监听器会自动登记到当前插件的作用域。调用返回的退订函数会立即释放这次订阅。插件停止或热重载时，仍然登记的监听器会自动注销。

## 提供方通道（`EvtChannel`）

当事件是某个特定插件的核心能力时，建议在插件中显式定义 `EvtChannel`。这样消费方必须通过构造函数依赖提供方，依赖关系与事件参数类型都清晰可循：

```ts twoslash
import { BasePlugin, EvtChannel, Plugin } from '@pluxel/core'

type Invoice = { id: string }
type InvoicePaidHandler = (invoice: Invoice, signal: AbortSignal) => void | Promise<void>

@Plugin({ displayName: 'Billing' })
export class BillingPlugin extends BasePlugin {
	// 1. 提供方公开具名事件通道
	readonly events = {
		invoicePaid: new EvtChannel<InvoicePaidHandler>(this.ctx),
	} as const
}

declare function projectInvoice(invoice: Invoice, options: { signal: AbortSignal }): Promise<void>

@Plugin({ displayName: 'Invoice projection' })
export class InvoiceProjectionPlugin extends BasePlugin {
	// 2. 消费方声明对提供方的必需依赖
	constructor(private readonly billing: BillingPlugin) {
		super()
	}

	protected override init() {
		// 3. 订阅提供方的事件通道
		this.billing.events.invoicePaid.on(async (invoice, signal) => {
			await projectInvoice(invoice, { signal })
		})
	}
}
```

## 异步派发与结果等待

通过依赖订阅 `EvtChannel` 时，订阅归消费方。`ctx.events` 和 `EvtChannel` 的有限次监听达到次数后都会释放订阅。`waitFor()` 在结算时释放，订阅方停止时取消未结算的等待。

无论使用 `ctx.events` 还是 `EvtChannel`，都提供了以下三种派发方式：

- **`emit(...)`**：同步触发并立即返回监听器总数，适合不需要等待异步结果的“发后即忘”广播。
- **`await emitAll(...)`**：等待所有监听器执行完毕。若任一监听器抛出异常或 Promise reject，将立即向上抛错。
- **`await emitSettled(...)`**：等待所有监听器执行完毕，并返回类似于 `Promise.allSettled` 的数组结构，方便生产者逐项分析各消费方的执行结果与报错原因。

`emitAll()` 和 `emitSettled()` 按注册顺序收集结果。`.when(...)` 条件未命中的监听器不占结果位置，实际执行后返回 `undefined` 的监听器保留一个结果。因此结果数组可能短于 `emit()` 返回的快照长度。需要将结果关联到监听器时，使用 `emitSettled()` 记录中的 `fn`。

```ts no-twoslash
// 在业务操作中等待所有下游监听完成

const outcomes = await this.events.invoicePaid.emitSettled(invoice, signal)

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

提供方可以用 `EvtChannel.chain()` 让多个插件依注册顺序尝试处理同一请求。监听器返回 `PASS` 或解析为 `PASS` 时继续尝试，普通返回值（含 `undefined`）则认领请求。抛错或 Promise 拒绝会结束本次派发并把错误传给调用方。

```ts twoslash
import { EvtChannel, PASS } from '@pluxel/core'

type Preview = (name: string) => string | typeof PASS | Promise<string | typeof PASS>
declare const previews: EvtChannel<Preview>

const off = previews.on((name) => (name.endsWith('.txt') ? 'text/plain' : PASS))
try {
	const result = await previews.chain('notes.txt')
	const contentType = result.handled ? result.value : 'application/octet-stream'
	console.log(contentType)
} finally {
	off()
}
```

`chain()` 在所有已调用的监听器同步返回时直接给出结果，遇到 Promise 才异步继续。命中时 `result.fn` 是认领请求的原始监听器。派发开始时取得的快照跨越 `await` 仍然有效，消费方退订影响后续派发。需要在指定的监听器快照上派发时，从 `@pluxel/core` 导入 `chainFrom`，调用 `chainFrom(snapshot, ...args)`。

`once()` 和 `many()` 按回调开始执行的次数计数。若某类请求不应消耗次数，把条件放在 `.when(predicate)`。回调已经执行后返回 `PASS` 会让链继续，这次调用仍占一次。

`waitFor()` 按注册顺序观察派发，匹配后解析自己的 Promise，后续处理器仍可认领。排在认领者之后的 waiter 会继续等待下次匹配。通过 `clear` 或 `off` 移除等待中的监听器会取消该 Promise，并释放插件持有的清理项。

## 捕获异步错误

提供方通道的构造选项和 `coreConfig.events` 共用 `captureRejections`。默认的 `'native-async'` 包装原生 async 监听器；普通函数也可能返回 Promise 时可设为 `'all'`，自行处理 rejection 时可设为 `'none'`。原 `catchPromiseError: false` 对应 `'none'`，开启 `checkSyncFuncReturnPromise` 且开启捕获对应 `'all'`。事件名通过 TypeScript module augmentation 声明，升级时删除旧配置中的 `coreConfig.events.events`。

## 订阅的生命周期与注意事项

- **自动回收**：在 `init()` 中调用的 `.on()` 会自动随插件生命周期释放；如果需要中途提前取消监听，可调用 `.on()` 返回的注销函数。
- **单次等待**：只等待下一次通知可使用 `.once()`；若需要用 Promise 形式等待下一次事件，可调用 `.waitFor()` 并支持传入 `AbortSignal` 控制超时。
- **内存事件**：事件通道是进程内的内存通知机制，不包含持久化队列功能。如果应用需要保证消息绝对不丢失或在启动后重放历史消息，应配合数据库或消息代理（如 Redis）设计持久化日志。
