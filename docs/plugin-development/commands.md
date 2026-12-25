---
title: Commands 指令系统
description: 用 PluginRef 声明、绑定与调用插件业务命令，通过传输无关 CommandGateway 暴露 Cap’n Web 单 invoke 网关与 MCP 工具。
---

插件用 `@pluxel/commands/pluxel` 声明和调用业务命令。应用安装 `commands()` 后可用同一份静态契约编译传输无关的 `CommandGateway`，统一提供 Cap’n Web 端点、按需检索与自包含 `.d.ts` 拉取（`catalog`）以及 MCP 工具。独立程序的 argv 路由见 [Commands 包指南](https://github.com/PluxelJS/pluxel/blob/main/packages/commands/README.md)。

## 在 Host 发布业务命令

用 `defineCommandSpec(...)` 声明说明（`description`，以及可选 `title`、`keywords`）、输入、输出、必填行为分级（`annotations: { effect }`）、可选默认 `cli` 布局、领域错误类与可信上下文，再用 `definePluginRef<MyPlugin>()` 和 `definePluginCommands(Ref, tree)` 归属到 Plugin 定义。树可任意嵌套，键使用字母、数字、下划线或连字符。命令 ID 由路径分段用点拼接，例如 `admin.notes.read`。Plugin 或 Part 在 `init()` 中登记实现。应用为每个 Plugin 定义发布一个命令命名空间，登记由默认节点完成。

命令树可以写在本地 Plugin 类前或类后。跨插件共享时，按需[拆出契约入口](./contracts.md#只导入插件契约)。

`defineCommandSpec` 在声明时复制并冻结输入、输出 schema、`keywords`、CLI 布局、注解和领域错误类列表，同时保留函数型 `Text`（`string | ((locale?: string) => string)`）引用待编译或本地展示时求值。CLI 布局、关键词和注解须为 JSON 数据，并在声明时校验（发布命令必须声明 `annotations.effect` 为 `'read' | 'write' | 'destructive'`，且 `'read'` 命令不能声明 `idempotent`）。修改原始数据不会影响已声明的命令。编解码函数、上下文键和错误类保留原有身份。首次描述或登记时才以 `'en'` 求值文案并编译校验器与 CLI 布局。命令叶子的 `definition` 给出插件地址，分组的键都留给命令路径。

```ts no-twoslash
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { TaggedError } from '@pluxel/core/better-result'
import { Type } from '@pluxel/commands/typebox'

class NoteNotFound extends TaggedError('note_not_found')<{
	readonly message: string
	readonly id: string
}> {
	override readonly name = 'NoteNotFound'
	readonly code = 'note_not_found'
}

const NotesRef = definePluginRef<Notes>()

export const noteCommands = definePluginCommands(NotesRef, {
	read: defineCommandSpec({
		title: 'Read shared note',
		description: 'Read a shared note by ID.',
		keywords: ['fetch note'],
		input: Type.Object({ id: Type.String() }),
		output: Type.Object({ text: Type.String() }),
		annotations: { effect: 'read' },
		errors: [NoteNotFound],
	}),
	size: defineCommandSpec({
		description: 'Count characters in a note.',
		input: Type.Object({ text: Type.String() }),
		output: Type.Integer(),
		annotations: { effect: 'read' },
	}),
})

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
```

对于依赖较重或面向跨包消费的插件包，可以把命令树放到独立的纯契约子路径（例如 `src/commands.ts` 导出为 `./commands`）。根入口可以再导出同一对象，只使用命令的调用方直接从子路径导入。[契约入口与加载边界](./contracts.md#只导入插件契约)

```ts no-twoslash
// src/commands.ts 仅通过类型引用插件类
import type { PackageManagerPlugin } from './index.ts'
import { definePluginRef } from '@pluxel/core'
import { defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

const PackageManagerRef = definePluginRef<PackageManagerPlugin>()

export const packageManagerCommands = definePluginCommands(PackageManagerRef, {
	confirm: defineCommandSpec({
		title: 'Confirm package plan',
		description: 'Confirm and publish a prepared plugin installation plan.',
		input: Type.Object({ planId: Type.String() }),
		output: Type.Object({ planId: Type.String(), applied: Type.Boolean() }),
		annotations: { effect: 'write' },
	}),
})
```

可以绑定 `definePluginCommands(...)` 生成的整树、子树或单个定义。`Commands.register(...)` 仅可在 Plugin 或 Part 的 `init()` 窗口内调用（构造期或运行期调用会抛出 `CommandConfigError`）。同一个 Plugin 和它的 Parts 可在初始化时分批登记，各命令 ID 唯一，任一登记失败会回滚该批。`register(...)` 返回 `Disposable`。需要提前撤回时保留并调用 `[Symbol.dispose]()`，已接纳的工作可以结算。插件停止时目录自动撤回本代命令，Host 取消并等待本代在途调用。`@pluxel/commands/pluxel` 同时重导出了 `Result` 与 `AnyTaggedError`，减少跨入口导入。

输入必须为对象 schema，输出可以是任意 JSON schema。无参命令用 `Type.Object({})`，无返回值命令用 `Type.Null()` 并返回 `Result.ok(null)`。对象默认封闭。允许额外字段时写 `Type.Object(properties, { additionalProperties: true })`，带类型的字符串字典用 `Type.Record(Type.String(), valueSchema)`。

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

已知命令直接导入定义。用户从列表选中命令时，把 `directory.snapshot().descriptors` 中选中的条目直接传给 `execute` 或 `capture`，无需重新拼插件地址和名字。目录缺少成员时返回 `CommandNotFoundError`。同一 ID 已换成另一份规格时，持有旧静态定义的调用得到 `PublicationGoneError`。

发布 npm 包并公开静态定义时，把 `@sinclair/typebox` 声明为直接依赖，让生成的声明和调用方引用同一份 schema 类型。

`directory.snapshot()` 返回已提交的 `revision` 和 `descriptors`。`directory.search({ query, locale, limit, filter })` 使用与静态网关相同的四字段 BM25F 词典分词内核检索命令（默认查规范 `'en'` 契约并提供客观匹配统计 `topMatch`，传入 `locale` 时按对应语言展示文本懒建或水合索引）。检索自动结合宿主的 `ctx.runtime.catalog` 与 `ctx.prebuild(CommandSearchPrebuild)` 运行：默认使用原生 `Intl.Segmenter` 词典分词，Node 开放目录宿主可通过 `commands({ tokenizer })` 注入 `@node-rs/jieba` 等分词器；插件包可在 `pluginPackage({ prebuild: [commandsPackagePrebuild()] })` 中产出分词器中立的 `CommandSearchCorpus` 包级片段（`<outDir>/prebuild/manifest.json`），下游应用构建在 `pluxelVite({ target, prebuild: [commandsPrebuild({ tokenizer })] })` 或 `pluxelApplication({ delivery, prebuild: [commandsPrebuild({ tokenizer })] })`（从 `@pluxel/commands/prebuild` 导入）登记贡献器后，直接归并包级片段并在隔离 Worker 中提取剩余本地 `definePluginCommands()` 声明（支持跨模块工厂封装，动态类方法调用 fail-fast 报错）及其 `#i18n` `text(m.key)` 语言集，用应用分词器一次编译为纯 JSON 预分词产物——固定目录宿主（如 Cloudflare Worker、`standalone`）按需惰性解码水合实现零运行时文档分词与零词典包体积，开放目录宿主对未改动的内置插件复用预分词并对动态插件按需分词；独立静态网关也可调用 `precompileManifestSearch(manifest, { tokenizer })` 并传给 `catalog: { precompiled }`。`directory.present(targets, locale?)` 按输入顺序对活跃注册的 `Text` 求值返回本地化 `{ title?, description }`（已撤回或换代返回 `null`）。`directory.subscribe(listener)` 返回取消订阅函数，`#i18n` `text(m.key)` 译文热更变化时推进 `revision` 通知视图刷新，未改译文的普通代码热重载不产生多余修订。`annotations` 声明行为分级 `effect`（`'read' | 'write' | 'destructive'`）、写操作可选 `idempotent` 与可选 `deprecated`。配置控制命令集合时，在 `setup.onConfigUpdate` 中返回 `{ restartRequired: true }`。重启后按新配置登记，目录随整个代提交。

### 延后执行选中的命令

列表、工具选择器或审批队列中，选择和执行可能相隔几分钟。假设用户选中某条命令后，提供方重启并用相同的地址和参数重新登记。调用方需要先决定这次选择是否还有效。

| 调用意图               | 使用方式                                                          | 提供方重启后的行为                                        |
| ---------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- |
| 调用此刻提供服务的成员 | `directory.execute(target, input)`                                | 使用当前实现，已下线时返回 `CommandNotFoundError`         |
| 使用带类型的命令定义   | `directory.execute(def, input)`                                   | 校验规格对象的身份。换了规格会返回 `PublicationGoneError` |
| 只执行选中时的那次登记 | `directory.capture(def \| target)` 后调用 `selected.execute(...)` | 旧引用失效，调用方需要重新选择                            |

沿用上面的 `directory` 和 `noteCommands`。下面的函数在展示确认界面前固定登记，确认后仍通过原强类型引用执行：

```ts no-twoslash
async function readAfterConfirmation(confirm: (description: string) => Promise<boolean>) {
	const captured = directory.capture(noteCommands.read)
	if (captured.isErr()) return captured
	if (!(await confirm(captured.value.descriptor.description))) return
	return await captured.value.execute({ id: 'weekly' })
}
```

`capture` 与 `execute` 接受静态 `CommandDef` 或动态 `CommandTarget`（`{ definition: PluginDefinitionTarget, name }`，可直接传入快照中的 descriptor，或传入插件类、`PluginRef`、`/control` 描述符及纯 `PluginDefinitionAddress`），按调用时刻查找已提交的登记并统一返回 `Result`：未登记返回 `CommandNotFoundError`，静态定义对应的同名命令已换规格返回 `PublicationGoneError`。`captured.value.current` 可用于刷新界面，执行时仍会再次核对私有登记身份。即使新旧契约相同、目录版本没有变化，撤回前的引用也会失效。收到 `PublicationGoneError` 后应提示调用方重新选择，避免把旧确认交给新实现。

引用仅在本进程内使用，不会阻止插件停止，也不会保留调用权限。命令需要的可信上下文和取消信号仍在 `selected.execute(input, call)` 时传入。

### 在多个 Plugin 中复用 Part

`Commands.register()` 只接受归属明确、由 `definePluginCommands(OwnerRef, ...)` 生成的命令定义或子树。跨插件复用同一组命令规格时，先用 `defineCommandSpec` 定义共享的 `healthSpecs`，再由各宿主插件在自己的 `definePluginCommands(OwnerRef, { health: healthSpecs })` 中挂载，并将该归属分支交给 `HealthPart` 在 `init()` 中登记：

```ts no-twoslash
import { BasePlugin, definePluginRef, Plugin, PluginPart } from '@pluxel/core'
import { Commands, defineCommandSpec, definePluginCommands, Result } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'

export const healthSpecs = {
	ping: defineCommandSpec({
		description: 'Check whether the service responds.',
		input: Type.Object({}),
		output: Type.String(),
		annotations: { effect: 'read' },
	}),
}

const WorkerRef = definePluginRef<WorkerPlugin>()
export const workerCommands = definePluginCommands(WorkerRef, {
	health: healthSpecs,
})

export class HealthPart extends PluginPart<WorkerPlugin> {
	protected override init() {
		this.ctx.service(Commands).register(workerCommands.health, { ping: () => Result.ok('pong') })
	}
}

@Plugin()
export class WorkerPlugin extends BasePlugin {
	private readonly health = this.$use.part(HealthPart)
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

在命令静态定义中写 `context: { requestId: requestIdContext }`，处理函数即可读取强类型的 `ctx.requestId`。可信入口用 `requestIdContext.of(requestId)` 构造 `CallContextEntry`，放在调用参数的 `context` 数组中。静态调用可直接传数组字面量，也可复用 `as const` 声明的元组。网关会话和动态地址调用可复用普通条目数组。输入 JSON 只能提供 schema 定义的业务字段。

多个键使用相同值类型时，可用 `defineCallContext<string, 'request.id'>('request.id')` 固定键名的字面量类型，避免静态调用混用这些键。

构造条目和 Host 接纳条目时都会调用 `validate`。`signal(value)` 可将会话或事务自身的取消信号加入本次执行，`bind(value, { signal })` 可使用合成后的信号适配入口值。`mapError(error)` 可将已知异常映射为标准命令错误或该命令声明的领域错误。使用权限上下文时，静态定义引用 `context: { caller: permContext }`，入口向 `context` 数组放入 `permContext.of(caller)`，权限检查由业务方法完成。[报表定义、裁决与可信入口](../plugins/permissions.md#在业务方法中裁决)

静态调用会检查 `{ context }` 是否包含静态声明的每个键。Host 在执行前按键对象验证条目。缺少条目时返回 `ContextRequiredError`，`missing` 包含缺失的键名。处理函数还可用 `ctx.get(key)` 查找入口传入的可选上下文。`signal`、`cli` 和 `get` 由 Host 提供，作为上下文映射的保留属性。

调用参数可带标准 `signal`（超时直接使用 `AbortSignal.timeout(ms)` 或 `AbortSignal.any([signal, AbortSignal.timeout(ms)])`）和本地 CLI 来源 `cli: { raw, route }`。处理函数的 `ctx.signal` 涵盖调用、插件停止和各可信上下文提供的取消。取消返回 `AbortedError`，超时返回 `TimeoutError`。

`commands({ onInvoke })` 报告命令的开始和完成事件。用 `event.invocationId` 配对并发调用，即使同一用户同时执行同一条命令、完成顺序颠倒也能区分。编号只在这次 `commands()` 安装内有效。事件带有插件定义地址和命令名，`get(key)` 读取入口值。完成事件另有 `durationMs` 和 `outcome`，后者为 `'ok'` 或失败的 `_tag`。

### 处理命令失败

进程内命令返回 `Result`。可以用错误类的 `.is(res.error)` 或 `_tag` 分支。静态定义的 `errors: [ProjectNotFound]` 声明可返回的领域 `TaggedError` 类，领域标签使用 `snake_case`，例如 `project_not_found`，其标签会自动排序去重写入描述符和清单的 `errorReasons`。处理函数可直接转发 `Result.err` 中的同一错误实例。普通业务拒绝可用 `new CommandRejectedError({ reason, message, details })`，其中 `details` 可以省略。跨进程边界上，声明式领域错误与普通业务拒绝统一投影为 `CommandRejectedError`。Host 对无效命令输出返回 `OutputEncodingError`，对未声明的领域错误及其他执行异常返回 `InternalCommandError`。[领域错误的返回与处理](./better-result.md#command-指令中的使用)

## 定义静态业务 API 与 CommandGateway

应用用 `defineCommandApi` 组合任意层的公开命令树，各段使用字母、数字、下划线或连字符，每个叶子唯一对应规范点分路径（如 `'admin.notes.read'`、`'measure'`）。同一条 `CommandDef` 不能在同一公开 API 中重复挂载；需要向不同受众隔离可见命令时，分别组合独立的 `defineCommandApi`。

```ts no-twoslash
// app-api.ts
import { defineCommandApi } from '@pluxel/commands/pluxel'
import { noteCommands } from './notes'

export const appApi = defineCommandApi({
	admin: { notes: { read: noteCommands.read } },
	measure: noteCommands.size,
})
```

如需在运行时导入 `appApi` 且不加载插件实现，从插件的纯契约子路径导入命令树。客户端只需类型时，使用 `import type`。

### 提供 Cap’n Web 与 MCP 入口

应用启动时调用 `createCommandGateway(appApi, { catalog: true })`，多个入口共用同一份清单、索引和调用逻辑。省略 `catalog` 时不构建索引。

| 入口      | 调用方式                                                                                             | 返回值                                      |
| --------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 同进程    | `gateway.invoke(directory, path, input, options)`                                                    | `Promise<Result<…>>`，用 `isErr()` 检查失败 |
| Cap’n Web | 为已认证会话创建 `openCapnwebSession`，客户端调用 `rpc.invoke(path, input)`                          | 原生 `RpcPromise`，成功得到输出，失败时拒绝 |
| MCP       | 用 `@pluxel/commands/mcp` 的 `createMcpCommandHandler(gateway, directory)` 创建工具清单和 `callTool` | MCP 工具结果，适配器处理非对象输出          |

同一公开 API 的检索结果不按调用者过滤。业务处理器取得实际资源后，用可信 `caller` 判断权限。需要区分公开范围时，分别组合 `defineCommandApi`。会话选项 `catalog: false` 只关闭发现，知道路径的调用方仍可发起调用。

```ts no-twoslash
import type { CallContextEntry } from '@pluxel/core'
import { createCommandGateway, type Commands } from '@pluxel/commands/pluxel'
import {
	commandDigestHeader,
	openCapnwebSession,
	sanitizeCommandRpcError,
} from '@pluxel/commands/capnweb'
import { newHttpBatchRpcResponse } from 'capnweb'
import { appApi } from './app-api'

const gateway = await createCommandGateway(appApi, { catalog: true })

type Session = {
	readonly signal: AbortSignal
	readonly context: readonly CallContextEntry[]
}

export async function serveCommands(
	request: Request,
	directory: Commands,
	sessions: ReadonlyMap<string, Session>,
): Promise<Response> {
	const session = sessions.get(request.headers.get('Authorization') ?? '')
	if (!session || session.signal.aborted) return new Response(null, { status: 401 })
	const expectedDigest = request.headers.get(commandDigestHeader)
	using target = openCapnwebSession(gateway, directory, {
		context: session.context,
		signal: AbortSignal.any([request.signal, session.signal]),
		...(expectedDigest === null ? {} : { expectedDigest }),
	})
	return await newHttpBatchRpcResponse(request, target, { onSendError: sanitizeCommandRpcError })
}
```

插件尚未登记时调用返回 `CommandNotFoundError`。定义已换代时，持有旧定义的网关返回 `PublicationGoneError`。`expectedDigest` 与 `gateway.manifest.digest` 不匹配时返回带 `expectedDigest` 的 `PublicationGoneError`。会话关闭或 `signal` 触发时取消该会话的在途调用。

### 调用已导出的命令

已知路径时直接调用。下例在一次 HTTP POST 中读笔记并计算长度。`note.text` 是对远端结果字段的引用。读取失败时，后续命令不会执行。

```ts no-twoslash
import type { appApi } from './app-api'
import {
	createCommandClient,
	readCommandFailure,
	type CommandGatewayRpc,
} from '@pluxel/commands/capnweb'
import { newHttpBatchRpcSession } from 'capnweb'

using rpc = createCommandClient<typeof appApi>(newHttpBatchRpcSession<CommandGatewayRpc>(request))
const read = 'admin.notes.read'
try {
	using note = rpc.invoke(read, { id: 'weekly' })
	console.log(await rpc.invoke('measure', { text: note.text }))
} catch (error) {
	const failure = readCommandFailure(error)
	if (
		failure?.path !== read ||
		failure._tag !== 'CommandRejectedError' ||
		failure.reason !== 'note_not_found'
	)
		throw error
	console.log(failure.message)
}
```

`createCommandClient<typeof appApi>(stub)` 返回原 `RpcStub`，保留字段投影、远程数组 `.map()` 和释放语义。只给一个引用加 `using`，独立持有时用 `dup()`。路径和参数从 `appApi` 推导，能否访问 `catalog` 由传入的会话类型决定。类型声明不会协商或开启远端能力。

需要根据远程状态决定如何写入时，优先调用能在服务端检查状态、裁决权限并执行写入的业务命令。`if (note)` 只会检查本地代理。确实需要用户选择时，先等待必要结果，再发起新一批调用。一个 HTTP batch 不提供事务或自动回滚。

网关匹配到命令后，失败对象的 `path` 为该命令的公开路径。上例即使在等待 `measure` 时收到拒绝，也能通过 `failure.path` 知道读取失败。目录查询、未匹配的路径和会话接纳前的失败没有这个字段。无法识别的传输异常会让 `readCommandFailure` 返回 `undefined`。写入后收到传输错误或 `OutputEncodingError` 时，先查询业务回执再决定是否重发。

声明式领域错误与普通业务拒绝都使用 `CommandRejectedError`，携带 `reason`、公开 `message` 和可选 JSON `details`。原先给 `readCommandFailure` 传错误泛型的调用改用 `readCommandFailure(error)`。读取领域字段前校验 `details` 的结构。`CommandApiErrors<typeof appApi>` 可在编写测试时检查各路径声明的错误形状。

### 按需发现命令

| 已知信息             | 选择                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 只有任务描述或分组   | `catalog.search({ query, prefix, limit, includeDetails })` 返回 `items` 和 `hasMore`。分组按完整路径段匹配，前几项可附带 `command` 详情 |
| 已有路径             | `catalog.get({ paths })` 按输入顺序逐项返回 `ok`、`not_found` 或 `too_large`                                                            |
| 需要 TypeScript 类型 | `catalog.declarations({ paths })` 返回端点的 `digest` 和声明源码，省略参数取得整个端点的声明                                            |
| 需要离线清单         | `catalog.manifest()` 导出完整清单                                                                                                       |

搜索使用四字段 BM25F 内核匹配路径、`title` 与 `keywords`、`description` 及 `inputSchema` 顶层属性名，自动剔除英文查询停用词并支持保守英文名词单数化。依次优先唯一精确标识命中、实词覆盖数、精确短语级别（完整路径 > 末段 > 完整 `title` 或单条完整 `keyword` 短语）、BM25F 相关性得分、汉字单字回退与稳定路径顺序。给命令补充英文同义词或惯用短语时写在顶层 `keywords`（例如 `keywords: ['delete term', 'uninstall']`）。关键词只影响发现，调用仍使用返回的 `path`。

一个 HTTP batch 会话只发一批请求。独立操作在第一次等待前一起发起。下面在补取已知路径的同时搜索其他命令。需要根据结果选择下一步时，用新会话发送下一批。

```ts no-twoslash
import type { CommandGatewayCatalogRpc } from '@pluxel/commands/capnweb'
import { newHttpBatchRpcSession } from 'capnweb'

using rpc = newHttpBatchRpcSession<CommandGatewayCatalogRpc>(request)
const [matches, details] = await Promise.all([
	rpc.catalog.search({ query: '笔记 长度', limit: 5, includeDetails: 2 }),
	rpc.catalog.get({ paths: ['admin.notes.read'] }),
])
for (const item of details) {
	if (item.status === 'ok') console.log(item.command.inputSchema)
	else console.log(item.path, item.status)
}
console.log(matches.items.map((item) => item.path))
```

只安装 `capnweb` 的外部工程也可以声明自己要用的发现方法，按需取得自包含的 `.d.ts`。生成的 `CommandClient` 类型只依赖 `capnweb`。

```ts no-twoslash
import { newHttpBatchRpcSession, type RpcTarget } from 'capnweb'

type Endpoint = RpcTarget & {
	readonly catalog: RpcTarget & {
		declarations(options?: { paths: string[] }): { digest: string; declarations: string }
	}
}

using rpc = newHttpBatchRpcSession<Endpoint>(request)
const { digest, declarations } = await rpc.catalog.declarations({
	paths: ['admin.notes.read', 'measure'],
})
```

网关可用 `catalog: { maxSearchLimit, defaultSearchLimit, maxQueryLength, maxGetPaths, maxResponseBytes }` 调整预算。默认搜索 10 条，最多 50 条，查询长度上限 256，每次最多指定 50 个路径。调低上限时，默认条数自动取较小值。显式指定的默认条数超过上限会在启动时报错。

`maxResponseBytes` 默认 256 KiB，按搜索或精确查询结果的 UTF-8 JSON 大小、声明源码的 UTF-8 大小计算。搜索会省略放不下的详情或缩短结果页。精确查询保留每个路径的状态。连首条摘要或所有状态都放不下，或声明过大时，返回 `response_too_large`。完整清单导出不受该预算限制。

离线清单 `commands.json`（v6）包含点分 `path`、可选 `title`、`description`、可选 `keywords`、输入输出 schema、CLI 布局、必填 `annotations`（含纳入契约哈希的 `effect`）、必需上下文名、`errorReasons` 与 `contractHash`。可从 `@pluxel/commands/manifest` 用 `createCommandManifest`、`readCommandManifest`、`diffCommandManifests` 与 `renderCommandDeclarations` 校验、比较或离线渲染声明。

程序化远程 CLI 可使用 `@pluxel/commands/capnweb` 的 `createRemoteCommandCli(manifest.commands, options)` 与 `discoverCommandManifest(connection)`，用 `match.invoke(connection)` 经 `rpc.invoke(path, candidate)` 调用。

## 向 Chimel 机器人提供聊天命令

在 Chimel 应用中，插件在 `init(setup: PluginInit)` 用 `setup.attachTo` 向机器人登记。下面的命令接受 `/echo hello`，也接受平台传来的 `{ route: 'echo', input: { text: 'hello' } }`。两种入口共用 schema 和回复逻辑。

```ts no-twoslash
import { defineChatCommand } from '@chimel/commands'
import type { ChimelHubPlugin } from '@chimel/core'
import { Type } from '@pluxel/commands/typebox'
import { BasePlugin, definePluginRef, Plugin, type PluginInit } from '@pluxel/core'

const Chat = definePluginRef<ChimelHubPlugin>()

@Plugin()
export class EchoPlugin extends BasePlugin {
	protected override init(setup: PluginInit) {
		const echo = defineChatCommand({
			name: 'echo',
			description: '回复一段文本',
			input: Type.Object({ text: Type.String() }),
			cli: { positionals: ['text'] },
			execute: ({ text }, chat) => chat.reply(text),
		})
		setup.attachTo(Chat, (bot) => bot.registerCommands(echo))
	}
}
```

`chat.permissionContext` 来自适配器确认的消息身份，`chat.reply()` 自动携带消息 ID 和取消信号。同一次 `bot.registerCommands(echo, ...others)` 整批注册或回滚。机器人配置按贡献节点和成员名覆盖路径、帮助说明或参数布局。任一方停止时，Core 取消在途调用并等待已接纳的回复结算。[Chimel 的配置与沙盒验收](https://github.com/PluxelJS/chimel/blob/main/docs/architecture.md#聊天命令)

已经发布到 Host 的业务命令可用 `projectChatCommand(commands, definition, { chimel, reply })` 挂到聊天目录。定义声明 `context: { caller: permContext }`，投影将当前消息选定的主体作为可信调用上下文传给 `Commands.execute()`。业务处理器仍要用 `ctx.caller` 校验动作和目标资源，让其他入口也遵守相同的权限规则。插件实例的 `this.ctx.caller` 用于追踪调用插件的生命周期。聊天目录的 `chimel.permission` 负责来源会话准入。
