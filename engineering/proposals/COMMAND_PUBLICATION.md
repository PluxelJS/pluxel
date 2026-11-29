# 核心命令、Chimel 聊天命令与 Cap’n Web 发布

**建议插件优先把脱离聊天仍然有用的公开操作做成通用 Command。** 获取天气返回预报，适合宿主 CLI、agent 和聊天共同调用。向当前会话发送天气还需要知道谁发问、回复到哪里、如何排版以及是否发送成功，这个动作由 Chimel 注册和执行。插件内部的普通函数、仅在聊天中成立的指令，都可以留在各自的领域里。

本文是工程提案。`ctx.cmd`、`defineCommands`、Chimel 聊天路由和业务网关 SDK 均为拟议 API。今天 `@pluxel/commands` 可独立执行，Host 可安装 `Commands` 服务，Chimel Starter 通过 Hub 的消息监听器处理 `/ping` 和 `/inspect`。文中的传输实验使用现有 Command 内核与 Cap’n Web 0.13.1。[现有 Commands 契约](../COMMANDS.md) · [Plugin、Service 与 Core 的归属](../PLUGIN_SYSTEM.md#能力归属边界)

## 插件作者怎样选入口

| 需求                               | 推荐写法                                                                | 调用成功意味着什么               |
| ---------------------------------- | ----------------------------------------------------------------------- | -------------------------------- |
| CLI 或 agent 应能根据城市查天气    | 在插件的 `commands` 字段列出 `weather.forecast`                         | 得到有类型的预报数据             |
| 用户在当前频道输入 `/weather 上海` | 向指定 Chimel 实例注册路由，引用 `weather.forecast`，补上聊天授权和渲染 | 平台适配器返回本次回复的发送回执 |
| 引用当前消息、显示此会话的信息     | 直接用 `defineChatCommands` 定义聊天指令                                | 完成该聊天动作                   |
| 多个插件内部共用计算或数据访问     | 用普通函数或经 DI 借用领域插件的方法                                    | 遵循原领域方法的返回契约         |
| 页面需要实时订阅或子会话           | 发布原生 `RpcTarget` 工厂                                               | 得到有独立寿命的接口或订阅       |

判断一个操作是否值得进官方目录，可以直接写出它给 CLI 或 agent 的签名。像 `forecast({ city }) → Forecast` 这样，输入、结果和使用者都说得清，就优先提供核心命令。若必须给这个签名硬塞一个“当前消息”或一个假 `reply` 才能工作，就直接设计聊天入口。一个操作在源码里被复用，也不自动产生远程开放的需求。

### 一条 Command 怎样跑起来

现有 `defineCommand` 在定义时编译 schema，返回带 `execute(input, context)` 的本地对象。真正调用 `execute` 时，它检查取消和 deadline，校验 wire 输入、解码，再调用一次作者的 handler，交回 `Result`。独立 Node 程序可直接执行它。拟议的 `defineCommands` 把这些对象组织成有类型的组，插件进入 running 时，Core 才把显式列出的组与这一代插件绑定并发布。[命令执行实现](../../packages/commands/src/define.ts)

```mermaid
flowchart LR
  A["外部 agent 或 pluxel cmd"] -->|Cap’n Web| G["业务网关检查会话与开放成员"]
  G --> H["固定到本次发布的 forecast 句柄"]
  C["Chimel 匹配 /weather 并授权"] -->|进程内| H
  H -->|取得 owner 接纳| K["Command.execute 校验、解码"]
  K --> W["天气 handler 查询数据源"]
```

图中每条路径只执行一次查询。远程调用在网关把成功值或异常送回客户端，聊天调用在进程内拿到预报后继续渲染和发送。注册到 Core、向 Chimel 安装路由、被部署选中用于远程访问是三个独立动作。只有第一个由插件的 `commands` 字段自动触发。

## 从查询天气到发送天气

天气插件是设计示例。`WeatherProvider.forecast(city, signal)` 负责访问数据源、缓存和领域失败，返回 `Promise<Result<Forecast, CommandFailure>>`。`Forecast` 是普通数据，含城市、天气摘要、摄氏温度及预报生效时间。

### 业务插件定义一次查询

```ts
@Plugin()
export class WeatherPlugin extends BasePlugin {
	constructor(private readonly provider: WeatherProvider) {
		super()
	}

	readonly commands = {
		weather: defineCommands({
			forecast: {
				description: '按城市查询天气预报，温度单位为摄氏度。',
				input: obj({ city: Type.String({ minLength: 1, maxLength: 100 }) }),
				argv: { positionals: ['city'] },
				execute: ({ city }, { signal }) => this.provider.forecast(city, signal),
			},
		}),
	}
}
```

`defineCommands` 在独立包里构造具名命令。成员名、输入 schema、说明和返回类型供所有调用方复用。`argv.positionals` 只说明人怎样输入城市。argv 构造 wire 候选值，命令校验并解码一次，业务层收到解码结果。查询实现只返回预报，即使多个入口使用它也不会发送消息。[现有输入校验与 argv 分工](../../packages/commands/docs/DESIGN.md)

### 谁向 Chimel 注册，谁持有状态

天气包只发布查询。应用需要聊天回复时，装配一个 `WeatherChatPlugin` 即可。它在自己的 `init()` 声明权限和路由，通过 `plugins.attachTo` 把路由挂到可用的 Chimel 实例。天气包可以独立安装。

```ts
import { defineChatCommands, type ChimelCommandsPlugin } from '@chimel/commands'
import { msg } from '@chimel/message-core'
import { WeatherPlugin } from '@example/weather/control'
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { Permissions } from '@pluxel/plugin-permissions'

const Chat = definePluginRef<ChimelCommandsPlugin>()

@Plugin()
export class WeatherChatPlugin extends BasePlugin {
	constructor(private readonly permissions: Permissions) {
		super()
	}

	protected override init() {
		const sendWeather = this.permissions.declare(weatherReplyPolicy)
		const routes = defineChatCommands({
			weather: {
				from: WeatherPlugin.commands().weather.forecast,
				authorize: ({ permissionRequest }) => this.permissions.can(sendWeather, permissionRequest),
				render: ({ city, summary, temperatureC }) => msg`${city}，${summary}，${temperatureC} °C`,
			},
		})
		this.plugins.attachTo(Chat, (chat) => chat.register(routes))
	}
}
```

`routes` 只构造定义。`chat.register(routes)` 才把 `/weather` 安装到这个机器人的 router，并返回撤回这次注册的句柄。`from` 引用具体命令，Chimel 继承其输入、argv 提示与说明，`render` 直接收到 `Forecast`。Chimel 重启时重新执行的是最后一行的回调。天气缓存、聊天插件的频道偏好和 `sendWeather` 权限句柄各自保留。权限继续通过声明它的插件所持的 `Permissions` 求值。[权限句柄的 owner 校验](../../plugins/permissions/src/catalog.ts)

### Chat 换代时谁重建

`WeatherChatPlugin` 用 `attachTo(Chat, chat => chat.register(routes))` 登记路由。Chimel 重启时旧注册撤回，新中心就绪后重新登记。天气查询、贡献插件和它已有的权限状态可持续使用。这里的 `attachTo` 已由 Core 提供，`chat.register` 的领域契约仍在本提案中设计。

如果插件需要按当前 Chat 构造整代状态，可以在 `init()` 使用 `const chat = this.plugins.optional(Chat)`。声明也可以放进现有的 `PluginPart`。仅为注册一条聊天指令，无需额外创建 Part 或桥接插件。HTTP 路由和 Workbench 条目仍遵守各自的发布时间与所有者要求。[可选依赖与接入](../../docs/plugin-development/model.md#可选依赖与可选接入) · [Part 的依赖归属](../../docs/plugin-development/parts.md#依赖写在实际-consumer)

### 一次聊天请求怎样结算

1. Chimel 从平台入站事件取 subject、平台、空间、频道和原消息 ID，生成 `permissionRequest`，识别 `/` 后让 argv router 匹配 `weather 上海`。客户端只能提供业务参数。
2. 路由命中时固定本次发布的 `forecast` 句柄。`authorize` 通过后，Chimel 在进程内调用该句柄，传入候选参数以及受管的 signal、deadline。授权期间若恰好换代，本次调用报告源已撤回，下一条消息才会使用新发布。正常情况下天气插件执行一次查询。
3. 查询成功后，Chimel 把预报交给 `render`，取得 `MessageDoc`。它用入站目标和原消息 ID 调用 `hub.send(target, doc, { replyToMessageId, signal })` 一次，取得 `ChimelSendReceipt`。这份回执含 `messageId`、`platform` 和 `channelId`，表示该适配器已受理发送。Hub 的 `dispatchIncoming()` 另行返回已接纳的入站消息。

| 发生什么                 | 查询与发送怎样结算                                                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| 发送者无权使用路由       | 查询次数为零。聊天路由选择静默或发送一次拒绝提示。                                                        |
| 城市无效或天气源失败     | 保留命令失败，不渲染天气正文。若需回复错误提示，由 Chimel 单独记录提示的发送结果。                        |
| 查询成功，渲染或发送失败 | 记录失败阶段及原消息 ID。查询仍已成功。发送结果未知时，按适配器可提供的回执或幂等能力核对，避免重复投递。 |
| 已得到平台回执           | 聊天调用报告该次发送，直接调用核心命令的客户端只得到 `Forecast`。                                         |

**在群里回复与私信指定用户是两个需求。** 上例会回复原频道。若产品要求主动私信某人，需要由平台解析收件人、校验发送权限，并把实际目标和回执交给调用方。等定时任务或 agent 也确实要执行这一写操作时，再把“向指定收件人发送预报”作为独立业务命令开放，不能让调用者填一个聊天 subject 来模拟入站消息。

### 从终端查询

部署方选择 `capnweb({ expose: [WeatherPlugin.commands().weather.forecast] })`。示例中的天气节点在 CLI 目录名为 `weather-provider`。两个入口都只获得查询能力。

```sh
vp exec pluxel cmd weather-provider weather forecast 上海
```

外部 agent 可在同一网关使用 `node.weather.forecast({ city: '上海' })`，也可直接把返回值的字段交给下一条远程命令。[跨插件的 agent 调用](#外部-agent-连续调用三条命令)

## Core 目录与发布身份

**`ctx.cmd` 只管理显式发布给宿主的命令。** Plugin 或 Part 通过 `readonly commands = { weather: defineCommands(…) }` 声明静态目录。普通局部变量、其他字段里的命令组和 Chimel 的注册都可独立使用。构建工具读取显式清单，在插件启动前确定来源、成员和类型。Core 在 `init()` 成功、generation 进入 running 时一次发布该节点的全部组。初始化失败或名称冲突时，报告来源，调用方看不到半套条目。

把这部分放在 Core，是因为节点地址、Part 归属和 generation 切换已经由 Core 提交。即使先停掉网关或重载聊天中心，天气节点的可用状态仍由这个节点自己决定。Host 在插件启动前提供的管理命令使用 root 寿命。领域路由与这两个寿命可以独立变化。

- **身份。** 稳定引用包含精确 owner、可选 Part occurrence path、组名和成员名。生成描述符上的 `WeatherPlugin.commands()` 和 `WeatherPlugin.commands(forkId)` 分别选择默认节点与指定 fork。组和成员通过属性选择，改本地 import 别名仍是同一引用。传输和配置保存规范化地址。打开后再固定本次 publication，已有句柄不会随同名替换切换实现。Host 在插件启动前发布管理指令，用具名宿主贡献的身份和 root 寿命。
- **目录 API。** `snapshot(filter?)` 读取按 revision 缓存的不可变元数据。`subscribe(listener)` 返回调用方持有的 disposer。`open(memberRef)` 返回固定到当前发布及借用方 owner 的执行句柄，目标未运行时返回 `undefined`。每次执行单独取得接纳并在结算时释放，撤回权归发布者。业务插件之间的常规调用继续使用 constructor DI。网关与 Chimel 按选择的成员借用句柄。
- **动态组。** `ctx.cmd.publish({ replies: defineCommands(members) })` 适用于配置决定成员的情况，返回绑定到 owner effects 的 registration。在 `init()` 期间先校验、预留名称，随 running 一起提交。已在 running 时整组提交并增加一次 revision。仅运行期可知的成员有可枚举 schema，静态 SDK 只给可验证的声明生成类型。
- **成本和边界。** Core 接收工具链事实、命令描述和已编译的执行入口，按需创建目录。通用 `CommandContext` 沿用 signal、deadline 等调用约束，`meta` 仅供附加信息。领域必须验证的身份由受信入口提供，远端输入不能指定调用者。Core 的发布与撤回协议独立于 TypeBox、argv、Cap’n Web 和 Chimel，核对关闭可选能力时的导入图与启动分配。[Core 生命周期](../CORE_LIFECYCLE_SEMANTICS.md) · [现有 owner 调用接纳](../../packages/core/src/internal/owner-invocations.ts)

相同名字的成员可以存在于不同节点、fork、Part 或组。只有规范地址相同才是 Core 发布冲突。人类路由冲突交给各自的 router。目录快照提供发现信息，对外执行还要同时满足部署选择和实时授权。

| 事件                | 新调用                                           | 此前已接纳的调用                   |
| ------------------- | ------------------------------------------------ | ---------------------------------- |
| 手动 dispose 动态组 | 从目录撤回，固定句柄返回 `PUBLICATION_GONE`      | 继续结算                           |
| 发布者停止或 HMR    | 关闭旧代接纳，旧句柄永久失效                     | abort 并等待退出，再释放发布者资源 |
| 借用方停止          | 该方的借用失效，其他借用方仍可调用运行中的发布者 | abort 该方发起的调用并排空         |
| Host root 关闭      | 撤回宿主贡献并停止接纳                           | 按 root 寿命排空                   |

## Chimel 的命令与 registry

Chimel 自己导出 `defineChatCommands`，复用 `@pluxel/commands` 的输入和执行契约，在本包固定 `ChatContext`、`MessageDoc` 与权限回调的类型。Chimel 的平台适配器由多个包扩充，现有 `ChimelPlatformMap` 继续用 TypeScript 模块增广。聊天命令直接从 Chimel 导入定义函数即可获得类型，因此不引入全局 `CommandScopes` 或手写 scope ID。

每个聊天中心实例持有自己的 argv router。平台 registry 仍在 Hub 中，负责平台收发。两个机器人可以给同一个 `forecast` 分别命名、授权，也可以只有一方注册。`chat.register` 同步登记路由并返回带 `dispose()` 的注册对象。在普通贡献插件的 `init()` 中登记时先预留路由，待贡献者 running 再接纳。通过 `plugins.attachTo` 接入已运行的中心时，按本次绑定登记和撤回。旧 disposer 只移除它创建的条目。

上例接入 **Chimel 的默认节点**。`attachTo` 首版沿用现有 `definePluginRef` 的解析范围。要向指定机器人 fork 注册，应用可单独装配桥接插件，构造函数注入聊天中心，用该桥接节点的 `dependencyOverrides` 选择目标 fork。[可选引用的解析](../../packages/core/src/plugins/runtime/PluginService.ts) · [按节点选择依赖](../../docs/host/configuration.md#插件装配与地址选择)

天气源通过生成的成员引用独立选择。中心只跟踪本地已绑定的核心成员。来源尚未 running 或已撤回时，绑定待用，从可执行路由和帮助中移出。同一地址重新发布后，先比对来源与绑定要求的输入、输出契约摘要。匹配时为后续调用取得新句柄，变化时报告需要更新绑定的成员。

| 聊天指令的形态                    | Chimel 提供的契约                                                                                                                                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `from` 加 `render`                | 适合“取结构化结果，给当前消息回复一次”。继承源输入并通过固定句柄执行。渲染成功后由 Chimel 发送。                                                                                                                   |
| `input` 加 `execute(input, chat)` | 适合只在聊天中有效的动作，也适合聊天输入与核心输入不同的组合。回调取得可信的 `chat.target`、`chat.permissionRequest`、`chat.signal` 与 `chat.reply(doc)`，显式发送并处理回执。框架只执行回调，回复次数由回调决定。 |

例如，`/where` 只对当前会话有意义。这里的 `canSeeChannel` 是贡献插件的只读权限回调，`chat.reply` 已绑定到当前原消息。回调直接交回发送回执。

```ts
const local = defineChatCommands({
	where: {
		description: '回复当前频道标识。',
		input: obj({}),
		authorize: canSeeChannel,
		execute: async (_, chat) => Result.ok(await chat.reply(msg`当前频道 ${chat.target.channelId}`)),
	},
})
this.plugins.attachTo(Chat, (chat) => chat.register(local))
```

每条路由选择一种形态，防止自定义回调已经发送后再触发自动回复。若 `/weather` 允许省略城市，从发送者在本频道的偏好取城市，也可用自定义回调完成授权和缺省值选择，再调用已借用的 `forecast`。对现有的 `/ping` 和 `/inspect`，迁移时保留 Starter 的权限声明、前者的静默拒绝与后者的拒绝回复。`/help` 使用相同的只读授权回调，执行时重新求值。两个贡献者占用同一路由时，中心报告双方来源，冲突路由停止匹配，其他路由继续工作。

**调用寿命覆盖到最后一次用到 owner 资源的 await。** 天气示例由聊天中心和 `WeatherChatPlugin` 的绑定作用域共同接纳请求，覆盖授权、核心调用、渲染与发送。父插件或中心停用时要先排空这次绑定。天气节点只需持有到独立 `Forecast` 返回，此后已开始的发送由聊天侧结算。手动撤回路由只影响新调用。已经提交给平台的发送遵循该平台的回执语义。

现有 `createMount().bind(directCommand, { install, handle })` 已能保护两个 owner 和异步呈现。迁移时从 `@pluxel/services/commands` 导出已有的 `createCommandMount(providerCtx)`，供 Chimel 在 `chat.register` 内取得 caller 对应的 mount 视图。`from` 在本地处理器内调用已借用的源句柄，源撤回仍会生效。[现有 mount](../../packages/services/src/commands/mount.ts) · [在途呈现回归](../../packages/services/tests/services/command-handler.test.ts)

Chimel 现状的源码基线为独立仓库 `86bddcc38604`。可对照 `plugins/core/src/index.ts` 的 Hub、`plugins/starter/src/index.ts` 的权限与回复，以及 `plugins/adapter-sandbox/src/chat-target.ts` 从 Workbench principal 派生身份并隔离频道的做法。

## Cap’n Web、生成材料和 Workbench

### 普通命令的自动投影

拟议的 `@pluxel/services/capnweb` 只在宿主启用并选中成员时，把固定句柄投影成原生 RPC 方法。插件作者写一次 `defineCommands` 就够了。现有 `toCapnweb` 的方法生成、保留名检查和严格 JSON 出口迁入网关，移除插件作者侧的公开适配入口。独立命令包继续支持命令定义、本地执行、registry 和 argv。[现有适配器](../../packages/commands/src/adapters/capnweb.ts) · [独立包入口](../../packages/commands/README.md)

命令层失败在网关转成结构化异常，保留 `code`、适用的 `issues` 或 `reason`，本地 `cause` 留在服务端。成功返回 wire 值，`void` 约定映射为 `null`。进程内仍使用原生 `Result`。领域结果里的部分成功、过期计划等继续由领域表达。这是对当前 `{ ok, value | error }` 投影的公开契约变更。

### 外部 agent 连续调用三条命令

同一部署开放三个插件的只读成员。地点命令把「虹桥」解析成城市，天气命令按城市给出摄氏温度，行李命令用温度推荐衣物。部署方选成员一次，各插件各自持有 handler 和接纳权限。

```ts
capnweb({
	expose: [
		PlacesPlugin.commands().places.resolve,
		WeatherPlugin.commands().weather.forecast,
		PackingPlugin.commands().packing.recommend,
	],
})
```

下面运行在外部 Node agent。`connectCommands` 是拟议的部署 SDK 入口，收到 `Request` 时打开原生 HTTP batch，收到已认证的 `WebSocket` 时建立持久 RPC 会话。`session.plugin(address)` 用部署生成的类型把节点地址对应到开放的组和成员。关闭 session 会释放这次 RPC 会话。示例包名代表部署目录里给出的三个 control 导入路径。

```ts
import { connectCommands } from './control/commands.mjs'
import { PlacesPlugin } from '@example/places/control'
import { WeatherPlugin } from '@example/weather/control'
import { PackingPlugin } from '@example/packing/control'

export async function packingAdvice(endpoint: URL, token: string, query: string) {
	const request = new Request(endpoint, { headers: { Authorization: `Bearer ${token}` } })
	using session = connectCommands(request)
	using geoNode = session.plugin(PlacesPlugin.nodeAddress())
	using weatherNode = session.plugin(WeatherPlugin.nodeAddress())
	using packingNode = session.plugin(PackingPlugin.nodeAddress())

	using place = geoNode.places.resolve({ query })
	using report = weatherNode.weather.forecast({ city: place.city })
	return await packingNode.packing.recommend({ temperatureC: report.temperatureC })
}
```

`place.city` 和 `report.temperatureC` 都指向**同一会话上尚未结算的远端字段**。SDK 应同步交回原生 stub 或 `RpcPromise`，包括打开节点时的返回值。agent 可以在同一批中排入打开节点和三次方法调用，只拉取最后的推荐。服务端按数据依赖把真实的城市、温度交给各条 Command 校验。地点解析抛出 `REJECTED` 时，最后一次 `await` 收到该错误，天气和行李 handler 都不会进入。每个成员仍单独检查开放范围、授权和发布寿命，一个批次也不会回滚已经执行的动作。[Cap’n Web 的 promise pipelining](https://capnweb.com/concepts/promises/) · [HTTP batch 的发送与关闭](https://capnweb.com/transports/http-batch/)

**下一步要由 agent 看过结果再决定时，用持久会话。** 下面的 `socket` 已通过部署方的业务认证。agent 在同一连接上依次处理两个地点，低于 16 °C 时才发出第三个命令。如果用 HTTP，上批结算后要重新开一批。

```ts
using session = connectCommands(socket)
using geoNode = session.plugin(PlacesPlugin.nodeAddress())
using weatherNode = session.plugin(WeatherPlugin.nodeAddress())

for (const query of ['虹桥', '海口']) {
	using place = geoNode.places.resolve({ query })
	const report = await weatherNode.weather.forecast({ city: place.city })
	if (report.temperatureC >= 16) continue

	using packingNode = session.plugin(PackingPlugin.nodeAddress())
	const advice = await packingNode.packing.recommend({ temperatureC: report.temperatureC })
	console.log(query, advice.item)
}
```

在仓库根可复跑传输实验。它用真实 `defineCommand`、现有适配器和本地 HTTP/WebSocket 服务，以三个原生打开方法提供固定的组，在服务端把当前的 `{ ok, value | error }` 转为提议的值或异常。实验断言打开组并跑完成功链只有一个 POST，失败链只执行地点查询，同一个 WebSocket 上冷天走三步、暖天走两步。Host 选成员、认证、`session.plugin` 与 SDK 生成留在网关验收中。[可运行实验](../experiments/command-pipeline.mjs)

```sh
vp run @pluxel/commands#compile
vp exec node engineering/experiments/command-pipeline.mjs
```

同样，Package Manager 的预检返回领域联合类型，agent 读到成功分支且审阅计划后才能确认。下例在已认证、已开放这两个成员的 WebSocket 会话中运行，`review` 返回对这份计划的决定。

```ts
using node = session.plugin(PackageManagerPlugin.nodeAddress())
const prepared = await node.packages.prepare({ specs })
if (!prepared.ok) return prepared
if (!(await review(prepared.plan))) return prepared
return await node.packages.confirm({ planId: prepared.plan.id })
```

同一 store 只持有一份待确认计划。重新预检会替换它，过期或状态变化可得到 `INVALID_PLAN`，确认回执保留 `succeeded`、`failed`、`published`、`withdrawn`。预检失败分支只有 `failed`，没有可交给下一步的计划。Workbench 的 `removeDto(names, expectedRevision)` 还要求已审阅的 revision，单凭同为“删除”不能用现有 `package.remove({ specs })` 替代它。[预检与确认类型](../../plugins/package-manager/src/contracts.ts) · [计划替换与确认](../../plugins/package-manager/src/store.ts) · [删除入口](../../plugins/package-manager/src/index.ts)

### agent 怎样找到能调用的成员

构建复用 control 的声明提取、来源校验和同步管线。部署通过生成的成员引用选择开放范围。同步材料从当前已接纳的发布中选取会话可发现的成员，在现有小型 `catalog.json` 中给出组、成员摘要和可复制的导入路径。选定组后才读取该组的 `.d.mts` 与所需的 wire 类型。`RpcGroup<T>` 复用原类型，再用部署选中的成员收窄客户端视图。只开放 `prepare` 的部署，其同步材料不提供 `confirm` 方法。客户端只需业务签名和轻量地址描述符。[现有 Plugin Control 交付](../PLUGIN_CONTROL.md)

`session.list()` 查询实时可发现条目及 schema，只读取元数据。`session.call(memberRef, input)` 供动态客户端用目录返回的成员引用调用。运行期组可按其规范地址被部署显式选中。静态返回类型从 handler 推导。若为动态客户端声明 `output` schema，则在投影出口实际校验它。HMR、停机或权限变化发生在同步之后时，由 open 或调用返回明确失败。对同一请求重新寻址可能选中另一代，写操作结果未知时应先检查领域回执。

### 原生业务接口与页面接口

有订阅、子对象或双向回调时，二期允许业务插件直接向 Cap’n Web 服务发布具名原生工厂，进入同一个网关的开放清单与 SDK 生成流程。工厂从会话取得 principal 和 lifetime signal。子 target、回调及订阅也要绑定相应 owner 和打开寿命。这样纯 RPC 部署可单独启用，普通命令的输出契约仍是 JSON。

```ts
// 拟议的业务接口。每次打开只提供来访者获准查看的频道活动。
this.ctx.service(CapnwebRef)?.publish({
	activity: ({ principal, signal }) => new SandboxActivityTarget(this, principal, signal),
})
// Chimel 今天已有的页面接口，每次打开分配一个聊天频道。
this.ctx.service(WorkbenchRef)?.publish(SandboxWorkbench, {
	chat: ({ principal, signal }) => new SandboxChatTarget(this, principal, signal),
})
```

Workbench 继续以 `WorkbenchRef.publish()` 管理自己的条目和 per-open 工厂。页面、agent 和聊天可直接借用同一领域用例，各自持有打开的资源。现有 runtime bootstrap 在认证后会授予 Management，业务专用会话需要独立接纳入口。可复用传输与认证，并在启用 headless 工厂时复用 Host 与插件的 Cap’n Web 模块身份检查。[Workbench 的工厂与资源](../WORKBENCH.md) · [现有 bootstrap](../../packages/services/src/management/web/session/protocol.ts)

## API 迁移

| 现有入口                                                              | 拟议处理                                                                                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@pluxel/services/commands` 的 `commands()`、`Commands.register()`    | 业务迁至显式 `commands` 清单，动态组迁至 `ctx.cmd.publish()`。Host 管理组保留启动前、按装配发布的能力。                                                            |
| `createMount()`、`MountedCommand`                                     | 载体通过独立宿主集成入口复用双 owner 生命周期，领域作者只需 Chimel 的 `register`。                                                                                 |
| `defineCommand`、`createCommandRegistry`、`createArgvRouter`、`toCli` | 保留独立包用法。新增具名组，Host CLI 和聊天自动复用语法，普通插件只写独有的文本提示。                                                                              |
| `toCapnweb`、`CapnwebCommandResult`                                   | 收入网关内部并切换远端错误契约。迁移已知调用方、文档与协议测试。MCP 是单独的可选协议入口。                                                                         |
| `pluxel cmd`                                                          | 通过已认证业务网关执行并打印结果，帮助来自同一份已开放快照。默认路由为 `<节点> <组> <成员>`。fork 或别名有歧义时要求选择确切节点。宿主未启用网关时报告入口不可用。 |

迁移时同步 [Commands 领域文档](../COMMANDS.md)、[公开用法](../../docs/plugin-development/commands.md)、[能力归属表](../PLUGIN_SYSTEM.md#能力归属边界)、`servicesPreset()`、devconsole 和脚手架里实际使用旧入口的示例。Host、SDK 生成与 Chimel 可以分批验证。

## 落地顺序与验收

1. **独立内核。** 同一组验证两个不同 schema 的成员，检查输入、返回值和 codec 推导。普通 Node 程序可单独使用命令及 argv。Chimel 的类型封装能推导 `ChatContext`，漏传上下文在类型检查时失败。
2. **Core 目录。** 显式字段、动态组、Part 与两个 fork 分别测试。覆盖初始化失败回滚、同地址冲突、手动撤回、在途调用、停机和 HMR。旧句柄得到 `PUBLICATION_GONE`，旧 disposer 不会删除替换发布。未声明命令的 Host 验证惰性分配和依赖边界。
3. **天气与 Chimel。** 用固定数据源和记录发送的适配器验证 CLI/agent 零次发送，获准的 `/weather` 一次查询、一次发送，目标和原消息 ID 正确。分别检查拒绝、查询失败、回执丢失与在途停止。替换聊天中心后旧路由清空，确认原权限句柄和频道偏好仍可用。单独装配指向指定 fork 的桥接插件，检查其他机器人路由。保留 Starter 的授权、拒绝回复与跨频道隔离回归。
4. **网关与 SDK。** 在无 Workbench、仅获业务权限的外部 Node 客户端，从目录和一组声明完成天气查询。错误输入和未开放成员要有类型错误，绕过类型仍受 wire 校验和授权限制。用生成 SDK 跑上面的三节点 pipeline，连同节点打开只发一个 POST，上游拒绝则下游 handler 为零。WebSocket 复用连接，根据已返回的温度验证调用或跳过第三步。另验收预检失败、放弃审阅、确认、部分成功与在途撤回。记录读取材料的文件数、字节数和实际网络往返。
5. **迁移与原生接口。** 切换 Package Manager、Report Studio、管理组及已知调用方后清理旧入口。在未发布核心命令、未安装 Workbench 的 Host 单独验收原生业务工厂与子 target 撤回，再检查 UI 和 agent 并存时可独立关闭。落实 Part 地址编码与大型目录的快照成本后再固化格式。
