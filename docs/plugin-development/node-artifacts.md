---
title: Node 模块与 Worker 任务
description: 将特定逻辑编译为独立的 Node ESM 产物，或将 CPU 密集型任务分派给后台 Worker 线程池。
---

在某些场景下，插件可能需要执行繁重的计算（如排版渲染、图像处理、压缩等），或者需要隔离运行特定的 Node.js 模块。Pluxel 提供了两项专门的服务：

- **`defineNodeModule()`**：将指定入口单独打包为纯净的 Node ESM 并在主线程按需动态加载；
- **`defineWorkerTask()`**：将计算任务提交到宿主维护的 Worker 线程池中并发执行，避免阻塞主事件循环。

## 选择安装能力

在宿主配置中，`servicesPreset()` 默认已包含 Node 模块与 Worker 服务。如果手动装配宿主，请显式挂载 `nodeModules()` 与 `workers()`：

```ts
import { defineHostApplication } from '@pluxel/host'
import { nodeModules } from '@pluxel/services/node'
import { workers } from '@pluxel/services/workers'

export default defineHostApplication(() => ({
	services: [nodeModules(), workers()],
}))
```

独立 Node 开发宿主使用 `@pluxel/rolldown` 编译模块源码。在安装 `nodeModules()` 后，从 `@pluxel/services/node/vite` 导入并调用 `attachNodeArtifactCompiler(host.ctx)`，在关闭宿主前等待返回对象的 `dispose()`。Vite 开发宿主使用 `@pluxel/services/node/vite` 的 `nodeArtifacts()`。

开发宿主和 `createTestHost` 可以同时使用本地源码与已发布的插件。保留默认的 `nodeModules()`，本地任务按需编译，发行包里的任务按声明所在包的清单读取并校验 SHA-256。发行包缺少产物或校验失败时，任务加载会失败，不会尝试编译同名源码。显式配置 `nodeModules({ root })` 或 `nodeModules({ resolve })` 时，整个宿主都使用指定的产物来源。

独立模块与 Worker 任务会打包普通 JS 和 TS 依赖。可静态解析的 `import` 和 `require()` 分别按对应的包导出条件选择入口。使用原生扩展时，请在导入它的包中直接声明 `dependencies` 或 `optionalDependencies`，并使用静态默认导入或具名导入。原生扩展的子路径会保留，同一个制品里同名原生包只能指向一个加载入口。通过 `require()` 或动态导入加载原生扩展会在构建时报错。

构建遇到分析阶段未收录的文件会报 `file outside source analysis`。如果构建期间移动了文件或替换了依赖，待文件稳定后重新构建。如果错误持续出现，检查是否用 `import.meta.glob` 或运行时拼接的路径引入了额外文件。可以把每个路径写成独立的字面量导入，再根据条件选择。

## 独立 Node 模块（defineNodeModule）

使用 `defineNodeModule()` 将辅助代码编译为自包含的单文件 Node ESM：

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import { NodeModules, defineNodeModule } from '@pluxel/services/node'

// 1. 声明独立模块入口（相对于当前文件）
const rulesModule = defineNodeModule({
	moduleUrl: import.meta.url,
	entry: './rules-entry.ts',
})

@Plugin({ displayName: 'Rules' })
export class RulesPlugin extends BasePlugin {
	protected override async init() {
		// 2. 加载模块并在当前插件作用域中执行初始化
		await this.ctx.service(NodeModules).use(rulesModule, async (url) => {
			const mod = await import(url.href)
			return mod.setup({ logger: this.ctx.logger })
		})
	}
}
```

在 `rules-entry.ts` 中编写标准导出的模块逻辑：

```ts no-twoslash
export function setup({ logger }: { logger: { info(msg: string): void } }) {
	logger.info('Rules engine ready')
	// 返回清理回调
	return () => logger.info('Rules engine disposed')
}
```

<span id="取消与-plugin-stop"></span>

## 共享后台 Worker 任务（defineWorkerTask）

对于可能阻塞事件循环的 CPU 密集型任务，推荐将其打包为 Worker 任务：

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import { Workers, defineWorkerTask } from '@pluxel/services/workers'

type SumInput = { values: number[] }
type SumOutput = { total: number }

// 1. 声明 Worker 任务类型与入口
const sumTask = defineWorkerTask<SumInput, SumOutput>({
	moduleUrl: import.meta.url,
	entry: './sum-worker.ts',
})

@Plugin({ displayName: 'Reports' })
export class ReportsPlugin extends BasePlugin {
	calculate(values: number[], signal?: AbortSignal) {
		// 2. 将任务分派给线程池执行，支持 AbortSignal 取消
		return this.ctx.service(Workers).run(sumTask, { values }, { signal })
	}
}
```

在同目录创建 `sum-worker.ts`，导出默认的处理函数：

```ts twoslash
import type { WorkerTaskHandler } from '@pluxel/services/workers'

type SumInput = { values: number[] }
type SumOutput = { total: number }

const run: WorkerTaskHandler<SumInput, SumOutput> = ({ values }) => ({
	total: values.reduce((sum, item) => sum + item, 0),
})

export default run
```

当调用 `calculate([1, 2, 3])` 时，计算将在 Worker 独立线程中执行，返回最终的 `{ total: 6 }`，确保主线程的 HTTP 响应与 UI 交互始终流畅。
