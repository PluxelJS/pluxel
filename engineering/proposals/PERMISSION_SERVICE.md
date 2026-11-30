# 权限声明、调用身份与官方实现

本提案定义 `@pluxel/services/permissions` 与官方 `@pluxel/plugin-permissions` 的契约。当前用法见[权限指南](../../docs/plugins/permissions.md)，运行代与发布边界见[权限目录与引擎](../HOST.md#权限目录与引擎)。

## 最终设计目标

业务插件用 `definePerm` 声明自己拥有的动作。聊天适配器、业务网关和调度器从已认证的用户或配置的作业账号构造不可变的 `Perm.Context`，命令 handler 将收到的身份传给业务方法。业务插件追加自己掌握的资源维度，在读取或修改受保护资源前调用 `perm.can(handle, context)`。给定同一主体、动作、维度和有效策略，各入口应得到相同的裁决。例如频道 7 和 8 都绑定同一项目，用户 42 仅获准在频道 7 导出报表。频道 7 的调用取得明细，频道 8 的调用返回 `FORBIDDEN`，被拒绝的调用不会读取明细。

每个 Host root 拥有一个权限目录，宿主通过 `permissions()` 显式选择裁决方式。在默认的 `provider` 模式下，官方 `Permissions` 插件持有 SQLite 策略，管理脚本和 Workbench 可以针对同一动作解释实际裁决。对有效句柄和未取消的上下文，如果没有已接纳且就绪的引擎，检查报告 `NOT_READY`，受保护操作不会执行。发布的 ESM 入口支持消费方按成员裁剪，纯类型引用在编译后擦除。

## 公开入口

`@pluxel/services/permissions` 是下列契约的规范入口。普通业务插件通常只导入 `Perm` 和 `definePerm`。

| 导出                                                       | 调用方及职责                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Perm`                                                     | 具名抽象服务类，也是实例类型。实例提供 `registerActions`、`registerScope`、`can`、`access`。纯类型命名空间提供 `Perm.Context`、`Perm.Access`、`Perm.Handle`、`Perm.ScopeKey`、`Perm.ScopeEntry`、`Perm.ScopeSelector`、`Perm.ScopeResource`。跨包签名用 `import type { Perm }`。 |
| `definePerm`                                               | 模块级 ESM 命名空间。`definePerm.actions(table)`、`definePerm.scope(key, type)`、`definePerm.subject(prefix, type)` 构造声明，导入声明模块不会向 Host 登记。                                                                                                                     |
| `createContext`                                            | 聊天、网关和作业入口从经过验证的主体与维度构造一次调用的身份。                                                                                                                                                                                                                   |
| `allOf`                                                    | 管理代码组合多个原生范围条件，例如 `allOf(channel.eq(7n), project.eq('A'))`。                                                                                                                                                                                                    |
| `permissions`、`PermissionEngine`、`PermissionEngineError` | 宿主安装器、官方策略提供方使用的服务插槽、裁决故障类。故障的稳定 `code` 可供命令等边界判别。                                                                                                                                                                                     |

`ctx.service(Perm)` 在缺少安装时抛 `ContextServiceMissingError`。可选集成在模块顶层声明未导出的 `const PermRef = defineServiceRef<Perm>()`，`ctx.service(PermRef)` 仅在未安装时返回 `undefined`。agent 沿 `PermRef` 能同时找到可选引用和服务声明。访问被拒、构造失败、控制契约不匹配仍按各自协议报告。[Host 服务与可选引用](../../docs/host/services.md#必需服务与可选集成)

### 发布和按需导入

包入口用原生 ESM 的 `export * as definePerm from './permissions/define.mjs'` 聚合定义函数。让这个相对模块随包发布，在生产者打包时为它保留真实的 ESM 边界。例如将其列为 Vite Pack 的内部构建入口，并仅对这个相对导入设 `deps.neverBundle`。安装包的 `.mjs` 和 `.d.mts` 都能解析该文件，`package.json` 对外只列规范的 `/permissions` 入口。装配和服务令牌的模块不得在顶层启动引擎或导入官方插件、数据库驱动及 UI。[Services 构建入口](../../packages/services/tsdown.config.ts) · [导出与构建规则](../TOOLCHAIN.md)

这个边界需要在**发布后再消费**时验证。用 Vite Pack 构建最小包、安装 tarball，再用 Rolldown 1.2.16 打包消费方，默认构建会把命名空间转成普通对象，只调用 `definePerm.scope()` 仍留下三个函数。保留相对 ESM 导入后，相同消费只留下 `scope`，Node 原生导入和 NodeNext 类型检查均通过。实际权限包按文末的制品用例验收。

服务类、原生句柄和上下文使用应用选定的同一份 `@pluxel/services` 运行时，遵循已有的 `serviceSharedPackages` 共享规则。服务的规范地址负责查找，原生值另外校验品牌及所属 Host。发布的 `/control` 提供服务描述符与实例类型。上传脚本借用可选服务时从已验证的控制材料直接类型导入 `PermInstance` 来创建 ref，管理脚本可只使用官方插件的 `/control` 和下文的 DTO。[服务共享入口](../../packages/services/src/sources.ts) · [上传脚本的引用编译](../../packages/rolldown/src/script-service-refs.ts)

## 业务插件怎样声明和检查

`Reports` 在自己的代际登记动作和项目维度。调用方传入由可信入口构造的上下文，项目维度由拥有报表的插件追加。`ReportStore`、`Reports` 和 Discord 入口是同一组示例，用来说明并验证真实 Host 上的权限契约。

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { definePerm, Perm } from '@pluxel/services/permissions'
import { m, resolveLocale } from '#i18n'
import { ReportStore } from './report-store'

export const reportProject = definePerm.scope('report.project', String)
export const reportActions = definePerm.actions({
	exportDetails: {
		action: 'report.export-details',
		description: (locale) => m['permissions.exportDetails']({}, { locale: resolveLocale(locale) }),
		defaultEffect: 'deny',
	},
	read: { action: 'report.read', description: '读取报表摘要', defaultEffect: 'allow' },
})

@Plugin()
export class Reports extends BasePlugin {
	private readonly perm = this.ctx.service(Perm)
	private readonly project = this.perm.registerScope(reportProject)
	private readonly actions = this.perm.registerActions(reportActions)

	constructor(private readonly store: ReportStore) {
		super()
	}

	async exportDetails(projectId: string, context: Perm.Context) {
		if (!(await this.perm.can(this.actions.exportDetails, context.with(this.project, projectId)))) {
			return Result.err({ code: 'FORBIDDEN', message: '无权导出报表明细' } as const)
		}
		const details = await this.store.readDetails(projectId)
		if (details === undefined) return Result.err({ code: 'PROJECT_NOT_FOUND' } as const)
		return Result.ok(details)
	}
}
```

受保护的方法要求 `Perm.Context`，取得 `true` 后才读取明细。策略拒绝返回 `false`，由业务映射为领域错误或选择有权执行的降级操作。准备范围需要查库也遵守这一顺序，宿主允许全部访问时显式安装 `permissions({ mode: 'allow-all' })`。

一个真正可选的例子是给审计记录附加频道维度。缺少权限服务时，审计插件仍记录基础事件，频道字段留空。`discordChannel` 是下节入口导出的静态声明。

```ts
import { BasePlugin, defineServiceRef, Plugin } from '@pluxel/core'
import type { Perm } from '@pluxel/services/permissions'
import { discordChannel } from './discord-permissions'

const PermRef = defineServiceRef<Perm>()

@Plugin()
export class ChannelAudit extends BasePlugin {
	private readonly channel = this.ctx.service(PermRef)?.registerScope(discordChannel)

	channelId(context?: Perm.Context) {
		return this.channel && context?.get(this.channel)
	}
}
```

### 动作、句柄和裁决结果

`definePerm.actions` 保留表的成员名、字面量 `action` 与显式 `defaultEffect`（`'allow' | 'deny'`）。动作名匹配 `^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$`。非法效果、同表重复动作、缺少说明在定义时失败。持久授权绑定插件的 `PluginDefinitionAddress` 与动作名。代码成员 `exportDetails` 可以改名而无需改库。[动作目录](../../plugins/permissions/src/catalog.ts)

`registerActions` 返回同名的只读 `Perm.Handle<Action>` 映射。句柄带有只读 `definition`、`action`、`defaultEffect` 和归属校验。主插件、其 Part 和通过 caller-view 执行的本插件方法共用本代视图。不同 fork 共享持久动作地址，各自持有本代句柄。重复登记同一动作可复用句柄。并存的同定义节点对同一动作须给出一致的默认效果和说明，文本按值、函数按引用比较。共享模块级声明即可满足这一点。

说明接受良构非空字符串或同步函数 `(locale?: string) => string`。登记时校验一次默认语言的函数结果。`listActions({ locale })` 和 `effectivePermissions({ locale, ... })` 按所选语言返回纯文本。特定语言求值失败时，查询报告动作地址与 locale。权限检查不调用翻译函数。Workbench 传入会话的界面语言。[包级 i18n](../../docs/plugin-development/i18n.md) · [动作面板](../../plugins/permissions/src/ui/actions.tsx)

| 业务调用或输入                                                    | 可观察的结果                                                                                                                                                                              |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await perm.can(handle, context)`                                 | 当前策略允许为 `true`、拒绝为 `false`。同 owner 的已撤回真句柄为 `false`，包括显式放行与预演模式。                                                                                        |
| `await perm.access(context)`                                      | 同一事件的同步快照。`view.can`、`canAll`、`canAny`、`checkMany`、`filterAllowed` 共享一次策略读取。快照公开 `subjectKey`、`policyRevision`、`catalogRevision`、`expiresAt` 和 `isFresh`。 |
| 外来或伪造的句柄、错误 Host 的范围、缺失或非法上下文              | `TypeError`。新代使用上一代的句柄属于归属错误。                                                                                                                                           |
| 本代尚未提交就调用 `can` 或 `access`、provider 尚未就绪或正在恢复 | 立即抛 `code` 为 `NOT_READY` 的 `PermissionEngineError`。初始化可以准备声明，裁决在代际提交后开始。                                                                                       |
| 读取过载或持续跨越策略发布                                        | 分别报告 `OVERLOADED`、`POLICY_BUSY`。取消透传 `context.signal.reason`。这些失败均阻止受保护操作。                                                                                        |

单次检查先校验输入和归属、传播取消，再处理已撤回的本代真句柄。只有存活的句柄才能进入策略求值。快照绑定消费方 generation、活动引擎实例、策略和目录版本。任一失效或到达有限的 `expiresAt` 后，`isFresh` 为 `false`，继续使用快照判定会同步抛 `STALE_VIEW`。`expiresAt: null` 只表示没有时间截止。已取消的事件继续抛其取消原因。跨异步工作后执行敏感操作时，可以重新获取视图或直接调用 `can`。[现有快照与过期处理](../../plugins/permissions/src/evaluator.ts)

## Chimel 怎样带入用户和频道

Discord 适配器的声明模块 `discord-permissions.ts` 只依赖 `definePerm`。

```ts
import { definePerm } from '@pluxel/services/permissions'

export const discordSubject = definePerm.subject('discord', BigInt)
export const discordGuild = definePerm.scope('discord.guild', BigInt)
export const discordChannel = definePerm.scope('discord.channel', BigInt)
```

适配器用服务端的频道映射确定报表项目，用可信事件的用户 ID 构造主体。

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { createContext, Perm } from '@pluxel/services/permissions'
import type { VerifiedDiscordMessage } from './discord-events'
import { discordChannel, discordGuild, discordSubject } from './discord-permissions'
import { ProjectDirectory } from './project-directory'
import { Reports } from './reports'

@Plugin()
export class DiscordReports extends BasePlugin {
	private readonly perm = this.ctx.service(Perm)
	private readonly guild = this.perm.registerScope(discordGuild)
	private readonly channel = this.perm.registerScope(discordChannel)

	constructor(
		private readonly projects: ProjectDirectory,
		private readonly reports: Reports,
	) {
		super()
	}

	async onExport(message: VerifiedDiscordMessage) {
		const channelId = BigInt(message.channelId)
		const projectId = await this.projects.forDiscordChannel(channelId)
		if (projectId === undefined) return message.reply('本频道没有绑定报表项目')

		const context = createContext(discordSubject.key(BigInt(message.userId)), {
			scopes: [
				[this.guild, BigInt(message.guildId)],
				[this.channel, channelId],
			],
			signal: message.signal,
		})
		const result = await this.reports.exportDetails(projectId, context)
		if (result.isErr()) return message.reply(result.error.code)
		return message.replyFile(result.value)
	}
}
```

`subjectKey` 是受信任入口根据已认证用户、会话或配置的作业账号取得的非空、良构、无 NUL 字符串。`definePerm.subject(prefix, type)` 使用不含 `:` 的非空前缀，`.key(value)` 生成 `prefix:规范值`，`.parse(text)` 按第一个 `:` 分隔，前缀或编码不匹配则返回 `undefined`。例如 `discordSubject.key(42n)` 给出 `'discord:42'`。外部命令参数只承载业务输入，认证主体由入口填写。

`definePerm.scope(key, type)` 和 `definePerm.subject(prefix, type)` 接受 `String`、`Number`、`BigInt`。字符串须良构、非空且无 NUL。数值为安全整数，`-0` 归一为 `0`。大整数使用 `bigint`。后两者的 wire 值使用规范十进制字符串，解码拒绝多余前导零等非规范写法。同一 Host 中，维度名和构造器都相同就返回同一 `Perm.ScopeKey<T>`，类型冲突在登记边界报错。维度键表达固定含义，频道或项目 ID 放在值中。[现有 codec 及注册表](../../plugins/permissions/src/scope.ts)

| `Perm.Context` 操作                                          | 契约                                                                                                                                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createContext(subjectKey, { scopes?, signal? }?)`           | 校验全部输入，产生不可变上下文。没有维度时可直接写 `createContext('job:nightly', { signal })`。带维度的新上下文绑定这些键的 Host，原来的无维度上下文保持可复用。 |
| `context.with(key, value)` 或 `context.with([a, x], [b, y])` | 保留主体与已有维度，单个或批量追加。同键同规范值幂等，同键异值、跨 Host 混用或未登记的假键抛 `TypeError`。构造时与追加时执行同一套规则。                         |
| `context.get(key)`、`context.toScopes()`                     | 用已登记的类型化 key 读取 `T \| undefined`，已有绑定 Host 时校验归属。需要传输或审计时才按键名有序编码成只读 `[{ key, value: string }]`。                        |
| `context.withSignal(signal)`                                 | 保留主体和维度，合并已有信号与新信号，任一取消即传播其原始原因。命令边界用它合并入口取消、截止时间与 owner 撤回。                                                |

`Perm.ScopeEntry` 是按 `string`、`number`、`bigint` 分别配对的只读 `[ScopeKey<T>, T]` 联合，`ScopeKey<T>` 对 `T` 不变。异构 `scopes` 数组、单键和批量 `with` 都要在类型检查时拒绝错配。`ScopeKey<T>` 自身公开 `key`、`eq(value)`、`oneOf(values)`。范围条件与事件中的单个维度值有各自的形状。[命令身份与失败映射](COMMAND_PUBLICATION.md#谁拥有目录和调用身份)

## Host 装配、目录与官方引擎

一个 Host root 拥有一份已提交的动作目录、维度注册表和活动引擎插槽。应用显式选择服务与后端。下面是启用官方持久策略的装配。

```ts
import { defineHostApplication } from '@pluxel/host'
import { Permissions } from '@pluxel/plugin-permissions'
import { permissions } from '@pluxel/services/permissions'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'
import { Reports } from './reports'
import { ReportStore } from './report-store'

export default defineHostApplication(() => ({
	plugins: [
		{ plugin: Permissions, autoStart: true },
		{ plugin: ReportStore, autoStart: true },
		{ plugin: Reports, autoStart: true },
	],
	services: [sqlite(libsql({ directory: './data/sqlite' })), permissions()],
}))
```

| 装配                                                      | 有效且已提交动作的检查                                                                                                            |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 省略 `permissions()`                                      | 必需查找当场抛 `ContextServiceMissingError`，可选查找返回 `undefined`。`Reports` 在字段初始化时取得必需服务，因此启动即发现缺失。 |
| `permissions()` 或 `{ mode: 'provider' }`                 | 默认使用已接纳的策略引擎。初始化、缺席、撤回或恢复期间报告 `NOT_READY`。                                                          |
| `permissions({ mode: 'allow-all' })`                      | 宿主显式允许所有有效动作。保留句柄、上下文、取消和生命周期校验。                                                                  |
| `permissions({ mode: 'default-effect', superSubjects? })` | 对有效动作采用声明的默认效果，超级主体可放行。用于无数据库的权限测试。                                                            |

三个模式都安装 `Perm`。只有 `provider` 安装提供方所需的 `PermissionEngine` 插槽。两种内存模式只需 Host 目录，若误加官方 `Permissions` 节点，第一次取插槽即报 `ContextServiceMissingError`，此时尚未打开 SQLite。模式及选项使用判别联合并在装配时校验，例如 `superSubjects` 在 `default-effect` 的选项中有意义，在 `provider` 模式由官方插件配置管理。使用 `servicesPreset` 的应用同样可以把 `permissions()` 加入自己的服务列表。[Host 服务装配](../../docs/host/services.md)

### 登记、提交与撤回

`permissions()` 的 `HostService.lifecycle(root)` 与服务工厂使用同一 root 的状态。`Perm` 采用 `installScopeService` 和 `access: 'all'`，`PermissionEngine` 采用 `installScopeService` 和 `access: 'owner'`。scope 工厂收到规范的 generation Context，Part 和 caller-view 共用它。登记归拥有代码的插件，调用另一个插件的方法时仍使用该方法所属插件的句柄。根 Context 可登记维度，动作登记与基于动作句柄的裁决需要 Plugin owner。[Context scope 缓存](../../packages/context/src/kernel.ts) · [调用方视图](../../packages/core/src/plugins/composition/caller-view.ts)

- **准备声明。** 插件在字段初始化或 `init()` 登记本代动作、维度或引擎。动作与维度登记先返回暂存句柄，同名同类型维度可在一个批次的多个候选间共享键。`finalizeGeneration` 封存本代的新登记，运行中的业务使用已取得的句柄。仅由候选登记的维度随提交生效，提前用它裁决报告 `NOT_READY`。若登记该键的候选全部失败，使用遗留键或含该键的上下文抛 `TypeError`，其名称仍可重新登记。失败候选同样释放引擎插槽。
- **校验并发布。** `settleGenerations` 按 Core 给出的顺序核对存活贡献与本轮候选，多轮结算累计同一 operation 中已接纳且尚未停止的部分。冲突返回对应的 `{ ctx, error }`。`prepareCommit` 用最终 `started`、`stopped` 准备目录变化，`publishCommit` 同步发布已准备的结果并返回 `undefined`。一次提交至多推进一次 `catalogRevision`，只有公开目录变化才推进。翻译回调、可预见的冲突和 IO 均在发布前处理。[Host 钩子契约](../../packages/core/src/plugins/runtime/plugin-service/HostLifecycle.ts) · [已有的提交实现](../../packages/services/src/elysia/ElysiaApplicationDirectory.ts)
- **根登记与撤回。** 根 Context 直接登记宿主自己的维度，同步校验并发布。同类型重复登记幂等。根登记与已结算候选保留的类型冲突时当场拒绝。尚未结算的候选与已成功的根登记冲突时拒绝该候选。提交应保留同时成功的其他根登记，回滚只释放候选自己的贡献。已公开的维度键在 root 寿命内稳定。动作随 owner 开始停止即关闭新接纳，目录在提交时反映撤回，最后一个贡献消失后动作下线，持久策略行保留。

### 引擎插槽的交付契约

`Permissions.init()` 先取 `slot = this.ctx.service(PermissionEngine)`，取得 owner 的 SQLite 句柄并构造实现下列裁决接口的 `runtime`，立即登记停止与释放。随后调用 `slot.provide(runtime)` 为本代预留唯一插槽，预留成功才 `await runtime.start()` 打开策略快照。`PolicyStore.activate()` 会递增数据库的 `writerEpoch`，重复提供必须在争用已有写者前失败。启动失败释放预留。替换时，旧代引擎关闭接纳并释放插槽，新代引擎在 `publishCommit` 后才对业务可见。旧代延后完成的清理须按自己的 generation 核对归属。[SQLite 写者激活](../../plugins/permissions/src/policy-store.ts)

| 跨包边界                      | 由谁提供什么                                                                                                                                                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slot.catalog`                | 每次读取得到当前已提交的只读目录快照。它提供 `catalogRevision`、按定义和动作查找及枚举描述、列出维度与 codec，以及通过该 root 注册表转换原生 selector 和规范 DTO 的能力。动作查询、模式匹配校验和策略编译共用这份目录。 |
| `engine.can(action, context)` | 服务先核对 owner、句柄和上下文，把已登记的只读动作描述及 `Perm.Context` 传给引擎。引擎返回 `Promise<boolean>`。官方实现可以缓存从目录派生的位图，数组位置与 bit 只属于它的实现。                                        |
| `engine.access(context)`      | 异步返回同一策略版本的视图，提供同步 `can(action): boolean` 以及只读 `policyRevision`、`expiresAt`、`isFresh`。服务将 owner、目录版本和引擎这一代绑定到公开的 `Perm.Access`。批量方法复用这份视图。                     |

官方插件拥有存储、策略编译、缓存、角色等级和管理接口。单次和批量裁决使用同一策略顺序，即超级主体、主体直接规则、显式角色等级、基础角色 `@everyone`、动作 `defaultEffect`。同等级冲突时拒绝优先，匹配优先级及临时授权沿用现有规则。[现行策略顺序](../../docs/plugins/permissions.md#策略顺序) · [策略运行时](../../plugins/permissions/src/runtime.ts)

异步读取在返回前核对策略、目录及本代有效性。同一引擎内可以有界重读，持续跨越版本则报告 `POLICY_BUSY`。引擎开始停止即关闭接纳，取消绑定旧代的在途读取并等待其结算。旧代清理仅撤回它登记的引擎，已接纳的请求在原代结算。两代引擎的数字修订即使相等，旧快照也会失效。仍存活的业务 generation 保留自己的动作句柄，root 保留维度键，新引擎提交后可以检查原有上下文。[运行代接纳与撤回](../CORE_LIFECYCLE_SEMANTICS.md) · [已有引擎用例](../../plugins/permissions/tests/engine.test.ts)

## 官方管理面、脚本与排障

官方 `Permissions` 继续用 `Result` 表达可恢复的策略编辑失败。进程内管理方可以使用本 Host 的原生范围键、selector 和上下文。Workbench 与仅持有 `/control` 的脚本使用规范 DTO，公开返回值可序列化，毫秒时间用有限数值，永久期限用 `null`。

| 管理输入                                | 含义与验证                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selector: [{ key, values: string[] }]` | 授权或角色绑定的条件。各键同时满足，同键候选满足其一，省略或 `[]` 表示全局。创建或更新时按注册表校验，拒绝重复键。每键接受 1 至 128 个候选，按规范值去重，按键和值排序后持久化。原生 `allOf` 同样校验归属，组合条件出现同一键两次会报错。                                                                                             |
| `scopes: [{ key, value: string }]`      | 某次实际检查的维度，每键一个规范值。`explain` 接受 `{ definition, action, context }` 或 `{ definition, action, subjectKey, scopes?, signal? }`。两种输入互斥，wire 上传输数据，请求取消由传输层传入。                                                                                                                                 |
| `expectedRevision`、`allowInactive`     | `status()` 从已就绪的官方实例返回 `{ enforce, policyRevision, catalogRevision }`。策略写入要求 `expectedRevision`。`setGrant` 及批次中的对应 `set-grant` 项默认要求 pattern 匹配已登记动作。明确传 `allowInactive: true` 可预置未上线动作，仍校验地址、模式、范围、角色、期限及修订。区分“该定义没有活跃动作”和“有动作但模式未命中”。 |

下面是上传脚本示例。`Reports` 从目标应用同步的控制材料取得，脚本在目标 Host 的 SDK 中运行。一次提交失败的回执直接返回给操作者，成功后用真实策略解释同一频道的结果。

```ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Permissions } from '@pluxel/plugin-permissions/control'
import { Reports } from './generated/control'

export default (async (sdk) => {
	const { instance: permissions } = await sdk.plugin(Permissions.nodeAddress()).instance()
	const { policyRevision } = await permissions.status()
	const saved = await permissions.setGrant({
		expectedRevision: policyRevision,
		owner: { kind: 'subject', subjectKey: 'discord:42' },
		definition: Reports.address(),
		pattern: 'report.export-details',
		selector: [{ key: 'discord.channel', values: ['7'] }],
		effect: 'allow',
	})
	if (saved.isErr()) return { saved: false as const, error: saved.error }

	const trace = await permissions.explain({
		definition: Reports.address(),
		action: 'report.export-details',
		subjectKey: 'discord:42',
		scopes: [
			{ key: 'discord.channel', value: '7' },
			{ key: 'report.project', value: 'A' },
		],
	})
	return { saved: true as const, revision: saved.value.policyRevision, allowed: trace.allowed }
}) satisfies Script
```

`REVISION_CONFLICT` 携带 `currentRevision`，应重读后决定是否重新提交。`INVALID_POLICY` 指出 `field`。`COMMIT_UNKNOWN` 可能已经写入，待恢复后先读取事实。批量修改、SQLite 写者身份和版本条件共同保证原子提交。`pruneExpired({ expectedRevision? })` 仅清理已经过期的记录，省略版本时在串行写队列中取得当前版本并经过同一数据库写入校验。[写入与恢复](../../plugins/permissions/src/runtime.ts) · [存储用例](../../plugins/permissions/tests/storage.test.ts)

`listGrants`、`listSubjectRoles` 返回规范 selector。仍注册的维度可将读取的 selector 传回按键修改或撤销接口。暂未登记维度的历史规则可列举、在诊断中标记 `unregistered-scope`，可按 `grantId` 或 `membershipId` 撤销。Workbench 继续按已认证会话、`readers`、`writers` 和会话取消执行读写，由管理入口统一解码 DTO。角色、`maxRank` 与 `outranks` 由官方插件的主体访问查询提供。[Workbench target](../../plugins/permissions/src/workbench-target.ts) · [控制材料](../../docs/development/plugin-control.md)

### 预演与解释

`PermissionsConfig.enforce` 默认为 `true`。已有 SQLite 和就绪官方引擎的部署可显式设为 `false` 预演。对存活的合法动作，业务检查返回 `true`。管理写入仍修改真实策略，`effectivePermissions` 列出真实策略允许的动作，角色与等级也按真实策略计算。官方引擎缺席或未就绪仍报告 `NOT_READY`。`allow-all` 由无需持久策略的宿主直接选择。

`explain()` 返回实际执行的 `allowed`、是否强制的 `enforced`、真实策略的 `decision`（含 `allowed`、`reason` 及适用时的 `until`），以及 `source`、`steps`、`truncated`、`policyRevision`、`catalogRevision`、`maxRank`、`expiresAt`。例如预演中的临时拒绝会得到 `allowed: true`、`enforced: false`、`decision.allowed: false`。`decision.until` 是胜出拒绝的截止时间，`expiresAt` 是当前视图下次可能变化的时间。未登记动作返回 `undeclared` 且实际 `allowed: false`。说明步骤保留裁决顺序和胜出依据，详细证据优先保留 `matched`、`shadowed`、`unregistered-scope`，再补 `expired`、`scope-mismatch`，总数上限 32。Workbench 分别显示实际结果、策略原因和两个期限。[解释实现](../../plugins/permissions/src/inspection.ts) · [当前界面消费字段](../../plugins/permissions/src/ui/test-permission.tsx)

## 交付边界与迁移

- **服务包与宿主。** `@pluxel/services/permissions` 提供规范导出、生成的控制材料、root 目录、generation 视图、引擎槽和两种内存模式。服务查找沿用 Context kernel 的 `ctx.service`，Host Service 通过现有生命周期钩子接收 Core 的代际提交。权限包拥有 `Perm.Context` 的构造、追加和取消语义，Host 命令通过 `ctx.permissionContext` 将它传给业务方法。命令发布、发现与传输的契约见[命令提案](COMMAND_PUBLICATION.md#谁拥有目录和调用身份)。
- **官方提供方与已知调用方。** `plugins/permissions/` 的 `PermissionRuntime` 使用服务目录，官方 `Permissions` 以默认非 fork 节点接入插槽并持有 SQLite、策略求值、写入恢复与 Workbench。使用旧 `declare`、`defaultScope.value()`、`permissions.context(...)`、`can(handle, request)` 的代码迁移为 `definePerm`、服务登记和 `can(handle, context)`。原来省略效果的动作显式填入 `'deny'`。插件的 `/control`、UI、fixtures 和 bench，以及本仓的装配与公开指南使用同一契约。源码归插件子仓，本仓维护联调指针和必要的 lockfile。[现行入口](../../plugins/permissions/src/index.ts) · [当前授权存储](../../plugins/permissions/src/database.ts)
- **已有策略数据。** 默认 `Permissions` 节点沿用其节点地址对应的库，保留业务插件定义地址、动作字符串、规范 selector、授权与成员 ID 以及策略修订。使用旧 `defaultScope` 的业务登记 `definePerm.scope('scope', String)`，已有规则继续匹配。已有多个 `Permissions` fork 的部署按原策略域分别映射到独立 Host 和对应存储，保持各域的超级主体与全局授权隔离。库位置发生变化时显式核对原节点与目标库的映射。[数据库 owner](../../packages/services/src/database/owner.ts) · [现有隔离及重启用例](../../plugins/permissions/tests/permissions.test.ts)

## 完成条件

- **受保护的业务读取。** 在真实 Host 中由已认证事件、携带 `ctx.permissionContext` 的命令和配置了主体的作业调用同一业务方法。对等输入得到一致裁决，取消保留原始原因，命令按契约映射拒绝、依赖不可用与超时。将频道 7 和 8 绑定到同一个有明细的项目，用管理脚本只授予用户 42 在频道 7 的导出权限。确认频道 7 取得明细，频道 8 与未授权主体得到 `FORBIDDEN`。分别核对拒绝、已取消请求和引擎不可用时明细读取次数均为零。必需服务缺失、可选审计降级与两种无库模式分别符合装配矩阵。
- **类型与发布产物。** 无仓库源码的消费项目可从真实 tarball 通过 Node ESM 导入，支持 `verbatimModuleSyntax`、`isolatedModules` 和可选 ref 的生成。分别打包只取 `Perm`、`definePerm.scope`、`createContext`、`type Perm` 的入口，核对最终 chunks 和外部依赖。只用 `definePerm.scope` 时移除 `actions`、`subject`，只用令牌时移除声明工具，只导入类型时没有权限运行时代码。上下文工厂可独立使用，四者均不带入官方引擎、SQLite 或 UI。类型检查拒绝错配键值、漏传上下文与声明表冒充句柄。运行时覆盖整数边界、`BigInt` 往返、键值幂等与冲突、跨 Host 和伪造值。[发行服务材料用例](../../packages/rolldown/tests/published-service-material.test.ts)
- **代际提交与撤回。** 两个业务 fork、Part、caller-view 分别按自身归属使用句柄。初始化失败、同批冲突、其他 Host 钩子拒绝、根与候选同时登记时，目录仅包含成功贡献。首次引擎 `provide` 后至提交前业务得到 `NOT_READY`。重复提供失败后现任引擎仍能按原版本写入并裁决。覆盖 owner 停止、引擎替换（含相同数字修订）、策略写入、到期和取消。在途读取只在原引擎结算，仍存活的业务句柄与上下文可在新引擎继续检查。
- **管理与持久存储。** `/control` 脚本能读状态、带版本写入、`explain` 并按查询结果撤销。通过真实 Workbench RPC 验证只读会话拒写、预演结果和策略原因分列、locale 故障可定位。覆盖离线动作预置、离线维度规则按 ID 撤销、原库跨重启读回、`COMMIT_UNKNOWN` 恢复查实、大批无关范围仍保留胜出证据。[Workbench 用例](../../plugins/permissions/tests/workbench.test.ts)
- **部署与运行开销。** 原生模块部署和 standalone 均能执行入口构造上下文、业务插件追加维度、官方引擎裁决的完整调用，且能识别跨 Host 的误用。既有基准分别测冷加载、预热单动作、同事件多动作、两维构造与追加，计数验证预热检查期间无 SQL、翻译求值或 DTO 编解码。[应用制品用例](../../packages/rolldown/tests/application-plugin.test.ts) · [现有基准](../../plugins/permissions/bench/hot-path.mjs)
