---
title: 多级缓存服务（Cache）
description: 插件级自动隔离的多级缓存，支持进程内热点缓存、后端持久存储、自动请求合并与单飞防击穿。
---

`@pluxel/plugin-cache` 提供了开箱即用的多级缓存抽象。在插件中注入 `Cache` 服务后，系统会自动根据插件身份隔离缓存 Key，防止不同业务插件之间的缓存冲突，并内置了并发合并（Singleflight）防止缓存击穿。

Cache 包声明 `pluxel.targets: ["node"]`。内存后端的持久快照使用 Node 的 V8 序列化格式。[插件目标平台](../development/plugin-package.md#插件目标平台)

只需要一份进程内缓存时，可以直接使用 [`@pluxel/kit/cache`](../plugin-development/kit.md)。需要调用方隔离、插件卸载时失效或共享后端时，选择这里的 Cache 插件。两者共用 SIEVE 淘汰逻辑和惰性过期，`ttlMs: 0` 表示不自动过期。

## 核心特性

- **插件级自动命名空间**：默认将 Key 限制在当前插件的命名空间内，无需手动添加前缀；
- **多级存储架构**：本地极速内存缓存（Local L1）+ 集中式共享存储（Redis L2）；
- **请求并发合并**：高并发下对同一 Key 的未命中读取，只触发一次真实的 Loader 查询；
- **装饰器支持**：提供 `@Cached` 装饰器，一键为异步方法添加透明缓存。

## 基础用法：getOrLoad

```ts
import { Cache } from '@pluxel/plugin-cache'
import { BasePlugin, Plugin } from '@pluxel/core'

@Plugin()
export class ProductPlugin extends BasePlugin {
	constructor(private readonly cache: Cache) {
		super()
	}

	async getProduct(productId: string) {
		// 先查缓存，未命中时执行 loader 并自动回填缓存
		return this.cache.getOrLoad(
			`product:${productId}`,
			async () => {
				return this.fetchFromDatabase(productId)
			},
			{ ttlMs: 60_000 },
		)
	}

	async evictProduct(productId: string) {
		// 主动失效指定缓存
		await this.cache.delete(`product:${productId}`)
	}
}
```

## 使用 `@Cached` 与 `@Memoized` 装饰器

对于只读方法，可以直接使用方法装饰器（异步方法用 `@Cached`，同步方法用 `@Memoized`）。装饰器基于 DI 合规的 `pluginMethodDecorator` 实现，所属插件或 `PluginPart` 须在构造函数中显式声明 `Cache` 依赖，以遵循 `dependencyOverrides` / `providerDefaults` 并在换代时自动释放每代状态：

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Cache, Cached } from '@pluxel/plugin-cache'

@Plugin()
export class UserService extends BasePlugin {
	constructor(private readonly _cache: Cache) {
		super()
	}

	@Cached({ ttlMs: 300_000 })
	async getUserProfile(userId: string) {
		return fetchRemoteUserProfile(userId)
	}
}
```
