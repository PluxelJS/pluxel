---
title: Commands 指令系统
description: 在插件节点登记命令，读取运行实例的快照，生成具名 Cap’n Web 契约包，或向独立 CLI 和 Chimel 机器人挂载命令。
---

| 你要做什么               | 入口                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 在插件节点发布业务命令   | Plugin 或 Part 的 `init()` 调用 `ctx.service(Commands).register({ name, description, input, output, execute })`。[登记与撤回](#在-host-发布业务命令)                                        |
| 在进程内调用             | 普通成员可用 `handle.execute(input)` 或 `commands.execute({ node, name }, input)`。需要身份时通过 `bindCommandCaller` 调用。                                                                |
| 编写独立 CLI             | `defineCommand({ … })` 可选填 `cli`，`router.bind(command, overrides?)` 挂载并生成帮助。[参数与覆盖](#挂载独立-cli)                                                                         |
| 为聊天机器人提供命令     | `defineChatCommand(…)` 定义，`bot.register(command)` 接入选中的机器人。[Chimel 示例](#向-chimel-机器人提供聊天命令)                                                                         |
| 获取运行实例已登记的命令 | `pluxel agent run-script ./dev/commands.ts` 选择目标，脚本返回 `sdk.ctx.service(Commands).snapshot()`。[实例选择与回执](../development/scripts.md)                                          |
| 导出类型包与业务端点     | 用同一份显式选择调用 `writeCommandPackage(members, { name, out })` 生成包，服务端用 `compileCommandExports(members)` 编译后为已认证会话打开 target。[从快照到契约包](#从登记快照导出契约包) |
| 从外部调用               | 消费方导入包里的 `AppCommands`，使用 `api.notes.read({ id })`。终端可用 `pluxel cmd` 加载包内清单。[RPC 与 CLI 示例](#调用已导出的方法)                                                     |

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

Plugin 或 Part 在 `init()` 中登记成员。普通命令提供 `execute`，调用时传节点、名称和业务输入。下面的命令只使用笔记 ID。

```ts no-twoslash
import { Commands } from '@pluxel/services/commands'
import { Result } from '@pluxel/commands'
import { obj, Type } from '@pluxel/commands/typebox'

const directory = this.ctx.service(Commands)
const readNote = directory.register({
	name: 'notes.read',
	description: '读取共享笔记',
	input: obj({ id: Type.String() }),
	output: obj({ text: Type.String() }),
	execute: ({ id }) => Result.ok({ text: this.store.read(id) }),
})

// 插件启动并提交后
const result = await readNote.execute({ id: 'weekly' })
if (result.isErr()) return result.error
return result.value.text
```

需要调用者身份来选择数据时，登记 `executeAs(subjectKey, input, run)`。需要权限引擎裁决时，登记 `operation: perm.protect({ action, scope, execute })`。三种登记互斥。保护操作可以同时提供给插件直接调用；其业务结果符合命令输出和错误协议时可以直接发布。有领域差异时再用 `mapResult` 转换结果。项目维度从解码后的必填顶层输入字段取得，入口提供的频道等维度继续参与同一决策。[报表登记与直接调用](../plugins/permissions.md#在业务方法中裁决)

```ts no-twoslash
import { bindCommandCaller, createContext } from '@pluxel/services/permissions'

// 入口取得并验证作业主体后，可复用这个调用函数。
const invoke = bindCommandCaller(directory, createContext('job:reports'))
const result = await invoke(
	{ node: Reports.nodeAddress(), name: 'report.export' },
	{ project: 'A' },
)
if (result.isErr()) return result.error
return result.value
```

绑定同步返回执行函数，只保存入口确认的主体和基础维度。每次执行动态查找当前登记、获取所属插件代的调用 lease、校验输入并合成取消信号。受保护操作等待本次权限视图，进入业务函数前同步检查动作和视图有效性。撤权后的下一次调用会重新裁决。已经开始的写操作遵循自己的提交和取消协议。

两类需要主体的成员在未绑定调用时返回 `CALLER_REQUIRED`，权限拒绝返回 `FORBIDDEN`，权限服务故障或视图失效返回 `DEPENDENCY`。两者的登记回执只提供描述与撤回。普通命令的登记句柄另有类型化 `execute(input, run?)`，固定本次登记；撤回后返回 `PUBLICATION_GONE`。动态查找已撤回成员返回 `COMMAND_NOT_FOUND`。输出校验失败返回 `OUTPUT_ENCODING`。

Host 的可选调用参数支持 `signal`、`deadlineMs`、`meta` 和本地 CLI 的 `cli: { raw, route }`。handler 收到的 `run.signal` 涵盖调用、已绑定身份、截止时间和插件停止。取消返回 `ABORTED` 或 `TIMEOUT`。调用主体只能由可信入口绑定。`commands({ onInvoke })` 报告节点、成员、开始、结算和耗时，绑定身份时还会报告 `subjectKey`。

`directory.snapshot()` 返回已提交的 `revision` 与 `descriptors`，`directory.subscribe(listener)` 返回取消订阅函数。描述的 `access.kind` 分别为 `plain`、`caller`、`permission`。最后一种还给出动作定义、动作名和已声明的资源字段。独立于 Host 构造的导出描述可以省略 `access`，此时清单未声明保护方式。端点决定各受众可见的成员。`annotations` 的读写、幂等和弃用提示用于展示。`REJECTED` 的公开 `details` 用 `rejectionDetails` 声明并校验。

配置控制命令集合时，在 `configs.onUpdate` 中返回 `{ restartRequired: true }`。保存报告提示重启该节点。换代时按新配置重新执行 `init()`，目录随整个代提交。[权限裁决指南](../plugins/permissions.md)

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

## 从登记快照导出契约包

在应用中保存一个普通 Script，使用 `vp exec pluxel agent run-script ./dev/commands.ts` 读取选中实例的快照。远端使用同一命令加 `--endpoint` 和 Management 凭据。运行成功后，结果的 `run.value` 是可保存的 JSON。[运行与目标选择](../development/scripts.md)

```ts no-twoslash
// dev/commands.ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Commands } from '@pluxel/services/control'

export default ((sdk) => sdk.ctx.service(Commands).snapshot()) satisfies Script
```

应用决定开放范围与公共名称。下例把 Notes 节点的 `notes.read` 公开为 `notes.read()`。同一规则可用于离线生成或接纳时按会话缩小范围。用 `forksOf` 和 `groupPrefix` 可以按 fork ID 命名。所有命令的开放要求显式使用 `members: '*'`。

```ts no-twoslash
import { selectCommandExports } from '@pluxel/services/commands'

const reader = [{ node, group: 'notes', members: { read: 'notes.read' } }]
const rules = {
	reader,
	operator: [
		...reader,
		{ node: packageNode, group: 'packages', members: { install: 'package.install' } },
	],
}
const members = selectCommandExports(snapshot, rules.reader)
```

在装有 `@pluxel/commands` 与 `capnweb` 的调用方进程，把已选成员写入本地 npm 包。包根导出 `AppCommands` 类型。`./commands.json` 提供 `schemaVersion`、整份契约的 `digest` 和每个成员的 `contractHash`、说明、双向 schema 与 CLI 布局。清单版本为 2，接入时用当前导出规则重新生成契约包。契约摘要包含访问要求。发布前的校验失败保留上次完整产物。

```ts no-twoslash
import { writeCommandPackage } from '@pluxel/commands/sdk'

await writeCommandPackage(members, {
	name: '@my-app/commands',
	out: './generated/commands',
})
```

### 提供业务端点

从已提交的成员选择编译发布。目录 revision 变化后更新该发布，之后的新会话使用新发布。旧会话每次接纳都根据当前范围核对，撤回及不兼容的变更立即生效，新增方法通过新会话取得。

```ts no-twoslash
import {
	compileCommandExports,
	commandDigestHeader,
	sanitizeCommandRpcError,
} from '@pluxel/commands/capnweb'
import { newHttpBatchRpcResponse } from 'capnweb'
import { bindCommandCaller, createContext } from '@pluxel/services/permissions'

const scheme = 'Bearer'
const exportsFor = (audience: keyof typeof rules) =>
	selectCommandExports(directory.snapshot(), rules[audience])
const publication = await compileCommandExports(exportsFor('operator'), { discovery: true })

// 每个请求按部署方的服务端会话表查身份和受众规则。
const header = request.headers.get('Authorization')
const token = header?.startsWith(scheme + ' ') ? header.slice(scheme.length + 1) : undefined
const session = token && sessions.get(token)
if (!session) return new Response(null, { status: 401 })
// 认证服务撤销会话时中止 session.signal，请求断开使用 request.signal。
const caller = createContext(session.subjectKey, { signal: session.signal })
using target = publication.openSession(bindCommandCaller(directory, caller), {
	current: () => (sessions.get(token) === session ? exportsFor(session.audience) : {}),
	signal: request.signal,
	expectedDigest: request.headers.get(commandDigestHeader) ?? undefined,
})
return await newHttpBatchRpcResponse(request, target, { onSendError: sanitizeCommandRpcError })
```

示例在业务端点启用 `describeCommands()`。它只公开当前会话允许调用的方法，沿用相同的认证与授权范围。配置 `expectedDigest` 后，摘要不匹配会返回带 `expectedDigest` 的 `PUBLICATION_GONE`。使用 `@pluxel/commands/sdk` 的 `readCommandManifest` 和 `diffCommandExports(previous, next)` 在部署前检查。新增方法和描述变更兼容，移除方法、变更 schema 或访问要求按破坏性处理。部署可将同一认证方式和指定受众的实际清单一起交付审阅，例如：

```ts no-twoslash
import { createCommandManifest } from '@pluxel/commands/sdk'

const audience = 'reader'
const review = {
	authentication: scheme,
	audience,
	manifest: await createCommandManifest(exportsFor(audience)),
}
```

审阅结果中的成员、动作和资源字段来自该受众实际使用的导出函数。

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

要按领域原因恢复，在 catch 中用 `readCommandFailure(error)`（`@pluxel/commands/capnweb`）读取 `code`、`message` 和对应的 `issues` 或 `reason`。返回 `undefined` 时保留原始 RPC 错误。写入后收到传输错误或 `OUTPUT_ENCODING` 时，先查询业务回执再决定是否重发。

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
