---
title: Host 宿主配置
description: 使用 defineHostApplication（及跨平台 defineApplication）统一组装插件、挂载服务、配置存储与构建生产制品。
---

在 Node 应用工厂 `defineHostApplication(factory)`（或跨平台应用工厂 `defineApplication(factory)`）中声明插件、配置和服务。Node 托管项目默认导出工厂，供 Vite 与生产加载器读取。随应用发布的插件如何接入设置页，见[启停和配置内置插件](./fixed-plugins.md)。

## 目录速查

| 配置主题                                          | 核心内容                                                |
| ------------------------------------------------- | ------------------------------------------------------- |
| [原生配置与预设](#原生配置与预设)                 | 原生第三方库（ZenFS、LogTape、Elysia）的直接配置        |
| [选择服务组合](#选择组合)                         | 官方 `servicesPreset` 与单项服务的选择                  |
| [应用入口配置](#应用入口)                         | 插件声明、节点配置、启动意图与应用生命周期              |
| [Vite 开发模式](#vite-开发)                       | 开发期间的 HMR 热更新与控制台支持                       |
| [动态插件来源](#动态来源)                         | 监听本地目录动态装载插件                                |
| [Vite 生产运行](#vite-生产)                       | 需要在线消费动态来源的托管 Node 服务                    |
| [环境变量与配置绑定](#声明配置与凭据)             | 将系统环境变量映射到插件的 Valibot 配置                 |
| [文件系统后端](#选择文件后端)                     | 挂载纯内存、本地磁盘或浏览器存储后端                    |
| [配置与策略持久化](#保存配置和运行策略)           | 配置的 `declared-first`、`saved-first` 模式与热应用机制 |
| [凭据后端](#配置凭据与-vault)                     | 配置内建 Vault 的加密后端或只读部署绑定                 |
| [受管出站 HTTP](#受管出站-http)                   | 共享请求预算及按节点收紧的访问范围                      |
| [日志系统配置](#日志配置host-logging)             | 接入 LogTape 控制台与远程传输 Sink                      |
| [数据库服务装配](#数据库服务后端选择)             | 为 `Pg` 或 `Sqlite` 选择驱动                            |
| [独立轻量 Host](#独立轻量-host)                   | 纯脚本或轻量进程中快速创建 Host                         |
| [嵌入式 Host](#嵌入式-host)                       | 在页面、Worker、LLRT 或 React Native 中运行插件图       |
| [Cloudflare Worker Host](#cloudflare-worker-host) | 在同一 isolate 内跨请求和 Cron 复用插件与服务           |
| [生产构建与启动判定](#生产构建与启动判定)         | 打包生产静态制品与严格就绪检查                          |

---

<span id="原生配置与预设"></span>

## 原生配置与预设

Pluxel 坚持尊重底层优秀生态的原生 API。在宿主配置中，你可以直接传入上游库的标准配置：

- **文件存储**：直接使用 ZenFS 的标准挂载配置（`mounts`）；
- **日志输出**：直接使用 LogTape 原生的 Sinks、Filters 与 Formatter 配置；
- **关系数据库**：按方言安装 PostgreSQL、PGlite、本地 SQLite 或 Cloudflare D1 驱动；
- **Web 服务**：基于 Elysia 2 原生实例进行扩展。

预设函数负责填充开箱即用的默认参数，在需要深度定制时，你可以随时覆盖底层原生选项。

---

<span id="选择组合"></span>

## 选择组合

根据项目类型，可在入口中选择预设的服务组合：

- **普通应用**：使用 `servicesPreset(startup, options)`，包含 HTTP（Elysia）、Commands、Worker、Node 模块、管理能力和默认启用的 Workbench。
- **无界面应用**：使用同一个预设，设置 `workbench: false`，保留管理能力。
- **定制宿主与隔离测试**：直接组合 `elysia()`、`commands()` 等单项安装器，见 [Host 服务组合](./services.md)。

Vault 是 Core 内建能力，通过 `coreConfig.vault` 配置。应用按所用的数据库方言单独安装 `Pg` 或 `Sqlite`。

---

<span id="应用入口"></span>

## 应用入口

Node 托管应用从 `@pluxel/host` 导入 `defineHostApplication(factory)`（支持泛型 `defineHostApplication<TBindings>(factory)` 透传 `startup.bindings`）。工厂可以读取 `startup.env`、部署路径、模式和启动 bindings，用普通 TypeScript 选择插件、服务、配置和策略。Node 加载器在每次新的应用装配时求值默认导出的工厂。开启 `isolatedDeclarations: true` 时，可写为显式类型声明后再默认导出：`const app: HostApplicationFactory = defineHostApplication(...); export default app`。嵌入式和 Cloudflare 应用从 `@pluxel/host/application`（或 `/embedded`、`/cloudflare`）导入 `defineApplication(({ env }) => …)` 与 `plugin(...)` 声明同样的插件、服务和配置（编译期自动禁止 `fromFile`），所得 `PortableApplicationFactory` 也可以直接传给 Node 的 `startHost()` / `runHostApplication()`。

```ts no-twoslash
import * as nativeFs from 'node:fs'
import { resolve } from 'node:path'
import { Passthrough } from '@pluxel/core/fs'
import { defineHostApplication, plugin } from '@pluxel/host'
import { resolveHostEnv } from '@pluxel/host/environment'
import { listenElysia } from '@pluxel/services/elysia/node'
import { servicesPreset } from '@pluxel/services/preset'
import { TodoPlugin } from '@app/todo'

export default defineHostApplication(async (startup) => {
	const env = resolveHostEnv(startup.env)
	const root = startup.deployment?.root ?? startup.root
	const prefix = resolve(root, env.dataRoot, 'fs')
	await nativeFs.promises.mkdir(prefix, { recursive: true })

	return {
		name: 'my-app',
		plugins: [plugin(TodoPlugin, { autoStart: true, config: { maxItems: 100 } })],
		coreConfig: {
			logtape: {},
			vault: { backend: 'encrypted', deployIdentity: startup.env.PLUXEL_VAULT_DEPLOY_IDENTITY },
			zenfs: {
				mounts: { '/': { backend: Passthrough, fs: nativeFs, prefix } },
				durableMounts: ['/'],
			},
		},
		services: await servicesPreset(startup, {
			workbench: env.workbench === false ? false : undefined,
		}),
		async launch({ host }) {
			await listenElysia(host, {
				hostname: env.hostBind,
				port: env.hostPort,
				publicOrigin: env.publicOrigin,
			})
		},
	}
})
```

### 核心属性说明

| 字段               | 职责                                                                                |
| ------------------ | ----------------------------------------------------------------------------------- |
| `plugins`          | 固定构造器及其默认节点和 fork 声明                                                  |
| `sources`          | 发现并接纳动态实现                                                                  |
| `externalPlugins`  | 通过平铺节点目标（如 `Ref.nodeAddress(id?)` 或 `/control`）预置动态节点的配置与策略 |
| `coreConfig`       | Core 的 `logtape`、`zenfs`、`state`、`vault`、`http` 与 `events`                    |
| `services`         | 额外服务，由官方预设或单项安装器提供                                                |
| `config`、`policy` | 输入优先级、文档接线与应用级运行策略                                                |

`name` 命名应用及根实例。`prepare` 在节点启动前执行，`acceptStartup` 判定启动结果，`launch` 在结果获接受后发布应用。

### 插件装配与地址选择

`plugins` 数组采用平铺节点模型：无单节点选项时直接写裸插件类 `FooPlugin` 或裸 fork `QueuePlugin.fork('standby')`，需要单节点配置/策略时用 `plugin(target, options)` 包装。`config`、`autoStart`、`category`、`configMode`、`policyMode`、`startTimeoutMs`、绑定和 `dependencyOverrides` 均写在该节点的选项中。声明了 `static readonly forkable = true` 的插件可通过 `QueuePlugin.fork('id')` 平铺声明额外节点（未声明 `static readonly forkable = true` 的插件在编译期拒绝 `.fork()`）。静态 `plugins` 中若声明了 `P.fork(id)`，必须同时显式声明其默认节点 `P`，由默认节点在 catalog 中锚定该定义的所有权（若只想自动启动 fork，可显式写 `plugin(P, { autoStart: false })`）。

```ts no-twoslash
import { defineHostApplication, plugin } from '@pluxel/host'
import { QueuePlugin } from './queue'

const sharedQueue = { concurrency: 4 }

export default defineHostApplication(() => ({
	policy: { defaultAutoStart: true },
	plugins: [
		plugin(QueuePlugin, { config: [sharedQueue, { queue: 'main' }] }),
		plugin(QueuePlugin.fork('east'), { config: [sharedQueue, { queue: 'east' }] }),
		plugin(QueuePlugin.fork('standby'), { autoStart: false, config: sharedQueue }),
		plugin(QueuePlugin.fork('future'), {
			deploy: false,
			config: [sharedQueue, { queue: 'future' }],
		}),
	],
}))
```

插件可用 `@Plugin({ category: '消息队列' })` 声明管理页的默认分组。宿主可用 `plugin(QueuePlugin, { category: '基础设施' })` 覆盖同一插件及其所有 fork 的分组。多个节点显式指定的分组必须一致。名称限 1 到 64 个字符，不能含首尾空白或控制字符。管理页手动调整的分组优先，重置布局后恢复自动分组。

standalone 和 modules 构建从源码静态解析 `plugins` 和 `externalPlugins`。把插件集合写成构建时可确定的声明，`autoStart` 和服务选择可以在启动时求值。[动态来源](#动态来源)

fork 不会隐式继承默认节点的 `config`，避免凭据或默认设置意外泄漏；需要共享公共配置层时显式写成 `config: [shared, override]`。各节点自己解析绑定、保存输入、mode、启动期限和依赖选择。管理端创建的 fork 如无对应代码条目，使用其自己的输入。省略 `deploy` 会声明可用的 fork，`deploy: false` 预置输入，保存策略可以按其 mode 部署该节点。代码只预置的 fork 可以写 `autoStart: false`，必须省略 consumer override。

`autoStart: true` 请求宿主启动时主动拉起节点。`false` 只关闭主动启动，依赖仍可拉起它。启动顺序由依赖图决定。应用也可以设置声明期策略 `policy: { defaultAutoStart: true }`，让 `plugins` 中省略显式 `autoStart` 且未设置 `deploy: false` 的静态节点默认自启；该项仅在声明快照阶段展开，不持久化，也不会自动拉起 `sources` 动态发现的包或 `externalPlugins`。

插件类和生成控制描述符提供纯数据地址方法 `.definitionAddress()` 与 0 参 `.nodeAddress()`，可分叉插件提供带证据的 `.fork('east')` 目标（`PluginFork<typeof P>`；泛型代码可用 `isForkablePlugin(ctor)` 做编译期与运行期收窄）；零加载 `PluginRef` 提供 `.definitionAddress()`、`.nodeAddress()`（默认节点）和 `.nodeAddress('east')`（fork 节点）。应用的 `policy.providerDefaults` 和节点的 `dependencyOverrides` 均使用统一的 `{ token, provider }` 键名，并直接接收目标对象（如类、`.fork('east')`、`/control` 描述符、`PluginRef` 或纯地址；`providerDefaults.provider` 仅接受默认节点目标，`dependencyOverrides.provider` 传入 `null` 恢复正常选择）。显式选择的提供者不可用时，直接或间接需要它的节点都会保持阻断。恢复该提供者或清除选择后，Host 会按当前策略重新决定启动哪些节点。

脚本通过 `sdk.plugins.list({ packageName })` 或 `{ definition }` 定向分页，并把插件类、`.fork('east')`、`/control` 描述符或列表返回的纯节点地址交给 `sdk.plugin(target)`。详见[插件发现与控制](../development/plugin-control.md#动态安装后的发现与操作)。

<span id="vite-开发"></span>

## Vite 开发

在本地开发时，配合 `@pluxel/services/vite` 提供的 Vite 插件实现实时热更新：

```ts no-twoslash
// vite.config.ts
import { defineConfig } from 'vite'
import { vitePreset } from '@pluxel/services/vite'
import { resolveHostEnv } from '@pluxel/host/environment'

const env = resolveHostEnv(process.env)

export default defineConfig({
	server: {
		host: env.hostBind ?? '127.0.0.1',
		port: env.hostPort ?? 3000,
	},
	plugins: [
		vitePreset({
			entry: './src/app.ts',
			scripts: true,
		}),
	],
})
```

开发机上的 Vite 调用 Pluxel 编译器提取插件声明与依赖，Host 把定义交给 Core 构建运行图。可以通过命令行控制台调试 Node Host 中的插件状态。

只修改插件实现时，Vite 可以保留 Host、已安装的服务和无关插件实例。以下静态字面量要求仅作用于应用工厂的声明外壳，不影响插件业务逻辑内部；在 `vite dev` 中超出范围时只会安全退化为整宿主重装（不会报错，日志会给出行列号与建议），仅在 `standalone` 打包或离线 `.env.example` 生成时作为静态约束：

- **可保持局部热替换的写法**：将插件类具名导入，在内联箭头工厂（或 `const app: HostApplicationFactory = defineHostApplication(...); export default app`）直接返回的 `plugins` 数组中写 `MyPlugin`、`MyPlugin.fork('east')`、`plugin(MyPlugin, options)` 或 `plugin(MyPlugin.fork('east'), options)`（含工厂顶层局部 `const east = MyPlugin.fork('east')`）；以及在返回对象字面量的纯身份槽位（`dependencyOverrides[*].{token, provider}`、`policy.providerDefaults[*].{token, provider}`、`externalPlugins[*].target`、`vaultInventory[*].owner`）中直接引用已装配的插件类或其 `.fork()` / `*Address()`。
- **容易触发退化的位置**：抽象令牌以及 `services`（如 `initialShortcuts`）、`prepare` 等非声明字面量位置，推荐使用 `import type` + `definePluginRef<T>().nodeAddress()`，避免误把插件实现绑进应用入口。

如果 `prepare` 等回调或工厂外顶层变量直接引用了插件类，或者插件列表由运行时代码计算，修改实现会重新装配 Host。应用入口、服务或工厂依赖的共享模块变更也会重新装配。插件有按配置类型解析的外部输入或凭据时，更新它需要重新读取这些绑定。实际更新范围和生命周期问题可在[开发控制台](../development/dev-console.md#hmr-批次控制)查看。

---

<span id="动态来源"></span>

## 动态来源

用 `sources` 声明入口。精确文件缺失会报错，尚未创建的目录按空匹配处理。目录的 `include` 使用正向 glob。相对路径以应用根目录为起点，工厂可以用启动环境计算绝对路径。

```ts no-twoslash
import { resolve } from 'node:path'
import { definePluginRef } from '@pluxel/core'
import { defineHostApplication } from '@pluxel/host'
import type { CounterPlugin } from '@acme/pluxel-plugin-counter'

const CounterRef = definePluginRef<CounterPlugin>()

export default defineHostApplication((startup) => {
	const root = startup.deployment?.root ?? startup.root
	const dataRoot = resolve(root, startup.env.PLUXEL_DATA_ROOT ?? '.pluxel')
	return {
		sources: [
			{ file: './entries/local.mjs' },
			{ directory: resolve(dataRoot, 'managed-plugins', 'entries'), include: ['*.mjs'] },
		],
		externalPlugins: [
			{ target: CounterRef.nodeAddress(), autoStart: true, config: { count: 2 } },
			{ target: CounterRef.nodeAddress('east'), config: { count: 5 } },
		],
	}
})
```

同一节点只写一份代码声明。`externalPlugins` 采用平铺的 `{ target, ... }` 条目（默认节点用 `Ref.nodeAddress()` 或 `/control` 描述符，fork 节点用 `Ref.nodeAddress('east')` 或 `Descriptor.fork('east')`），推荐使用 `import type` + `definePluginRef<T>()`（或无实现的 `/control` 描述符），`pluxel lint` 的 `app-external-plugins` 规则会拦截对未装配动态插件的值导入，防止把动态实现误打进主应用 bundle；`app-assembly-contract` 同时检查 `plugins` 中 fork 必配默认节点、重复目标与 `deploy: false` 选项约束。固定类与发现的实现使用同一 catalog；预置目标在实现缺失时显示为 unavailable。生产默认要求预期运行的节点已运行，应用可用 `acceptStartup` 判定是否接受等待后续发布的状态。

Vite 观察匹配的 TypeScript 和预编译 ESM 入口。Node 原生启动和 modules 交付在启动时发现预编译 `.js` 和 `.mjs`。standalone 构建采用固定清单，`sources` 可以省略或填写 `[]`。

受管来源的发布者可以从 `@pluxel/host/sources` 调用 `readPluginSourceImpact(ctx, [{ name, file }])`。传入包名和即将发布或撤回的入口的绝对物理路径，即可读取当前提供该定义的来源类别、各节点运行状态及直接消费者。审阅后应在提交发布前再次读取；若抛出 `PluginSourceBusyError`，等待 Host 事务结算并重新审阅。需要预检待发布的声明时，每个入口还可携带 `action: 'publish'` 及已核实的根定义，撤回用 `action: 'withdraw'`。返回的 `dependencyReview` 针对整批，包含按当前策略推算的绑定和问题变化，或无法得出该预测的原因。Package Manager 的公开预览用法见[管理插件包](../plugins/package-manager.md#在-workbench-一起安装多个精确版本)。

Node 包来源可从同一入口调用 `await readPackageSourceDefinitions(packageRoot, packageManifest)`，传入实际包目录和其中已解析的 `package.json`，获得清单列出的自有根定义及可核实的依赖。包未声明 `pluxel.control` 时返回 `undefined`，清单没有本包根定义时返回空数组，声明的材料损坏则抛错。

<span id="vite-生产"></span>

## Vite 生产

此入口适用于需要在线消费插件来源的托管 Node 服务。不需要在线发现或重载来源的 Node 服务，优先使用下方 [生产构建与启动判定](#生产构建与启动判定) 中的 `standalone` 或 `modules` 原生启动；嵌入式应用与 Worker 按目标交付已编译插件。[跨平台开发与交付](./runtime-portability.md#开发与交付)

使用 `@pluxel/host-vite/run` 提供的 Vite 运行时启动器托管生产服务：

```ts no-twoslash
// start-vite.mjs
import { runViteApplication } from '@pluxel/host-vite/run'

const session = await runViteApplication({
	root: import.meta.dirname,
	configFile: './vite.runtime.config.ts',
})

const shutdown = () => {
	void session.close().catch((err) => {
		console.error('Shutdown error:', err)
		process.exit(1)
	})
}

process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
```

---

<span id="配置环境变量"></span>

## 配置环境变量

`@pluxel/host/environment` 提供了纯解析函数 `resolveHostEnv(input)`，统一管理常用环境变量：

| 环境变量               | 默认值      | 作用说明                                         |
| ---------------------- | ----------- | ------------------------------------------------ |
| `PLUXEL_DATA_ROOT`     | `.pluxel`   | 本地数据持久化存储的相对根目录                   |
| `PLUXEL_HOST_BIND`     | `127.0.0.1` | HTTP 服务监听的本地地址                          |
| `PLUXEL_HOST_PORT`     | `3000`      | HTTP 服务监听的物理端口                          |
| `PLUXEL_WORKBENCH`     | `true`      | 是否开启 Workbench 管理后台                      |
| `PLUXEL_PUBLIC_ORIGIN` | 监听地址    | 对外公开的 HTTP Origin（用于反向代理与同源校验） |

---

<span id="绑定部署环境与-json-文件"></span>

## 声明配置与凭据

在应用工厂用裸插件类或 `plugin(target, options?)` 声明固定节点。插件通过纯类型 `declare static readonly $spec: typeof Config` 提供类型推导，宿主与 `host.config.*`、`host.forks.ensure` 直接使用同一个 `this.$use.config()` 的输入契约。

```ts no-twoslash
import { defineHostApplication, fromEnv, fromFile, plugin } from '@pluxel/host'
import { WorkerPlugin } from './WorkerPlugin'

export default defineHostApplication(() => ({
	plugins: [
		plugin(WorkerPlugin, {
			autoStart: true,
			config: [
				fromFile('worker.json', { optional: true }),
				{
					endpoint: fromEnv('WORKER_ENDPOINT', { optional: true }),
					token: fromFile('/run/secrets/worker-token'),
				},
			],
			vault: { sessionSigningKey: fromEnv('SESSION_SIGNING_KEY') },
		}),
	],
}))
```

`config` 接受对象、JSON 文件（不接受带 `trimTrailingNewline` 的文件引用）或按从左到右顺序合并的数组。普通对象递归合并，数组和 `secret()` 节点整项覆盖。托管 Node 相对应用根读取文件，直接 Node 入口相对当前目录读取。叶子字段省略 `format` 时按 schema 推断文本或 JSON；显式 `format` 支持 `fromEnv` 的 `'text' | 'json'` 与 `fromFile` 的 `'text' | 'json' | 'binary'`。文本文件默认去除末尾一个换行，可用 `trimTrailingNewline: false` 保留（仅适用于文本或省略格式的叶子文件引用）。缺失默认报 `missing_input` 或 `file_read_failed`，可用 `optional: true` 保留前一层。解码失败报 `invalid_input`。

`createHost({ env })` 和 `startHost(application, { env })` 读取显式部署变量，Cloudflare 在 `worker.run` 的事件选项传递 `env`。未传入时使用空环境。Embedded 和 Cloudflare 支持 `fromEnv()` 和 `inlineSecret()`；Node 另提供 `fromFile()`。

<span id="可选管理页面与服务配套插件"></span>
<span id="部署凭据"></span>
<span id="部署凭据与-vault-绑定"></span>

### 配置凭据与 Vault

配置中的 `secret()` 字段用 `fromEnv()`、`fromFile()` 或 `inlineSecret()` 提供。整个外部 JSON 文件层中的凭据同样进入配置 Vault。对象声明中的裸凭据触发 `literal_secret_in_config`，部署 YAML 中的凭据键触发 `secret_in_plaintext_config`。

节点的 `vault` 声明供 `ctx.vault.kv()` 使用的独立业务键。文件和环境变量默认读作文本，对象可显式选择 `{ format: 'json' }`。测试和自定义密钥服务可用 `inlineSecret(value)` 注入已取得的值。值缺失时省略该绑定，传入 `undefined` 会在声明时抛出 `InputBindingError`。每个 fork 各自独立声明 `config` 与 `vault`（不隐式继承默认节点配置；需要共享公共层时显式写成 `config: [shared, override]`）。

[配置凭据的编辑、优先级与离线校验](../plugin-development/configuration.md#配置凭据) · [Vault 后端](../plugin-development/vault.md#host-后端与部署输入)

#### 离线 Vault 运维

`--mount` 指向实际数据目录，通常是宿主数据下的 `services/vault`。在访问离线挂载前，停止使用该目录的应用，并确保只有一个维护进程持有该目录。首次 `kv set` 或 `blob put` 可以创建挂载。

```sh
vp exec pluxel vault keygen --identity-file ./deploy.agekey
vp exec pluxel vault kv set token --mount ./data/services/vault \
  --owner 'package:@example/mail::MailPlugin' --stdin < ./credential.json
vp exec pluxel vault verify --mount ./data/services/vault
```

`kv set` 读入 JSON 值，`blob put` 读入原始字节。写入从 `--stdin` 或 `--file` 读取数据。`kv get` 默认输出记录元数据，`--out FILE` 将值写入新文件。`blob get` 要求 `--out`。明确传入 `--out -` 可将数据交给管道。密钥生成将私钥写入新文件，只在 stdout 输出公钥和环境变量名。在支持 POSIX 权限的平台，新文件以 `0600` 打开。

`--identity-file` 接受 age 身份文件，省略时使用 `PLUXEL_VAULT_DEPLOY_IDENTITY`。宿主声明 `hostIdentity: false` 时，离线命令要带 `--external-identity-only`，新挂载从外部身份派生初始接收者。`set-recipients --recipient KEY` 显式替换部署接收者，`rotate-dek` 更换数据密钥并重新加密挂载，`rotate-host-key` 在可以用部署密钥解锁时重建或轮换本地身份。`compact` 移除删除记录的修订，缓存旧修订的调用方需要重新读取基线。

`seal --records FILE --recipient KEY --out FILE` 生成发布包。JSON 文件是记录数组，每项含 canonical `owner`、可选 `namespace`、`key` 与 `kind`。`kv` 项还含 `revision` 和 JSON `value`，`kv-delete` 项带 `revision`，`blob` 项用 `file` 指向源文件。`export-sealed --mount DIR --scopes FILE --recipient KEY --out FILE` 从加密挂载选取记录，`--scopes` 文件是 `{ owner, namespace? }` 数组。`inspect --file FILE --identity-file FILE` 验证发布包并列出范围、名称和修订。

---

## 受管出站 HTTP

`coreConfig.http` 配置内建的出站传输，作用于插件通过 `ctx.wretch` 和 `ctx.fetch` 发起的请求。下面的宿主将访问限制到一个 HTTP origin，并调低每次尝试的超时和并发上限。 [插件调用](../plugin-development/outbound-http.md)

```ts twoslash
import { defineHostApplication } from '@pluxel/host'

export default defineHostApplication(() => ({
	coreConfig: {
		http: {
			allowedOrigins: ['https://api.example.com'],
			timeoutMs: 15_000,
			maxConcurrentRequests: 32,
			maxQueuedRequests: 128,
		},
	},
}))
```

默认每个宿主共享 64 个并发尝试和 256 个排队位置，每次已接纳的尝试有 30 秒等待响应头的预算。超时值 `0` 关闭部署层计时。origin 以规范化的 HTTP(S) scheme、host 和 port 匹配。省略 `allowedOrigins` 允许任意 HTTP(S) origin，空列表拒绝全部受管请求。保存的宿主规则和节点规则在部署范围内继续收紧。

宿主在创建时确定是否接管出站请求，以及留存哪些记录。插件统一使用 `ctx.wretch` 或 `ctx.fetch`，在途请求始终关联宿主、插件运行代和调用方的取消信号。

| `coreConfig.http`                | 生效行为                                          |
| -------------------------------- | ------------------------------------------------- |
| 省略或 `{ records: 'requests' }` | 启用受管能力，保留节点摘要和最近 5,000 条请求日志 |
| `{ records: 'summary' }`         | 启用受管能力，每个节点仅保留最近结果及计数        |
| `{ records: 'off' }`             | 仅启用受管能力                                    |
| `{ managed: false }`             | 按平台 Fetch 的语义发送，保留生命周期取消         |

`managed: false` 可以配合部署提供的 `fetch` 使用。遇到 origin、超时、队列或记录等受管选项时，宿主在校验声明时拒绝组合。受管模式下，`fetch` 接收已应用策略的 `Request`。关闭接管时，`fetch` 接收原调用的 URL 或 `Request`，以及附带生命周期取消信号的选项。宿主可以在这处接入运行环境提供的 Fetch 兼容函数。

启用 origin 限制时，字符串或 URL 请求默认使用 `redirect: 'error'`，显式 `follow` 会在发送前被拒绝。调用方可用 `manual` 取得运行时原生响应，并通过同一入口请求获得的下一跳。已有 `Request` 的有效重定向模式由 `init.redirect` 或 `Request.redirect` 决定。

管理设置在已配置的 Host 文档存储中持久化，Workbench 读取同一套设置与活动摘要。活动摘要和请求日志属于当前宿主实例，随宿主结束释放。 [受管出站管理](../workbench/operations.md#查看受管出站-http)

出站代理与流量分流交由网络层、进程环境变量（如 Node 的 `NODE_USE_ENV_PROXY=1` 配合 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`）或部署传入的 `coreConfig.http.fetch` 处理。嵌入式 Host 默认使用宿主提供的 Fetch。

通过 `headers` 声明 `User-Agent`、`Accept` 等非敏感默认头。节点默认值优先于宿主保存值及部署值，插件在每个请求中显式提供的头优先。认证和 Cookie 由插件提供，连接、长度等传输头由 Fetch 管理。

---

<span id="选择文件后端"></span>

## 选择文件后端

在 `coreConfig.zenfs` 写上游 ZenFS 挂载配置。

```ts
import * as nativeFs from 'node:fs'
import { InMemory, Passthrough, type ZenFsConfig } from '@pluxel/core/fs'

export const zenfs = {
	mounts: {
		'/': { backend: Passthrough, fs: nativeFs, prefix: './data/fs' },
		'/tmp': InMemory,
	},
	durableMounts: ['/'],
} satisfies ZenFsConfig
```

`durableMounts` 声明可跨重启保留数据的挂载点。依赖持久存储的插件在启动时核对该声明。

<span id="保存配置和运行策略"></span>

## 保存配置和运行策略

`config.mode` 决定插件业务配置采用代码还是保存值，`policy.mode` 决定运行策略。两者分别默认为 `declared-first`。

| 输入         | 从高到低的优先级                                                  |
| ------------ | ----------------------------------------------------------------- |
| 节点业务配置 | `configMode → config.mode → declared-first`                       |
| 节点策略     | `policyMode → policy.modes[field] → policy.mode → declared-first` |
| 应用级策略   | `policy.modes[field] → policy.mode → declared-first`              |

`declared-first` 采用代码并从保存值补缺。`saved-first` 采用保存值并从代码补缺。`declared-only` 只采用代码。节点配置按叶路径合并，缺失值由 schema 处理。节点的 `policyMode` 同时作用于自动启动、fork 可用性和其作为 consumer 的覆盖。默认 `config.startupValidation: 'strict'`，保存输入不通过 schema 时中止启动。需要通过管理端修复线上配置时，可显式设为 `'isolate'`。坏配置的节点会在启动时报告失败，其依赖方随之阻塞，其余节点与管理端仍可启动。修复保存输入后重新启动受影响的节点。

### 离线部署文件与在线采用

Host 用一份 `pluxel.yaml` 保存稀疏部署输入。Node/嵌入式 Host 通过 Core FS 读写 `services/host/deployment/pluxel.yaml`，实际磁盘位置取决于挂载。Cloudflare 默认使用根寿命内的会话文档。应用的顶层 `document` 接受 `'session'`（关闭持久化文档 I/O，仅在当前会话内存中保留）、`{ readOnly: true }`，或 `{ storage: root => storage }`。文件缺失时使用声明输入。运行中读到坏内容会保留原文件和上次接纳的配置。

请将部署文件保存为 UTF-8，可带 BOM。内建文件存储遇到无效 UTF-8 会报告读取失败，修正文件编码后可以重新采用。

```yaml
version: 1
pluginNodes:
  'package:@acme/telegram::Bot':
    autoStart: true
    config:
      bots:
        support: { enabled: true }
```

每个节点有自己的配置块，上述 YAML 中的键是节点的 `reference`。终端用 `vp exec pluxel agent find-plugin-sources @acme/telegram` 查插件文件和地址。Node 脚本用 `readDeploymentFile(path)` 打开一次文件，按 YAML 顺序从 `file.nodes` 筛选已保存的默认节点和 fork。例如，`file.nodes.filter(node => node.locate(['bots', 'support']))` 能找到含该配置路径的节点。已知插件时可用 `file.nodesFor(plugin.definition)`。把选中节点的 `address` 交给批量 patch，首次修改默认节点可使用 `findPluginSources` 返回的 `nodeAddress`。部署 fork 可按需增加 `deploy: true`。 [定位、预览、校验和写入示例](../development/agent-sdk.md#按包名定位插件和已保存的配置)

停机时也能在终端或 CI 中校验文件。带 `--application` 的调用从指定项目解析 `@pluxel/host`，装入受信的预编译 ESM 应用，核对运行策略、部署绑定和配置 schema。工厂收到 `startup.validateOnly: true`，应跳过创建目录或准备服务等启动操作。Pluxel 跳过 Host 的 `prepare`、插件启动和监听器启动。缺失的 Vault 绑定会独立标为未验证。

```sh
vp exec pluxel agent validate-config --file ./pluxel.yaml
vp exec pluxel agent validate-config --application ./dist/app.mjs --strict --no-env --env-file ./deployment.env --format text
vp exec pluxel agent show-effective-config --application ./dist/app.mjs --node 'package:@acme/telegram::Bot'
vp exec pluxel agent show-config-schema --application ./dist/app.mjs --node 'package:@acme/telegram::Bot' > bot-config.schema.json
```

`validate-config` 默认输出 JSON。无效结果退出码为 1，`--strict` 也将未验证结果视为失败。`--no-env` 关闭进程环境继承，`--env-file` 提供显式覆盖。`show-effective-config` 输出所选节点的合并输入、来源与被遮盖路径，富类型沿用 Management 的 JSON 编码。`show-config-schema` 为可表达的 Valibot 或 Standard JSON Schema 输入生成 Draft 2020-12 文档。遇到无法投影的配置时，命令会给出错误。

预检输出的 `status` 汇总整份报告，`document.status` 说明文件结构是否有效，`nodes[].status` 说明各节点 schema 验证结果。文档结构有效时，整文件预检覆盖每个含 `config` 的已保存节点。未部署的 fork 保留输入并返回 `unverified`，原因为 `Fork is not deployed`。预检也会检查未部署 fork 的配置，发现凭据键即报告 `secret_in_plaintext_config`。已停用且只含策略的 fork 由策略报告覆盖。在 `nodes` 中按地址核对本次修改的节点，即可区分已验证、无效和仍待验证的改动。诊断给出阶段、原因及可定位的节点、字段和行列，缺少应用或绑定时也会给出未验证原因。

文件保存原始输入，Valibot 的默认值和 transform 只进入运行快照。可用 `!!timestamp`、`!!omap`、`!!set`、`!!binary`、`!bigint`、`!undefined`、`!blob`、`!file` 表达原生值。配置的输入、监听与条件写入见[插件配置](../plugin-development/configuration.md)。

创建 fork 时需要同时保存初始配置，可把 `host.policy.get()` 成功回执的 `managedRevision` 和 `host.deployment.status(fork).managedRevision` 分别作为 `host.forks.ensure(fork, { config, expectedManagedRevision, expectedConfigManagedRevision })` 的两项基线。管理客户端用 `deployment.status(fork)` 读取该节点的基线，支持尚未部署的 fork。移除 fork 也可传入这两个基线。任一过期时在保存或停止实例前返回 `policy_revision_conflict` 或 `config_revision_conflict`（带对应 `managedRevision`），配置冲突时返回 `fork_config_mismatch`。

Workbench、SDK 和插件业务方法通过拥有该节点的 Host 写入。管理查询展示保存输入、有效输入、覆盖来源和采用结果。插件自写入口只返回本声明的有效配置与提交状态。修改携带读取时的 `expectedManagedRevision`；`persistence` 表示保存结果，`application` 表示当前运行代是否采用。仅配置变化可由插件在当前实例接纳，缺少监听器或监听器失败会得到 `saved-not-applied`，停止中的节点为 `deferred`。已保存目标可用 `host.config.apply(owner, desiredRevision)` 重试采用。 [共享文件与外部修改](#共享文件与外部修改)

应用声明可设置 `vaultInventory: [{ owner: Bot, kv: true, blobs: true }]`（接收任意 `PluginNodeTarget`）。解锁后 Host 把已授权范围的现存名称写入与 `pluxel.yaml` 同目录的 `vault-inventory.json`，格式为 `{ version: 1, observedAt, entries }`。可以调用 `await host.vaultInventory?.refresh()`，并用 `status()` 核对发布结果。名称集合相同时保留上次的文件和时间戳。缩小公开范围后刷新会撤回对应条目，`vaultInventory: []` 会清空清单。

已认证的管理会话可用 `management.security.vault.metadata({ owner: Bot.nodeAddress(), namespace: 'chat', kv: true, blobs: true })` 查询指定范围。KV 元数据包含键名及 `exists`、`revision`、`source`、`writable`，包括已声明但缺少值的绑定。Blob 元数据包含名称。第二个参数支持 `prefix`、`after` 和 `limit`，每页最多 50 项。继续读取时选择一个类别，并以该页末尾名称作为 `after`。在可写 Vault 中，`management.security.vault.provision(change)` 或 Workbench 的 Vault 页可预置、覆盖和删除指定凭据，回执只确认操作。移除 fork 会保留其 Vault 范围，运维可用该 fork 的 canonical 地址导出或删除需要处理的记录。 [Vault](../plugin-development/vault.md)

### 八项运行策略

| 策略                  | 选择单位                                           |
| --------------------- | -------------------------------------------------- |
| `autoStart`           | 节点。显式 `false` 保留禁用选择                    |
| `forks`               | fork 节点。保存条目可选择部署或移除                |
| `dependencyOverrides` | consumer 节点与 `token` 地址。显式 `null` 清除选择 |
| `providerDefaults`    | 完整列表，显式 `[]` 清空该列表                     |
| `startTimeoutMs`      | Host 默认启动期限                                  |
| `drainTimeoutMs`      | Host 排空期限                                      |
| `startConcurrency`    | Host 启动并发预算                                  |
| `stopConcurrency`     | Host 停止并发预算                                  |

代码只给 A 设置自动启动时，B 的保存选择继续按 B 的 mode 生效。原始策略编辑可以保存被遮盖的值，要求实际生效的命令会在副作用前以 `policy_shadowed` 拒绝。策略单点修改与重置统一经由 `host.policy`：`host.policy.setAutoStart({ node, autoStart })`、`host.policy.setProviderDefault({ token, provider })`、`host.policy.setDependencyOverride({ consumer, token, provider })` 与 `host.policy.reset([{ field: 'autoStart', node }])`。fork 的停止与元数据清理由 `host.forks.remove()` 完成。

启动时，每个 generation 依次采用节点的 `startTimeoutMs`、插件 `@Plugin({ startTimeoutMs })`、Host 的 `policy.startTimeoutMs` 和 Core 默认值。显式期限必须是 1 到 2,147,483,647 毫秒的整数。Workbench 保存的 Host 执行参数在重建 Host 时采用，保存结果用 `requires-host-recreation` 标记待采用的参数。

<span id="host-logging"></span>

## 日志配置（Host Logging）

Node 和嵌入式宿主填写 `coreConfig.logtape: {}` 开启默认控制台和有界日志缓存。Cloudflare 入口由应用直接配置 LogTape 的输出端。`{ options }` 可调整管理选项。原生 LogTape Config 或同步 root factory 提供完整输出配置，可和管理选项一起写成 `{ input, options }`。省略该字段时插件仍使用 `ctx.logger`，配置后 `root.logging` 提供日志策略、缓存、状态和 flush。

```ts
import type { CoreFacilitiesConfig } from '@pluxel/core'
import { createRuntimePrettyConsoleSink } from '@pluxel/core/logging/pretty'

export const coreConfig = {
	logtape: {
		sinks: { console: createRuntimePrettyConsoleSink({ timezone: 'local' }) },
		loggers: [{ category: ['pluxel'], sinks: ['console'], lowestLevel: 'info' }],
	},
} satisfies CoreFacilitiesConfig
```

<span id="远程输出原生-logtape-sink"></span>

### 远程输出原生 LogTape Sink

若需将日志输出至 OpenTelemetry 收集器或远程文件，直接组合 LogTape 的官方 Sink 即可。

---

<span id="选择-native-postgresql-或-pglite"></span>

## 数据库服务后端选择

应用在 `services` 中为每个用到的方言选择一个驱动。`pg(driver)` 安装 `Pg`，`sqlite(driver)` 安装 `Sqlite`。重复安装同一方言会在 Host 准备服务前报告 `duplicate_service`。

使用嵌入式 PGlite 时，安装 `@electric-sql/pglite` 并传入原生选项。省略选项会创建内存数据库。

```ts
import { defineHostApplication } from '@pluxel/host'
import { pg } from '@pluxel/services/pg'
import { pglite } from '@pluxel/services/pg/pglite'

export default defineHostApplication(() => ({
	services: [pg(pglite({ dataDir: './data/pglite' }))],
}))
```

连接 PostgreSQL 时，安装 `pg`。`nodePostgres()` 使用 node-postgres 的环境变量和连接池默认值，也可以传入原生 `PoolConfig`。

```ts
import { defineHostApplication } from '@pluxel/host'
import { pg } from '@pluxel/services/pg'
import { nodePostgres } from '@pluxel/services/pg/node-postgres'

export default defineHostApplication(({ env }) => ({
	services: [pg(nodePostgres({ connectionString: env.DATABASE_URL }))],
}))
```

`pglite` 和 `nodePostgres` 在创建驱动时复制配置的顶层字段，嵌套对象和回调按引用传入。Host 在插件首次 `use()` 时打开资源，在排空操作后关闭资源。传入已有的 `PGlite` 或 `pg.Pool` 实例时，Host 借用该实例，由调用方在所有借用它的 Host 关闭后释放。[插件的 Drizzle 表定义和查询](../plugin-development/database.md)

已有数据库使用 v2 迁移清单时，在升级 Host 前按原发布制品转换各实例的迁移记录。转换保留业务行和物理实例，随后由 Drizzle 追加迁移。[已有数据库的一次性切换](https://github.com/PluxelJS/pluxel/blob/main/engineering/DATABASE.md#现有-v2-数据库的一次性切换)

### 本地 SQLite

安装 `@libsql/client`，在 Node Host 的 `sqlite(...)` 中选择本地文件驱动。插件从同一服务入口导入 `Sqlite`。首次调用 `ctx.service(Sqlite).use(...)` 时，Host 在指定目录打开属于插件或 fork 的文件并应用迁移。插件停止并排空调用后，Host 关闭连接。

```ts
import { defineHostApplication } from '@pluxel/host'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'

export default defineHostApplication(() => ({
	services: [sqlite(libsql({ directory: './data/sqlite' }))],
}))
```

### Cloudflare D1

为每个托管插件或 fork 配置独立的 D1 数据库。直接将 `{ owner, database }` 绑定列表传给 `d1([...])`（`owner` 接收 `PluginNodeTarget`，如插件类、`.fork('east')` 或纯节点地址）。这里的 `NOTES_DB` 是 Wrangler 的 D1 binding 名称。

```ts
import { env } from 'cloudflare:workers'
import { defineApplication, plugin } from '@pluxel/host/application'
import { sqlite } from '@pluxel/services/sqlite'
import { d1 } from '@pluxel/services/sqlite/d1'
import { NotesPlugin } from './notes-plugin'

export default defineApplication(() => ({
	plugins: [plugin(NotesPlugin, { autoStart: true })],
	services: [sqlite(d1([{ owner: NotesPlugin, database: env.NOTES_DB }]))],
}))
```

部署端安装 `@pluxel/rolldown`。从 Node 传入目标 D1 binding 和已发布插件的 `dist/database/migrations` 目录，给每个物理库安排一个串行迁移任务，再发布依赖新表结构的 Worker。下面使用 Wrangler 的本地绑定。部署到远端时，显式选择对应环境与 remote binding。[Wrangler getPlatformProxy](https://developers.cloudflare.com/workers/wrangler/api/#getplatformproxy)

```ts
import type { D1Database } from '@cloudflare/workers-types'
import { migrateD1 } from '@pluxel/services/sqlite/d1/migrate'
import { getPlatformProxy } from 'wrangler'
import { NotesPlugin } from './dist/notes-plugin.mjs'

const proxy = await getPlatformProxy<{ NOTES_DB: D1Database }>({ remoteBindings: false })
try {
	await migrateD1(proxy.env.NOTES_DB, {
		owner: NotesPlugin,
		migrationsFolder: './dist/database/migrations',
	})
} finally {
	await proxy.dispose()
}
```

默认 `evolution` 为 `migrations`。插件使用 `reset-on-schema-change` 时，把定义的 `evolution` 传给 `migrateD1()`。它只接管空库或已有相同身份的托管数据库。保留 Wrangler 迁移历史的应用自管库继续使用原有执行器。滚动发布期间，旧 Worker 仍可能执行查询，请按运行中的版本安排兼容的 schema 变更。

D1 始终启用外键。生成的迁移若依赖 `PRAGMA foreign_keys=OFF` 重建父表，部署检查会指出对应迁移。请在发布前改成适合 D1 的 SQL，并验证原有子记录仍在。`defer_foreign_keys` 只能推迟约束检查，删除父表仍会执行 `ON DELETE CASCADE`。[D1 外键语义](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)

<span id="application-private-database"></span>

### 应用私有数据库（Application-Private Database）

对于整个应用统一共享的数据库连接，可由应用在 `prepare()` 钩子中直接建立，并通过自定义服务提供给内部模块使用。

---

<span id="独立-http-host"></span>
<span id="独立-logging-host"></span>

## 独立轻量 Host

在现有 Node 程序中，从 `@pluxel/host` 导入 `startHost`。用 `await using host = await startHost(application, { env?, root?, mode?, bindings?, signal? })` 启动已声明的应用（`HostApplicationFactory` 与跨平台 `PortableApplicationFactory` 均可直接传入），作用域结束时释放 Host。从预编译入口文件直接启动则使用 `runHostApplication({ entry, startup, sharedPackages?, signal? })`。启动等待 `prepare`、插件启动验收和 `launch` 完成。默认验收要求预期运行的节点都已就绪，失败时关闭 Host 并抛出含 report 和 status 的 `HostApplicationStartupError`。框架仓库中的 `projects/host-targets/src/node-main.ts` 展示了从启动到调用插件的完整入口。

工厂读取冻结的部署变量 `env` 并为这次启动返回完整的 `coreConfig`。Host 在创建根时解析每个节点声明的输入来源。需要在插件启动前接入诊断时，使用工厂声明的 `prepare({ host })`。底层装配工具也可通过 `createHost(options)` 准备根：在 `await host.start()` 完成之前，只读查询（`status`、`catalog`、`policy.get`、`config.get`、`config.validate`、`deployment.status`、`deployment.previewPending`）仅读取已准备的初始状态，绝不静默启动插件；变更与节点控制方法则要求先调用 `host.start()`。[部署输入](#声明配置与凭据) · [生产启动判定](#生产构建与启动判定)

---

<span id="嵌入式-host"></span>

## 嵌入式 Host

页面、Dedicated Worker、LLRT 和 React Native 从 `@pluxel/host/embedded` 导入 `startEmbeddedHost`，与 Node 使用同一套插件启停和配置接口。嵌入应用拥有 Host 的寿命，负责在关闭页面或释放引擎前调用 `host.close()`。默认文件和托管状态快照保存在内存，需跨启动保留时应接入持久存储。[选择宿主入口](./runtime-portability.md#选择宿主入口)

## Cloudflare Worker Host

在模块顶层选择一个启动入口。在每次 `fetch`、`scheduled` 或其他事件中调用 `worker.run`。每个事件都有自己的 SDK、取消信号和 effects。

### 在模块顶层启动固定应用

部署值固定、启动只需内存的应用可以在模块顶层 `await startWorkerHost(application, { env })`。应用工厂、服务准备、插件启动、验收与 `launch` 都在首个事件前完成。启动被拒绝时，入口会在清理后抛出异常。

```ts
import { startWorkerHost } from '@pluxel/host/cloudflare'
import { application, Catalog } from './application'

const worker = await startWorkerHost(application, { env: { REGION: 'east' } })

export default {
	fetch(request, _env, ctx) {
		return worker.run({ ctx, signal: request.signal }, async (sdk) => {
			const { instance } = await sdk.plugin(Catalog).instance()
			return instance.fetch(request)
		})
	},
} satisfies ExportedHandler
```

驱动固定使用启动时的部署快照。`run` 可省略 `env`，传入不同的快照会失败。请求绑定由当前事件传给插件。把网络请求、随机数生成、定时器及管理版本号查询放到事件中。模块求值和失败清理共用平台的启动时限，此阶段不创建单插件启动或排空计时器。完成启动后的重启、更新和关闭使用配置的期限。见 [Cloudflare 模块启动时限](https://developers.cloudflare.com/workers/platform/limits/#worker-startup-time)。

### 在事件中启动应用

启动需要 I/O、按插件设置启动时限、接入外部文档或切换部署变量时，在模块顶层调用一次 `createWorkerHost(application)`。首次事件在有效的 workerd I/O 上下文中启动应用。相同部署变量的并发请求共享这次启动，后续请求直接借用已经运行的插件。

```ts
// application.ts 用 createWorkerHost(application) 导出 host，热更新时同步发布 market。
import { host, market } from './application'
import { marketEnvironment, type MarketBindings } from './bindings'

export default {
	fetch(request, env, ctx) {
		return host.run({ ctx, signal: request.signal, env: marketEnvironment(env) }, async (sdk) => {
			const { instance } = await sdk.plugin(market).instance()
			return instance.fetch(request, env)
		})
	},
} satisfies ExportedHandler<MarketBindings>
```

`run` 的 `env` 只传影响装配的部署变量，包括节点声明映射的 Secret。驱动按键和值比较快照，顺序不影响复用。变量变化时，新事件等待新根通过启动验收，此前接纳的事件继续使用原根，最后一个事件结束后释放原根。新配置启动失败会返回错误，下一次调用可以重试。请求参数和用户身份属于业务调用。D1、R2、请求体等原生资源直接传给本次借用的插件方法。Cloudflare 更新 bindings 时可能继续使用原 isolate。 [Market 的部署投影](https://github.com/PluxelJS/pluxel/blob/main/projects/plugin-market/src/bindings.ts) · [Cloudflare bindings 更新语义](https://developers.cloudflare.com/workers/runtime-apis/bindings/#making-changes-to-bindings)

### 事件作用域和资源释放

`ctx` 提供原生 `waitUntil`，维持事件内启动和事件收尾的执行时间。当平台触发传入的 `request.signal` 时，驱动取消本次等待并通知 SDK 作用域，业务方法可将同一信号传给出站 I/O。共享启动和其他请求独立结算。并发冷启动依赖 `handle_cross_request_promise_resolution`，在 2024-10-14 起的 compatibility date 默认开启。HTTP 断连后仍受平台的 `waitUntil` 时限约束。 [Promise 上下文](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#handle-cross-request-promise-resolution-correctly) · [执行上下文](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) · [入站取消信号](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#enable-requestsignal-for-incoming-requests)

JSON 和可直接转交的原生响应在回调结束时释放作用域。如果响应流在后续 `pull` 中还要调用插件，在事件参数中加 `responseBody: 'scope'` 并传入 `request.signal`。驱动在接纳事件时固定响应体模式和 signal 引用。作用域保持到流读完、出错或取消，原 signal 仍可随时触发取消。 [流与并发回归](https://github.com/PluxelJS/pluxel/blob/main/packages/host/tests/cloudflare/runtime-and-state.test.ts)

本地开发时，插件实现的 Vite 接受边界调用 `worker.updateCatalog(({ env }) => selectPlugins(env), { onGraphCommitted })`。选择函数收到当前已验收根的部署变量，在提交回调中同步发布新的插件引用。驱动等待已接纳的事件和依赖插件的响应体结算，将更新应用到同一个 Host，再放行新事件。`createWorkerHost` 在根启动前接到更新时只发布引用，首次启动读取更新后的声明。服务或应用装配变化走入口重载，开发入口用 `await closeOnHotReload(import.meta.hot, worker)` 在模块替换时排空旧根。`updateCatalog` 和 `close` 均由事件回调之外的所有者调用。示例见框架仓库的 `projects/plugin-market/src/application.ts`。

默认内存文档在同一个根上跨请求保留。需要跨根恢复时，可用 `createWorkerHost(application, { documents })` 接入持久文档适配器。请求结束时 Host 排空已接纳的插件状态写入，流式响应在流结束、出错或取消时排空。Worker 使用平台 Fetch、部署 Vault 和应用配置的 LogTape 输出。常驻服务的传输函数应在调用时取得可用的 binding。Worker 入口拒绝托管 LogTape 和 ZenFS 配置。插件调用 `ctx.fs()` 会得到 `ENOTSUP`。 [Worker 持久文档](./runtime-portability.md#cloudflare-持久文档)

---

<span id="生产启动判定"></span>
<span id="生产构建"></span>

## 生产构建与启动判定

Node 生产部署提供三种交付形态，按是否需要运行期来源与是否带 Vite 选型：

| 形态                        | 启动入口                                               | 动态插件来源                                        | 适用场景                                                 |
| --------------------------- | ------------------------------------------------------ | --------------------------------------------------- | -------------------------------------------------------- |
| **`standalone`**            | 生成的单体独立产物（纯 Node，无 Vite）                 | 固定插件清单（不含动态来源）                        | 追求零编译开销、最小发行闭包的固定应用                   |
| **`modules`**               | `runHostApplication` / `startHost`（纯 Node，无 Vite） | 启动时扫描预编译 `.js` / `.mjs`（不提供生产热替换） | 保留真实包边界、允许随外部安装目录在重启后接入插件的服务 |
| **[Vite 生产](#vite-生产)** | `runViteApplication`（`@pluxel/host-vite/run`）        | 在线观察并接纳受管插件来源                          | 需要运行中动态消费新插件来源的托管 Node 服务             |

在生产启动阶段，宿主严格按顺序执行以下阶段：

1. 准备宿主服务与执行应用 `prepare()`；
2. 启动插件依赖拓扑图；
3. 校验启动报告，确认每个预期运行的插件均成功达到 `running` 状态；
4. 执行应用 `launch()` 开启物理监听。

默认判定在任一必需插件未运行时关闭宿主并输出启动报告。启用 `config.startupValidation: 'isolate'` 后，默认判定允许保存配置校验失败的节点和因此阻塞的依赖方停机，并继续启动管理端。应用自定义的 `acceptStartup` 仍持有启动判定权。

---

<span id="共享文件与外部修改"></span>

## 共享文件与外部修改

Host 在启动时读取部署文档，向支持 `subscribe` 的后端订阅后再补读一次。内建 ZenFS 文档适配器先检查大文件的元数据。通常在下一次 250 ms 检查时发现编辑，覆写保留元数据时通过每 2 秒的全文复核发现。当前 Host 确认的本地写入会同步观察基线。自定义存储可以实现 `subscribe` 主动通知 Host，也可由应用显式调用 `host.deployment.reload()`。

仅配置变化时，Host 验证整批可用节点后通知相应运行代。候选涉及策略、fork 或依赖选择时，文档状态为 `pending-policy`。在 Workbench 查看待定部署，或用 `host.deployment.previewPending()` 读取修订、策略字段的保存前后值以及配置变更的节点和路径。将预览的 `revision` 作为 `host.deployment.reload({ expectedRevision: revision })` 的条件可防止采纳后来修改的文件。返回的图报告与节点采用结果可用于核对生效范围。启用或关闭自启影响下次创建 Host，当前会话保留已有的启停意图。`rejected` 带诊断，已接纳输入继续生效。`readOnly: true` 的 Host 也可采用外部编辑。

需要多实例读取同一文件时，把各 Host 的部署文档目录挂载到同一个后端。原子替换保证读取完整文件，`expectedManagedRevision` 检查单个 Host 的保存基线。多个 Host、编辑器或自定义后端共写时，由部署方安排单一写入者或提供存储侧并发控制。多个离线脚本通过 SDK 的 `writeDeploymentFile` 共写同一文件时，写入冲突会以 `revision_conflict` 返回。 [离线脚本的写入与恢复](../development/agent-sdk.md#预览校验和保存一批修改)
