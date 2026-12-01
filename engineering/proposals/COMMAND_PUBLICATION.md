# 一条标准命令怎样交付给 CLI 和 agent

天气插件在自己的 `init()` 中声明 `forecast` 的输入、输出和执行函数。Host 接纳这一代后，CLI 和 agent 从同一个目录发现它，并用同一个网关调用。聊天里的 `/weather` 由 Chimel 接纳消息，调用同一个天气业务方法。以下是重构后的目标契约。 [当前实现与底层接口](../COMMANDS.md)

| 使用场景           | 入口                                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------------------------- |
| 插件发布业务命令   | `this.ctx.service(Commands).register(definition)`                                                               |
| 进程内消费业务命令 | 从 `snapshot()` 发现，以 `execute({ node, name }, input, context)` 调用。发布者也可使用固定本次登记的类型化句柄 |
| 独立 CLI           | `defineCommand(definition)` 后由 `router.bind(command, overrides?)` 挂载                                        |
| 外部 CLI 和 agent  | `catalog()` 取得描述、JSON Schema 和引用，再用 `invoke(ref, input)` 调用                                        |
| 聊天               | `defineChatCommand(definition)` 后由 `bot.register(definition)` 接入选定的机器人                                |
| 宿主治理           | Management 和 Agent SDK 的节点状态、启停及部署策略接口                                                          |

## 插件发布一条命令

```ts
import { Result } from '@pluxel/commands'
import { obj, Type } from '@pluxel/commands/typebox'
import { Commands } from '@pluxel/services/commands'

const City = Type.Union([Type.Literal('上海'), Type.Literal('海口')])

// Weather.init()。forecast 使用本代插件的数据源和缓存。
if (this.config.forecastEnabled) {
	this.ctx.service(Commands).register({
		name: 'forecast',
		description: '查询城市气温。',
		input: obj({ city: City }),
		output: obj({ city: City, temperatureC: Type.Number({ description: '摄氏温度' }) }),
		execute: async ({ city }, { signal }) => {
			const report = await this.forecast(city, signal)
			if (report.isErr()) return Result.err({ code: 'DEPENDENCY', message: '天气源不可用' })
			return Result.ok({ city, temperatureC: report.value.temperatureC })
		},
	})
}
```

`Commands.register` 在所属代的 `init()` 中接收定义。它从调用方取得节点与代际，从 `input` 推导解码后的 handler 入参，从 `output` 推导成功值。登记返回类型化的 `execute` 和 `dispose`。作者可以使用初始化时才取得的名字。名字在同一节点内唯一，每个 fork 各自发布。命令可声明可选的 `cli`。 [现有注册位置](../../packages/services/src/commands/service.ts) · [预报 CLI](#普通-cli-如何配置)

业务发布必填 `output`。纯副作用成功返回 `Result.ok(null)`，对应 `output: Type.Null()`。独立 `defineCommand` 从 handler 推导返回类型。业务命令在 owner 的执行保护内校验成功值并将它复制为可独立交付的 JSON 数据。输入 codec 可以把 wire 值解码成服务端专用类型，handler 则按输出 schema 交付 wire 值。

首版的入参是对象。wire 支持字符串、布尔值、有限数字、字面量、`null`、可选字段、数组、对象及这些结构的联合。登记导出自包含的 JSON Schema，校验引用与协议支持的结构。保真和字段投影的限制在同一边界报告，例如输出属性 `then`、`map` 与 `RpcPromise` 成员冲突。动态值在执行后校验，诊断能定位节点、命令与字段路径。 [输入与 wire 类型](../../packages/commands/src/types.ts) · [Cap’n Web 字段投影](https://capnweb.com/concepts/promises/)

## 目录、代际和权限

`commands()` 安装节点业务目录。初始化登记先暂存，Core 提交成功的 generation 时一起发布并打开登记的调用接纳。初始化失败或超时的登记随该代回收。停止或替换先关闭旧代接纳，取消在途调用并等待结算，再由 Core 提交更新目录。手动 `dispose()` 移出本次登记并关闭新接纳，已接纳调用继续结算。旧句柄固定原登记，失效后返回 `PUBLICATION_GONE`。 [Core 提交时序](../CORE_LIFECYCLE_SEMANTICS.md#transition-边界)

`snapshot()` 返回当前已提交的 `{ revision, descriptors }`。各描述包含规范节点地址、成员名及公开契约。进程内按当前目录调用使用节点地址和成员名，例如 `commands.execute({ node: Weather.nodeAddress('east'), name: 'forecast' }, { city: '上海' }, { permissionContext })`。这个调用和本代句柄共用登记的接纳与执行。配置变更引起的换代按新一代的登记刷新目录。

Host 持有网关的部署配置，按需把业务 target 接到选定的 HTTP batch 或 WebSocket 入口。入口认证给每个会话绑定 `Perm.Context`。网关从已提交目录与部署配置推导开放成员和有效 CLI 路由。进程内目录由 `commands()` 独立提供。 [系统能力归属](../PLUGIN_SYSTEM.md#能力归属边界)

Chimel、网关和调度器用 `createContext` 从已验证事件、会话或作业账号构造身份。执行边界合并入口取消、截止时间和 owner 撤回，handler 的 `signal` 和 `permissionContext.signal` 使用同一个信号。handler 将权限上下文传给业务方法，由业务方法裁决。比如导出命令已对两位调用者开放，`Reports.exportDetails(project, permissionContext)` 仍可只允许其中一位读取明细。相同的目录描述适用于两人。 [从可信入口传入身份](../../docs/plugins/permissions.md#从可信入口传入身份) · [业务权限判定](../../docs/plugins/permissions.md#在业务方法中裁决)

## 业务 RPC 只需发现与调用

Cap’n Web target 只有两个方法。成员名和路由作为数据交付，HTTP batch 与 WebSocket 使用同一个协议。调用方只需要认证会话和 `CommandGateway` 的固定契约。

| 方法                 | 请求与返回                                                                                                                                                                                                                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog()`          | 返回 `{ version, revision, members, shortcuts }`，首版为 `version: 1`。成员包含 `node`（部署名）、`name`、`description`、`inputSchema`、`outputSchema`、可选的 `cli` 参数布局及 `ref`。快捷路由包含 `route`、目标 `ref` 和可选的 `description`、`cli` 覆盖。成员和路由来自本会话开放范围内已提交的业务目录 |
| `invoke(ref, input)` | 当前会话身份与开放配置、wire 契约、代际接纳在同一个目录项上核对。成功值是已校验的 JSON，命令失败以 RPC 拒绝交付                                                                                                                                                                                            |

`ref` 是调用方直接回传的字符串，编码协议版本、规范节点地址、成员名和 wire 契约标识。契约标识取自规范化的输入、输出校验 schema 及输入默认值。描述、示例及 CLI 布局随目录修订更新。字符串 codec 的公开语法发生破坏性变化、且校验 schema 无法表达时，以新成员名发布。新请求可进入相同地址、相同契约的新一代，已接纳请求固定在原代。持有引用的请求仍以本次接纳时的开放范围为准。

| 失败情形                                    | 含义与调用方动作                                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `COMMAND_NOT_FOUND`                         | 引用无效或目标未开放给当前主体。使用本会话的目录定位成员                                                             |
| `PUBLICATION_GONE`                          | 已开放的目标正在停止、已经撤回或 wire 契约变化。网关在接纳前拒绝这次调用，调用方可以重新发现                         |
| `INPUT_VALIDATION`、`FORBIDDEN`、`REJECTED` | 按字段问题修正输入、按业务权限处理拒绝，或按公开领域原因分支                                                         |
| `OUTPUT_ENCODING`                           | handler 已产生结果，网关无法交付该值。写操作按已可访问的领域回执或状态查询核对实际影响，查询证据不足时报告结果待确认 |

插件和本地句柄使用 `Result`。handler 的 `Result.err` 表达领域拒绝、权限或依赖失败，接纳、校验和编码错误由执行边界产生。网关把公开的 `CapnwebCommandFailure` 附在 RPC `Error` 的可枚举 `commandFailure` 字段。客户端用 `readCommandFailure(error)` 校验并得到判别联合，`undefined` 表示按原始 RPC 错误处理。失败投影包含 `code` 和公开 `message`，`REJECTED` 附 `reason`，`INPUT_VALIDATION` 附 `issues`。私有诊断由服务端保留。 [现有失败投影](../../packages/commands/src/adapters/capnweb.ts) · [Cap’n Web 错误协议](https://capnweb.com/reference/protocol/#error)

Cap’n Web 把同一会话中引用的上游结果解析为下游输入。上游拒绝沿引用传递，依赖它的 handler 进入次数为零。批次中每次接纳独立裁决、执行和结算。写请求中断、超时或结果丢失后，按领域证据核对已经交付的调用。SDK 同步只更新调用引用，下一次发送由调用方决定。 [Cap’n Web HTTP batch](https://capnweb.com/transports/http-batch/)

`package.prepare` 交付可审核计划，无计划时返回 `REJECTED / prepare_failed` 和可展示的诊断。计划、确认、安装和卸载使用本代的 `ManagedPackageStore`。调用者审核计划后发起 `package.confirm`，确认与变更返回逐项回执，表达部分成功。若确认的返回丢失，可在有权限的管理入口查询当前安装与发布状态。 [包管理发布者](../../plugins/package-manager/src/index.ts) · [包管理回执和状态](../../plugins/package-manager/src/contracts.ts)

## agent 如何发现命令和取得 SDK

目录描述直接给出 agent 需要的输入和输出。比如 `forecast` 的 `inputSchema` 要求 `city`，`outputSchema` 描述摄氏气温 `temperatureC`。调用方从 `catalog()` 选中该项就可以发出 `invoke(forecast.ref, { city: '上海' })`。工具运行器从同一目录生成工具描述，并把工具调用绑定到相应引用。使用 MCP 时由接入方把这些描述和调用接到原生 Tool 接口。

需要静态类型的消费方可同步目录快照，导出具名调用。

```ts
import { newHttpBatchRpcSession } from 'capnweb'
import type { CommandGateway } from '@pluxel/commands/capnweb'
import { writeCommandSdk } from '@pluxel/commands/sdk'

export async function sync(request: Request, outDir: string) {
	using rpc = newHttpBatchRpcSession<CommandGateway>(request)
	await writeCommandSdk(await rpc.catalog(), outDir)
}
```

`writeCommandSdk` 保存目录 JSON，生成 `commands.mjs` 和 `commands.d.mts`。生成的 `bindCommands(rpc)` 以部署名和成员名组织调用，按快照绑定 `ref`。成员函数直接返回 `rpc.invoke(ref, input)` 的原生 `RpcPromise`。声明从 schema 推导 wire 输入、成功值及同会话可投影的输入类型。成员名保留原拼写，带点或与继承属性同名时也能用括号访问。

同步与离线生成使用相同的目录 JSON。生成器验证它支持的协议和 schema，失败时保留上一套完整产物。Host 的登记校验依据业务 wire 协议。 [现有声明交付机制](../PLUGIN_CONTROL.md) · [Cap’n Web `RpcPromise`](https://capnweb.com/concepts/promises/)

## 外部 agent 连续调用三条命令

地点解析、天气预报和行李建议都采用标准业务发布。地点解析成功返回 `{ city }`，预报接受同一 `City`，行李建议接受 `{ temperatureC }` 并返回 `{ item }`。已取得引用的调用方只用一个 HTTP POST 传递两次中间字段并取得最终建议。

```ts
import { newHttpBatchRpcSession } from 'capnweb'
import { readCommandFailure, type CommandGateway } from '@pluxel/commands/capnweb'
import { bindCommands } from './generated/commands.mjs'

export async function packingAdvice(request: Request, query: string) {
	using rpc = newHttpBatchRpcSession<CommandGateway>(request)
	const api = bindCommands(rpc)
	try {
		using place = api.places.resolve({ query })
		using report = api.weather.forecast({ city: place.city })
		const advice = await api.packing.recommend({ temperatureC: report.temperatureC })
		return advice.item
	} catch (error) {
		const failure = readCommandFailure(error)
		if (failure?.code === 'REJECTED' && failure.reason === 'unknown_place') return null
		throw error
	}
}
```

首次在 HTTP 上发现并调用需要两个批次。要看实际结果再决策时，例如审核安装计划，客户端先等待结果，再在当前 WebSocket 会话或新 HTTP 批次发起调用。 [Cap’n Web 流水线](https://capnweb.com/concepts/promises/) · [HTTP 批次寿命](https://capnweb.com/transports/http-batch/#when-the-batch-is-sent)

仓库实验验证一个 POST 串起三个命令、上游拒绝时依赖 handler 跳过，以及 WebSocket 会话中的客户端分支。实验使用独立 target，端到端验收再通过下面的真实 Host 目录和固定网关协议跑同一任务。 [可运行实验](../experiments/command-pipeline.mjs)

```sh
vp run @pluxel/commands#compile
vp exec node engineering/experiments/command-pipeline.mjs
```

## 普通 CLI 如何配置

`pluxel cmd <部署节点> <命令> [参数]` 是规范命令行。省略 `cli` 时从输入 schema 生成长选项，例如 `pluxel cmd weather forecast --city 上海`。帮助使用字段说明、必填性及枚举。标量数组可重复提供选项，复杂字段默认用 JSON。默认 flag 名冲突时，诊断指向字段，作者可以用 `options` 给出明确名称。

标准命令与 ChatCommand 都在自己的定义中使用可选的 `cli`。它用已有的 `ArgvBinding` 表达能力，内容可随定义冻结并序列化。独立 CLI、远程 CLI 和聊天文本共用编译器与参数语法。

| 字段          | 用法                                                                                  |
| ------------- | ------------------------------------------------------------------------------------- |
| `routes`      | 独立 router 和机器人挂载的默认路径及别名。支持多词，首项用于帮助                      |
| `options`     | 长选项名、长短别名、字段说明及显式 `format: 'json'`                                   |
| `positionals` | 位置字段顺序，支持显式显示名和 JSON 格式                                              |
| `tail`        | `{ mode: 'text' \| 'json', key, placeholder? }`。将剩余文本或一个 JSON 值交给指定字段 |

声明 `cli: { positionals: ['city'] }` 后，规范调用可写为 `pluxel cmd weather forecast 上海`。未被位置或尾参消费的字段仍生成选项，支持布尔开关、长短别名、重复选项和 `--`。参数解析失败为 `ARGUMENT_SYNTAX`，入参 codec 的拒绝为 `INPUT_VALIDATION`。 [现有 argv 编译器](../../packages/commands/src/argv/compile.ts)

Parsebox 表达式仍由输入 codec 拥有。用 `Type.Transform(Type.String(...)).Decode(...)` 描述和解码 `filter`，CLI 默认接受 `pluxel cmd players search --filter 'level >= 3'`。声明 `cli: { tail: { mode: 'text', key: 'filter' } }` 后，也可写 `pluxel cmd players search 'level >= 3'`。帮助和 agent 目录都使用该 wire 字段的语法说明和示例。 [现有 Parsebox 示例](../../docs/plugin-development/commands.md#用-parsebox-解析文本语法)

### 挂载如何覆盖

独立 CLI 直接 `router.bind(command)`。省略 `routes` 时采用定义的默认路由，再回落到命令名。装配可只覆盖 `routes`、`description` 或 `cli`。覆盖 `cli` 时整组替换 `options`、`positionals`、`tail`，空对象恢复自动生成 flag。帮助和派发使用同一份编译结果。挂载句柄只撤回自己的路由，命令执行仍使用原定义的身份和校验。

例如，两个 `defineCommand` 得到的命令都叫 `forecast`，用不同路由挂在同一个 router 上。

```ts
import { createArgvRouter } from '@pluxel/commands/argv'

const router = createArgvRouter()
using weatherBinding = router.bind(weatherForecast, {
	routes: ['weather forecast'],
	cli: { positionals: ['city'] },
})
using billingBinding = router.bind(billingForecast, {
	routes: ['billing forecast'],
	description: '预测账单金额。',
})
```

### Host 怎样开放命令与快捷路由

Host 装配网关时提供部署名、规范节点地址和开放范围。一条规范节点地址对应一个部署名。`subjects` 使用认证创建的 `Perm.Context.subjectKey`，`members` 是明确的成员列表，或显式用 `'*'` 开放该节点发布的全部成员，包含未来新增的成员。目录与调用共用这份开放范围。 [主体键](../../docs/plugins/permissions.md#从可信入口传入身份)

```ts
const deployment = {
	nodes: {
		weather: {
			address: Weather.nodeAddress('east'),
			subjects: ['agent:forecast-worker'],
			members: ['forecast'],
		},
	},
	shortcuts: [{ route: 'wx', node: 'weather', name: 'forecast' }],
}
```

上例中 `pluxel cmd weather forecast 上海` 是规范调用，`pluxel cmd wx 上海` 是部署快捷路由。规范路径的首词由已配置的部署节点名占用，次词选该节点的成员，其余词交给参数解析。快捷路由以其他词开头，彼此之间用最长前缀匹配。节点停机时，其首词依然保留，CLI 从本次目录报告找不到该成员。比如 `reports export csv` 始终把 `csv` 当作 `export` 的参数。将预览挂成 `rpt export csv` 可保留多词快捷语法。

远端路径由规范地址与显式快捷配置决定，作者的 `cli` 提供参数布局。CLI 从 `catalog()` 的同一修订编译帮助与派发，解析完成后把 wire 输入和对应 `ref` 交给 `invoke`。

快捷路由默认继承成员的说明与布局，可以用与本地挂载相同的覆盖规则调整。提交配置时先校验选择器、保留首词、显式开放列表和重复路径。对已发布目标，立即校验位置字段、尾参等依赖 schema 的约束。采用前目录变化时按最新提交修订重验，校验失败保留上一版配置。

目标尚未发布时可以采用配置，宿主报告该路由等待目标。网关从已提交目录推导生效状态，目标发布后校验并启用。命令撤回或换代后布局失配时，帮助和解析一起撤下对应快捷路由，宿主管理侧报告具体原因。已解析的请求携带当时的 `ref`，发出后以该引用重新接纳。 [Host 先准备服务再启动节点](../../packages/host/src/host.ts#L184)

## ChatCommand 在哪里定义和执行

`defineChatCommand` 使用每条消息自己的 `ChatContext`。消息提供方负责验证身份、选择回复目标并交付回执。这里的 `Chat` 是 Chimel 的可选插件引用，作者接入选定的机器人。

```ts
const where = defineChatCommand({
	name: 'where',
	description: '回复当前频道的标识。',
	input: obj({}),
	execute: (_, chat) => chat.reply(chat.target.channelId),
})

const weather = defineChatCommand({
	name: 'weather',
	description: '向当前频道回复天气预报。',
	input: obj({ city: City }),
	cli: { positionals: ['city'] },
	execute: async ({ city }, chat) => {
		const report = await this.forecast(city, chat.signal)
		if (report.isErr()) return chat.reply('当前无法取得预报')
		return chat.reply(`${city} ${report.value.temperatureC}°C`)
	},
})

this.plugins.attachTo(Chat, (bot) => bot.register(where))
this.plugins.attachTo(Chat, (bot) => bot.register(weather))
```

`bot.register(definition)` 从接入作用域确定贡献方，登记此机器人的路由和帮助并返回清理函数。装配方按贡献方节点和成员名覆盖这次挂载的路径、说明或布局。同一机器人内的重复路径报告双方；装配为同名成员选择不同路径后，各自可以登记和撤回。Chimel 从消息中识别前缀与平台 `@` 提及，再用共享 argv 编译器解析文本。平台按钮和原生 slash options 直接交付结构化参数，与解析后的文本一起走同一个 handler 的 `input` 校验。

Core 的接入两端是机器人和贡献插件。Bot 派发从接纳到异步回复结算都受两端代际保护，任一方退出触发撤回与清理。标准 handler 与聊天 handler 调用同一个业务方法，需要权限裁决时传入各自接到的 `Perm.Context`。 [可选接入与清理](../../docs/plugin-development/model.md#可选依赖与可选接入) · [异步回复的双端保护用例](../../packages/services/tests/services/command-handler.test.ts)

## 一次性替换的 API

| 现有公开面                                                            | 重构后的用法                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `toCli`、`CliCommand`、`tail.text()`、`tail.json()`                   | 直接 `router.bind(command, overrides?)`，尾参用 `cli.tail` 数据声明。编译产物由 argv 模块持有          |
| `Commands.createMount()`、`CommandMount`、`MountedCommand`            | `bot.register(definition)` 持有聊天挂载，内部复用 Core 接纳和清理                                      |
| `createCommandRegistry()`、`snapshotCommand()`、`DirectCommand`       | 独立程序用 `defineCommand` 和需要的路由挂载，Host 目录的索引与描述校验归 Commands 内部                 |
| `Commands.list()`、`Commands.subscribe()` 和字符串 `execute(name, …)` | `snapshot()` 是唯一的进程内目录读取，`execute({ node, name }, …)` 选择业务成员。网关从已提交的目录投影 |
| `managementCommands()`、根 `plugin.*` 命令                            | 改用现有 Management 与 Agent SDK 的治理能力，由原管理入口接纳                                          |
| `toCapnweb()`、`toMcp()`                                              | 业务命令通过同一固定网关发现和调用，应用以目录接入工具协议。手写领域 RPC 直接使用原生 `RpcTarget`      |

同次变更更新包 exports、官方 preset、公开指南、基准和实验。包管理与权限联调从各自节点发布输出 schema，迁移原字符串执行和目录测试。管理测试通过既有控制接口验证启停与状态。 [现有 Commands 调用面](../COMMANDS.md) · [Agent SDK 控制](../../docs/development/plugin-control.md#选择插件与复用引用) · [Management 生命周期接口](../../packages/services/src/management/services/management/RuntimeManagementTarget.ts#L631)

## 首个端到端验收

1. **发现与串联。** 只给独立消费方认证会话和网关协议，用真实目录取得地点、预报和行李建议的输入与输出，再用生成 SDK 编译并以一次 HTTP POST 执行完整链。验证上游拒绝和非法输出保留失败原因，依赖 handler 的进入次数为零。用 WebSocket 查询天气并按结果分支。保存目录后离线重建相同 SDK，覆盖带点成员名、错误字段和不兼容 schema。
2. **发布与接纳。** 两个 fork 同名独立。初始化进行中及失败后，候选代的成员均无目录项。手动撤回后已接纳的 handler 继续结算。换代验证旧句柄失效、兼容引用进入新代、在途调用保护至输出校验和复制完成。用旧 SDK 覆盖成员撤回和 wire 契约变化，另在下游已排队而尚未接纳时收窄开放范围。动态读取目录时业务 handler 进入次数为零。核对管理入口在业务插件启动前的可用性。
3. **CLI 与配置。** 对照旧 `toCli` 能表达的多词路由、参数别名、位置参数、显式 JSON、文本及 JSON 尾参和帮助语法。用 flag 与尾参各验证 Parsebox 成功及失败。在同一 router 挂载两条同名命令并分别撤回。Host 冷启动时采用离线目标的配置，随后验证随发布启用、换代失配诊断、配置拒绝保留上一版。规范地址的位置参数始终由原命令处理，改指快捷路由前已经解析的调用依旧带原引用。
4. **聊天。** 只启动机器人，验证两个频道的可信回复上下文、两个贡献方的同名路由及各自撤回，覆盖文本和平台结构化参数。异步回复结算前两端资源保持有效。
5. **包管理。** 通过业务网关验证同代预检和确认、部分成功回执及无计划的拒绝。中断变更请求，由有权限的调用方核对状态、决定是否再发请求，核对网关只接纳了一次原请求。
