---
title: Agent SDK
description: 用普通 Node 脚本查插件、定位和编辑部署 YAML，或在运行中的 Host 内调用插件。
---

| 脚本由谁执行             | 导入入口                 | 用途                                                                        |
| ------------------------ | ------------------------ | --------------------------------------------------------------------------- |
| 自己启动的 Node 24+ 进程 | `@pluxel/agent-sdk`      | 查 TypeScript 源码、已生成的 control 材料和部署 YAML，也可显式连接目标 Host |
| Host 执行的 `Script`     | `@pluxel/agent-sdk/host` | 借用插件实例、调用业务方法、查看或修改运行中应用                            |

在已安装 SDK 的项目里写普通 `.ts` 或 `.mjs` 文件，用 `node 文件名 参数…` 运行。包名、fork 选择、筛选条件和输出由脚本决定。`runScript` 等客户端操作会访问所选实例。升级现有脚本时，把原来的 `/source`、`/control`、`/client` 导入改为 `@pluxel/agent-sdk`，源码发现的 `packageName: name` 改为 `packages: [name]`。Host 脚本从 `/host` 取类型，插件的控制声明从各插件包自身的 `./control` 导入。

## 按包名定位插件和已保存的配置

把下面的内容保存成 `find-config.ts`，在应用目录运行 `node find-config.ts ./pluxel.yaml @pluxel/plugin-redis @pluxel/plugin-rates`。第一个参数选明实际部署文件，其余参数是要一起查询的包。

```ts no-twoslash
import { inspectPlugin, listPlugins, readDeploymentFile } from '@pluxel/agent-sdk'

const root = process.cwd()
const [path, ...packages] = process.argv.slice(2)
if (!path || !packages.length) throw new Error('Usage: find-config.ts FILE PACKAGE...')
const file = await readDeploymentFile(path)
let cursor: string | undefined
do {
	const { data } = await listPlugins({ root, packages, cursor })
	if (data.status === 'unavailable') throw new Error(data.reason.message)
	if (data.status === 'partial') console.warn(data.gaps)
	for (const plugin of data.value.items) {
		const report = await inspectPlugin(plugin.definition, { root, include: ['config'] })
		console.dir(
			{
				definition: plugin.reference,
				plugin: plugin.declaration,
				schemas: report.data.sections.config,
				saved: file
					.nodesFor(plugin.definition)
					.map(({ reference, location }) => ({ reference, location })),
			},
			{ depth: null },
		)
	}
	cursor = data.value.nextCursor ?? undefined
} while (cursor)
```

一个包可以导出多个插件。同一个 `definition` 既可查 Plugin/Part 的 schema，也可列出这份 YAML 中对应的默认节点和 fork。源码位置带绝对文件名，YAML 行列属于 `file.file`。对每个匹配节点，`managedInput` 保留已保存的稀疏配置及其原生值（如 bigint），只有策略的节点返回 `null`。用 `node.locate(['bots', 'support', 'enabled'])` 定位具体字段，缺键返回 `undefined`。指定 `application: { root: 'host', entry: 'src/app.ts' }` 并请求 `inputs` 可进一步定位应用源码里的 config 与 env/file 绑定。 [源码查询](./inspection.md)

## 预览、校验和保存一批修改

知道完整节点地址时可以直接从读文件开始。下面的脚本给 Redis 默认节点设置扫描批量，并删除 Rates 默认节点的本地覆盖，以便它重新继承配置。把脚本保存在应用目录，执行 `node patch-config.ts ./pluxel.yaml ./dist/app.mjs`。第二个参数指定用于校验的受信任预编译应用。

```ts no-twoslash
import {
	readDeploymentFile,
	patchDeploymentConfig,
	validateDeploymentFile,
	writeDeploymentFile,
} from '@pluxel/agent-sdk'

const [path, application] = process.argv.slice(2)
if (!path || !application) throw new Error('Usage: patch-config.ts FILE BUILT_APPLICATION')
const file = await readDeploymentFile(path)
const draft = await patchDeploymentConfig(file, [
	{ node: 'package:@pluxel/plugin-redis::RedisCacheBackendPlugin', set: { scanCount: 500 } },
	{ node: 'package:@pluxel/plugin-rates::MemoryRatesBackendPlugin', remove: [['maxIdentities']] },
])
console.log(draft.diff)
const report = await validateDeploymentFile({
	root: process.cwd(),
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

`patchDeploymentConfig` 在内存构造候选文本。`set` 递归合并对象，数组等值整项替换，`remove` 按字段路径删除保存值。要批量改 fork，先用 `nodesFor(definition)` 筛选 `address.variant === 'fork'` 和所需 `forkId`，把选中的 `address` 直接传给 `node`。首个覆盖可以写入尚未有配置块的节点。配置编辑只涉及节点的 `config`，部署 fork 的策略见[宿主配置](../host/configuration.md#离线部署文件与在线采用)。

`validateDeploymentFile({ root, file: draft.file, text: draft.text })` 可以只检查候选 YAML 和部署结构，此时有效文档的总体结果为 `unverified`，`report.document.status` 为 `valid`。显式提供 `application` 时，由 `root` 项目的 Host 装入受信任的预编译应用并执行 schema。Node 函数通过 `env` 接受需要的环境输入。

`report.status` 汇总所有检查。任一检查失败即为 `invalid`，尚有未验证项时为 `unverified`，全部通过为 `valid`。脚本可以像示例一样要求完整验证，也可以选择按文档、策略、节点和 Vault 绑定的明细做决定。读取磁盘上已有文件时省略 `text`。查询有效输入和覆盖来源用 `includeEffective: true` 与具体 `node`，查询可表达的 JSON Schema 用 `deploymentConfigJsonSchema({ root, application, node })`。

`writeDeploymentFile(draft)` 用生成草稿时的基线一次保存。遇到 `revision_conflict` 时重新读文件，按新内容重新决定变更。文件缺失时可在已有目录保存第一项配置。多个进程同时写同一文件时，由部署方安排单一写入者。成功保存后，运行实例的采用结果由 Host 报告。 [共享文件与外部修改](../host/configuration.md#共享文件与外部修改)

仓库提供可运行的多包示例。以下命令只输出位置、差异和校验结果，加上 `--write` 才保存。它读取参数指定的文件并恢复两个默认节点已经保存的调优字段。 [完整示例](https://github.com/PluxelJS/pluxel/blob/main/projects/plugin-host/dev/patch-config.ts)

```sh
node projects/plugin-host/dev/patch-config.ts ./pluxel.yaml @pluxel/plugin-redis @pluxel/plugin-rates
```

## 查询源码

`inspectPlugin`、`listPlugins`、`inspectFile` 和 `inspectProject` 直接读取指定工作区。返回的位置可以打开到作者源码，其中 `partial` 和 `unavailable` 携带无法静态定位的原因。要检查已同步或构建的接口，使用 `using catalog = await openControl(directory)`，再用 `catalog.inspectPlugin`、`catalog.inspectService` 或 `catalog.inspectConfig` 查业务签名和配置。 [源码查询](./inspection.md) · [按需浏览业务接口](./plugin-control.md#按需浏览业务接口)

## 终端命令

`vp exec pluxel config validate --file ./pluxel.yaml` 适合在终端或 CI 中使用退出码。命令从 SDK 取得与普通 Node 相同的报告，再处理环境参数、显示格式和 `--strict` 退出条件。`script run/result/cancel/sync` 和 `dev instances/hmr/sync` 也使用 SDK。`pluxel dev` 的服务启动由 CLI 和 Pitchfork 管理。 [配置预检](../host/configuration.md#离线部署文件与在线采用) · [自动化脚本](./scripts.md) · [开发控制台](./dev-console.md)

## 操作进程内的 Host

`/host` 为 Node 和 Vite 脚本导出同一个 `Script`、`ScriptSdk` 和 `ScriptError`。执行器注入 SDK，控制操作成功直接返回值、失败抛错。`sdk.ctx` 是当前 run 的根 Context 视图，直接提供 `logger`、`effects`、`events` 和可选的 `logging`；`sdk.ctx.service(Service)` 借用应用安装的服务。`const ctx = await sdk.plugin(address).context()` 借用当前运行代的 Plugin Context，另有 `fs()`、`tinybase`、`vault`、`wretch` 和 `fetch`。借用的出站客户端受脚本与插件运行代的取消约束。必需声明、可选 ref、远端生成材料与失效规则见[借用已安装的服务](./scripts.md#借用已安装的服务)。Vite 从当前模块图加载服务声明，见[开发控制台](./dev-console.md)。持有现成 Host 的进程也可以直接借用它：

```ts no-twoslash
import { createScriptScope } from '@pluxel/agent-sdk/host'

await using scope = createScriptScope({ ctx: host.ctx })
const status = await scope.sdk.plugin(nodeAddress).status()
console.log(status)
```

scope 关闭时排空已接纳的操作，Host 的寿命由创建者管理。`/host` 的运行依赖不包含 Node、Services 或编译器。

## 从 Node 连接现有 Host

Node 根入口的客户端函数接受显式目标，每次调用自行关闭连接。可使用本地开发实例或远端部署。

- 本地 `{ root?, profile?, instance? }`：从 `root`（省略时为当前目录）查找项目已有的 `pluxel.dev` 配置，选择匹配的 Vite 实例；没有实例时返回错误，不启动服务。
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

`controlHmr({ target, action: 'pause' | 'apply' | 'resume' })` 仅接受本地目标，与执行共享 timeout、detach、receipt 和回调契约；仍需核对 [HMR 与应用报告](./dev-console.md#hmr-批次控制)。`syncPluginControl({ target, out, packageName?, definition? })` 要求显式输出目录，两个筛选条件互斥，均省略则同步全部。返回的定义包含准确模块、导出名与可复制 `importStatement`；远端只需材料读取权限，无需脚本执行权限，详见[控制材料](./plugin-control.md#取得控制入口)。
