---
title: Vite 项目脚本与 HMR
description: 在当前 Vite 模块图中执行普通 TypeScript，访问真实插件和 Context，并控制源码更新批次。
---

项目脚本由目标 Vite 的现有 ModuleRunner 加载。它与应用共享 Plugin constructor、服务声明和模块身份。配置、插件、策略与日志使用 [Script SDK](./scripts.md)，异步控制操作成功直接返回值，失败抛出 `ScriptError`。`sdk.plugin(PluginClass)` 与 `sdk.plugin(PluginClass.fork('east'))` 直接按当前实现选择节点，既能通过 `.instance()` 借用受守卫的实例，又基于 `declare static readonly $spec` 提供与 `/control` 等价的强类型 `config`；脱离源码的部署通过 `pluxel agent sync-control` 取得[控制描述符与配置源码描述](./plugin-control.md)后，以完全相同的 `sdk.plugin(Descriptor)` 形式调用。脱离 Vite 的部署使用同一 SDK 的上传执行。

源码定位使用 `@pluxel/agent-sdk` 的普通函数，直接运行 Node；声明、Part、Schema 和应用输入的查询见[源码查询](./inspection.md)。

程序调用从 [`@pluxel/agent-sdk`](./agent-sdk.md#从-node-连接现有-host) 使用 `listHosts`、`runScript`、`controlHmr` 和原 receipt 查询。以下 CLI 命令使用相同实现；开发服务的启动与进程托管由 `package.json` scripts 或外部进程管理器（如 `pitchfork.toml`）直接负责。

## 推荐工作流程

```sh
vp exec pluxel agent show-dev-status
vp exec pluxel agent run-script host/web/dev/inspect.ts --receipt-file inspect.receipt
```

先确认 profile、Vite root、instanceId 与 `application.state`。修改运行中应用的多个文件前暂停 HMR，完成检查后 apply 并核对应用报告与实际行为。命令在 stderr 先输出 `{ stage: 'prepared', receipt }`，接纳后输出 `{ stage: 'accepted', receipt }`；stdout 保留一个最终 `{ ok: true, value: { receipt, run } }` JSON。命令失败使用 `{ ok: false, error }`，已准备的 receipt 保留在 error 中。保存 receipt，后续查询和取消始终定位原实例。

```sh
vp exec pluxel agent get-script-result --receipt-file inspect.receipt
vp exec pluxel agent cancel-script --receipt-file inspect.receipt
```

`agent run-script` 和 `agent control-hmr` 都可在提交前保存 receipt，文件路径相对终端当前目录。创建、失败与恢复规则统一见[保存和恢复 receipt](./scripts.md#保存和恢复-receipt)。

CLI 与 Vite 通过私有 Unix socket 上的 Cap’n Web 连接。发现目录和 socket 受当前用户文件权限保护；Vite 的公共 HTTP listener 不提供脚本执行。开发实例查询、HMR 控制和本地脚本统一通过 `pluxel agent` 操作正在运行的 Vite 实例；启动开发服务直接运行项目自身的脚本（如 `vp run dev` 或 `vp run dev:local`）。

开发控制台命令的参数缺失、未知选项或多余位置参数会在 stdout 输出单个 `{ ok: false, error: { code: 'invalid_input', message } }`，退出码为 `1`。用 `pluxel agent --help` 查看操作，用 `pluxel agent run-script --help` 查看脚本参数。 [终端命令](./agent-sdk.md#终端命令)

多个实例时，错误列出 `candidates` 并提示使用 `--instance`；保持原 `--root` 和 `--profile`，不要自动选第一个实例。提交结果不确定时，提示使用原 receipt 的查询命令，不建议重新提交。

默认发现会跳过 socket 已消失或拒绝连接的实例。发现记录损坏或版本不匹配时，错误 `context` 包含 `root`、`recordFile`，协议错误另含 `expectedProtocol` / `actualProtocol`。默认发现会报告这些记录；已知 `--instance` 或原 receipt 只读取目标记录，无关坏记录不阻断它。核对路径与进程后可显式清理已废弃记录；客户端不自动删除。客户端与目标使用同一版本的脚本控制协议。

<span id="hmr-批次控制"></span>

## HMR 批次控制

Host 默认使用系统文件事件。若网络盘或容器挂载目录漏报保存操作，在启动 Vite 的进程环境中设置 `CHOKIDAR_USEPOLLING=true` 或 `1`，然后重启开发服务。省略该变量或设置为 `false`、`0` 可恢复原生监听。轮询会增加空闲 CPU 和磁盘读取，Host 的轮询间隔默认为 100 毫秒。可用 `CHOKIDAR_INTERVAL` 指定 1 至 2147483647 的整数毫秒值。这两个变量也会影响进程中其他 Chokidar 监听器。

```sh
vp exec pluxel agent control-hmr pause
# 编辑源码并完成静态检查
vp exec pluxel agent control-hmr apply
vp exec pluxel agent run-script host/web/dev/inspect.ts
vp exec pluxel agent control-hmr resume
```

`pause` 等待已接纳批次结算，然后保持 `paused`，watcher 继续收集源码、词条和 worker 的变化。`apply` 应用一批待处理变化，等 Node consumer 切换完毕后返回并保持暂停。`resume` 完成有限待处理工作后回到 `auto`。失败时保持暂停修复，成功且原来为自动模式时才恢复。

开发时，查看源码或运行直接导入插件、服务的项目脚本，无需先同步控制材料。脚本仍会检查 TypeScript 和已求值输入。启用 `scripts` 或安装 Management 只提供访问入口。默认情况下，启动和自动保存都不会为源码生成控制材料。需要配置字段类型、独立控制目录或跨进程契约时再使用 [sync-control](./plugin-control.md)。

首次读取控制材料、执行导入已验证控制入口的项目脚本，或通过 Management 上传脚本时，Host 为当前已接纳版本准备声明。同一版本的读取共享任务。若尚未生成且已有待处理修改，先应用修改并核对结果，避免把未接纳的磁盘输入绑定到旧实现。已有材料在候选失败时仍可读取。

已请求本版材料后进入暂停，或在暂停中请求材料，后续手动批次会继续准备快照，直到 `resume`。这样下一次写盘不会改变已接纳的材料。`pause` 和结算时没有待处理变化的 `apply` 等待已有的材料任务。只使用源码的批次不触发该等待。显式配置 `controls: 'eager'`（默认 `'on-demand'`）会在启动和更新前预先生成材料。判断慢更新时，同时核对 `hmr.running`、`application.latestUpdate` 和原 receipt 的结果。应用报告的 `durationMs` 只覆盖应用更新阶段。

状态中的 `hmr` 提供 mode、running、pending.files/full 和 observedRevision/attemptedRevision。最近的候选与生命周期结果在 `application.latestUpdate`。控制请求成功后继续检查应用是否 ready、更新是否被采用以及实际行为。

HMR 控制属于 Vite 实例，在应用启动失败或 Host replacement 期间仍可用。暂停期间，有待处理的变更或仍在结算的批次时，项目脚本以 `hmr_pending` 结束。执行中的普通脚本不占有整个 HMR/coordinator 锁，更新可以与脚本中的 await 交错。

Vite 集成可在 `hostVite()` 或 `vitePreset()` 中传入 `onUpdateSettled(update)`。每次结算后回调收到与 `application.latestUpdate` 同源的快照，包括初次求值失败和 Host 重建。回调可异步报告结果，批次发布和关闭独立结算。回调失败进入宿主的开发诊断。 [页面更新示例](https://github.com/PluxelJS/pluxel/blob/0f0d2441fdc8ac67cca5bad41b833d5781788799/projects/host-targets/vite.dev.ts)

## 编写可交互的开发脚本

在目标 Vite root 内创建 `dev/inspect.ts`。以下示例使用应用自己的 TodoPlugin；`snapshot()`、`add()` 是该插件公开的业务方法。

```ts no-twoslash
import type { Script } from '@pluxel/agent-sdk/host'
import { TodoPlugin } from '@example/todo-plugin'

export default (async ({ plugin }) => {
	const todo = plugin(TodoPlugin)
	const status = await todo.status()
	const { instance } = await todo.instance()
	return { status, todos: instance.snapshot() }
}) satisfies Script

export const add = (async (sdk, run) => {
	const title = run.input
	if (typeof title !== 'string') throw new TypeError('Expected a todo title')
	run.signal.throwIfAborted()
	const { instance } = await sdk.plugin(TodoPlugin).instance()
	return instance.add(title)
}) satisfies Script
```

```sh
vp exec pluxel agent run-script host/web/dev/inspect.ts
vp exec pluxel agent run-script host/web/dev/inspect.ts --export add --input '"测试待办事项"'
```

项目与上传脚本统一使用 `Script` 和 `satisfies`；输入从 unknown 校验。`sdk.plugin(target)` 同步选择目标（直接传入插件类、可分叉插件的 `.fork(id)`、`/control` 描述符或动态发现返回的纯节点地址）。成功值直接使用，默认让异常中断后续步骤，需要恢复时按[自动化脚本](./scripts.md#失败取消和释放)捕获。源码屏障结算后，执行器完成 TypeScript 检查并核对真实缓存模块的原始输入，声明或源码变化时会明确失败。返回 JSON 或共享的顶层 Result，由执行边界编码；实例、Context、函数和其他运行句柄留在目标进程。

同一控制台重复执行同一脚本和导出时，只有最近一次成功检查的文件内容、缺失路径、目录和符号链接仍匹配，才能复用那次类型检查。涉及原生目录枚举时重新检查。每次调用仍重新读取输入，核对 Vite 求值结果并借用当前运行实例。

脚本采用所在目录最近的 `tsconfig.json`，其模块解析条件应与 Host 一致。前端配置常清空 `customConditions`，从插件发行声明读取类型；服务端 Vite 使用 `@pluxel/hmr` 加载源码时，这两种输入会被源码守卫拒绝。官方 starter 为服务端脚本提供 `host/web/dev/tsconfig.json`，继承 Host 的 Node、源码条件和装饰器配置：

```json
{
	"extends": "../../tsconfig.json",
	"include": ["**/*.ts"]
}
```

自定义目录结构时，让脚本目录继承自己的 Host 配置。前端继续使用其原配置。

`sdk.plugin(Constructor)` 的状态、生命周期、强类型配置和实例获取都在同一 committed 操作内核对 constructor 身份。HMR 替换实现后，原引用抛出 `stale_target`；重新 import 当前实现再选择。同一实现 restart 后可用原引用重新取得新 generation，旧实例视图失效。可分叉插件使用 `Constructor.fork('east')`，它保留相同实现证据与强类型配置，选择不会物化节点。引用和原业务成员的寿命见[实例调用](./plugin-control.md#调用原插件实例)。

源码插件类与生成控制描述符对 `sdk.plugin(...)` 均提供强类型 `instance()` 和强类型 `config`（无配置插件不暴露 `.config`）。生成控制入口额外提供配置源码描述与独立类型声明，适合无源码部署。擦除态 `PluginConstructor` 或动态发现返回的纯 `PluginNodeAddress` 提供动态配置操作，纯地址不提供 `instance()`。

Node 与 Vite 脚本都通过 `sdk.ctx` 使用根 Context 的内建能力，通过 `await sdk.plugin(target).context()` 借用已运行节点的 Plugin Context；应用安装的服务用各自视图的 `service(Service)` 读取。视图固定本次 run 和 generation 的接纳范围，不交付原始 Context。内建属性、必需/可选服务引用和声明契约见[服务访问](./scripts.md#借用已安装的服务)。Vite 负责把导入的服务声明与应用保持在同一模块图。自己创建的订阅、RPC lease 和原生资源由脚本通过 `using`、`await using` 或 `try/finally` 释放；直接业务调用显式传递 `run.signal` 并 await 结算。通用 SDK 接纳的操作由执行内核跟踪并排空。

<span id="编辑配置"></span>

## 在线查看与更新插件配置

```ts no-twoslash
import type { Script } from '@pluxel/agent-sdk/host'
import { TodoPlugin } from '@example/todo-plugin/control'

export const increaseLimit = (async ({ plugin }) => {
	const todo = plugin(TodoPlugin)
	const { get, patch } = todo.config
	const current = await get()
	const limit = current.config.limit
	const changed = await patch(
		{ set: { limit: limit + 1 } },
		{ expectedManagedRevision: current.managedRevision },
	)
	const currentConfig = await get()
	const { instance } = await todo.instance()
	return {
		persistence: changed.persistence,
		application: changed.application,
		current: currentConfig,
		actual: instance.config.limit,
	}
}) satisfies Script
```

`config` 是经过 Schema 计算的期望输出，修改只提交 managed input 的变更字段。查询还提供来源、遮盖路径和 managed revision。保存确认、desired 接纳和 generation 实际采用分别检查；详见 [SDK 配置操作](./scripts.md)与[配置指南](../plugin-development/configuration.md)。

日志用 `sdk.logs.mark()`、`read()`、`wait()`，与插件启停使用同一 SDK。没有历史 store 时会抛出能力诊断，执行器不会自行安装日志 backend。日志 cursor 保留 epoch、retention 和 gap 含义。

<span id="项目入口与启动方式"></span>

## 配置目标发现

Vite 配置显式启用项目执行：

```ts no-twoslash
import { defineConfig } from 'vite'
import { hostVite } from '@pluxel/host-vite'

export default defineConfig({ plugins: hostVite({ entry: './app.ts', scripts: true }) })
```

使用官方服务附件时同样设置 `vitePreset({ entry, scripts: true })`。此开发入口只在 development profile 可用。

```json
{
	"pluxel": {
		"dev": "host/web"
	}
}
```

单应用工作区在 `package.json` 的 `pluxel.dev` 直接写相对 Vite 根目录字符串（如 `"host/web"`）；多应用工作区写扁平映射 `{ "default": "app", "app": "apps/app", "admin": "apps/admin" }`（路径均相对声明 package）。`pluxel agent` 与 `@pluxel/agent-sdk` 在未指定 `--root` 或显式指定 `--profile` 时向上查找最近声明，按此定位 `<root>/.pluxel/dev-console/` 下的运行中控制台；启动开发服务则直接由 `package.json` scripts 或外部进程管理器（如 `pitchfork.toml`）运行 Vite，无需经过 CLI 包装。单独传入 `--root <dir>` 时以该目录为权威目标（仅当该目录自身声明 `pluxel.dev` 时按其解析，不会被祖先目录的 `pluxel.dev` 覆盖）。多应用映射中显式 `--profile` 优先于 `default`，无默认时必须选择；同一 Vite root 下运行多个实例时加 `--instance`。无配置时，`pluxel agent` 默认取最近 package 根目录。

## 失败、取消与恢复

SDK 控制操作的未捕获异常形成执行失败，领域细节保留在 `run.error.details`；原业务返回值继续遵循自己的协议。已提交修改继续保留。取消、编码、清理和原 receipt 查询规则由[自动化脚本](./scripts.md#失败取消和释放)维护。

输入、返回值和单个源码文件各有 1 MiB 预算，结果保留最近 100 项且总计不超过 16 MiB。结果过期后仍保留有界接纳身份，旧 ID 不会再次执行。源码变化会明确报 `source_changed`；检查当前源码后再作新的显式提交。
