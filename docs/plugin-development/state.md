---
title: 插件状态
description: 使用 ctx.state 打开原生 TanStack Store，恢复有界 JSON 状态并确认保存。
---

`ctx.state` 保存插件节点在运行中修改的有界状态，例如偏好、同步游标和小型列表。每个节点和 fork 各有一份快照。同一运行代的插件、Part 和依赖视图共享一个 Store。部署输入使用 [配置](./configuration.md)，凭据使用 [Vault](./vault.md)，需要索引、事务或多实例并发写入的业务使用 [数据库](./database.md)。

## 打开并使用原生 Store

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import type { Store } from '@pluxel/core/store'

interface SyncState {
	cursor: string | null
	recent: string[]
}

@Plugin()
export class SyncPlugin extends BasePlugin {
	private state!: Store<SyncState>

	protected override async init() {
		this.state = await this.ctx.state.open<SyncState>({ cursor: null, recent: [] })
	}

	async checkpoint(cursor: string) {
		this.state.setState((previous) => ({
			cursor,
			recent: [...previous.recent.slice(-9), cursor],
		}))
		await this.ctx.state.flush()
	}
}
```

`open(initial)` 恢复快照。文件缺失时采用 `initial`，并发和后续调用共享同一恢复任务与 Store。保存的空对象、空数组、`null`、`false` 和 `0` 都会按原值恢复。

`store.state` 和 `store.get()` 返回深冻结的快照。用 `setState(previous => next)` 同步提交新值，使用展开或数组方法生成新分支。Store 会复制调用方传入的对象，并复用已经验证的冻结子树。`store.subscribe(next => …)` 返回带 `unsubscribe()` 的原生句柄。需要 `Store` 类型、`batch()` 或派生 `createStore(() => …)` 时，从 `@pluxel/core/store` 导入。

## 校验与保存

状态支持普通对象、稠密数组、格式正确的 Unicode 字符串、有限数字、布尔值与 `null`。对象属性和数组元素都必须是 JSON 值。循环引用、访问器和非数据属性会被拒绝。非法新值和超出快照预算的写入在 `setState()` 中同步抛出带类型化 `StateErrorCode` 的 `StateError`（在已关闭状态上访问报 `closed`）。Host 通过 `coreConfig.state.maxSnapshotBytes` 调整完整快照的 UTF-8 预算，默认 8 MiB。

`open(initial, { schema, durable, signal })` 接受同步 Standard Schema（例如 Valibot 的 `v.strictObject()`）、可选 `durable?: boolean` 与取消信号 `signal?: AbortSignal`。初值、恢复、外部文件与每次更新都通过同一个校验。快照保存 schema 输出，因此输出也必须能作为下一次恢复的输入。初值或更新校验失败报 `invalid_value`，恢复或外部内容无效报 `snapshot_invalid`。异步 schema 或运行代内换用不同的 schema 引用会抛出 `TypeError`。

`setState()` 同步更新内存。运行代发布成功后，Host 在后台合并并保存最新快照，停止节点时排空已接纳的写入。需要在业务操作返回前确认保存时，调用 `await ctx.state.flush({ signal })`。它等待调用时已接纳的 revision；保存失败会拒绝并将 writer 标记为故障，供 Host 显式恢复。在 `init()` 内显式调用 `flush()` 也可提交候选状态，这次写入在初始化失败后仍有效。

`open(initial, { durable: true })` 要求宿主声明跨重开保留，保留能力不足时返回 `durability_unavailable`（`durable: false` 或省略则不要求持久保证）。Node 和嵌入式 Host 使用配置的 ZenFS 挂载，Cloudflare 可以使用 Worker Host 的文档适配器。[宿主存储与持久性](../host/runtime-portability.md#重开后还要保留什么)

在支持观察的后端上，外部有效快照会更新同一个 Store 并通知原生订阅者。无效内容会保留在后端，运行中的 Store 继续提供最近一次有效状态。删除文件后，运行中的 Store 保留当前值，下次启动在文档仍缺失时采用初值。

要在管理页面展示 Store 或派生状态，可直接将 Store 传给 Workbench View 或 Interactive Content。[View 实时状态](../workbench/view.md#读取实时状态) · [Interactive Content](../workbench/content.md#从-store-读取状态)
