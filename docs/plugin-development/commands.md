---
title: Commands 指令系统
description: 在插件节点登记命令，读取运行实例的快照，生成具名 Cap’n Web 契约包，或向独立 CLI 和 Chimel 机器人挂载命令。
---

| 你要做什么               | 入口                                                                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 在插件节点发布业务命令   | Plugin 或 Part 的 `init()` 调用 `ctx.service(Commands).register({ name, description, input, output, execute })`。[登记与撤回](#在-host-发布业务命令)                          |
| 在进程内调用             | 发布者用 `handle.execute(input, context)` 调用本次登记，其他调用方用 `commands.execute({ node, name }, input, context)` 查找当前成员。                                        |
| 编写独立 CLI             | `defineCommand({ … })` 可选填 `cli`，`router.bind(command, overrides?)` 挂载并生成帮助。[参数与覆盖](#挂载独立-cli)                                                           |
| 为聊天机器人提供命令     | `defineChatCommand(…)` 定义，`bot.register(command)` 接入选中的机器人。[Chimel 示例](#向-chimel-机器人提供聊天命令)                                                           |
| 获取运行实例已登记的命令 | `pluxel script run ./dev/commands.ts` 选择目标，脚本返回 `sdk.ctx.service(Commands).snapshot()`。[实例选择与回执](../development/scripts.md)                                  |
| 导出类型包与业务端点     | 用同一份显式选择调用 `writeCommandPackage(members, { name, out })` 生成包，服务端用 `createCommandTarget(current, execute)` 提供方法。[从快照到契约包](#从登记快照导出契约包) |
| 从外部调用               | 消费方导入包里的 `AppCommands`，使用 `api.notes().read({ id })`。终端可用 `pluxel cmd` 加载包内清单。[RPC 与 CLI 示例](#调用已导出的方法)                                     |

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
const result = await echoCommand.execute({ text: 'Hello Pluxel' })

if (result.isErr()) {
	console.error('Execution failed:', result.error.message)
} else {
	console.log(result.value)
}
```

`execute` 方法会自动在运行时校验传入的入参是否符合 Schema。如果输入不合法，将返回包含具体错误细节的 `INPUT_VALIDATION` 失败结果。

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

如果外部传入了不合法的文本语法，解码失败会自动转化为标准的校验错误（`INPUT_VALIDATION`），避免进入业务逻辑。

## 上下文感知（Context）

对于需要访问当前用户身份、数据源连接或取消信号的指令，可以定义对应的上下文类型：

```ts twoslash
import { defineCommand, Result, type CommandContext } from '@pluxel/commands'
import { Type, obj } from '@pluxel/commands/typebox'

interface NoteContext extends CommandContext {
	readonly userId: string
	readonly getNote: (id: string) => Promise<string | null>
}

export const readNote = defineCommand({
	name: 'notes.read',
	description: '读取用户笔记内容。',
	input: obj({ id: Type.String() }),
	async execute({ id }, ctx: NoteContext) {
		const note = await ctx.getNote(id)
		if (!note) {
			return Result.err({
				code: 'REJECTED',
				reason: 'not_found',
				message: `Note ${id} not found`,
			})
		}
		return Result.ok(note)
	},
})
```

## 在 Host 发布业务命令

业务插件在 Plugin 或 Part 的 `init()` 中登记命令。成功输出也需要声明 schema。以下方法读取一条笔记，返回 `Result.ok({ text })` 或领域错误。

```ts no-twoslash
import { Commands } from '@pluxel/services/commands'
import { createContext } from '@pluxel/services/permissions'
import { obj, Type } from '@pluxel/commands/typebox'

// NotesPlugin.init()
const readNote = this.ctx.service(Commands).register({
	name: 'notes.read',
	description: '读取当前调用者可查看的笔记。',
	input: obj({ id: Type.String() }),
	output: obj({ text: Type.String() }),
	execute: ({ id }, ctx) => this.getNote(id, ctx.permissionContext),
})

// 插件启动并提交后，作业以部署配置中的账号调用。
const context = { permissionContext: createContext('job:notes-audit') }
const result = await readNote.execute({ id: 'weekly' }, context)
if (result.isErr()) return result.error
return result.value.text
```

`ctx.service(Commands).snapshot()` 返回 `{ revision, descriptors }`。每条描述含 `node`、`name`、说明、输入与输出 schema，以及可选的 `cli`。其他调用方用描述中的节点和名称查找当前成员，同名 fork 可以分别调用。

```ts no-twoslash
const directory = ctx.service(Commands)
const target = { node: NotesPlugin.nodeAddress('east'), name: 'notes.read' }
const result = await directory.execute(target, { id: 'weekly' }, context)
if (result.isErr()) return result.error
return result.value
```

登记句柄固定原代。`readNote.dispose()` 撤回后续接纳，已进入的调用继续结算。节点退出后旧句柄返回 `PUBLICATION_GONE`，动态查找缺失目标返回 `COMMAND_NOT_FOUND`。输出校验失败返回 `OUTPUT_ENCODING`，写操作可能已生效。

认证会话、事件或作业根据可信主体构造权限上下文。handler 的 `signal` 和 `permissionContext.signal` 指向同一合成信号，涵盖身份取消、调用取消、截止时间与插件停止。取消返回 `ABORTED` 或 `TIMEOUT`，业务权限拒绝可返回 `FORBIDDEN`，权限引擎不可用返回 `DEPENDENCY`。[权限裁决指南](../plugins/permissions.md)

## 挂载独立 CLI

`createArgvRouter().bind(command, overrides?)` 用同一次编译生成帮助和派发规则。命令可在定义中声明 `cli`，包含 `routes`、`positionals`、`options` 和 `tail`。省略布局时从输入对象生成长选项。每次挂载返回独立的可释放句柄。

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

`echo hello world` 和 `text echo --text "hello world"` 到达同一 handler。挂载时省略 `cli` 会继承定义的参数布局，提供 `cli` 会整组替换。路径按挂载的 `routes`、定义的 `cli.routes`、命令名依次选择。

## 从登记快照导出契约包

在应用中保存一个普通 Script，使用 `vp exec pluxel script run ./dev/commands.ts` 读取选中实例的快照。远端使用同一命令加 `--endpoint` 和 Management 凭据。运行成功后，结果的 `run.value` 是可保存的 JSON。[运行与目标选择](../development/scripts.md)

```ts no-twoslash
// dev/commands.ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Commands } from '@pluxel/services/control'

export default ((sdk) => sdk.ctx.service(Commands).snapshot()) satisfies Script
```

应用决定选哪些成员以及如何命名。例如下文只把 Notes 节点的 `notes.read` 公开为 `notes().read()`。这份选择可以在调用方离线使用，也可以在服务端针对当前快照重新计算。

```ts no-twoslash
import { comparePluginNodeAddress, type PluginNodeAddress } from '@pluxel/core'
import type { CommandCatalogSnapshot } from '@pluxel/services/commands'

function selectNotes(snapshot: CommandCatalogSnapshot, node: PluginNodeAddress) {
	const selected = snapshot.descriptors.filter(
		(d) => comparePluginNodeAddress(d.node, node) === 0 && d.name === 'notes.read',
	)
	return { notes: Object.fromEntries(selected.map((d) => ['read', d])) }
}
```

在装有 `@pluxel/commands` 与 `capnweb` 的调用方进程，把已选成员写入本地 npm 包。包根导出 `AppCommands` 类型，`./commands.json` 导出公开方法的说明、双向 schema 和 CLI 布局。生成失败时上次完整产物继续可读。

```ts no-twoslash
import { writeCommandPackage } from '@pluxel/commands/sdk'

await writeCommandPackage(selectNotes(snapshot, node), {
	name: '@my-app/commands',
	out: './generated/commands',
})
```

### 提供业务端点

HTTP 集成完成身份认证后，为这个会话构造 target，再交给 Cap’n Web 的 HTTP batch 或 WebSocket 适配器。传入的 `permissionContext` 来自该请求的可信身份。服务端在每次接纳时调用 `current`，此时收窄开放范围也会作用于之前取得的 stub。

```ts no-twoslash
import { createCommandTarget } from '@pluxel/commands/capnweb'

const current = () => selectNotes(directory.snapshot(), node)
const target = createCommandTarget(current, (member, input) =>
	directory.execute(member, input, { permissionContext }),
)
```

### 调用已导出的方法

消费应用安装生成的包与 `capnweb`，向业务端点传入已认证的 `Request`。通过尚未等待的结果投影字段，可以将它直接传给同一 session 的下游方法。上游拒绝会沿依赖传播。

```ts no-twoslash
import type { AppCommands } from '@my-app/commands'
import { newHttpBatchRpcSession } from 'capnweb'

using api = newHttpBatchRpcSession<AppCommands>(request)
using notes = api.notes()
const { text } = await notes.read({ id: 'weekly' })
```

要按领域原因恢复，在 catch 中用 `readCommandFailure(error)`（`@pluxel/commands/capnweb`）读取 `code`、`message` 和对应的 `issues` 或 `reason`。返回 `undefined` 时保留原始 RPC 错误。写入后收到传输错误或 `OUTPUT_ENCODING` 时，先查询业务回执再决定是否重发。

通用 CLI 可用同一份包在离线状态下查看帮助，再向选定的业务端点调用方法。MCP server 也可以读取这份 JSON，选用公开成员作为 tools，并将请求交给对应的原生方法。

```sh
vp exec pluxel cmd --contract @my-app/commands/commands.json --help
vp exec pluxel cmd --contract @my-app/commands/commands.json --endpoint https://app.example/rpc --headers ./headers.json notes read --id weekly
```

CLI 自身的选项放在成员路径前面。可以通过 `--shortcuts ./routes.json` 为 `notes read --id weekly` 增加简写 `note weekly`。用 `--help note` 查看快捷路由的实际参数。程序化 CLI 可从 `@pluxel/commands/capnweb` 导入 `createRemoteCommandCli` 读取同一份清单，更新成员或快捷路由后从 `diagnostics` 读取停用原因。[CLI 集成 API](https://github.com/PluxelJS/pluxel/tree/main/packages/commands#calling-an-exported-command-from-a-cli)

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
