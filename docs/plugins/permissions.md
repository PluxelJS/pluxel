---
title: 权限管理
description: 声明业务动作，从可信入口传递身份，在读取或修改受保护资源前裁决。
---

`@pluxel/services/permissions` 的 `definePerm` 可在创建 Host 前声明动作、维度和主体键格式。插件启动时用 `ctx.service(Perm)` 登记自己的动作和维度。聊天、网关或调度入口根据已认证的主体或配置的作业账号构造不可变的 `Perm.Context`，业务方法按资源维度检查权限。官方 `@pluxel/plugin-permissions` 提供 SQLite 策略和管理面。

## 在业务方法中裁决

下面的报表插件在读明细前追加项目维度。调用者可以把业务拒绝显示成 `FORBIDDEN`，也可以转入有权限的业务动作。

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { definePerm, Perm } from '@pluxel/services/permissions'
import { Commands } from '@pluxel/services/commands'
import { obj, Type } from '@pluxel/commands/typebox'
import { ReportStore } from './report-store'

const project = definePerm.scope('report.project', String)
const report = definePerm.actions({
	exportDetails: {
		action: 'report.export-details',
		description: '导出报表明细',
		defaultEffect: 'deny',
	},
})

@Plugin()
export class Reports extends BasePlugin {
	private readonly perm = this.ctx.service(Perm)
	private readonly project = this.perm.registerScope(project)
	private readonly actions = this.perm.registerActions(report)

	constructor(private readonly store: ReportStore) {
		super()
	}

	private readonly exportReport = this.perm.protect({
		action: this.actions.exportDetails,
		scope: { key: this.project, fromInput: 'project' },
		execute: async ({
			project,
		}: {
			project: string
		}): Promise<Result<readonly string[], { code: 'PROJECT_NOT_FOUND' }>> => {
			const details = await this.store.readDetails(project)
			return details === undefined ? Result.err({ code: 'PROJECT_NOT_FOUND' }) : Result.ok(details)
		},
	})

	exportDetails(project: string, caller: Perm.Context) {
		return this.exportReport.execute({ project }, caller)
	}

	protected override init() {
		this.ctx.service(Commands).register({
			name: 'report.export',
			description: '导出一个项目的明细',
			input: obj({ project: Type.String() }),
			output: Type.Array(Type.String()),
			operation: this.exportReport,
			mapResult: (result) =>
				result.mapError((error) => ({
					code: 'REJECTED' as const,
					reason: error.code,
					message: '项目不存在',
				})),
		})
	}
}
```

在字段初始化或 `init()` 登记动作和维度。动作名由小写字母、数字、`_` 和 `-` 组成，可用 `.` 分段。持久规则以插件定义地址和 `action` 字符串为准，代码表的成员名可以改动。`description` 接受非空、良构的 Unicode 字符串，也接受返回这种文本的同步函数。函数的默认文本在登记时校验，管理查询按所选 `locale` 求值。并存的同定义 fork 须使用一致的动作声明，句柄归各自运行代。

`ctx.service(Perm)` 缺少安装时抛 `ContextServiceMissingError`。可选集成在模块顶层声明未导出的 `const PermRef = defineServiceRef<Perm>()`，从 `@pluxel/core` 导入 `defineServiceRef`，用 `import type { Perm }` 取得实例类型。`ctx.service(PermRef)` 在服务未安装时返回 `undefined`。适用于例如可省略频道字段的审计记录。[必需服务与可选集成](../host/services.md#必需服务与可选集成)

## 从可信入口传入身份

在适配器的字段初始化或 `init()` 登记 `discordChannel`。通过认证事件取得用户，并使用服务端频道绑定选择报表项目。作业传入配置的 `subjectKey` 和维度。命令入口用 `bindCommandCaller(directory, context)` 绑定身份，插件直接调用和命令目录共用上面的保护操作。授权拒绝在读取报表前返回，领域错误只在命令边界翻译。[Host 业务命令](../plugin-development/commands.md#在-host-发布业务命令)

```ts
import { createContext, definePerm } from '@pluxel/services/permissions'

export const discordChannel = definePerm.scope('discord.channel', BigInt)
export const discordSubject = definePerm.subject('discord', BigInt)

// channel 是适配器通过 perm.registerScope(discordChannel) 取得的键。
const context = createContext(discordSubject.key(verifiedEvent.userId), {
	scopes: [[channel, verifiedEvent.channelId]],
	signal: verifiedEvent.signal,
})
const exported = await reports.exportDetails(projectId, context)
if (exported.isErr()) await verifiedEvent.reply(exported.error.code)
else await verifiedEvent.replyFile(exported.value)
```

`subjectKey` 和字符串值须非空、良构且无 NUL。`definePerm.subject` 以不带 `:` 的前缀生成规范键，例如 `'discord:42'`，`.parse()` 在前缀或编码不匹配时返回 `undefined`。`String`、安全整数 `Number` 及 `BigInt` 都可用作维度。数值的 wire 值用规范十进制文本，`-0` 归一为 `0`。

`context.with(key, value)` 或 `context.with([key1, value1], [key2, value2])` 返回追加维度后的上下文。同键同规范值幂等，异值、假键和跨 Host 键抛 `TypeError`。`get(key)` 保持值类型，`toScopes()` 在传输或审计时生成按键排序的 `{ key, value: string }` 列表。`withSignal(signal)` 合并取消并传播原始原因。

## 装配与裁决状态

```ts
import { defineHostApplication } from '@pluxel/host'
import { Permissions } from '@pluxel/plugin-permissions'
import { permissions } from '@pluxel/services/permissions'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'
import { Reports } from './reports'
import { commands } from '@pluxel/services/commands'
import { ReportStore } from './report-store'

export default defineHostApplication(() => ({
	plugins: [
		{ plugin: Permissions, autoStart: true },
		{ plugin: ReportStore, autoStart: true },
		{ plugin: Reports, autoStart: true },
	],
	services: [sqlite(libsql({ directory: './data/sqlite' })), permissions(), commands()],
}))
```

| 安装                                                     | 合法且已提交的动作                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------- |
| `permissions()` 或 `{ mode: 'provider' }`                | 采用已提交且已就绪的引擎。缺席、撤回及恢复期间报告 `NOT_READY`。       |
| `permissions({ mode: 'allow-all' })`                     | 显式放行，仍校验身份、句柄、取消及代际。                               |
| `permissions({ mode: 'default-effect', superSubjects })` | 用声明的默认效果裁决，显式超级主体可放行。`superSubjects` 省略时为空。 |

两种内存模式可独立安装，官方 `Permissions` 插件需要 `provider` 模式的引擎插槽。应用可以把 `permissions()` 加在 `servicesPreset()` 的服务列表中。[Host 服务组合](../host/services.md)

自定义策略提供方实现 `PermissionEngine.Runtime` 的 `can` 和 `access`，还可提供同步的 `cached.can` 或 `cached.access`。[引擎接纳与缓存读取](https://github.com/PluxelJS/pluxel/blob/main/engineering/HOST.md#权限目录与引擎)

`await perm.can(handle, context)` 返回当前是否放行。本代已撤回的真句柄返回 `false`，其他 owner 的句柄、伪造值或错误 Host 的上下文抛 `TypeError`。插件代际提交前或引擎暂不可用时抛 `PermissionEngineError`，其 `code` 为 `NOT_READY`。过载和多次跨越版本分别报告 `OVERLOADED`、`POLICY_BUSY`。

在同一主体和资源范围内检查多个动作，先取 `const access = await perm.access(context)`。后续判断同步复用同一策略和目录版本。`access.can(handle)` 检查一个动作，`access.canAll(handles)` 要求全部允许，`access.canAny(handles)` 要求至少一个允许。后二者对空数组分别返回 `true` 和 `false`。`access.checkMany(handles)` 按输入顺序返回各动作的布尔值，`access.filterAllowed(items, item => item.handle)` 保留获准的原始项。动作数组有缺项或含其他运行代的句柄时抛 `TypeError`。

视图公开 `subjectKey`、`policyRevision`、`catalogRevision`、`expiresAt` 和 `isFresh`。策略、目录、引擎或所属插件运行代变更，或到达截止时间，都会使判定抛出 `STALE_VIEW`。需要继续时，用当前上下文重新获取视图。`expiresAt: null` 表示没有截止时间。事件取消时传播原始原因。

## 策略顺序

官方引擎依次检查超级主体、主体直接规则、显式角色层、基础角色 `@everyone` 与动作默认效果。同一个主体或角色的同一个范围桶中，更具体的动作 pattern 优先，依次为完全匹配、较长的 `report.*` 型前缀及 `*`。同层跨范围桶的冲突以拒绝优先。显式角色从最高 rank 向下裁决，同 rank 冲突以拒绝优先。成员绑定与角色授权各自匹配范围，同一角色的有效绑定采用最晚到期时间。期限用有限 Unix 毫秒，`null` 表示永久。

## 管理规则和解释结果

官方 `Permissions` 实例按动作地址 `{ definition, action }` 查询。只需布尔结果时调用 `await permissions.can(address, context)`。同一情境下判断多个动作，或需要同时取得裁决和它的版本时，调用 `await permissions.access(context)`。两个入口都接受原生 `Perm.Context`，也接受 `{ subjectKey, scopes?, signal? }`。就绪的实例对格式合法但未登记的地址返回 `false`。管理视图的类型为 `Perm.Access<PermissionAddress>`，五个判断方法与按句柄检查的业务视图相同。

上传脚本在 Host 进程内从 `/control` 借用官方实例。下面的脚本按当前版本授予频道 7 的导出权限，再把判定及其策略修订号一起返回。视图留在本次执行中，脚本结果和 Workbench RPC 只传输数据。

```ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Permissions } from '@pluxel/plugin-permissions/control'
import { Reports } from './generated/control'

export default (async (sdk, { signal }) => {
	const { instance } = await sdk.plugin(Permissions.nodeAddress()).instance()
	const address = { definition: Reports.address(), action: 'report.export-details' }
	const subjectKey = 'discord:42'
	const { policyRevision } = await instance.status()
	const saved = await instance.setGrant({
		expectedRevision: policyRevision,
		owner: { kind: 'subject', subjectKey },
		definition: address.definition,
		pattern: address.action,
		selector: [{ key: 'discord.channel', values: ['7'] }],
		effect: 'allow',
	})
	if (saved.isErr()) return { saved: false as const, error: saved.error }
	const access = await instance.access({
		subjectKey,
		scopes: [
			{ key: 'discord.channel', value: '7' },
			{ key: 'report.project', value: 'A' },
		],
		signal,
	})
	return {
		saved: true as const,
		allowed: access.can(address),
		policyRevision: access.policyRevision,
	}
}) satisfies Script
```

`selector` 的各键同时满足，同键的任一候选满足即可。省略或 `[]` 表示全局。每个键最多 128 个候选，保存时对规范文本去重排序。应用内管理代码也能组合已登记键的原生条件，例如 `allOf(channel.eq(7n), project.eq('A'))`。

`status()` 提供 `enforce`、`policyRevision` 和 `catalogRevision`。写入时携带 `expectedRevision`，用 `applyChanges` 原子提交多条编辑。`REVISION_CONFLICT` 带当前版本，`INVALID_POLICY` 提供字段位置。`COMMIT_UNKNOWN` 后先等恢复再读取事实。`setGrant` 默认要求 pattern 匹配当前动作，`allowInactive: true` 可显式预置离线动作。`pruneExpired()` 省略版本时在串行写入内取当前版本。

`listGrants` 和 `listSubjectRoles` 返回规范 selector。当前可解析的 selector 可传回编辑接口，含离线维度的规则仍可按 `grantId` 或 `membershipId` 撤销。`listByScope` 和 `clearScopePolicy` 按单键单值查询或清理。`subjectRoleSummary({ context })` 返回该情境的有效角色和最高等级，传入 `outranks` 还可比较主体或指定等级。比较两个主体时，摘要的 `expiresAt` 取两个绑定中较早的有效期。分页修订变化后从首页重新读取。

需要定位命中规则时，调用官方插件的 `await permissions.explain({ ...address, context })`。返回的 `allowed` 是实际结果，`decision` 给出真实策略的裁决和原因。`decision.until` 是胜出拒绝的期限，`expiresAt` 是本次动作解释下次可能变化的时间。`explain` 和 `effectivePermissions` 的请求也可用 `subjectKey`、`scopes` 与 `signal` 指定情境。`effectivePermissions` 在动作说明生成后复核事件与快照，期间取消会传播原始原因，目录、策略或期限失效会抛 `STALE_VIEW`。

`PermissionsConfig.enforce` 默认为 `true`。设为 `false` 时启用预演，业务句柄和管理地址对当前有效动作都报告放行。`explain().decision`、`effectivePermissions` 和角色摘要仍报告真实策略。Workbench 使用已认证会话，按 `workbench.readers` 和 `workbench.writers` 的 `{ provider, subject }` 匹配权限，并按界面语言读取动作说明。省略 `workbench` 时使用 Host 已认证会话，显式 `{}` 拒绝所有会话。

## 迁移已有数据库

默认 `Permissions` 节点沿用原地址、迁移 lineage 和 SQLite 目录。保留业务插件定义地址、动作字符串及范围名，即可读回规则、ID 和策略修订。使用旧默认范围的业务须登记 `definePerm.scope('scope', String)`，原先省略的动作效果填入 `'deny'`。

使用多个 `Permissions` fork 的部署须为每个策略域建立独立 Host、SQLite 目录和默认节点，保留各域的 `superSubjects`、全局授权及业务定义地址。停写并备份后，核对每个源节点与目标节点的映射，将源库复制到目标目录。libSQL 文件名由目标节点地址和迁移 lineage 决定。启动后逐域核对策略修订、授权与绑定 ID，并各验证一个允许和拒绝场景。[数据库迁移](../plugin-development/database.md#数据库迁移migration-evolution)
