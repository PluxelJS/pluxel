---
title: 生命周期与资源清理
description: 使用 Context 的 effects 机制管理插件初始化、后台任务与确定性资源回收。
---

在长时间运行的宿主进程中，插件会经历启动、运行、配置更新、热重载与停止等不同阶段。Pluxel 提供了开箱即用的生命周期与副作用（Effects）管理机制，让插件作者能够轻松登记需要在插件退出时释放的资源。

## 生命周期各阶段

一个插件实例从诞生到销毁经历以下过程：

```text
实例化（Constructor 依赖注入）
       │
       ▼
静态组成与配置注入（this.$use.config / this.$use.part）
       │
       ▼
初始化钩子（protected override init(setup: PluginInit)）
       │
       ▼
稳定运行阶段（对外提供业务方法与监听，受 this.ctx.signal 守护）
       │
       ▼
生命周期结束（触发 effects.defer / effects.own 清理回调）
```

- **构造阶段（Constructor）**：由框架注入必需依赖的实例。
- **静态组成阶段（`this.$use`）**：绑定配置快照与子部件，构造结束即闭闸。
- **初始化（`init(setup: PluginInit)`）**：建立外部网络连接、启动定时器、订阅事件、注册 HTTP 路由、声明可选依赖/接入与配置监听。
- **销毁阶段**：插件停止、热替换或启动中途失败时，`this.ctx.signal` 中止，框架严格逆序触发已登记的清理回调。

## 副作用管理（Effects）与寿命信号

在 `init(setup: PluginInit)` 中区分两个取消信号：

- `setup.signal`：启动阶段取消信号，受插件 `startTimeoutMs` 超时与整代撤回共同触发，适合传给初始化连接与预热操作；
- `this.ctx.signal`：整代运行寿命信号，在该代停止或换代关闭 admission 时中止，适合作为后台循环和长期异步任务的取消依据。

创建长期持有的外部资源时，应当就近注册对应的释放函数。

```ts no-twoslash
protected override async init(setup: PluginInit): Promise<void> {
	const client = createDatabaseClient(this.config)

	// 1. 建立资源后立即登记清理
	this.ctx.effects.defer(() => client.close(), { tag: 'database-client' })

	// 2. 执行异步连接（支持 setup.signal 取消与启动超时）
	await client.connect({ signal: setup.signal })
}
```

### 常用清理原语

| API                                 | 用途                                                                 | 示例                                                     |
| ----------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------- |
| `effects.defer(fn)`                 | 登记一个清理函数                                                     | `this.ctx.effects.defer(() => clearInterval(timer))`     |
| `effects.own(disposable)`           | 托管 `Disposable`、`AsyncDisposable` 或带 `dispose()` 方法的资源对象 | `this.ctx.effects.own(fileWatcher)`                      |
| `effects.acquire(acquire, release)` | 声明配对的资源获取与释放逻辑                                         | `this.ctx.effects.acquire(() => lock(), () => unlock())` |
| `effects.scope(meta)`               | 为辅助子逻辑创建独立的子作用域                                       | 创建拥有局部清理范围的独立作用域                         |

### 支持直接返回清理函数或 Disposable

如果 `init()` 只初始化单一资源，可以直接返回清理函数或实现 `Disposable` / `AsyncDisposable` / `dispose()` 的对象：

```ts no-twoslash
protected override init() {
	const timer = setInterval(() => this.heartbeat(), 10_000)
	return () => clearInterval(timer)
}
```

## 异步后台任务与优雅停止

对于后台长循环（如消息队列消费、定时轮询等），结合 `this.ctx.signal` 与 `effects.defer` 即可优雅退出：

1. **停止派发新任务**：插件停止或换代时 `this.ctx.signal` 自动中止，无需手写额外标志位；
2. **等待在途任务完成**：等待正在执行的异步操作结束，避免新旧实例在交替时产生数据并发冲突。

```ts no-twoslash
protected override init() {
	const workerPromise = (async () => {
		while (!this.ctx.signal.aborted) {
			await this.processNextJob(this.ctx.signal)
		}
	})()

	this.ctx.effects.defer(() => workerPromise, { tag: 'queue-worker' })
}
```

## 局部失败与回滚

当插件在 `init()` 中需要依次初始化多项资源时（例如先创建临时目录，再建立数据库连接），即使后续步骤抛出异常，**前面已经通过 `effects.defer()` 登记的资源仍然会由框架自动执行清理**。这样可以确保失败的启动尝试不会在系统中留下悬挂的句柄或未关闭的连接。
