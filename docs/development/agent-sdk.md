---
title: Agent SDK
description: 用普通 Node 脚本查插件、定位和编辑部署 YAML，或在运行中的 Host 内调用插件。
---

查一组包的插件位置、校验一份 YAML 或查看开发实例时，直接运行一条 `pluxel agent` 命令。`vp exec pluxel agent --help` 列出这些操作。[终端命令与 SDK 对照](#终端命令)

需要按查询结果决定下一步时，直接写脚本。例如，按包找到插件，只选 YAML 里已有的 fork，再依次预览、校验和保存。在同一次执行中把 SDK 返回的条目、地址和草稿传给下一步。脚本可以用一次，也可以接收参数供项目复用。

| 脚本由谁执行             | 导入入口                 | 用途                                                                        |
| ------------------------ | ------------------------ | --------------------------------------------------------------------------- |
| 自己启动的 Node 26+ 进程 | `@pluxel/agent-sdk`      | 查 TypeScript 源码、已生成的 control 材料和部署 YAML，也可显式连接目标 Host |
| Host 执行的 `Script`     | `@pluxel/agent-sdk/host` | 借用插件实例、调用业务方法、查看或修改运行中应用                            |

在已安装 SDK 的项目里写普通 `.ts` 或 `.mjs` 文件，用 `node 文件名 参数…` 运行。包名、fork 选择、筛选条件和输出由脚本决定。`runScript` 等客户端操作会访问所选实例。升级现有脚本时，把原来的 `/source`、`/control`、`/client` 导入改为 `@pluxel/agent-sdk`，源码发现的 `packageName: name` 改为 `packages: [name]`。Host 脚本从 `/host` 取类型，插件的控制声明从各插件包自身的 `./control` 导入。

## 从包名或目录找到插件

在 Pluxel 源码仓库根目录，下面的命令一起查询 Redis 包和 Rates 源码目录。消费项目使用 `vp exec pluxel agent find-plugin-sources`，目录参数相对 `--root`（默认当前目录），写作 `./目录`。

```sh
vp run pluxel agent find-plugin-sources @pluxel/plugin-redis ./plugins/rates/src
```

每个插件占一行，含 `文件:行:列`、`plugin` 或 `abstract` 和可复制的 `reference`。应用源码条目还显示生成地址时使用的 `app-root`。工作区内的文件路径相对 `--root`。追加 `--json` 可得到与 SDK 一致的完整条目数组。

消费项目可直接解析 `vp exec pluxel agent find-plugin-sources … --json` 的输出。在 Pluxel 源码仓库，`vp run` 会额外打印任务名。需要纯 JSON 时调用同一个启动器，例如 `vp exec node packages/cli/bin/pluxel.mjs agent find-plugin-sources ./plugins/redis --json`。

在 Node 脚本中从 `@pluxel/agent-sdk` 导入 `findPluginSources`，用 `const plugins = await findPluginSources(process.argv.slice(2))` 就能接收相同的包和目录参数。需要从另一个目录查询时传入第二个参数 `{ root }`。每项的 `exportName`、`declaration.file` 和 `declaration.start.line` 用来选择并打开声明。

- 查 schema 用 `inspectPlugin(plugin, { include: ['config'] })`。插件条目携带这次查询的 `context.root`、所选的 `context.application`（如有）和实际声明位置，可直接传给后续脚本。匹配 YAML 中的节点用 `file.nodesFor(plugin.definition)`。
- 修改默认节点配置时用 `plugin.nodeAddress`。具体插件有默认节点地址，抽象插件的该字段为 `null`。修改已保存的 fork 时，用 `file.nodesFor(plugin.definition)` 返回的对应 `node.address`。终端的 `--node` 参数可以直接复制具体插件或 YAML 节点的 `reference`。
- 在 Host 脚本中借用带类型的业务实例或强类型配置时，直接向 `sdk.plugin(...)` 传入插件类、可分叉插件的 `.fork('east')` 或生成控制描述符。 [插件控制](./plugin-control.md)

包名查询公开的插件定义，包内目录按声明文件的位置筛选。应用自己的源码地址相对于该应用的源码根。从本仓根目录执行 `vp run pluxel agent find-plugin-sources --root projects/plugin-host ./src/showcase` 即可取得这个应用的地址。选择一个包含嵌套包的应用时，可加 `--app-entry ./src/app.ts` 指明声明入口。在 SDK 中用 `application: { root, entry, sourceSpaces }` 传递应用选择和额外的源码空间。 [源码查询](./inspection.md#直接定位声明)

## 按包名定位插件和已保存的配置

在应用目录把下面的内容保存成 `find-config.ts`，运行 `node find-config.ts ./pluxel.yaml @pluxel/plugin-redis @pluxel/plugin-rates`。第一个参数指定实际部署文件，其余参数选择要一起查询的包。

```ts no-twoslash
import { findPluginSources, inspectPlugin, readDeploymentFile } from '@pluxel/agent-sdk'

const [path, ...packages] = process.argv.slice(2)
if (!path || !packages.length) throw new Error('Usage: find-config.ts FILE PACKAGE...')
const file = await readDeploymentFile(path)
for (const plugin of await findPluginSources(packages)) {
	const report = await inspectPlugin(plugin, { include: ['config'] })
	console.dir(
		{
			reference: plugin.reference,
			declaration: plugin.declaration,
			schemas: report.data.sections.config,
			saved: file
				.nodesFor(plugin.definition)
				.map(({ address, location }) => ({ address, location })),
		},
		{ depth: null },
	)
}
```

如果手上只有 YAML 和字段路径，读一次文件就能反查。`file.nodes.filter(node => node.locate(['scanCount']))` 按 YAML 顺序返回显式保存了 `scanCount` 的所有节点。每个节点都有 `reference`、可传给 patch 的 `address` 和精确字段位置。这个查询也可以在没有插件源码的目录里运行。

一个包可以导出多个插件。每项的源码报告都可定位 Plugin/Part 的 schema，`nodesFor` 返回这份 YAML 中对应的默认节点和 fork。源码位置带绝对文件名，YAML 行列属于 `file.file`。对每个匹配节点，`managedInput` 保留已保存的稀疏配置及其原生值（如 bigint），只有策略的节点返回 `null`。用 `node.locate(['bots', 'support', 'enabled'])` 定位具体字段，缺键返回 `undefined`。指定 `application: { root: 'host', entry: 'src/app.ts' }` 并请求 `inputs` 可进一步定位应用源码里的 config 与 env/file 绑定。 [源码查询](./inspection.md)

## 预览、校验和保存一批修改

下面的脚本从发现结果中选出 Redis 和 Rates 的具体插件，给 Redis 默认节点设置扫描批量，并删除 Rates 默认节点的本地覆盖。把脚本保存在应用目录，执行 `node patch-config.ts ./pluxel.yaml ./dist/app.mjs`。第二个参数指定用于校验的受信任预编译应用。

```ts no-twoslash
import {
	findPluginSources,
	readDeploymentFile,
	patchDeploymentConfig,
	validateDeploymentFile,
	writeDeploymentFile,
} from '@pluxel/agent-sdk'

const [path, application] = process.argv.slice(2)
if (!path || !application) throw new Error('Usage: patch-config.ts FILE BUILT_APPLICATION')
const root = process.cwd()
const plugins = await findPluginSources(['@pluxel/plugin-redis', '@pluxel/plugin-rates'], { root })
const redis = plugins.find((plugin) => plugin.exportName === 'RedisCacheBackendPlugin')
const rates = plugins.find((plugin) => plugin.exportName === 'MemoryRatesBackendPlugin')
if (!redis?.nodeAddress || !rates?.nodeAddress) throw new Error('Expected both backend plugins')
const file = await readDeploymentFile(path)
const draft = await patchDeploymentConfig(
	file,
	[
		{ node: redis.nodeAddress, set: { scanCount: 500 } },
		{ node: rates.nodeAddress, remove: [['maxIdentities']] },
	],
	{ root, application },
)
console.log(draft.diff)
const report = await validateDeploymentFile({
	root,
	file: draft.file,
	text: draft.text,
	application,
})
if (report.status !== 'valid') {
	console.dir(report, { depth: null })
	throw new Error('Candidate did not pass the full application preflight')
}
await writeDeploymentFile(draft)
```

`patchDeploymentConfig` 在内存构造候选文本。第三参提供 `{ root, application, env? }` 时，草稿会在返回前拒绝凭据路径中的 YAML 明文。`set` 递归合并对象，数组等值整项替换，`remove` 按字段路径删除保存值。要批量改 fork，先用 `nodesFor(definition)` 筛选 `address.variant === 'fork'` 和所需 `forkId`，把选中的 `address` 直接传给 `node`。首个覆盖可以写入尚未有配置块的节点。配置编辑只涉及节点的 `config`，部署 fork 的策略见[宿主配置](../host/configuration.md#离线部署文件与在线采用)。

`validateDeploymentFile({ root, file: draft.file, text: draft.text })` 可以只检查候选 YAML 和部署结构，此时有效文档的总体结果为 `unverified`，`report.document.status` 为 `valid`。显式提供 `application` 时，由 `root` 项目的 Host 装入受信任的预编译应用并执行 schema。Node 函数通过 `env` 接受需要的环境输入。

`report.status` 汇总所有检查。任一检查失败即为 `invalid`，尚有未验证项时为 `unverified`，全部通过为 `valid`。脚本可以像示例一样要求完整验证，也可以选择按文档、策略、节点和 Vault 绑定的明细做决定。读取磁盘上已有文件时省略 `text`。要查询某个默认节点的有效输入和覆盖来源，给 `validateDeploymentFile` 传 `node: redis.nodeAddress, includeEffective: true`。取该节点可表达的 JSON Schema 用 `readDeploymentConfigSchema({ root, application, node: redis.nodeAddress })`。选中已保存的 fork 后，这两个函数同样接受 `node.address`。

整文件预检会列出每个含 `config` 的已保存节点。尚未部署的 fork 在 `report.nodes` 中标记为 `unverified`，原因是 `Fork is not deployed`。需要确认一批改动是否通过时，可以按改过的节点引用核对各项结果。

`writeDeploymentFile(draft)` 对照读文件时的基线一次保存。多个 SDK 进程从同一基线提交不同修改时，只有一个能发布，其他进程收到 `revision_conflict`。待写入者完成后重读 YAML，重新决定并校验改动。进程在发布中途退出时，错误会指出同目录的 `.文件名.pluxel-pending`。确认写入者已经停止后，检查并移除遗留草稿，再按磁盘现状操作。编辑器、运行中的 Host 或自定义后端同时写同一文件时，写入协调属于部署方。 [共享文件与外部修改](../host/configuration.md#共享文件与外部修改)

仓库提供可运行的多包示例。以下命令只输出位置、差异和校验结果，加上 `--write` 才保存。它读取参数指定的文件并恢复两个默认节点已经保存的调优字段。 [完整示例](https://github.com/PluxelJS/pluxel/blob/main/projects/plugin-host/dev/patch-config.ts)

```sh
node projects/plugin-host/dev/patch-config.ts ./pluxel.yaml @pluxel/plugin-redis @pluxel/plugin-rates
```

## 查询源码

- 跨包定位任意模块或导出符号（不限于 Plugin）时，使用 `resolveImports`（终端 `pluxel agent resolve-import`）；列出工作区包、目录与导出子路径使用 `listWorkspacePackages`（终端 `pluxel agent list-packages`）。
- `findPluginSources` 适合给定一组包或目录，一次取得去重、排序后的全部插件匹配项。需要按页浏览整个工作区或应用源码图时，使用 `listPlugins`。`inspectFile` 可以从文件反查插件、Part 或 schema，`inspectProject` 可以列出工作区的包和脚本。本地构建材料可用 `openControl(directory)` 打开。从 Host 同步时，直接 `using catalog = await openControl(result.snapshotRoot)` 打开这次同步的快照，再按成员名筛选或查签名。 [源码查询](./inspection.md) · [按需浏览业务接口](./plugin-control.md#按需浏览业务接口)

## 终端命令

在消费项目执行 `vp exec pluxel agent --help`，在 Pluxel 源码仓库执行 `vp run pluxel agent --help`。下表列出 `agent` 后的操作名。给任一操作追加 `--help` 可查看参数。

| 要完成的任务                 | 操作                            | Node SDK 或用法                                                                                                                            |
| ---------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 列出工作区包与导出子路径     | `list-packages`                 | `listWorkspacePackages`，支持 `--filter`、`--plugins`、`--json`。[跨包跳转与包清单](./inspection.md#跨包跳转与包清单)                      |
| 解析任意 import 与导出符号   | `resolve-import SPECIFIER...`   | `resolveImports`，支持 `pkg/sub#Symbol`、`--from`、`--symbol`、`--exports`、`--json`。[跨包跳转与包清单](./inspection.md#跨包跳转与包清单) |
| 查包或目录中的插件文件和地址 | `find-plugin-sources TARGET...` | `findPluginSources`。[源码查询](./inspection.md)                                                                                           |
| 校验部署 YAML                | `validate-config`               | `validateDeploymentFile`。CI 可用 `--strict` 要求完整预检。[部署预检](../host/configuration.md#离线部署文件与在线采用)                     |
| 预检节点的有效配置与覆盖来源 | `show-effective-config`         | `validateDeploymentFile`，指定 `node` 和 `includeEffective: true`                                                                          |
| 取得节点配置的 JSON Schema   | `show-config-schema`            | `readDeploymentConfigSchema`                                                                                                               |
| 查看开发实例与应用状态       | `show-dev-status`               | `listHosts` 返回匹配的 `instances` 和各自的 `instanceId`。[开发控制台](./dev-console.md)                                                   |
| 控制源码更新批次             | `control-hmr ACTION`            | `controlHmr`，动作可选 `pause`、`apply` 或 `resume`。[HMR 批次](./dev-console.md#hmr-批次控制)                                             |
| 同步控制材料                 | `sync-control`                  | `syncControl`。默认选本地实例，远端传 `--endpoint`。[控制材料](./plugin-control.md#取得控制入口)                                           |
| 向现有实例提交脚本           | `run-script FILE`               | `runScript`。[自动化脚本](./scripts.md)                                                                                                    |
| 查询已有运行                 | `get-script-result`             | `getScriptResult`。[保存和恢复 receipt](./scripts.md#保存和恢复-receipt)                                                                   |
| 取消已有运行                 | `cancel-script`                 | `cancelScript`，使用原 receipt                                                                                                             |

启动开发服务直接运行项目脚本（如 `vp run dev` 或 `vp run dev:local`），`pluxel agent` 仅连接并操作正在运行的实例。

## 操作进程内的 Host

`/host` 为 Node 和 Vite 脚本导出同一个 `Script`、`ScriptSdk` 和 `ScriptError`。执行器注入 SDK，控制操作成功直接返回值、失败抛错。`sdk.ctx` 是当前 run 的根 Context 视图，直接提供 `logger`、`effects`、`events`（`channel`、`group`、`bus`）和可选的 `logging`；`sdk.ctx.service(Service)` 借用应用安装的服务。`const ctx = await sdk.plugin(target).context()` 借用当前运行代的 Plugin Context，另有 `signal`、`fs()`、`state`、`vault`、`wretch` 和 `fetch`。借用的出站客户端受脚本与插件运行代的取消约束。必需声明、可选 ref、远端生成材料与失效规则见[借用已安装的服务](./scripts.md#借用已安装的服务)。Vite 从当前模块图加载服务声明，见[开发控制台](./dev-console.md)。持有现成 Host 的进程也可以直接借用它：

```ts no-twoslash
import { createScriptScope } from '@pluxel/agent-sdk/host'

await using scope = createScriptScope({ ctx: host.ctx })
const status = await scope.sdk.plugin(target).status()
console.log(status)
```

scope 关闭时排空已接纳的操作，Host 的寿命由创建者管理。`/host` 的运行依赖不包含 Node、Services 或编译器。

## 从 Node 连接现有 Host

Node 根入口的客户端函数接受显式目标，每次调用自行关闭连接。可使用本地开发实例或远端部署。

- 本地 `{ root?, profile?, instance? }`：省略 `root` 或传入 `profile` 时从目标目录（默认当前目录）向上查找最近 `pluxel.dev` 声明；单独传入 `root` 时以该目录为权威目标（仅读取该目录自身的 `pluxel.dev`，不被祖先声明覆盖）。没有匹配实例时返回错误，不启动服务。
- 远端 `{ endpoint, credentials? }`：连接显式 endpoint，沿用 Management 认证。`credentials` 接收 `password`、`code` 或已有的 `cookie`；凭据文件由调用方读取。

本地发现返回 `{ workspace, root, profile?, instances }`。多个匹配实例时，执行操作要求明确选择 `instance`；返回的实例信息不包含控制台 nonce 或 socket 路径。坏记录或协议不匹配会明确失败，`failure.context` 提供记录路径与期望/实际协议；已知 `instance` 和原 receipt 只读取所属记录，仍验证目录权限与目标握手。

```js
import { listHosts } from '@pluxel/agent-sdk'

const discovery = await listHosts({ root: process.cwd() })
console.log(discovery.instances)
```

本地执行在目标 Vite 模块图中加载项目文件。远端执行在调用方使用 Rolldown 编译并上传，接收端不需要源码或编译器。`file` 相对于调用方 cwd；本地文件必须位于选中的 Vite root 内。远端执行还需要 Host 显式授予脚本权限，见[执行边界](./scripts.md#向-node-应用提交)。

```js
import { writeFile } from 'node:fs/promises'
import { runScript, HostClientError } from '@pluxel/agent-sdk'

try {
	const { receipt, run } = await runScript({
		target: { root: process.cwd() },
		file: './dev/task.ts',
		// 提交前保存，文件已存在时拒绝覆盖；每次操作选择新文件。
		onPrepared: (receipt) => writeFile('./task.receipt', receipt, { flag: 'wx', mode: 0o600 }),
	})
	if (run.state !== 'succeeded') throw new Error(JSON.stringify({ receipt, run }))
	console.log(run.value) // 若业务返回 Result DTO，继续检查其 status。
} catch (error) {
	if (error instanceof HostClientError) console.error(error.code, error.receipt)
	throw error
}
```

同一 `runScript` 接受远端 `target: { endpoint, credentials }`；`exportName` 默认 `default`，`input` 在调用时复制为有界 JSON。`timeoutMs` 默认 30000、最大 300000，约束 Host 执行（含接纳和加载）。默认等待至终态或执行期限再加五秒；`detach: true` 在接纳后返回。等待返回并不保证已经结算，始终检查 `run.state`。

`onPrepared(receipt)` 在提交前被等待，保存失败则不提交；`onAccepted({ receipt, run })` 在接纳后被等待。连接或查询失败抛出 `HostClientError`，包含 `code`、`failure` 和已生成的 `receipt`。Host 运行失败通过 `run.state/error` 返回；业务结果继续保留在 `run.value` 中，不把不同层次的失败合并。

```js
import { readFile } from 'node:fs/promises'
import { getScriptResult, cancelScript } from '@pluxel/agent-sdk'

const receipt = await readFile('./task.receipt', 'utf8')
const current = await getScriptResult(receipt)
console.log(current.run)
// 显式请求取消；返回 cancelling 时仍需用同一 receipt 核对结算。
const cancelled = await cancelScript(receipt)
console.log(cancelled.run)
```

远端 receipt 的查询或取消额外传 `{ credentials }`；连接位置和原实例由 receipt 决定，不接受重定向目标。receipt 不携带凭据，也不授予权限。提交响应丢失时先查询原 receipt，不重提任务。

各客户端函数支持 `signal`。中断会关闭客户端连接、停止等待，已接纳的任务仍由 Host 管理；需要取消任务时显式调用 `cancelScript`。调用方回调的 IO 由调用方管理。控制材料发布在原子安装开始前响应取消，开始安装后完成发布并返回实际结果。

`controlHmr({ target, action: 'pause' | 'apply' | 'resume' })` 仅接受本地目标，与执行共享 timeout、detach、receipt 和回调契约；仍需核对 [HMR 与应用报告](./dev-console.md#hmr-批次控制)。`syncControl({ target, out, packageName?, definition? })` 要求显式输出目录，两个筛选条件互斥，均省略则同步全部。返回的定义包含准确模块、导出名与可复制 `importStatement`；远端只需材料读取权限，无需脚本执行权限，详见[控制材料](./plugin-control.md#取得控制入口)。
