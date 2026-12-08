---
title: Commands 指令系统
description: 声明与绑定 Host 业务命令，生成 Cap’n Web 契约包，或向独立 CLI 和 Chimel 机器人挂载命令。
---

| 你要做什么               | 入口                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 在插件节点发布业务命令   | `defineCommands.plugin(Plugin, definitions)` 声明契约，Plugin 或 Part 的 `init()` 调用 `commands.register(definition, handler)` 绑定实现。[登记与撤回](#在-host-发布业务命令) |
| 在进程内调用             | `handle.execute(input)` 调用固定登记，`commands.execute(definition, input)` 使用静态契约查找当前登记。[可信上下文](#传入可信上下文)                                           |
| 编写独立 CLI             | `defineCommand({ … })` 可选填 `cli`，`router.bind(command, overrides?)` 挂载并生成帮助。[参数与覆盖](#挂载独立-cli)                                                           |
| 为聊天机器人提供命令     | `defineChatCommand(…)` 定义，`bot.register(command)` 接入选中的机器人。[Chimel 示例](#向-chimel-机器人提供聊天命令)                                                           |
| 获取运行实例已登记的命令 | `pluxel agent run-script ./dev/commands.ts` 选择目标，脚本返回 `sdk.ctx.service(Commands).snapshot()`。[实例选择与回执](../development/scripts.md)                            |
| 导出类型包与业务端点     | 从静态定义或登记快照选择公开成员，用 `writeCommandPackage` 生成包，用 `compileCommandExports` 编译业务端点。[导出契约包](#导出契约包)                                         |
| 从外部调用               | 消费方导入包里的 `AppCommands`，使用 `api.notes.read({ id })`。终端可用 `pluxel cmd` 加载包内清单。[RPC 与 CLI 示例](#调用已导出的方法)                                       |

## 定义与执行指令

```ts twoslash
import { defineCommand, Result } from '@pluxel/commands'
import { Type, obj } from '@pluxel/commands/typebox'

// 1. 定义指令
export const echoCommand = defineCommand({
	name: 'text.echo',
	description: '回显传入的文本内容。',
	input: obj({
		text: Type.String({ description: '待回显的文本' }),
	}),
	execute({ text }) {
		return Result.ok(`Echo: ${text}`)
	},
})

// 2. 直接调用指令
const res = await echoCommand.execute({ text: 'Hello Pluxel' })
if (res.isErr()) throw res.error
console.log(res.value)
```

`execute` 校验输入并解码 TypeBox 转换。输入无效时返回 `InputValidationError`，其中 `issues` 提供字段位置和错误信息。

### 用 Parsebox 解析文本语法

在控制台或自然语言交互中，有时需要支持自定义文本语法过滤（例如 `level >= 3`）。可以在输入 Schema 中配合 `Type.Transform()` 与 `@sinclair/parsebox`：

```ts no-twoslash
import { Runtime } from '@sinclair/parsebox'
import { defineCommand, Result } from '@pluxel/commands'
import { Type, obj } from '@pluxel/commands/typebox'

// 1. 定义语法规则
const filterGrammar = new Runtime.Module({
	Filter: Runtime.Tuple(
		[Runtime.Const('level'), Runtime.Const('>='), Runtime.Integer()],
		([, , threshold]) => Number(threshold),
	),
})

// 2. 将字符串自动解码为结构化对象
const filter = Type.Transform(Type.String())
	.Decode((source) => {
		const parsed = filterGrammar.Parse('Filter', source.endsWith('\n') ? source : `${source}\n`)
		if (parsed.length !== 2 || parsed[1].trim()) throw new Error('Invalid filter syntax')
		return { threshold: parsed[0] }
	})
	.Encode((value) => `level >= ${value.threshold}`)

export const searchPlayers = defineCommand({
	name: 'players.search',
	description: '根据等级过滤玩家。',
	input: obj({ filter }),
	execute({ filter }) {
		return Result.ok({ minLevel: filter.threshold })
	},
})
```

文本语法无效时，解码提前返回 `InputValidationError`。

## 独立命令的上下文

对于需要访问当前用户身份、数据源连接或取消信号的指令，可以定义对应的上下文类型：

```ts twoslash
import { CommandRejectedError, defineCommand, Result, type CommandContext } from '@pluxel/commands'
import { Type, obj } from '@pluxel/commands/typebox'

interface NoteContext extends CommandContext {
	readonly userId: string
	readonly getNote: (userId: string, id: string) => Promise<string | null>
}

export const readNote = defineCommand({
	name: 'notes.read',
	description: '读取用户笔记内容。',
	input: obj({ id: Type.String() }),
	async execute({ id }, ctx: NoteContext) {
		const note = await ctx.getNote(ctx.userId, id)
		if (note === null) {
			return Result.err(
				new CommandRejectedError({
					reason: 'not_found',
					message: `Note ${id} not found`,
				}),
			)
		}
		return Result.ok(note)
	},
})
```

## 在 Host 发布业务命令

应用通过 `commands()` 安装 Host 目录。默认在 Plugin 类之后、同一文件中用 `defineCommands.plugin` 声明命令 ID、说明和输入输出 schema。`init()` 只绑定处理函数，业务逻辑留在类的方法中，因此可以继续访问 `private` 成员。较大的插件可按业务拆到 `PluginPart`，由各 Part 在 `init()` 中绑定归属同一 Plugin 的命令。将声明与类共置也便于生成器直接读取契约，避免在独立执行文件中反向引用插件类。

```ts no-twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import { Commands, defineCommands } from '@pluxel/services/commands'
import { CommandRejectedError, Result } from '@pluxel/commands'
import { obj, Type } from '@pluxel/commands/typebox'

@Plugin()
export class Notes extends BasePlugin {
	private readonly notes = new Map([['weekly', '本周笔记']])

	protected override init() {
		return this.ctx.service(Commands).register(noteCommands, {
			'notes.read': ({ id }) => this.read(id),
			'notes.size': ({ text }) => this.measure(text),
		})
	}

	private read(id: string) {
		const text = this.notes.get(id)
		if (text === undefined) {
			return Result.err(new CommandRejectedError({ reason: 'not_found', message: '笔记不存在' }))
		}
		return Result.ok({ text })
	}

	private measure(text: string) {
		return Result.ok(text.length)
	}
}

export const noteCommands = defineCommands.plugin(Notes, {
	'notes.read': {
		description: '读取共享笔记',
		input: obj({ id: Type.String() }),
		output: obj({ text: Type.String() }),
	},
	'notes.size': {
		description: '计算笔记长度',
		input: obj({ text: Type.String() }),
		output: Type.Integer(),
	},
})
```

整组绑定返回按 ID 索引的强类型句柄，例如 `registered['notes.read']`。任一条登记失败会回滚本批的全部登记。`registered.dispose()` 或 `registered[Symbol.dispose]()` 撤回整批，也可单独释放其中一条。命令 ID 保留 `dispose` 给整组清理方法。只登记一条时，在 `init()` 调用 `register(noteCommands['notes.read'], ({ id }) => this.read(id))`，直接取得单条句柄。示例把登记交给 `init()` 的清理流程。手动撤回停止接纳，已接纳工作可以结算。所属插件停止时，Host 取消并等待本代在途工作。

插件启动并提交后，调用方可从已装配的 Host 调用静态定义。输入、输出及已声明的领域错误均从定义推导。

```ts no-twoslash
import { createHost } from '@pluxel/host'
import { Commands, commands } from '@pluxel/services/commands'
import { Notes, noteCommands } from './notes'

await using host = await createHost({
	plugins: [{ plugin: Notes, autoStart: true }],
	services: [commands()],
})
await host.start()
const directory = host.ctx.service(Commands)
const res = await directory.execute(noteCommands['notes.read'], { id: 'weekly' })
if (res.isErr()) throw res.error
console.log(res.value.text)
```

`definition.on(Plugin.nodeAddress('east'))` 指向该定义的指定 fork，未定向时指向默认节点。`directory.execute({ node, name }, input, call?)` 用于 RPC 派发和动态脚本。目录缺少成员时返回 `CommandNotFoundError`，引用的静态定义被替换时返回 `PublicationGoneError`。`handle.execute(input, call?)` 固定本次登记，撤回后同样返回 `PublicationGoneError`。

发布 npm 包并公开静态定义时，把 `@sinclair/typebox` 声明为直接依赖，让生成的声明和调用方引用同一份 schema 类型。

`directory.snapshot()` 返回已提交的 `revision` 和 `descriptors`。`directory.subscribe(listener)` 返回取消订阅函数。`annotations` 可提供读写、幂等与弃用提示。配置控制命令集合时，在 `configs.onUpdate` 中返回 `{ restartRequired: true }`。重启后按新配置登记，目录随整个代提交。

### 传入可信上下文

用 `defineCommandContext<T>(name, options?)` 定义可由服务端注入的键。

```ts twoslash
import { defineCommandContext } from '@pluxel/services/commands'

export const requestIdContext = defineCommandContext<string>('request.id', {
	validate(value) {
		if (typeof value !== 'string' || !value.trim()) throw new TypeError('需要有效的请求 ID')
	},
})
```

在命令静态定义中写 `context: { requestId: requestIdContext }`，处理函数即可读取强类型的 `ctx.requestId`。可信入口用 `requestIdContext.of(requestId)` 构造 `CommandContextEntry`，放在调用参数的 `context` 数组中。入口可在整个会话内复用该数组。输入 JSON 只能提供 schema 定义的业务字段。

构造条目和 Host 接纳条目时都会调用 `validate`。`bind(value, { signal })` 可使用最终取消信号适配本次调用的值。`mapError` 可把已知的依赖异常映射为标准命令错误。使用权限上下文时，静态定义引用 `context: { caller: permContext }`，入口向 `context` 数组放入 `permContext.of(caller)`，权限检查由业务方法完成。[报表定义、裁决与可信入口](../plugins/permissions.md#在业务方法中裁决)

静态调用和登记句柄要求为声明了上下文的命令传入 `{ context }`。缺少所需条目时，Host 在执行前返回 `ContextRequiredError`，`missing` 包含缺失的键名。处理函数还可用 `ctx.get(key)` 查找入口传入的可选上下文。`signal`、`deadlineMs`、`cli` 和 `get` 由 Host 提供，作为上下文映射的保留属性。

调用参数可带 `signal`、绝对 Unix 毫秒的 `deadlineMs` 和本地 CLI 来源 `cli: { raw, route }`。处理函数的 `ctx.signal` 涵盖调用、截止时间、插件停止和 `permContext` 携带的取消。取消返回 `AbortedError` 或 `TimeoutError`。`commands({ onInvoke })` 报告节点、命令 ID、开始、完成和耗时。事件的 `get(key)` 读取入口值，完成时的 `outcome` 是 `'ok'` 或失败的 `_tag`。

### 处理命令失败

进程内命令返回 `Result`。可以用错误类的 `.is(res.error)` 或 `_tag` 分支。静态定义的 `errors: [ProjectNotFound]` 声明可返回的领域 `TaggedError` 类，处理函数可直接转发 `Result.err` 中的同一错误实例。普通业务拒绝可用 `new CommandRejectedError({ reason, message, details })`，其中 `details` 可以省略。Host 对无效命令输出返回 `OutputEncodingError`，对未声明的领域错误及其他执行异常返回 `InternalCommandError`。[领域错误的返回与处理](./better-result.md#command-指令中的使用)

## 挂载独立 CLI

`createArgvRouter().bind(command, overrides?)` 用同一次编译生成帮助和派发规则。命令可在定义中声明 `cli`，包含 `routes`、`positionals`、`options` 和 `tail`。省略布局时从输入对象生成长选项。每次挂载返回独立的可释放句柄。解析结果保留收到的原始字符串或参数数组快照。需要来源的本地命令使用 `match.command.execute(match.candidate, { cli: { raw: match.raw, route: match.route } })`。远程 CLI 在本地解析后只发送业务输入。

```ts no-twoslash
import { createArgvRouter } from '@pluxel/commands/argv'

const router = createArgvRouter()
using short = router.bind(echoCommand, {
	routes: ['echo', 'say'],
	description: '输出一段文字',
	cli: { tail: { mode: 'text', key: 'text' } },
})
using flags = router.bind(echoCommand, { routes: ['text echo'], cli: {} })
```

`echo hello world` 和 `text echo --text "hello world"` 到达同一 handler。挂载时省略 `cli` 会继承定义的参数布局，提供 `cli` 会整组替换。路径按挂载的 `routes`、定义的 `cli.routes`、命令名依次选择。布尔标志用 `--flag`、`--no-flag` 或 `--flag=false`，位置值可以是 `0` 或负数。文本 tail 从首个自由文本字符开始保留原文，包括撇号、反斜杠和尾空格。使用 `--` 可以从以连字符开头的文本开始尾部。

## 导出契约包

应用决定业务端点开放的成员与公共名称。入口已知时，直接引用静态定义，可以在启动 Host 前生成类型包和清单。选择某个 fork 时传入 `definition.on(Plugin.nodeAddress(forkId))`。也可用完整命令组作为 `members`，以命令 ID 为公开方法名。

```ts no-twoslash
import { selectCommandExports } from '@pluxel/services/commands'
import { writeCommandPackage } from '@pluxel/commands/sdk'
import { noteCommands } from './notes'

const members = selectCommandExports([
	{
		group: 'notes',
		members: { read: noteCommands['notes.read'], size: noteCommands['notes.size'] },
	},
])
await writeCommandPackage(members, {
	name: '@my-app/commands',
	out: './generated/commands',
})
```

包根导出 `AppCommands` 类型。`./commands.json` 包含 schemaVersion 3、整份契约的 `digest` 以及每个成员的 `contractHash`、说明、输入输出 schema 和 CLI 布局。`requiredContexts` 是服务端所需的键名列表，也参与契约摘要。部署更新后用当前定义重新生成契约包。发布前的校验失败会保留上次完整产物。

### 从登记快照导出契约包

在应用中保存一个普通 Script，使用 `vp exec pluxel agent run-script ./dev/commands.ts` 读取选中实例的快照。远端使用同一命令加 `--endpoint` 和 Management 凭据。运行成功后，结果的 `run.value` 是可保存的 JSON。[运行与目标选择](../development/scripts.md)

```ts no-twoslash
// dev/commands.ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Commands } from '@pluxel/services/control'

export default ((sdk) => sdk.ctx.service(Commands).snapshot()) satisfies Script
```

从运行实例取得快照时，按节点和成员 ID 选择当前可用方法。可将已保存的快照用于离线生成，也可在会话接纳时重新选择。用 `forksOf` 和 `groupPrefix` 按 fork ID 命名。通过 `members: '*'` 显式开放匹配节点的所有命令。

```ts no-twoslash
import { selectCommandExports } from '@pluxel/services/commands'
import { Notes } from './notes'

const notes = { node: Notes.nodeAddress(), group: 'notes' }
const rules = {
	reader: [{ ...notes, members: { read: 'notes.read' } }],
	operator: [{ ...notes, members: { read: 'notes.read', size: 'notes.size' } }],
}
const members = selectCommandExports(snapshot, rules.reader)
```

将 `members` 传给 `writeCommandPackage` 即可生成该受众的契约包。受众规则中的公开方法名与导出给调用方的 SDK 一致。

### 提供业务端点

从已提交的成员选择编译发布。目录 revision 变化后更新该发布，之后的新会话使用新发布。旧会话每次接纳都根据当前范围核对，撤回及不兼容的变更立即生效，新增方法通过新会话取得。

```ts no-twoslash
import {
	compileCommandExports,
	commandDigestHeader,
	sanitizeCommandRpcError,
} from '@pluxel/commands/capnweb'
import { newHttpBatchRpcResponse } from 'capnweb'
import { createContext, permContext } from '@pluxel/services/permissions'

const scheme = 'Bearer'
const exportsFor = (audience: keyof typeof rules) =>
	selectCommandExports(directory.snapshot(), rules[audience])
const publication = await compileCommandExports(exportsFor('operator'), { discovery: true })

// 每个请求按部署方的服务端会话表查身份和受众规则。
const header = request.headers.get('Authorization')
if (!header?.startsWith(scheme + ' ')) return new Response(null, { status: 401 })
const token = header.slice(scheme.length + 1)
const session = sessions.get(token)
if (!session) return new Response(null, { status: 401 })
// 认证服务撤销会话时中止 session.signal，请求断开使用 request.signal。
const caller = createContext(session.subjectKey, { signal: session.signal })
const context = [permContext.of(caller)] as const
using target = publication.openSession(
	(member, input, { signal }) => directory.execute(member, input, { signal, context }),
	{
		current: () => (sessions.get(token) === session ? exportsFor(session.audience) : {}),
		signal: request.signal,
		expectedDigest: request.headers.get(commandDigestHeader) ?? undefined,
	},
)
return await newHttpBatchRpcResponse(request, target, { onSendError: sanitizeCommandRpcError })
```

示例启用 `describeCommands()`，以相同的受众规则返回当前会话允许调用的方法。配置 `expectedDigest` 后，摘要不匹配会返回带 `expectedDigest` 的 `PublicationGoneError`。部署前用 `@pluxel/commands/sdk` 的 `readCommandManifest` 和 `diffCommandExports(previous, next)` 检查。新增方法和描述变更兼容。移除方法、变更 schema 或必需上下文按破坏性处理。可将认证方式与实际清单一起交付审阅。

```ts no-twoslash
import { createCommandManifest } from '@pluxel/commands/sdk'

const audience = 'reader'
const review = {
	authentication: scheme,
	audience,
	manifest: await createCommandManifest(exportsFor(audience)),
}
```

一次调用可直接写 `await api.notes.read({ id })`。长连接上需要保留分组时使用 `using notes = await api.notes`。显式释放该分组会取消其在途调用，关闭会话会取消整个会话的在途调用。Node 原生 HTTP 集成应把响应提前关闭转换为 `openSession` 的调用信号。长时间任务可由业务命令返回 JSON 回执，并用另一个命令查询结果。

### 调用已导出的方法

消费应用安装生成的包与 `capnweb`，向业务端点传入已认证的 `Request`。通过尚未等待的结果投影字段，可以将它直接传给同一 session 的下游方法。上游拒绝会沿依赖传播。

```ts no-twoslash
import type { AppCommands } from '@my-app/commands'
import { newHttpBatchRpcSession } from 'capnweb'

using api = newHttpBatchRpcSession<AppCommands>(request)
const notes = api.notes
const { text } = await notes.read({ id: 'weekly' })
```

需要恢复时，在 `catch` 中用 `@pluxel/commands/capnweb` 的 `readCommandFailure(error)` 读取公开 DTO。使用 `_tag` 分支，并读取对应的 `issues`、`missing` 或 `reason` 等字段。领域错误在传输时变成 `_tag: 'CommandRejectedError'`，`reason` 为领域标签，`message` 为该错误的消息。其余可枚举字段经严格 JSON 校验后放入 `details`，内部的 `name`、`stack` 和 `cause` 会省略。`InternalCommandError` 和 `DependencyError` 使用通用公开消息。读取结果为 `undefined` 时保留原始 RPC 错误。写入后收到传输错误或 `OutputEncodingError` 时，先查询业务回执再决定是否重发。

通用 CLI 可用同一份包在离线状态下查看帮助，再向选定的业务端点调用方法。MCP server 可用 `@pluxel/commands/mcp` 的 `projectCommandTools(manifest)` 投影已授权的目录。工具声明重写内置 schema 引用。对 `wrapOutput: true` 的成员，MCP server 将结果放入 `{ value }`。名称归一化冲突会显式失败。

```sh
vp exec pluxel cmd --contract @my-app/commands/commands.json --help
vp exec pluxel cmd --contract @my-app/commands/commands.json --endpoint https://app.example/rpc --headers ./headers.json notes read --id weekly
vp exec pluxel cmd --discover --endpoint https://app.example/rpc --headers ./headers.json notes read --help
```

CLI 自身的选项放在成员路径前面。用 `--input`、`--input-file` 或 `--input-file -` 传入整个 JSON 对象。发送前校验可移植的 schema 约束，服务端负责应用自定义格式并填充缺省值。`--timeout` 以毫秒计，`--json` 将失败输出为 JSON，`--check-digest` 发送契约摘要，标注 destructive 的方法需要 `--yes`。默认端点与契约可由 `PLUXEL_CMD_ENDPOINT`、`PLUXEL_CMD_CONTRACT` 或项目 `package.json` 的 `pluxel.cmd` 提供。用 `--profile` 选择 `pluxel.cmd.profiles` 条目。WebSocket 端点支持原生连接，头文件和摘要头用于 HTTP。

省略可选 JSON 字段以采用默认值。可在 SDK 消费方开启 TypeScript 的 `exactOptionalPropertyTypes`，使对可选字段显式传入 `undefined` 得到静态诊断。服务端会在输入及输出边界拒绝显式的 `undefined`。可以通过 `--shortcuts ./routes.json` 为 `notes read --id weekly` 增加简写 `note weekly`。用 `--help note` 查看快捷路由的实际参数。程序化 CLI 可从 `@pluxel/commands/capnweb` 导入 `createRemoteCommandCli(manifest.commands)` 读取清单中的成员，更新成员或快捷路由后从 `diagnostics` 读取停用原因。[CLI 集成 API](https://github.com/PluxelJS/pluxel/tree/main/packages/commands#calling-an-exported-command-from-a-cli)

```json
[{ "route": "note", "group": "notes", "method": "read", "cli": { "positionals": ["id"] } }]
```

## 向 Chimel 机器人提供聊天命令

在 Chimel 应用中，插件在 `init()` 用 `attachTo` 向机器人登记。下面的命令接受 `/echo hello`，也接受平台传来的 `{ route: 'echo', input: { text: 'hello' } }`。两种入口共用 schema 和回复逻辑。

```ts no-twoslash
import { defineChatCommand } from '@chimel/commands'
import type { ChimelHubPlugin } from '@chimel/core'
import { obj, Type } from '@pluxel/commands/typebox'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'

const Chat = definePluginRef<ChimelHubPlugin>()

@Plugin()
export class EchoPlugin extends BasePlugin {
	protected override init() {
		const echo = defineChatCommand({
			name: 'echo',
			description: '回复一段文本',
			input: obj({ text: Type.String() }),
			cli: { positionals: ['text'] },
			execute: ({ text }, chat) => chat.reply(text),
		})
		this.plugins.attachTo(Chat, (bot) => bot.register(echo))
	}
}
```

`chat.permissionContext` 来自适配器确认的消息身份，`chat.reply()` 自动携带消息 ID 和取消信号。机器人配置按贡献节点和成员名覆盖路径、帮助说明或参数布局。任一方停止时，Core 取消在途调用并等待已接纳的回复结算。[Chimel 的配置与沙盒验收](https://github.com/PluxelJS/chimel/blob/main/docs/architecture.md#聊天命令)
