---
title: Kit 基础工具箱
description: 选择有界内存缓存、字节流读取、共享资源、异步迭代和任务编排工具。
---

`@pluxel/kit` 可以单独安装，也可在 Pluxel 插件和宿主中使用。包只提供独立子路径，无运行时依赖。按需创建缓存、资源池等实例，由调用方决定共享范围和清理时机。

```sh
vp add @pluxel/kit
```

## 选择子路径

| 需求                                     | 子路径          | 主要接口                                                   |
| ---------------------------------------- | --------------- | ---------------------------------------------------------- |
| 同步读写有上限的内存缓存                 | `/cache`        | `createCache`                                              |
| 多个读者共享资源，最后一人离开时中止读取 | `/resource`     | `SharedRequest`、`createResourcePool`                      |
| 按实际字节数限制响应或流大小             | `/bytes`        | `readBoundedBytes`、`readBoundedText`、`readBoundedStream` |
| 共享同键在途任务，保留创建者的取消权     | `/singleflight` | `singleflight`                                             |
| 按全局或单键限制并发                     | `/limit`        | `limit`、`keyedLimit`                                      |
| 通过背压限制异步迭代的未交付窗口         | `/iter`         | `mapConcurrent`、`batch`、`toArray`                        |
| 显式选择可重试的失败和总尝试次数         | `/retry`        | `retry`                                                    |
| 延迟、放弃等待或检查条件                 | `/wait`         | `sleep`、`waitFor`、`until`                                |
| 预编译任务依赖关系和需要的输出           | `/graph`        | `graph`                                                    |

## 缓存已经取得的数据

```ts no-twoslash
import { createCache } from '@pluxel/kit/cache'

const titles = createCache<string, string>({ maxEntries: 128, ttlMs: 60_000 })
titles.set('guide', '使用指南')
const title = titles.get('guide')
```

缓存采用 SIEVE 淘汰。只有条目数限制时只需指定 `maxEntries`。缓存二进制资源时还可以指定 `maxBytes` 和 `weight`。命中返回原始引用，未命中返回 `undefined`。在插件字段上保存缓存，作用域随实例结束。需要插件调用方命名空间、持久快照或 Redis 后端时，使用[多级缓存服务](../plugins/cache.md)。

## 限制回源和内存开销

下例为一组具有相同访问权限的资源创建读取器。单次响应上限为 256 KiB，成功结果最多保留一分钟，总缓存上限为 4 MiB。

```ts no-twoslash
import { discardBody, readBoundedBytes } from '@pluxel/kit/bytes'
import { createResourcePool } from '@pluxel/kit/resource'

function createAssetReader(request: (id: string, signal: AbortSignal) => Promise<Response>) {
	const pool = createResourcePool<string, Uint8Array>({
		cache: {
			maxEntries: 32,
			maxBytes: 4 * 1024 * 1024,
			weight: (value) => value.byteLength,
			ttlMs: 60_000,
		},
	})
	return {
		read(id: string, signal: AbortSignal) {
			return pool.load(
				id,
				async (active) => {
					const response = await request(id, active)
					if (!response.ok) {
						discardBody(response)
						throw new Error(`HTTP ${response.status}`)
					}
					return readBoundedBytes(response, 256 * 1024, { signal: active })
				},
				{ signal },
			)
		},
		clear: pool.clear,
		[Symbol.dispose]: () => pool[Symbol.dispose](),
	}
}
```

在插件里可将包装了 `ctx.fetch` 的函数传入读取器，并直接通过 `ctx.effects.own(reader)`（`ResourcePool` 实现 `Disposable`，`[Symbol.dispose]()` 等价于 `clear()`）注册清理。每个读者使用自己的取消信号，底层请求使用加载器提供的 `active`。最后一名读者离开会中止共享请求；调用方 `signal` 中止或 `timeoutMs` 超时（未提供 `timeoutValue`）时按异常/取消拒绝，不再折叠为 `undefined`。`readBoundedBytes` / `readBoundedText` / `readBoundedStream` 均接收 `ReadBoundedOptions`（`{ signal?, expectedBytes? }`），超限抛出带 `code: 'byte_limit_exceeded'` 的 `ByteLimitError`，失败不会写入缓存。共享字节数组应视为只读，修改前先复制。

使用 `limit`、`keyedLimit` 和 `singleflight` 时，返回的句柄均实现 `AsyncDisposable`（`[Symbol.asyncDispose]()` 等价于 `close()`），支持 `await using` 与 `ctx.effects.own()`。`singleflight` 中任务创建者拥有中断底层操作的权利，等待者取消只结束自己的等待，任务完成后释放键。若运行时禁止跨请求共享在途 I/O，请在请求内创建资源池，跨请求只缓存允许复用的已完成值。

[完整 API、默认值和取消语义](https://github.com/PluxelJS/pluxel/blob/main/packages/kit/docs/guide.md) · [组合示例](https://github.com/PluxelJS/pluxel/blob/main/packages/kit/examples/README.md)
