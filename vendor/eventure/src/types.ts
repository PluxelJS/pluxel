// types.ts
import type { Logger } from './logger'

export type EventDescriptor = readonly [...any[]] | ((...args: any[]) => any)

export type IEventMap<T> = { [K in keyof T]: EventDescriptor }

/** —— 工具类型 —— */
export type EventArgs<D extends EventDescriptor> = D extends (...args: infer A) => any
	? A
	: D extends readonly [...infer T]
		? T
		: never

export type Awaitable<T> = T | Promise<T>
export type EventResult<D extends EventDescriptor> = D extends (...args: any[]) => infer R
	? R
	: void

export type EventListener<D extends EventDescriptor> = (...args: EventArgs<D>) => EventResult<D>

type DisposeSymbol = typeof Symbol extends { readonly dispose: infer S }
	? S extends symbol
		? S
		: symbol
	: symbol
export type Unsubscribe = (() => void) & {
	[K in DisposeSymbol]?: () => void
}

export type EmitSettledRecord<Fn, Value> =
	| { fn: Fn; status: 'fulfilled'; value: Value }
	| { fn: Fn; status: 'rejected'; reason: unknown }

export type ListenerPosition<Ctx = unknown> = 'front' | 'back' | number | ((ctx: Ctx) => number)

/** —— 订阅参数：只保留横切生命周期控制，监听语义由 API 表达 —— */
export interface SubscriptionOptions {
	/** 绑定 AbortSignal，触发后自动退订 */
	signal?: AbortSignal
}

/** —— 运行时错误策略 —— */
export type ErrorPolicy = 'silent' | 'log' | 'throw'

/** Options shared by named events and single-event channels. */
export interface EventureOptions {
	/** Wrap native async functions by default. Use all for promises returned by ordinary functions. */
	captureRejections?: 'none' | 'native-async' | 'all'
	errorPolicy?: ErrorPolicy
	logger?: Logger
}
