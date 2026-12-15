---
title: Commands 指令系统
description: 声明、绑定与调用插件业务命令，生成 Cap’n Web SDK 和可发现的命令清单。
---

插件用 `@pluxel/commands/pluxel` 声明和调用业务命令。应用安装 `commands()` 后可用同一份声明生成 Cap’n Web 端点、客户端 SDK 和远程 CLI 清单。独立程序的 argv 路由见 [Commands 包指南](https://github.com/PluxelJS/pluxel/blob/main/packages/commands/README.md)。

## 在 Host 发布业务命令

用 `defineCommandSpec(...)` 声明说明、输入、输出和可选上下文，再用 `definePluginCommands(Owner, tree)` 归属到 Plugin 定义。树可任意嵌套，键使用字母、数字、下划线或连字符。命令 ID 由路径分段用点拼接，例如 `admin.notes.read`。Plugin 或 Part 在 `init()` 中登记实现。应用为每个 Plugin 定义发布一个命令命名空间，登记由默认节点完成。

```ts no-twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { Type } from '@pluxel/commands/typebox'

class NoteNotFound extends TaggedError('note_not_found')<{
	readonly message: string
	readonly id: string
}> {
	override readonly name = 'NoteNotFound'
	readonly code = 'note_not_found'
}

@Plugin()
export class Notes extends BasePlugin {
	private readonly notes = new Map([['weekly', '本周笔记']])

	protected override init() {
		this.ctx.service(Commands).register(noteCommands, {
			read: ({ id }) => this.read(id),
			size: ({ text }) => this.measure(text),
		})
	}

	private read(id: string) {
		const text = this.notes.get(id)
		if (text === undefined) {
			return Result.err(new NoteNotFound({ id, message: '笔记不存在' }))
		}
		return Result.ok({ text })
	}

	private measure(text: string) {
		return Result.ok(text.length)
	}
}

export const noteCommands = definePluginCommands(Notes, {
	read: defineCommandSpec({
		description: '读取共享笔记',
		input: Type.Object({ id: Type.String() }),
		output: Type.Object({ text: Type.String() }),
		errors: [NoteNotFound],
	}),
	size: defineCommandSpec({
		description: '计算笔记长度',
		input: Type.Object({ text: Type.String() }),
		output: Type.Integer(),
	}),
})
```

可以绑定整树、子树或单个定义。同一个 Plugin 和它的 Parts 可在初始化时分批登记，各命令 ID 唯一，任一登记失败会回滚该批。`register(...)` 返回 `Disposable`。需要提前撤回时保留并调用 `[Symbol.dispose]()`，已接纳的工作可以结算。插件停止时目录自动撤回本代命令，Host 取消并等待本代在途调用。

输入和输出均必填。无参命令用 `Type.Object({})`，无返回值命令用 `Type.Null()` 并返回 `Result.ok(null)`。对象默认封闭。允许额外字段时写 `Type.Object(properties, { additionalProperties: true })`，带类型的字符串字典用 `Type.Record(Type.String(), valueSchema)`。

插件启动并提交后，调用方可从已装配的 Host 调用静态定义。输入、输出及已声明的领域错误均从定义推导。

```ts no-twoslash
import { createHost, plugin } from '@pluxel/host'
import { Commands, commands } from '@pluxel/commands/pluxel'
import { Notes, noteCommands } from './notes'

await using host = await createHost({
	plugins: [plugin(Notes, { autoStart: true })],
	services: [commands()],
})
await host.start()
const directory = host.ctx.service(Commands)
const res = await directory.execute(noteCommands.read, { id: 'weekly' })
if (res.isErr()) throw res.error
console.log(res.value.text)
```

运行期目标可写成 `{ definition: Notes.address(), name: 'read' }`。目录缺少成员时返回 `CommandNotFoundError`。同一 ID 已换成另一份规格时，持有旧静态定义的调用得到 `PublicationGoneError`。

发布 npm 包并公开静态定义时，把 `@sinclair/typebox` 声明为直接依赖，让生成的声明和调用方引用同一份 schema 类型。

`directory.snapshot()` 返回已提交的 `revision` 和 `descriptors`。`directory.subscribe(listener)` 返回取消订阅函数。`annotations` 可提供读写、幂等与弃用提示。配置控制命令集合时，在 `configs.onUpdate` 中返回 `{ restartRequired: true }`。重启后按新配置登记，目录随整个代提交。

### 延后执行选中的命令

列表、工具选择器或审批队列中，选择和执行可能相隔几分钟。假设用户选中某条命令后，提供方重启并用相同的地址和参数重新登记。调用方需要先决定这次选择是否还有效。

| 调用意图               | 使用方式                                                      | 提供方重启后的行为                                        |
| ---------------------- | ------------------------------------------------------------- | --------------------------------------------------------- |
| 调用此刻提供服务的成员 | `directory.execute(address, input)`                           | 使用当前实现，已下线时返回 `CommandNotFoundError`         |
| 使用带类型的命令定义   | `directory.execute(def, input)`                               | 校验规格对象的身份。换了规格会返回 `PublicationGoneError` |
| 只执行选中时的那次登记 | `directory.capture(address)` 后调用 `selected.execute(input)` | 旧引用失效，调用方需要重新选择                            |

沿用上面的 `directory` 和 `Notes`。下面的函数在展示确认界面前固定登记，确认后仍通过原引用执行。

```ts no-twoslash
async function readAfterConfirmation(confirm: (description: string) => Promise<boolean>) {
	const selected = directory.capture({ definition: Notes.address(), name: 'read' })
	if (!selected) throw new Error('笔记命令当前不可用')
	if (!(await confirm(selected.descriptor.description))) return
	const result = await selected.execute({ id: 'weekly' })
	if (result.isErr()) throw result.error
	return result.value
}
```

`capture` 接受地址或快照中的描述，按调用时刻查找已提交的登记。找不到时返回 `undefined`。`selected.current` 可用于刷新界面，执行时仍会再次核对。即使新旧契约相同、目录版本没有变化，撤回前的引用也会失效。收到 `PublicationGoneError` 后应提示调用方重新选择，避免把旧确认交给新实现。

引用仅在本进程内使用，不会阻止插件停止，也不会保留调用权限。命令需要的可信上下文、取消信号和截止时间仍在 `selected.execute(input, call)` 时传入。

### 在多个 Plugin 中复用 Part

Part 可以直接登记纯规格树。宿主 Plugin 将同一份 `healthSpecs` 放在 `definePluginCommands(Owner, { health: healthSpecs })` 的对应路径，调用方即可通过静态定义访问该登记。`prefix` 可用点分隔多层路径，省略时从命令树根开始。

```ts no-twoslash
import { PluginPart } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { Commands, defineCommandSpec } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

export const healthSpecs = {
	ping: defineCommandSpec({
		description: '检查服务状态',
		input: Type.Object({}),
		output: Type.String(),
	}),
}

export class HealthPart extends PluginPart {
	protected override init() {
		this.ctx
			.service(Commands)
			.register(healthSpecs, { ping: () => Result.ok('pong') }, { prefix: 'health' })
	}
}
```

### 传入可信上下文

用 `defineCallContext<T>(name, options?)` 定义可由服务端注入的键。

```ts twoslash
import { defineCallContext } from '@pluxel/commands/pluxel'

export const requestIdContext = defineCallContext<string>('request.id', {
	validate(value) {
		if (typeof value !== 'string' || !value.trim()) throw new TypeError('需要有效的请求 ID')
	},
})
```

在命令静态定义中写 `context: { requestId: requestIdContext }`，处理函数即可读取强类型的 `ctx.requestId`。可信入口用 `requestIdContext.of(requestId)` 构造 `CallContextEntry`，放在调用参数的 `context` 数组中。静态调用可直接传数组字面量，也可复用 `as const` 声明的元组。RPC 会话和动态地址调用可复用普通条目数组。输入 JSON 只能提供 schema 定义的业务字段。

多个键使用相同值类型时，可用 `defineCallContext<string, 'request.id'>('request.id')` 固定键名的字面量类型，避免静态调用混用这些键。

构造条目和 Host 接纳条目时都会调用 `validate`。`signal(value)` 可将会话或事务自身的取消信号加入本次执行，`bind(value, { signal })` 可使用合成后的信号适配入口值。`mapError(error)` 可将已知异常映射为标准命令错误或该命令声明的领域错误。使用权限上下文时，静态定义引用 `context: { caller: permContext }`，入口向 `context` 数组放入 `permContext.of(caller)`，权限检查由业务方法完成。[报表定义、裁决与可信入口](../plugins/permissions.md#在业务方法中裁决)

静态调用会检查 `{ context }` 是否包含静态声明的每个键。Host 在执行前按键对象验证条目。缺少条目时返回 `ContextRequiredError`，`missing` 包含缺失的键名。处理函数还可用 `ctx.get(key)` 查找入口传入的可选上下文。`signal`、`deadlineMs`、`cli` 和 `get` 由 Host 提供，作为上下文映射的保留属性。

调用参数可带 `signal`、绝对 Unix 毫秒的 `deadlineMs` 和本地 CLI 来源 `cli: { raw, route }`。处理函数的 `ctx.signal` 涵盖调用、截止时间、插件停止和各可信上下文提供的取消。取消返回 `AbortedError` 或 `TimeoutError`。`commands({ onInvoke })` 报告 Plugin 定义地址、命令 ID、开始、完成和耗时。事件的 `get(key)` 读取入口值，完成时的 `outcome` 是 `'ok'` 或失败的 `_tag`。

### 处理命令失败

进程内命令返回 `Result`。可以用错误类的 `.is(res.error)` 或 `_tag` 分支。静态定义的 `errors: [ProjectNotFound]` 声明可返回的领域 `TaggedError` 类，领域标签使用 `snake_case`，例如 `project_not_found`。处理函数可直接转发 `Result.err` 中的同一错误实例。普通业务拒绝可用 `new CommandRejectedError({ reason, message, details })`，其中 `details` 可以省略。Host 对无效命令输出返回 `OutputEncodingError`，对未声明的领域错误及其他执行异常返回 `InternalCommandError`。[领域错误的返回与处理](./better-result.md#command-指令中的使用)

## 定义静态业务 API

应用用 `defineCommandApi` 组合任意层的公开命令树。每个叶子引用一条静态定义，可以挂在根，也可以由整组或选出的子树组成分组。

```ts no-twoslash
// app-api.ts
import { defineCommandApi } from '@pluxel/commands/pluxel'
import { noteCommands } from './notes'

export const appApi = defineCommandApi({
	admin: { notes: noteCommands },
	measure: noteCommands.size,
})
```

### 构建客户端 SDK

同仓客户端通过类型导入推导 RPC 接口和每个方法的领域错误。开启 `exactOptionalPropertyTypes` 后，可选 JSON 字段需省略或提供 schema 接受的值。

```ts no-twoslash
import type { CapnwebCommandApi, CapnwebCommandErrors } from '@pluxel/commands/capnweb'
import type { appApi } from './app-api'

export type AppCommands = CapnwebCommandApi<typeof appApi>
export type AppCommandErrors = CapnwebCommandErrors<typeof appApi>
```

跨仓库交付时，在应用现有的 `vite.config.ts#pack` 中配置 `commandSdk`。插件包也可在 `pluginPackage({ commandSdk: … })` 中配置同一选项。构建只读取指定模块的声明和生成 JSON 所需的静态值。入口及依赖的顶层代码应只声明契约，服务启动与 IO 留在应用启动路径。

```ts no-twoslash
import { pluxelApplication } from '@pluxel/rolldown/config'
import { defineConfig } from 'vite-plus'

export default defineConfig({
	pack: {
		entry: 'src/app.ts',
		plugins: [
			pluxelApplication({
				delivery: 'modules',
				commandSdk: { entry: 'src/app-api.ts', exportName: 'appApi' },
			}),
		],
	},
})
```

输出目录包含 `commands.d.mts` 和 `commands.json`。声明导出 `AppCommands` 与 `AppCommandErrors`，类型依赖仅有 `capnweb`。将两个制品交给客户端，或者通过自己的 SDK 包声明入口。清单 v4 包含输入输出 schema、说明、CLI 布局、必需上下文名和非空的 `path`。部署前可以从 `@pluxel/commands/manifest` 用 `readCommandManifest` 校验制品，用 `diffCommandManifests` 比较变更。移除方法或改变其路径、schema、必需上下文会改变方法契约。

### 提供业务端点

应用在启动时编译一次端点。在每个已认证请求或长连接上打开并释放独立会话。示例使用应用自己的凭据表，传入按受众提供访问控制的会话对象。

```ts no-twoslash
import {
	commandDigestHeader,
	createCommandEndpoint,
	sanitizeCommandRpcError,
	type CommandEndpointMember,
} from '@pluxel/commands/capnweb'
import type { Commands } from '@pluxel/commands/pluxel'
import { newHttpBatchRpcResponse } from 'capnweb'
import { appApi } from './app-api'

const endpoint = await createCommandEndpoint(appApi, { discovery: true })

type Session = {
	readonly signal: AbortSignal
	allows(member: CommandEndpointMember): boolean
}

export async function serveCommands(
	request: Request,
	directory: Commands,
	sessions: ReadonlyMap<string, Session>,
): Promise<Response> {
	const session = sessions.get(request.headers.get('Authorization') ?? '')
	if (!session || session.signal.aborted) return new Response(null, { status: 401 })
	const expectedDigest = request.headers.get(commandDigestHeader)
	using target = endpoint.openSession(directory, {
		allow: (member) => session.allows(member),
		signal: AbortSignal.any([request.signal, session.signal]),
		...(expectedDigest === null ? {} : { expectedDigest }),
	})
	return await newHttpBatchRpcResponse(request, target, { onSendError: sanitizeCommandRpcError })
}
```

带可信上下文的命令从服务端会话选出可信值，通过 `openSession(directory, { context: [key.of(value)] })` 提供。调用和发现共用 `allow({ path })` 策略。`describeCommands()` 返回按会话筛选的静态清单。插件尚未登记时调用返回 `CommandNotFoundError`。定义已换代时，持有旧定义的端点返回 `PublicationGoneError`。端点在静态应用模块换代时重新编译。

`expectedDigest` 对照会话的可见清单。受限受众可以用服务端发现得到的摘要。摘要不匹配时返回带 `expectedDigest` 的 `PublicationGoneError`。HTTP 集成应将请求断开接到会话的 `signal`。在客户端可用 `api.admin.notes.read(...)` 直接 pipeline，或以 `using notes = api.admin.notes.dup()` 持有可释放分组。释放分组会取消该分组的在途调用，关闭会话会取消整个会话的在途调用。

### 调用已导出的方法

将上游返回值的字段直接传给下游方法，可以在同一 HTTP batch 中执行。上游失败通过 Promise rejection 传播。

```ts no-twoslash
import type { AppCommands, AppCommandErrors } from './commands.mjs'
import { readCommandFailure } from '@pluxel/commands/capnweb'
import { newHttpBatchRpcSession } from 'capnweb'

using api = newHttpBatchRpcSession<AppCommands>(request)
using notes = api.admin.notes.dup()
try {
	using note = notes.read({ id: 'weekly' })
	console.log(await api.measure({ text: note.text }))
} catch (error) {
	const failure = readCommandFailure<AppCommandErrors['admin']['notes']['read']>(error)
	if (failure?._tag !== 'CommandDomainError' || failure.reason !== 'note_not_found') throw error
	console.log('找不到笔记', failure.details.id)
}
```

声明的领域错误使用 `CommandDomainError`，`reason` 为领域标签，通过校验的公开字段放入 `details`。普通业务拒绝保留 `CommandRejectedError`。未经识别的传输异常继续由调用方处理。写入后收到传输错误或 `OutputEncodingError` 时，先查询业务回执再决定是否重发。

`pluxel cmd` 可离线读取 `commands.json`，也可从配置了 `discovery` 的业务端点获取清单。按公开路径依次传入各段，例如 `admin notes read`。

```sh
vp exec pluxel cmd --contract ./dist/commands.json --help
vp exec pluxel cmd --contract ./dist/commands.json --endpoint https://app.example/rpc --headers ./headers.json admin notes read --id weekly
vp exec pluxel cmd --discover --endpoint https://app.example/rpc --headers ./headers.json admin notes read --help
```

CLI 自身的选项放在成员路径前面。用 `--input`、`--input-file` 或 `--input-file -` 传入整个 JSON 对象。发送前校验可移植的 schema 约束，服务端应用自定义格式并填充缺省值。`--timeout` 以毫秒计，`--json` 将失败输出为 JSON，`--check-digest` 发送契约摘要，标注 destructive 的方法需要 `--yes`。默认端点与契约可由 `PLUXEL_CMD_ENDPOINT`、`PLUXEL_CMD_CONTRACT` 或项目 `package.json` 的 `pluxel.cmd` 提供。用 `--profile` 选择 `pluxel.cmd.profiles` 条目。WebSocket 端点支持原生连接，头文件和摘要头用于 HTTP。

可通过 `--shortcuts ./routes.json` 为 `admin notes read --id weekly` 增加简写 `note weekly`。用 `--help note` 查看快捷路由的参数。程序化 CLI 可使用 `createRemoteCommandCli(manifest.commands)`，用 `match.invoke(request)` 调用。

```json
[{ "route": "note", "path": ["admin", "notes", "read"], "cli": { "positionals": ["id"] } }]
```

MCP server 可用 `@pluxel/commands/mcp` 的 `projectCommandTools(manifest)` 投影已授权的清单。工具名由 `path.join('_')` 归一化，工具接收原命令的业务输入。对 `wrapOutput: true` 的方法，MCP server 将结果放入 `{ value }`。工具名称归一化冲突会显式失败。

## 向 Chimel 机器人提供聊天命令

在 Chimel 应用中，插件在 `init()` 用 `attachTo` 向机器人登记。下面的命令接受 `/echo hello`，也接受平台传来的 `{ route: 'echo', input: { text: 'hello' } }`。两种入口共用 schema 和回复逻辑。

```ts no-twoslash
import { defineChatCommand } from '@chimel/commands'
import type { ChimelHubPlugin } from '@chimel/core'
import { Type } from '@pluxel/commands/typebox'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'

const Chat = definePluginRef<ChimelHubPlugin>()

@Plugin()
export class EchoPlugin extends BasePlugin {
	protected override init() {
		const echo = defineChatCommand({
			name: 'echo',
			description: '回复一段文本',
			input: Type.Object({ text: Type.String() }),
			cli: { positionals: ['text'] },
			execute: ({ text }, chat) => chat.reply(text),
		})
		this.plugins.attachTo(Chat, (bot) => bot.registerCommands(echo))
	}
}
```

`chat.permissionContext` 来自适配器确认的消息身份，`chat.reply()` 自动携带消息 ID 和取消信号。同一次 `bot.registerCommands(echo, ...others)` 整批注册或回滚。机器人配置按贡献节点和成员名覆盖路径、帮助说明或参数布局。任一方停止时，Core 取消在途调用并等待已接纳的回复结算。[Chimel 的配置与沙盒验收](https://github.com/PluxelJS/chimel/blob/main/docs/architecture.md#聊天命令)

已经发布到 Host 的业务命令可用 `projectChatCommand(commands, definition, { chimel, reply })` 挂到聊天目录。定义声明 `context: { caller: permContext }`，投影将当前消息选定的主体作为可信调用上下文传给 `Commands.execute()`。业务处理器仍要用 `ctx.caller` 校验动作和目标资源，让其他入口也遵守相同的权限规则。插件实例的 `this.ctx.caller` 用于追踪调用插件的生命周期。聊天目录的 `chimel.permission` 负责来源会话准入。
