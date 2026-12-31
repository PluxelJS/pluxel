---
title: 权限管理
description: 声明业务动作，从可信入口传递身份，在读取或修改受保护资源前裁决。
---

`definePluginPermissions()` 声明插件的动作和作用域，`definePermissionSubject()` 声明主体键格式（纯静态、与运行时实例无关）。插件启动时用 `ctx.service(Perm)` 登记自己归属的定义，跨插件消费方或管理脚本可直接导入这些静态定义（或通过 `setup.attachTo` 传入）进行强类型检查与策略编排，不再需要手工拼接 `Plugin.definitionAddress()` 与字符串键。官方 `@pluxel/plugin-permissions` 提供 SQLite 策略、组继承和管理面。

## 在业务方法中裁决

报表插件用同一个 `Reports` 类型声明权限和命令。分别放到两个模块后，管理脚本可以只导入权限，命令调用方可以只导入命令。[如何拆分契约入口](../plugin-development/contracts.md#只导入插件契约)

```ts no-twoslash
// reports/permissions.ts
import { definePluginRef } from '@pluxel/core'
import { definePluginPermissions } from '@pluxel/services/permissions'
import type { Reports } from './index'

const ReportsRef = definePluginRef<Reports>()
export const reportPerms = definePluginPermissions(ReportsRef, {
	scopes: {
		project: { type: String, label: '报表项目' },
	},
	actions: {
		export: {
			label: '导出明细',
			description: '导出报表明细',
			defaultEffect: 'deny',
			scopes: ['project'],
		},
	},
})
```

```ts no-twoslash
// reports/commands.ts
import { definePluginRef } from '@pluxel/core'
import { TaggedError } from '@pluxel/core/better-result'
import { defineCommandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'
import { permContext } from '@pluxel/services/permissions'
import type { Reports } from './index'

export class ProjectNotFound extends TaggedError('project_not_found')<{
	readonly project: string
	readonly message: string
}> {
	override readonly name = 'ProjectNotFound'
	readonly code = 'project_not_found'
}

const ReportsRef = definePluginRef<Reports>()

export const reportCommands = definePluginCommands(ReportsRef, {
	export: defineCommandSpec({
		description: '导出一个项目的明细',
		input: Type.Object({ project: Type.String() }),
		output: Type.Array(Type.String()),
		context: { caller: permContext },
		errors: [ProjectNotFound],
	}),
})
```

插件直接调用与 Host 命令共用 `exportDetails`。业务方法收到可信调用者后，追加本次读取的项目维度，用 `perm.can` 裁决。

```ts no-twoslash
// reports/index.ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { Commands } from '@pluxel/commands/pluxel'
import { ForbiddenError, Perm } from '@pluxel/services/permissions'
import { ReportStore } from '../report-store'
import { ProjectNotFound, reportCommands } from './commands'
import { reportPerms } from './permissions'

@Plugin()
export class Reports extends BasePlugin {
	private readonly perm = this.ctx.service(Perm)

	constructor(private readonly store: ReportStore) {
		super()
	}

	async exportDetails(project: string, caller: Perm.Context) {
		const allowed = await this.perm.can(
			reportPerms.actions.export,
			caller.with(reportPerms.scopes.project, project),
		)
		if (!allowed) return Result.err(new ForbiddenError({ message: '无权导出此项目' }))

		const details = await this.store.readDetails(project)
		if (details === undefined) {
			return Result.err(new ProjectNotFound({ project, message: '项目不存在' }))
		}
		return Result.ok(details)
	}

	protected override init() {
		this.perm.register(reportPerms)
		this.ctx
			.service(Commands)
			.register(reportCommands.export, ({ project }, ctx) =>
				this.exportDetails(project, ctx.caller),
			)
	}
}
```

用 `scopes` 和 `actions` 的属性名声明持久化标识，优先采用 `project`、`export` 这类节点内短名。属性名由小写字母、数字、`_` 和 `-` 组成，可用 `.` 分段。模块顶层声明未导出的 `const ReportsRef = definePluginRef<Reports>()` 并传给 `definePluginPermissions` 的第一个参数。

`reportPerms.definition`、`reportPerms.actions.export.definition`、`reportPerms.scopes.project.definition` 和 `reportPerms.all.definition` 共享同一个冻结的插件地址。查询本插件的全部动作可以直接传 `listActions({ plugin: reportPerms })`。全局维度没有插件归属。[声明数据的所有权](../plugin-development/contracts.md#声明数据的所有权)

`perm.register(declaration)` 仅可在 Plugin 或 Part 的 `init()` 窗口内调用（构造期或运行期调用会被拒绝），支持同代 `init()` 内跨 Plugin 与多个 `PluginPart` 增量合并互不相交的 scopes/actions（重复定义报错），返回值为 `void`。Host 在该代提交时发布登记。准备失败时收回本代登记，并存的同定义 fork 须使用一致的声明。

动作按 `(definition, action)` 标识，插件维度按 `(definition, key)` 标识。`scopeId` 的文本形式为 `"<pluginDefRef>#<key>"`。两个插件各自声明的 `channel` 可以同时用于一个策略。动作的可选 `scopes` 可以引用本插件的维度名和其他插件导出的静态 `Perm.Scope`，供 Workbench 推荐维度。

动作与维度的 `label` 和 `description` 接受非空、良构的 Unicode 字符串或按请求语言返回文本的同步函数。动作的 `description` 必填，Workbench 优先用 `label` 作为短标题。使用 inlang / Paraglide 的插件可以写 `label: (locale) => m.export_details({}, { locale: resolveLocale(locale) })`。登记时校验默认文本，每次查询时解析请求语言，省略语言时由该插件的 `resolveLocale` 选择其 `baseLocale`。[插件国际化](../plugin-development/i18n.md)

`ctx.service(Perm)` 缺少安装时抛 `ContextServiceMissingError`。可选集成在模块顶层声明未导出的 `const PermRef = defineServiceRef<Perm>()`，从 `@pluxel/core` 导入 `defineServiceRef`，用 `import type { Perm }` 取得实例类型。`ctx.service(PermRef)` 在服务未安装时返回 `undefined`。适用于例如可省略频道字段的审计记录。[必需服务与可选集成](../host/services.md#必需服务与可选集成)

## 从可信入口传入身份

适配器在本代初始化时登记 `discordPerms`。消费方可以导入静态 `discordChannel`，或通过 `attachTo` 接入运行中的插件。接入的有效期由双方的生命周期管理。下面在事件处理函数中依据已验证的用户和频道构造 `caller`。作业入口从自身配置读取 `subjectKey` 和资源维度。

```ts no-twoslash
// discord-perms.ts
import { definePluginRef } from '@pluxel/core'
import { definePluginPermissions, definePermissionSubject } from '@pluxel/services/permissions'
import type { DiscordAdapter } from './discord'

const DiscordRef = definePluginRef<DiscordAdapter>()
export const discordPerms = definePluginPermissions(DiscordRef, {
	scopes: {
		channel: { type: BigInt, label: '频道' },
	},
})
export const discordChannel = discordPerms.scopes.channel
export const discordSubject = definePermissionSubject('discord', BigInt)
```

```ts no-twoslash
// 消息处理函数所在模块
import { createPermContext } from '@pluxel/services/permissions'
import { discordChannel, discordSubject } from './discord-perms'

// 在处理函数中使用已验证的事件
const caller = createPermContext(discordSubject.key(verifiedEvent.userId), {
	scopes: [discordChannel.of(verifiedEvent.channelId)],
	signal: verifiedEvent.signal,
})
const res = await reports.exportDetails(projectId, caller)
if (res.isErr()) return verifiedEvent.reply(res.error.message)
return verifiedEvent.replyFile(res.value)
```

通过 Host 命令目录调用同一方法时，可信服务端入口用 `permContext.of(caller)` 创建条目。下面使用已装配的命令目录和同一个 `caller`，可在会话内复用 `context` 数组。报表项目仍来自本次业务输入，频道维度随 `caller` 传入。[Host 可信上下文](../plugin-development/commands.md#传入可信上下文)

```ts no-twoslash
import { permContext } from '@pluxel/services/permissions'
import { ProjectNotFound, reportCommands } from './reports/commands'

const context = [permContext.of(caller)] as const
const res = await directory.execute(reportCommands.export, { project: projectId }, { context })
if (res.isErr()) {
	if (ProjectNotFound.is(res.error)) return verifiedEvent.reply(`项目 ${res.error.project} 不存在`)
	return verifiedEvent.reply(res.error.message)
}
return verifiedEvent.replyFile(res.value)
```

`subjectKey` 和字符串值须非空、良构且无 NUL。`definePermissionSubject` 以不带 `:` 的前缀生成规范键，例如 `'discord:42'`，`.parse()` 在前缀或编码不匹配时返回 `undefined`。`String`、安全整数 `Number` 及 `BigInt` 都可用作维度。数值的 wire 值用规范十进制文本，`-0` 归一为 `0`。

`createPermContext(subjectKey, { scopes: [scope.of(value)] })` 用静态 `Perm.Scope` 构造作用域条目。`context.with(scope, value)` 追加一个维度，`context.with(scope.of(value), ...)` 追加多个维度。重复添加同一维度与规范值会复用原上下文，冲突值和伪造条目抛 `TypeError`。`get(scope)` 返回该维度的原生类型或 `undefined`，匹配到同名但类型不同的维度时抛 `TypeError`。`toScopes()` 生成按 `scopeId` 排序的 `{ definition?, key, value: string }` 列表，供传输或审计；策略引擎侧可通过 `ScopeCatalog.contextFromDto(subjectKey, { scopes?, signal? })` 将 wire DTO 列表按当前目录还原为原生 `Perm.Context`。`withSignal(signal)` 合并取消并传播原始原因。

同一上下文可用于采用对应维度的多个 Host。每个 Host 只投影自己的目录中已登记的维度，并拒绝与登记类型冲突的维度。

## 装配与裁决状态

```ts
import { defineHostApplication } from '@pluxel/host'
import { PermissionsPlugin } from '@pluxel/plugin-permissions'
import { permissions } from '@pluxel/services/permissions'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'
import { Reports } from './reports'
import { commands } from '@pluxel/commands/pluxel'
import { ReportStore } from './report-store'

export default defineHostApplication(() => ({
	policy: { defaultAutoStart: true },
	plugins: [PermissionsPlugin, ReportStore, Reports],
	services: [sqlite(libsql({ directory: './data/sqlite' })), permissions(), commands()],
}))
```

| 安装                                                     | 合法且已提交的动作                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `permissions()` 或 `{ mode: 'provider' }`                | 采用已提交且已就绪的引擎。缺席、撤回及恢复期间报告 `not_ready`。                     |
| `permissions({ mode: 'allow-all' })`                     | 显式放行，仍校验身份、动作定义、取消及代际。                                         |
| `permissions({ mode: 'default-effect', allowSubjects })` | 用声明的默认效果裁决，无数据库模式下显式名单主体可放行。`allowSubjects` 省略时为空。 |

应用在装配期通过 `permissions({ scopes: [defineRootPermissionScope({ key: 'tenant', type: String })] })` 登记跨插件共享的全局维度。各方用同一个静态定义构造情境和选择器，应使用与策略中已有维度一致的键和类型。

两种内存模式可独立安装，官方 `PermissionsPlugin` 插件需要 `provider` 模式的引擎插槽。应用可以把 `permissions()` 加在 `servicesPreset()` 的服务列表中。[Host 服务组合](../host/services.md)

自定义策略提供方实现 `PermissionEngine.Runtime` 的 `can` 和 `access`，还可提供同步的 `cached.can` 或 `cached.access`。[引擎接纳与缓存读取](https://github.com/PluxelJS/pluxel/blob/main/engineering/HOST.md#权限目录与引擎)

`await perm.can(action, context)` 用静态 `Perm.Action` 检查已提交的动作。调用者运行代结束或目标动作离线时返回 `false`，重启后同一个定义会解析到当前登记。伪造的动作、上下文和已登记维度的类型冲突抛 `TypeError`。代际提交前或引擎暂不可用时，`PermissionEngineError.reason` 为 `not_ready`。过载和多次跨越版本分别报告 `overloaded` 和 `policy_busy`。

业务方法可按产品契约处理拒绝，例如报表方法返回由 `@pluxel/services/permissions` 提供的 `ForbiddenError`。通过 `permContext` 调用时，Host 将已合成的取消信号传给权限检查，并将未处理的 `PermissionEngineError` 映射为 `DependencyError`。直接调用方法可用 `PermissionEngineError.is(error)` 判别引擎错误，或处理原始取消原因。

在同一主体和资源范围内检查多个动作，先取 `const access = await perm.access(context)`。后续判断同步复用同一策略和目录版本。`access.can(action)` 检查一个动作，`access.canAll(actions)` 要求全部允许，`access.canAny(actions)` 要求至少一个允许。后二者对空数组分别返回 `true` 和 `false`。`access.checkMany(actions)` 按输入顺序返回各动作的布尔值，`access.filterAllowed(items, item => item.action)` 保留获准的原始项。动作数组缺项或包含伪造值时抛 `TypeError`。

视图公开 `subjectKey`、`policyRevision`、`catalogRevision`、`expiresAt` 和 `isFresh`。策略、目录、引擎或所属插件运行代变更，或到达截止时间，都会使判定抛出 `reason: 'stale_view'` 的引擎错误。需要继续时，用当前上下文重新获取视图。`expiresAt: null` 表示没有截止时间。事件取消时传播原始原因。

## 策略顺序与角色继承

官方引擎依次检查主体直接规则、显式角色层、基础角色 `@everyone` 与动作默认效果。同一个主体或角色的同一个范围桶中，更具体的动作 pattern 优先，依次为完全匹配、较长的 `report.*` 型前缀、插件通配 `*` 及跨插件全局通配（`ALL_PERMISSIONS_TARGET`）。同层跨范围桶的冲突以拒绝优先。

数据库首次迁移会创建不可删除的基础角色 `@everyone`（`BASE_ROLE_ID = 1`），并预置一个普通的默认管理员角色 `admin`（`rank: 100`，带跨插件全局通配 `*` 允许规则）。`admin` 只是普通默认权限组，可以自由改名、调整等级/规则、按作用域绑定成员，或直接删除；删除后不会在重启时重新创建。

显式角色从最高 `rank` 向下裁决，同 `rank` 冲突以拒绝优先；`rank: null` 的功能组不抬高 `outranks` 职级，在显式 rank 0 层参与规则归并。非基础角色可通过 `parentIds` 继承其他角色（静态无环 DAG）：当主体绑定某个子角色时，会在该绑定的同一范围与有效期内自动激活其全部传递父角色，并由各角色的 `rank` 决定覆盖顺序（通常子角色 `rank` 高于父角色）。成员绑定与角色授权各自匹配范围，同一角色的有效绑定采用最晚到期时间。期限用有限 Unix 毫秒，`null` 表示永久。

## 管理规则和解释结果

官方 `PermissionsPlugin` 实例的 `can(target, context)`、`explain(target, context)`、`batchExplain(targets, context)`、`access(context)`、`getEffectivePermissions(context, options?)` 和 `getSubjectRoleSummary(context, options?)` 统一接受原生 `Perm.Context` 或 `{ subjectKey, scopes?, signal? }` 作为身份入参；`target` 接受静态动作定义或 `{ definition, action }`。就绪的实例对格式合法但未登记的地址返回拒绝。管理视图的类型为 `Perm.Access<PermissionActionAddress>`，五个判断方法与业务视图相同。

Vite 项目脚本在 Host 进程内从 `/control` 借用官方实例。下面的脚本按当前版本授予频道 7 的导出权限，再把判定及其策略修订号一起返回。视图留在本次执行中，脚本结果和 Workbench RPC 只传输数据。

```ts
import type { Script } from '@pluxel/agent-sdk/host'
import { PermissionsPlugin } from '@pluxel/plugin-permissions/control'
import { discordChannel } from './discord-perms'
import { reportPerms } from './reports/permissions'

export default (async (sdk, { signal }) => {
	const { instance } = await sdk.plugin(PermissionsPlugin).instance()
	const subjectKey = 'discord:42'
	const target = reportPerms.actions.export
	const { policyRevision } = await instance.getStatus()
	const saved = await instance.setGrant({
		expectedRevision: policyRevision,
		owner: { kind: 'subject', subjectKey },
		target,
		selector: discordChannel.eq(7n),
		effect: 'allow',
	})
	if (saved.isErr()) return { saved: false as const, error: saved.error }
	const access = await instance.access({
		subjectKey,
		scopes: [discordChannel.of(7n), reportPerms.scopes.project.of('A')],
		signal,
	})
	return {
		saved: true as const,
		allowed: access.can(target),
		policyRevision: access.policyRevision,
	}
}) satisfies Script
```

`selector` 接受由静态 `Perm.Scope` 构造的选择器，例如 `allOfScopes(discordChannel.eq(7n), reportPerms.scopes.project.eq('A'))`。跨进程使用 `{ definition?, key, values }[]`。省略或 `[]` 表示全局，每维最多 128 个值，保存时按规范文本去重排序。

用 `target` 指定授权对象。本地可传单个动作 `reportPerms.actions.export`、前缀模式 `reportPerms.pattern('report.*')`、插件下所有动作 `reportPerms.all` 或跨插件全局通配 `ALL_PERMISSIONS_TARGET`（`{ definition: '*', pattern: '*' }`）。Workbench RPC 使用 `target: { definition, pattern }`（全局通配为 `{ definition: '*', pattern: '*' }`）。

需要校验外部输入时，从 `@pluxel/services/permissions` 导入 `parsePermissionActionName` 或 `parsePermissionActionPattern`。前者只接受精确动作名，后者还接受 `*` 和 `report.*` 这样的末尾通配符。两者都原样返回合法字符串，格式错误时抛出 `TypeError`。校验通过只说明格式合法，动作是否已登记由目录决定。

按资源查询或清理策略统一使用 `listByScope({ scope })` 和 `clearScopePolicy({ scope, expectedRevision })`。`scope` 可以是 `scopeDef.of(value)` 创建的条目，也可以是 `context.toScopes()` 返回的单个资源。若手头只有 `scopeId` 和规范文本 `value`，先用 `const scope = { ...parsePermissionScopeId(scopeId), value }` 还原资源（`formatPermissionScopeId(address)` 与 `parsePermissionScopeId` 严格互逆）。Workbench RPC 继续接收 `{ scopeId, value }`。

`getStatus()` 提供 `enforce`、`policyRevision` 和 `catalogRevision`。写入时携带 `expectedRevision`（以及可选 `signal` 用于取消排队等待；原子 SQLite 批次一旦开始则完成并返回真实回执），用 `applyChanges` 在单次原子批次内组合多条编辑：

- 角色与继承：`create-role`（可带批次内 `ref`、`description` 与 `parents`）、`update-role`、`delete-role`、`set-role-parents`；单步便捷方法另有 `createRole`、`updateRole`、`deleteRole`、`setRoleParents`。
- 规则：`set-grant`（`owner` 支持 `{ kind: 'new-role', ref }`）、`update-grant`（原地修改 `pattern` 或同归属 `target`，以及 `selector / effect / expiresAt`）、`revoke-grant`、`revoke-grant-by-key`；单步便捷方法另有 `setGrant`、`updateGrant`、`revokeGrant`。
- 成员：`set-membership`（`role` 为 `{ kind: 'role', roleId }` 或 `{ kind: 'new-role', ref }`）、`update-membership`（原地修改 `selector / expiresAt`）、`revoke-membership`、`revoke-membership-by-key`；单步便捷方法另有 `setMembership`、`updateMembership`、`revokeMembership`。

`applyChanges` 返回 `policyRevision` 以及新建角色的 `createdRoles`（`ref -> roleId` 映射）。`revision_conflict` 带当前版本，`invalid_policy` 提供字段位置。`commit_unknown` 后先等恢复再读取事实。`setGrant` 默认要求 pattern 匹配当前动作，`allowInactive: true` 可显式预置离线动作。`pruneExpired()` 省略版本时在串行写入内取当前版本。

管理台和巡检脚本按任务选择读取入口。分页修订变化后从首页重新读取。

- `getWorkspaceOverview({ locale?, signal? })` 返回状态、角色概览（含 `grantCount / memberCount / parentIds`）和已注册维度。`getOwnerPolicy({ owner, signal? })` 返回指定角色或主体的直接规则、展开后的继承规则（含来源角色 `fromRoleId`）和成员绑定。
- `listPolicySubjects({ query?, roleId?, cursor?, signal? })` 按索引分页列出已有策略的主体。`listGrants` 和 `listSubjectRoles` 返回规范 selector。当前可解析的 selector 可传回编辑接口，含离线维度的规则仍可按 `grantId` 或 `membershipId` 撤销。这些策略查询可传 `signal` 取消等待。
- `listActions({ plugin?, query?, locale?, cursor?, limit? })` 支持每页 1–500 条（默认 50）。它和 `listScopes` 直接读取内存目录，均不接收 `signal`。`listActions`、`listGrants`、`getEffectivePermissions` 的 `plugin` 筛选条件可传静态声明 `reportPerms` 或任意 `PluginDefinitionTarget`（插件类、`.fork(id)`、`/control` 描述符、`PluginRef` 或纯 `PluginDefinitionAddress`）。
- `getSubjectRoleSummary(context, { outranks? })` 返回该情境的有效角色（继承激活的角色带 `inheritedFromRoleId`）和最高等级，传入 `outranks` 还可比较另一主体上下文或 `{ rank }`。

`explain` 返回的 `allowed` 是实际结果，`decision` 给出真实策略的裁决和原因。`decision.until` 是胜出拒绝的期限，`expiresAt` 是本次动作解释下次可能变化的时间。`getEffectivePermissions` 在动作说明生成后复核事件与快照，期间取消会传播原始原因，目录、策略或期限失效会抛 `stale_view`。

`PermissionsPluginConfig.enforce` 默认为 `true`。设为 `false` 时启用预演，静态动作定义和管理地址对当前有效动作都报告放行。`explain().decision`、`getEffectivePermissions` 和角色摘要仍报告真实策略。Workbench 使用已认证会话，按 `workbench.readers` 和 `workbench.writers` 的 `{ provider, subject }` 匹配权限，并按界面语言读取动作说明。省略 `workbench` 时使用 Host 已认证会话，显式 `{}` 拒绝所有会话。

### 在权限工作台编排策略与选择候选

目录插件可以在 `init()` 通过 `permissions.registerCandidates({ subjects?, scopes? })` 把人、账号或资源按能力路由接入权限页。`subjects` 仅在主体搜索时调用，返回 `{ items: [{ subjectKey, label, description? }], hint? }`；`scopes` 用 `definePermissionScopeCandidates(scope, handler)` 绑定到静态 `Perm.Scope`，仅在对应 `scopeId` 搜索时调用，且 `items` 的 `value` 直接使用该维度的原生类型（如 `bigint` / `number` / `string`），由权限插件按注册 codec 校验并编码后附带 `scopeId` 回传。每个处理函数接收查询以及管理会话的 `{ principal, signal }`，Workbench 以可选 `locale` 指定展示语言，查询含 `action` 或已选 `scopes` 时可据此筛选并返回 `hint`。会话结束或注销时会取消来源调用，迟到结果会丢弃。登记随调用插件停止撤回，返回的句柄既可直接调用注销，也支持 `using`（`Symbol.dispose`）。

权限页采用主从暂存编辑器布局，并面向大规模插件、角色与主体做了渐进式披露：

- **左侧实体导航**：顶部以 `角色 (N) | 主体` 分页切换，并保留「最近访问」快速条与「仅看已改」筛选；`@everyone`（默认基线基础组）置顶固定在角色列表首位，一键直达；其下支持按职级（可折叠分组，拖拽或上下键批量重排 `rank`）或继承树浏览及新建角色；主体页融合候选搜索、`按角色筛选`、防抖过滤与游标分页，快速打开任意主体编辑。
- **右侧主编辑区**：内联编辑角色名称、等级、备注、继承关系（自动过滤成环选项，父组等级高于或等于子组时内联提示并支持一键拉升，子角色超过 4 个自动折叠为计数 Popover）与可检索分页的成员绑定；权限表格采用惰性挂载 Popover、原生轻提示、按插件/维度/效果/暂存多维筛选、可折叠「按插件分组」、50 条分页与截断服务端检索兜底，以及继承规则智能折叠与一键覆写；底部快捷添加条内置插件级与前缀级通配符选项、`limit` 渲染上限、「按插件批量选」双栏目录树选择器、离线动作预置、按所属插件分组的作用域选择器（同名本地键自动按插件消歧）与「锁定情境 / 最近情境」连续录入。
- **多组矩阵与滑出抽屉**：顶栏可一键切换到「多组矩阵」，支持按插件折叠、粘性表头与首列、「职级前 6 / 功能组 / 含基础组」列预设以及「全部 / 已配置 / 仅看差异」视图切换；所有编辑先进入暂存草稿，可在按对象分组的 Diff 预览中按对象或逐项撤销后原子保存（遇版本冲突保留草稿）。「模拟测试」与「范围与维护」以右侧抽屉滑出，不打断当前编辑，命中的规则和角色名均可一键跳转归属编辑。只读管理会话可完整浏览、搜索候选和运行模拟测试；候选来源未登记时可直接填写主体键和资源值。

## 迁移已有数据库

默认 `PermissionsPlugin` 节点使用新的具名导出地址。更新部署文件中的节点引用。停写与备份后，先确认 SQLite journal 的已应用记录与当前迁移 SQL 一致，再将权限库复制到新地址与原迁移 lineage 对应的文件。迁移记录不一致的库需要先完成该版本的数据迁移。授权规则以业务插件定义地址、动作字符串和 `scopeId` 关联。改写插件声明时沿用这些标识即可读回原规则、ID 和策略修订。已有规则使用全局 `scope` 字符串维度时，在 Host 装配中登记 `defineRootPermissionScope({ key: 'scope', type: String })`。

使用多个 `PermissionsPlugin` fork 的部署须为每个策略域建立独立 Host、SQLite 目录和默认节点，保留各域的角色、全局授权及业务定义地址。停写并备份后，核对每个源节点与目标节点的映射，将源库复制到目标目录。libSQL 文件名由目标节点地址和迁移 lineage 决定。启动后逐域核对策略修订、授权与绑定 ID，并各验证一个允许和拒绝场景。[数据库迁移](../plugin-development/database.md#数据库迁移migration-evolution)
