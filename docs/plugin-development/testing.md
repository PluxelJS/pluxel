---
title: 插件自动化测试
description: 使用 @pluxel/test 搭建隔离的测试宿主，验证依赖注入、配置变更、生命周期与异常回滚。
---

Pluxel 提供了专门的测试工具库 `@pluxel/test`。通过 `createTestHost()`，你可以在 Vitest 中以纯内存的方式启动微型宿主，运行真实的依赖图、配置校验和生命周期调度，而无需启动整个真实的 Web 应用或持久化数据库。

日常修改在所属包运行相关文件，例如 `vp test run tests/plugin.test.ts`。普通领域逻辑可以直接测试，涉及注入、配置或生命周期时再创建测试宿主。其他验证入口见[局部验证](../development/workspace-toolchain.md#局部验证)。

隔离测试 Host 默认在自己的文件后端上提供可写加密 Vault，传入 `coreConfig.vault` 可验证密文发布或只读绑定。

## 安装与配置 Vitest

在插件项目中安装测试依赖：

```sh
vp add -D @pluxel/test @pluxel/core vitest@5.0.5 vite-plus
```

在插件根目录创建 `vitest.config.ts`：

```ts twoslash
export { default } from '@pluxel/test/vitest'
```

如果需要自定义测试匹配目录，可以使用 `definePluxelVitestConfig`：

```ts twoslash
import { definePluxelVitestConfig } from '@pluxel/test/vitest'

export default definePluxelVitestConfig({
	test: { include: ['tests/**/*.test.ts'], passWithNoTests: false },
	pluxel: { include: ['src/**/*.ts', 'tests/**/*.ts'] },
})
```

`@pluxel/test/vitest` 预设在测试执行前检查源码并编译装饰器、依赖图和配置 Schema。预设沿用包清单的源码规则设置，`pluxel.lint` 可以为测试显式指定可配置的规则组。[作者规则](../reference/oxlint.md)

## 编写第一个测试（基础用法）

使用 `createTestHost()` 创建测试宿主，并通过 `await using` 在用例结束时自动释放宿主：

```ts no-twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import { createTestHost } from '@pluxel/test'
import { expect, it } from 'vitest'

@Plugin()
class CounterPlugin extends BasePlugin {
	private count = 0
	increment() {
		return ++this.count
	}
}

it('能够启动插件并调用其方法', async () => {
	await using host = await createTestHost()

	// 启动插件并获取实例
	const counter = await host.start(CounterPlugin)
	expect(counter.increment()).toBe(1)

	// 停止插件
	await host.stop(CounterPlugin)
	expect(host.isRunning(CounterPlugin)).toBe(false)
})
```

### `createTestHost` 常用选项

- `services`：挂载测试所需的服务列表（默认为 `[]`）。
- `coreConfig.http.fetch`：替换 `ctx.wretch` 和 `ctx.fetch` 共享的最终传输，保留宿主策略。 [出站请求测试](./outbound-http.md#在测试中替换传输)
- `workbench`：设为 `true` 时启用纯内存 Workbench 测试驱动（`host.workbench.open()` 开箱可用，无需传 `elysia()`；仅在测试 Management HTTP 传输时才需附加 `elysia()`）。打开返回的 `WorkbenchOpenedLocalEntry` 同时提供 `dispose()` 与 `Symbol.dispose`，失败抛出带类型化 `code` 的 `WorkbenchOpenError`。
- `policy` / `config`：传入自定义的初始策略或插件初始配置。
- `plugins` 和 `env`：使用生产 Host 的节点声明提供输入绑定和策略（拒绝 `autoStart: true` 与 `policy.defaultAutoStart: true`，测试中须显式调用 `host.start()`）。用 `inlineSecret()` 提供内存凭据，后端通过 `coreConfig.vault` 选择。

## 按需挂载测试服务

被测插件需要 HTTP 等可选基础设施时，在创建测试宿主时传入对应的单项服务工厂。FS、托管状态与 Vault 是内建能力，无需安装：

### 测试 HTTP 插件

```ts no-twoslash
import { createTestHost } from '@pluxel/test'
import { elysia } from '@pluxel/services/elysia'

await using host = await createTestHost({ services: [elysia()] })
await host.start(HealthPlugin)

// 通过内置的 host.http.fetch 直接发起请求
const response = await host.http.fetch(new URL('/health', host.http.origin))
expect(await response.json()).toEqual({ ok: true })
```

### 测试 Host 命令

用 `host.commands.execute(definition, input, call?)` 调用已经发布的静态命令。对需要权限的命令，安装 `commands()` 与权限服务，并用 `permContext.of(createPermContext(subjectKey))` 构造可信入口提供的条目。以下测试使用[报表命令示例](../plugins/permissions.md#在业务方法中裁决)，以动作的默认拒绝策略运行真实裁决。

```ts no-twoslash
import { createTestHost } from '@pluxel/test'
import { commands } from '@pluxel/commands/pluxel'
import { createPermContext, permContext, permissions } from '@pluxel/services/permissions'
import { expect, it } from 'vitest'
import { Reports } from './reports'
import { reportCommands } from './reports/commands'
import { ReportStore } from './report-store'

it('拒绝没有导出权限的主体', async () => {
	await using host = await createTestHost({
		services: [commands(), permissions({ mode: 'default-effect' })],
	})
	await host.start(Reports, { catalog: [ReportStore] })
	const context = [permContext.of(createPermContext('user:reader'))] as const
	const res = await host.commands.execute(reportCommands.export, { project: 'A' }, { context })
	expect(res).toMatchObject({ status: 'error', error: { _tag: 'ForbiddenError' } })
})
```

可用动态 `{ definition, name }` 目标模拟 RPC 派发，断言缺少所需上下文时返回 `ContextRequiredError`。测试停启、撤回及变更策略时，同步检查目录快照、命令结果和业务副作用。[Host 命令登记与调用](./commands.md#在-host-发布业务命令)

### 测试单项服务与凭据

```ts no-twoslash
import { inlineSecret, plugin } from '@pluxel/host'
import { createTestHost } from '@pluxel/test'
import { CredentialsPlugin } from './credentials-plugin'

await using host = await createTestHost({
	coreConfig: { vault: { backend: 'bindings' } },
	plugins: [
		plugin(CredentialsPlugin, {
			config: { token: inlineSecret('test-token') },
		}),
	],
})
await host.start(CredentialsPlugin)
```

示例假设插件用 `secret()` 声明 `token`。独立业务记录使用同一个节点声明的 `vault`。验证保存或解锁时选择加密后端。 [Vault](./vault.md)

## 测试宿主核心 API

节点操作直接传入具体源码类 `CounterPlugin`，或对声明了 `static readonly forkable = true` 的类传入不可变分叉目标 `const east = RegionPlugin.fork('east')`（`PluginFork<typeof RegionPlugin>`）。`start()`、`require()`、`restart()` 与 `config.patch()` 均从目标推导准确实例类型和基于 `$spec` 的强类型配置。

`catalog.add()`、`replaceDefinition()` 和全局 provider default 同样直接接收 constructor。测试目标携带原 constructor 的精确证据；纯地址（如 `CounterPlugin.nodeAddress()`、`ExternalRef.nodeAddress('east')` 或 JSON 解析结果）和 `/control` 描述符在编译期和运行期都会被拒绝。展开复制的伪造目标或其他 Core 副本的目标会抛出 `DetachedPluginTargetError`，已被 `replaceDefinition` 替换的旧类及其旧 `.fork()` 目标也会被拒绝。

| 操作                                               | 说明                                         |
| -------------------------------------------------- | -------------------------------------------- |
| `await host.start(target, options?)`               | 启动目标插件或分叉并等待就绪，返回强类型实例 |
| `await host.start([first, second])`                | 一次性启动多个目标，返回强类型实例元组       |
| `await host.stop(target)`                          | 停止指定插件或分叉并触发其资源清理回调       |
| `await host.restart(target)`                       | 重启目标并返回新实例                         |
| `host.isRunning(target)`                           | 检查目标当前是否处于运行状态                 |
| `await host.config.patch(target, { set, remove })` | 在运行时强类型修改目标配置并验证热更新       |

## 初始配置与运行时配置更新

### 传入初始配置（首次启动）

在启动插件时，可通过 `initialConfig` 传入受 `$spec` 类型检查的初始配置数据：

```ts no-twoslash
const worker = await host.start(WorkerPlugin, {
	initialConfig: {
		endpoint: 'https://api.example.test',
		concurrency: 2,
	},
})
```

### 运行时配置修改（热更新测试）

当插件已经处于运行状态时，使用 `host.config.patch` 模拟外部配置保存与热应用：

```ts no-twoslash
const result = await host.config.patch(WorkerPlugin, {
	set: {
		endpoint: 'https://api.example.test',
		concurrency: 8,
	},
})

// 若插件注册了 setup.onConfigUpdate，application 状态为 'applied'
expect(result).toMatchObject({ ok: true, application: 'applied' })
```

## 断言生命周期异常（commitExpectFail）

为了验证上游异常或依赖缺失时插件能够按预期阻塞，可以使用 `host.commitExpectFail()`。`.nodeAddress()` 返回 100% 纯 canonical 地址，可直接与 `lifecycleReport.issues` 深度比对：

```ts no-twoslash
const failure = await host.commitExpectFail((change) => {
	// 启动一个依赖了故障提供方的消费插件
	change.start(ConsumerPlugin, { catalog: [BrokenProviderPlugin] })
})

// 断言故障提供方报错
expect(failure.lifecycleReport.issues).toContainEqual(
	expect.objectContaining({
		plugin: BrokenProviderPlugin.nodeAddress(),
		kind: 'start_failed',
	}),
)

// 断言下游消费插件被正常阻塞
expect(failure.lifecycleReport.issues).toContainEqual(
	expect.objectContaining({
		plugin: ConsumerPlugin.nodeAddress(),
		kind: 'dependency_blocked',
		blockedBy: BrokenProviderPlugin.nodeAddress(),
	}),
)
```

<span id="抽象-provider-与-consumer-override"></span>

## 抽象 Provider 与 Consumer 依赖替换

在单元测试中，经常需要用 Mock 插件替换真实的上游服务：

```ts no-twoslash
await host.commit((change) => {
	change.catalog.add([MockStoragePlugin, ConsumerPlugin])

	// 将 Storage 抽象依赖定向到 MockStoragePlugin
	change.dependencies.setDefault({
		token: StorageToken,
		provider: MockStoragePlugin,
	})

	change.start(ConsumerPlugin)
})
```

测试分叉节点时，通过可分叉源码类的 `.fork(forkId)` 构造带证据目标：

```ts no-twoslash
const east = RegionPlugin.fork('east')
const west = RegionPlugin.fork('west')

await host.commit((change) => {
	change.start(east, { initialConfig: { region: 'east' } })
	change.start(west, { initialConfig: { region: 'west' } })
})
```

## PluginPart、optional integration 与 cleanup

验证带有局部部件和资源清理的插件时，建议重点覆盖：

1. **清理是否彻底**：插件调用 `host.stop()` 后，其内部通过 `ctx.effects.defer()` 注册的回调是否被调用，后台连接是否真正关闭；
2. **局部异常回滚**：如果挂载的某个 `PluginPart` 在 `init()` 中抛出错误，验证主插件是否能够整洁回滚，已创建的资源是否被完整清理；
3. 对 `optional` 验证缺席和就绪两种初始化结果，以及提供方换代后消费方能否使用新实例。
4. 对 `attachTo` 保留原消费方和必需下游的实例引用。启动、替换、移除提供方后，核对这两个引用、有效的注册数量、退订次数和旧句柄失效。

## 验证构建后的契约入口

先在插件包运行 `vp pack`。以下测试假设测试文件位于包的 `tests/` 目录，根入口也导出 `reportCommands`。

```ts
import { fileURLToPath } from 'node:url'
import { assertContractExports } from '@pluxel/test'
import { it } from 'vitest'

it('命令入口独立加载并与根入口共享命令树', async () => {
	await assertContractExports({
		root: fileURLToPath(new URL('..', import.meta.url)),
		subpath: './commands',
		exports: ['reportCommands'],
	})
})
```

测试在新的 Node 进程中通过包名导入[公开子路径](../development/plugin-package.md#公开契约子路径)。如果加载了根入口，测试会报告导入链。指定 `exports` 后，测试再导入根入口，逐项确认两个入口导出的对象相同。只检查子路径时省略 `exports`，此时测试不会主动导入根入口。

返回的 `loaded` 和 `specifiers` 只记录子路径导入期间加载的模块 URL 和请求的模块名。如果实现可以绕过根入口独立加载，可用这两项检查驱动等实现依赖。合并到同一产物文件中的代码需要通过业务断言验证。[官方示例](https://github.com/PluxelJS/plugins/blob/main/package-manager/tests/commands-export.test.ts)

## 文件夹具

`@pluxel/test/fixtures` 的 `createMemoryFixture()` 创建内存文件树；需要真实磁盘路径、子进程或原生文件监听时使用 `createDiskFixture()`。两者均同时提供 `await using`（`Symbol.asyncDispose`）和具名 `fixture.close()`，作用域结束后删除夹具目录。

```ts
import { createMemoryFixture } from '@pluxel/test/fixtures'
import { expect } from 'vitest'

await using fixture = await createMemoryFixture({ 'input.txt': 'hello' })
const path = fixture.getPath('input.txt')
await fixture.fsp.writeFile(path, 'updated')
expect(await fixture.fsp.readFile(path, 'utf8')).toBe('updated')
```

Promise 文件操作使用 `fixture.fsp`（或 `fixture.fs.promises`）。`fixture.fs` 的异步方法遵循 Node callback 形式，必须传入回调；同步方法保留 `Sync` 后缀。内存夹具自行拥有文件系统与临时目录，不接受 `fs` 或 `tempDir` 选项；磁盘夹具允许 `tempDir`，使用原生文件系统并拒绝 `fs` 覆盖。非法选项在 JavaScript 调用中也会抛错。
