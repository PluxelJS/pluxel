# 一条标准命令怎样交付给 CLI 和 agent

天气插件只声明一次 `forecast`。它在自己的 `init` 中取得本代的数据源，描述输入和成功输出，并提供执行函数。Host 接纳这代插件后，外部 CLI 和 agent 从同一目录发现命令。群内的 `/weather` 则交给 Chimel，它有频道、发送者和回复回执。

本提案定义节点级命令目录、必填输出、业务网关、运行时 SDK 和 ChatCommand。Host 业务命令接收权限提案定义的 `Perm.Context` 并传给 handler，业务插件在受保护操作前检查自己的动作。当前已可独立使用 `defineCommand`、owner 注册句柄、argv router 和 Cap’n Web 投影。[权限设计目标](PERMISSION_SERVICE.md#最终设计目标) · [当前命令边界](../COMMANDS.md)

## 插件发布一条命令

```ts
import { Result } from '@pluxel/commands'
import { obj, Type } from '@pluxel/commands/typebox'
import { Commands } from '@pluxel/services/commands'

// Weather.init()。forecast 使用本代插件已初始化的 provider 和缓存。
if (this.config.forecastEnabled) {
	this.ctx.service(Commands).register({
		name: 'forecast',
		description: '查询城市气温。',
		input: obj({ city: Type.String() }),
		output: obj({ city: Type.String(), temperatureC: Type.Number() }),
		execute: async ({ city }, { signal }) => {
			const report = await this.forecast(city, signal)
			if (report.isErr()) return Result.err({ code: 'DEPENDENCY', message: '天气源不可用' })
			return Result.ok({ city, temperatureC: report.value.temperatureC })
		},
	})
}
```

`register(definition)` 是插件面向 Host 的一次发布操作，直接从 input、output 推导 handler 的参数与成功值，从 owner 取得节点地址和代际。它复用内核的定义编译，返回已有语义的类型化执行句柄和 disposer。作者按配置选择是否发布，也可以循环声明启动后才知道名字的成员。Host 对同一节点的重名声明报错，不同 fork 各自拥有自己的成员。单独编写可本地执行的命令仍可用普通库的 `defineCommand`。普通插件方法适合调用方已知、无需发现的业务逻辑。[当前注册语义](../../packages/services/src/commands/service.ts) · [命令内核](../../packages/commands/src/define.ts)

**每个发布的标准 cmd 都要写出成功输出。** 无返回数据的发布声明 `output: Type.Null()`，handler 成功时返回 `Result.ok(null)`。输出描述的是 wire 值，handler 须交付该形状；输入 codec 的解码值可以只存在于服务器。服务在返回公共成功结果前校验实际输出，非 JSON 或违反契约返回 `OUTPUT_ENCODING`，保留本地诊断。发布时即拒绝无法导出、含有悬空引用或首版生成器无法表示的 schema，指出节点、命令和字段。失败使用已有 `CommandFailure`，线上投影去掉私有 cause。[输入与 wire 类型](../../packages/commands/src/types.ts) · [现有编码边界](../../packages/commands/src/adapters/capnweb.ts)

现有 Package Manager 的四条命令共享同一代的 `ManagedPackageStore`。迁移时将 `register(defineCommand({...}))` 改成上述一次调用，为预检、确认、安装和卸载补上真实回执 schema。预检和确认仍闭包引用同一个 store。已有 Host 管理命令同样复用各自的结果结构；它们的 `plugin.start` 等本地名称和 prepare 阶段的可用性要保留。[Package Manager](../../plugins/package-manager/src/index.ts) · [Host 管理命令](../../packages/services/src/management/commands.ts)

## 谁拥有目录和调用身份

`commands()` 保留为 Host Service。根目录在 prepare 阶段即可接纳 Host 管理命令，业务发布归各自的插件节点。插件在 init 中准备的成员随整代提交，初始化失败则零发布。停止或替换关闭旧代接纳、取消在途调用并等待结算，缓存的本地句柄永久失效。Workbench 页面、线上路由配置和网络监听由业务网关持有。[Host 管理命令回归](../../packages/services/tests/services/commands-service.test.ts) · [Core 提交时序](../CORE_LIFECYCLE_SEMANTICS.md)

Host 的节点业务命令在调用上下文中携带 `permissionContext: Perm.Context`，签名从 `@pluxel/services/permissions` 类型导入 `Perm`。Chimel、网关和调度器从同一入口具名导入 `createContext`，用已验证事件、认证会话或作业账号构造调用身份。执行边界调用 `permissionContext.withSignal(...)` 合并入口取消、截止时间与 owner 撤回，`ctx.signal` 取合并后的 `ctx.permissionContext.signal`。handler 把上下文显式传给业务方法。独立命令内核保留泛型 Context，既有 root 管理命令由原管理入口接纳。[从频道授权到报表调用](PERMISSION_SERVICE.md#chimel-怎样带入用户和频道)

例如一个 `export` 命令接收 `{ project, detail }`，提供摘要与明细两种输出。handler 在明细分支调用 `reports.exportDetails(project, ctx.permissionContext)`：`Reports` 内部通过 `this.ctx.service(Perm).can(...)` 判定权限，无权限时返回符合命令失败契约的 `FORBIDDEN`，不存在的项目映射为带原因的 `REJECTED`。若命令希望无明细权限时自动降级为只返回摘要，也直接用 `await perm.can(...)` 分支判断。受管执行边界把权限引擎的 `NOT_READY` 等依赖不可用异常映射为 `DEPENDENCY`，取消映射为 `ABORTED`，截止时间按命令协议返回 `TIMEOUT`。两位都能使用导出入口的成员都能在帮助里看到它，只有请求明细的那次执行会检查明细权限。部署决定哪些成员可发现与调用；目录查询直接读取描述，执行 handler 的次数为零。[权限阻断点](PERMISSION_SERVICE.md#业务插件怎样声明和检查) · [命令失败协议](../../packages/commands/src/types.ts)

直接复用已注册的本地句柄时调用 `handle.execute(input, ctx)`。需要按名称定位的老脚本改为向现有 `Commands.execute` 传完整地址，例如 `commands.execute({ node: PackageManagerPlugin.nodeAddress(), name: 'package.install' }, { specs }, { permissionContext })`。字符串形式只选择 root 管理命令，不跨节点猜测唯一匹配。迁移时同时更新包管理脚本、文档和相关调用测试。[现有字符串调用](../../docs/plugins/package-manager.md) · [包管理调用测试](../../plugins/package-manager/tests/plugin.test.ts)

## 业务 RPC 只需发现与调用

Cap’n Web 网关提供两个固定方法。相同的 target 可挂在 HTTP batch 或 WebSocket 上。节点数、命令数和成员名都作为数据处理，运行中的插件可以随配置增加或撤回命令。

| 方法                 | 请求与返回                                                                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog()`          | 用本会话的身份读取一致快照，返回协议版本、目录修订、可见节点与成员。每项包含部署名、命令名、说明、自包含的输入/输出 JSON Schema、调用引用。CLI 快捷路由投影只包含当前可访问的目标 |
| `invoke(ref, input)` | 用本次认证身份重新核对开放范围，定位当前节点和成员、比对契约，再用 owner 接纳执行。返回 `{ ok: true, value }` 或 `{ ok: false, error }`。传输中断由原生 RPC 报告                  |

`ref` 记录规范节点地址、成员名和 wire 契约标识。标识覆盖版本化 wire 协议及规范化后的输入、输出 schema，跟随形状变化。说明翻译、CLI 别名和目录修订可以独立更新。新请求可以调用同一地址、同一契约的新一代；已经接纳的请求固定在原代，永远不转投。可见范围收窄时连持有旧 ref 的请求也要被拒绝，未开放的目标统一返回 `COMMAND_NOT_FOUND`。已授权目标的契约过期返回 `PUBLICATION_GONE`，客户端可显式重新同步；执行过的变更操作不能自动重放。ref、类型文件和目录修订本身都不授予权限。

网关复用现有命令内核的执行、失败投影与 JSON 编码。插件不编写 `toCapnweb`、CLI 转换、默认导出的路由表或每个 cmd 的 RPC 类。固定网关也允许业务成员使用带点的名称，如 `package.confirm`，无须把它变成 JavaScript 原型上的方法。[现有 Cap’n Web 适配](../../packages/commands/src/adapters/capnweb.ts)

## agent 如何取得 SDK

首次同步只需稳定的协议类型 `CommandGateway` 和经过认证的请求。在 Node 工具中用拟议的生成入口写出 SDK：

```ts
import { newHttpBatchRpcSession } from 'capnweb'
import type { CommandGateway } from '@pluxel/commands/capnweb'
import { writeCommandSdk } from '@pluxel/commands/sdk'

export async function sync(request: Request, outDir: string) {
	using rpc = newHttpBatchRpcSession<CommandGateway>(request)
	await writeCommandSdk(await rpc.catalog(), outDir)
}
```

生成器保存目录 JSON，输出 `commands.mjs` 和 `commands.d.mts`。前者把命名调用绑定到快照中的 ref，后者包含 wire 输入、成功值和失败联合。离线时把保存的 JSON 读回，交给同一个 `writeCommandSdk`。客户端无须导入插件包的 `/control`。动态 agent 也可直接读取 `catalog()` 后调用 `invoke`。

```ts
import { newHttpBatchRpcSession } from 'capnweb'
import type { CommandGateway } from '@pluxel/commands/capnweb'
import { bindCommands } from './generated/commands.mjs'

export async function forecast(endpoint: URL, token: string, city: string) {
	const request = new Request(endpoint, { headers: { Authorization: `Bearer ${token}` } })
	using rpc = newHttpBatchRpcSession<CommandGateway>(request)
	const api = bindCommands(rpc)
	const result = await api.weather.forecast({ city })
	if (!result.ok) throw new Error(result.error.message)
	return result.value.temperatureC
}
```

生成的 `api.weather.forecast({ city })` 对应一次 `rpc.invoke(ref, { city })`。已有原生 WebSocket session 也可直接传给 `bindCommands`。调用者用 `Parameters<typeof api.weather.forecast>[0]` 获取输入，生成器从输出 schema 生成成功类型。名字由部署和成员决定，保留原拼写并支持括号访问；生成的成员容器应安全处理与 JS 对象继承属性重名的键。在线同步先用当前凭据下载快照，协议版本不受支持或无法表示的 schema 应使生成失败，保留上一套完整产物。[现有声明交付机制](../PLUGIN_CONTROL.md)

## 普通 CLI 如何配置

规范入口是 `pluxel cmd <部署节点> <命令> [参数]`。例如 `pluxel cmd weather forecast --city 上海`。CLI 用当前身份取得快照，从 input 生成帮助和解析规则，解析为 `{ city: '上海' }`，再调用同一个 `invoke`。新客户端先等待发现结果再执行，HTTP batch 需要两个批次，WebSocket 可以沿用连接；已经有快照的 SDK 可直接调用。标量字段按名字生成选项，标量数组允许重复选项，复杂字段使用显式 JSON 值。必填字段来自 schema。根管理命令继续由已有入口提供，业务端点只列出部署选中的插件节点。

下面是拟议的网关配置片段。`subjects` 对应入口认证产生的主体键。`members` 明确选择成员列表或 `'*'`（包括未来新增的成员）。网关的启停、认证和传输由 Host 装配；远程 CLI 和 agent 共用这份开放范围。

```ts
{
	nodes: {
		weather: {
			address: Weather.nodeAddress('east'),
			subjects: ['agent-01'],
			members: ['forecast'],
		},
	},
	shortcuts: [
		{ route: 'wx', node: 'weather', member: 'forecast', positionals: ['city'] },
	],
}
```

未配置快捷路由时规范写法已经可用。上例额外提供 `pluxel cmd wx 上海`。运维可在线修改别名、位置和剩余文本绑定。配置采用前，网关对照同一目录编译整组路由并检查字段、冲突和类型。失败保留上一版，成功后帮助和派发一起切换。远程 CLI 按快照解析并发送已解析的 ref，过期的别名不会把已解析的输入改投另一条命令。部署配置只能选择已实现的语法；平台 @提及这类需要上下文的解析由相应入口实现。[argv 语法与绑定](../../packages/commands/src/argv/types.ts) · [编译器](../../packages/commands/src/argv/compile.ts)

## ChatCommand 在哪里定义和执行

Chimel 的 `defineChatCommand` 推导聊天输入，提供每条消息自己的 `ChatContext`。注册属于选定机器人，适配器提供可信身份、目标和回复能力。下面两条指令可以独立发布到同一机器人。例中的 `Chat` 是 Chimel 命令插件的可选依赖引用。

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
	input: obj({ city: Type.Optional(Type.String()) }),
	argv: { positionals: ['city'] },
	execute: async ({ city }, chat) => {
		const selected = city ?? this.cityForChannel(chat.target)
		if (!selected) return chat.reply('请指定城市，例如 /weather 上海')
		const report = await this.weather.forecast(selected, chat.signal)
		if (report.isErr()) return chat.reply('当前无法取得预报')
		return chat.reply(`${report.value.city}，${report.value.temperatureC} °C`)
	},
})

this.plugins.attachTo(Chat, (bot) => bot.register(where))
this.plugins.attachTo(Chat, (bot) => bot.register(weather))
```

`bot.register(definition)` 返回这次注册的清理函数，归本次接入。派发和异步回复都受机器人与贡献方的代际约束。文本命令默认复用 argv router，输入已经结构化的平台按钮或原生 slash options 直接走输入校验。Chimel 的 `/help` 读取本机器人的开放路由。聊天成功要能交付实际回复回执；这类指令只在聊天目录出现。[可选接入与清理](../../docs/plugin-development/model.md#可选依赖与可选接入) · [双 owner 接纳已验证的边界](../../packages/services/tests/services/command-handler.test.ts)

共享查询时直接调用普通方法。需要已发布 cmd 的完整校验和结果协议时，聊天 handler 也可 `await forecastHandle.execute({ city }, { permissionContext: chat.permissionContext })`，处理 Result 后再调用 `chat.reply`。`forecastHandle` 是 `Commands.register` 返回的本代句柄。两种组合都用普通函数调用，项目里无需 `from` 或基础 cmd 继承规则。

## 外部 agent 连续调用三条命令

现有实验在 HTTP batch 和 WebSocket 上连接三个处理器，并特意将命令失败转换为异常以演示流水线短路。拟议网关继续使用显式结果联合。后一步依赖前一步的成功值时，消费方先判别 `ok`。实验能验证传输行为，完整网关与 SDK 仍须在下面的验收中配对验证。[可运行实验](../experiments/command-pipeline.mjs)

```sh
vp run @pluxel/commands#compile
vp exec node engineering/experiments/command-pipeline.mjs
```

## 首个端到端验收

1. 在两个 fork 中按各自运行配置发布不同成员，包括启动后才能确定的名字。核对同名隔离、初始化失败零发布、手动撤回与停机。换代期间旧本地句柄失败、新请求只进兼容的新代、已接纳的副作用执行至多一次。验证 Host 管理命令在业务插件启动前仍可用。
2. 从真实业务网关下载快照，断开 Host，用同一 JSON 重建相同的 JS 和类型文件。用独立消费项目编译合法调用、错拼成员、错误输入和错误成功类型。经 HTTP batch 和 WebSocket 运行同一生成 SDK，验证实际输出校验、协议错误分类、保留名和带点名称。
3. 给普通成员和审计员开放同一导出命令，分别验证摘要和明细的权限。帮助与 SDK 同时列出命令且不触发 handler。收窄开放范围、修改输出契约、撤回成员后分别用旧 SDK 直接调用，检查结果与敏感操作次数。中断已有变更请求时确认客户端没有重放。
4. 用现有 Package Manager 的同代 store 验证预检和确认，再做换代。补齐现存发布者的输出与普通调用方，覆盖空成功值、非法输出、缺少输出和无法导出的 schema。迁移 root 管理与节点成员的名称查找，原本可用的本地管理命令仍可找到。
5. 用 CLI 的规范语法、线上快捷路由和原生 agent 调用比较解析后的 ref、输入与结果。更新冲突路由应保留上版。只启动聊天入口，在两个频道同时派发 `/where`，验证各自的身份、回复目标、回执和撤回。再启用网关，聊天专属指令仍只出现在相应机器人的帮助里。
