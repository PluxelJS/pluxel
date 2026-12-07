---
title: 权限管理
description: 声明业务动作，从可信入口传递身份，在读取或修改受保护资源前裁决。
---

`definePerm` 可在创建 Host 前声明归属插件的动作、作用域与主体键格式（纯静态、与运行时实例无关）。插件启动时用 `ctx.service(Perm)` 登记自己归属的定义，跨插件消费方或管理脚本可直接导入这些静态定义（或通过 `attachTo` 传入）进行强类型检查与策略编排，不再需要手工拼接 `Plugin.address()` 与字符串键。官方 `@pluxel/plugin-permissions` 提供 SQLite 策略、组继承和管理面。

## 在业务方法中裁决

下面的报表插件用 `definePerm.plugin(Reports, ...)` 声明归属本插件的作用域和动作，并在读明细前追加项目维度。调用者可以把业务拒绝显示成 `FORBIDDEN`，也可以转入有权限的业务动作。

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { definePerm, Perm } from '@pluxel/services/permissions'
import { Commands } from '@pluxel/services/commands'
import { obj, Type } from '@pluxel/commands/typebox'
import { ReportStore } from './report-store'

@Plugin()
export class Reports extends BasePlugin {
	private readonly perm = this.ctx.service(Perm)
	private readonly perms = this.perm.register(reportPerms)

	constructor(private readonly store: ReportStore) {
		super()
	}

	private readonly exportReport = this.perm.protect({
		action: this.perms.actions.exportDetails,
		scope: { key: this.perms.scopes.project, fromInput: 'project' },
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

export const reportPerms = definePerm.plugin(Reports, {
	scopes: {
		project: {
			key: 'project',
			type: String,
			label: '报表项目',
			description: '按项目隔离导出与查看权限',
		},
	},
	actions: {
		exportDetails: {
			action: 'report.export-details',
			description: '导出报表明细',
			defaultEffect: 'deny',
			scopes: ['project'],
		},
	},
})
```

在字段初始化或 `init()` 用 `perm.register(pluginDecl)`（或单独的 `registerScope` / `registerScopes` / `registerActions`）登记本插件归属的动作和作用域。动作名和本地作用域键均由小写字母、数字、`_` 和 `-` 组成，可用 `.` 分段。归属插件的作用域规范标识为 `(definition, key)`（文本形式 `scopeId = "<pluginDefRef>#<key>"`），不同插件使用相同本地键名（例如各自声明 `channel`）天然隔离、零碰撞；纯 Host 级全局维度可用 `definePerm.rootScope(key, type, options?)` 声明并由 Host 根级注册。`description` 与维度的 `label` 均接受非空、良构的 Unicode 字符串或按 `locale` 返回文本的同步函数。动作条目可通过可选 `scopes` 声明推荐作用域（支持本插件作用域键名或外部静态 `ScopeDef`）。并存的同定义 fork 须使用一致的动作与作用域声明，任何插件都不能注册不属于自己的定义。

`ctx.service(Perm)` 缺少安装时抛 `ContextServiceMissingError`。可选集成在模块顶层声明未导出的 `const PermRef = defineServiceRef<Perm>()`，从 `@pluxel/core` 导入 `defineServiceRef`，用 `import type { Perm }` 取得实例类型。`ctx.service(PermRef)` 在服务未安装时返回 `undefined`。适用于例如可省略频道字段的审计记录。[必需服务与可选集成](../host/services.md#必需服务与可选集成)

## 从可信入口传入身份

在适配器的字段初始化或 `init()` 登记 `discordChannel`。通过认证事件取得用户，并使用服务端频道绑定选择报表项目。作业传入配置的 `subjectKey` 和维度。命令入口用 `bindCommandCaller(directory, context)` 绑定身份，插件直接调用和命令目录共用上面的保护操作。授权拒绝在读取报表前返回，领域错误只在命令边界翻译。[Host 业务命令](../plugin-development/commands.md#在-host-发布业务命令)

```ts
import { createContext, definePerm } from '@pluxel/services/permissions'

export const discordChannel = definePerm.scope(DiscordAdapter, 'channel', BigInt, { label: '频道' })
export const discordSubject = definePerm.subject('discord', BigInt)

// 既可用已注册的 ScopeKey，也可直接用静态 ScopeDef（.of() 带类型校验）
const context = createContext(discordSubject.key(verifiedEvent.userId), {
	scopes: [discordChannel.of(verifiedEvent.channelId)],
	signal: verifiedEvent.signal,
})
const exported = await reports.exportDetails(projectId, context)
if (exported.isErr()) await verifiedEvent.reply(exported.error.code)
else await verifiedEvent.replyFile(exported.value)
```

`subjectKey` 和字符串值须非空、良构且无 NUL。`definePerm.subject` 以不带 `:` 的前缀生成规范键，例如 `'discord:42'`，`.parse()` 在前缀或编码不匹配时返回 `undefined`。`String`、安全整数 `Number` 及 `BigInt` 都可用作维度。数值的 wire 值用规范十进制文本，`-0` 归一为 `0`。

`context.with(scopeRef, value)` 或 `context.with(scopeRef.of(value), ...)` 返回追加维度后的上下文，`scopeRef` 同时接受已注册 `Perm.ScopeKey` 与静态 `ScopeDef`。同维度同规范值幂等，异值、假键和跨 Host 键抛 `TypeError`。`get(scopeRef)` 保持值类型，`toScopes()` 在传输或审计时生成按 `scopeId` 排序的 `{ definition?, key, value: string }` 列表。`withSignal(signal)` 合并取消并传播原始原因。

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

`await perm.can(target, context)` 返回当前是否放行。`target` 既可以是本插件注册的 `Perm.Handle`（零查表热路径），也可以是通过 `import` 或 `attachTo` 传入的跨插件静态 `ActionDef`（按 `catalogRevision` 在 `WeakMap` 缓存整数 `ordinal`，目标插件未启动时 fail-closed 返回 `false`）。`perm.protect()` 仍严格要求本插件自己的 `Perm.Handle`。本代已撤回的真句柄返回 `false`，伪造值或错误 Host 的上下文抛 `TypeError`。插件代际提交前或引擎暂不可用时抛 `PermissionEngineError`，其 `code` 为 `NOT_READY`。过载和多次跨越版本分别报告 `OVERLOADED`、`POLICY_BUSY`。

在同一主体和资源范围内检查多个动作，先取 `const access = await perm.access(context)`。后续判断同步复用同一策略和目录版本。`access.can(handle)` 检查一个动作，`access.canAll(handles)` 要求全部允许，`access.canAny(handles)` 要求至少一个允许。后二者对空数组分别返回 `true` 和 `false`。`access.checkMany(handles)` 按输入顺序返回各动作的布尔值，`access.filterAllowed(items, item => item.handle)` 保留获准的原始项。动作数组有缺项或含其他运行代的句柄时抛 `TypeError`。

视图公开 `subjectKey`、`policyRevision`、`catalogRevision`、`expiresAt` 和 `isFresh`。策略、目录、引擎或所属插件运行代变更，或到达截止时间，都会使判定抛出 `STALE_VIEW`。需要继续时，用当前上下文重新获取视图。`expiresAt: null` 表示没有截止时间。事件取消时传播原始原因。

## 策略顺序与角色继承

官方引擎依次检查超级主体、主体直接规则、显式角色层、基础角色 `@everyone` 与动作默认效果。同一个主体或角色的同一个范围桶中，更具体的动作 pattern 优先，依次为完全匹配、较长的 `report.*` 型前缀及 `*`。同层跨范围桶的冲突以拒绝优先。

显式角色从最高 `rank` 向下裁决，同 `rank` 冲突以拒绝优先；`rank: null` 的功能组不抬高 `outranks` 职级，在显式 rank 0 层参与规则归并。非基础角色可通过 `parentIds` 继承其他角色（静态无环 DAG）：当主体绑定某个子角色时，会在该绑定的同一范围与有效期内自动激活其全部传递父角色，并由各角色的 `rank` 决定覆盖顺序（通常子角色 `rank` 高于父角色）。成员绑定与角色授权各自匹配范围，同一角色的有效绑定采用最晚到期时间。期限用有限 Unix 毫秒，`null` 表示永久。

## 管理规则和解释结果

官方 `Permissions` 实例按动作地址 `{ definition, action }` 查询。只需布尔结果时调用 `await permissions.can(address, context)`。同一情境下判断多个动作，或需要同时取得裁决和它的版本时，调用 `await permissions.access(context)`。两个入口都接受原生 `Perm.Context`，也接受 `{ subjectKey, scopes?, signal? }`。就绪的实例对格式合法但未登记的地址返回 `false`。管理视图的类型为 `Perm.Access<PermissionAddress>`，五个判断方法与按句柄检查的业务视图相同。

上传脚本在 Host 进程内从 `/control` 借用官方实例。下面的脚本按当前版本授予频道 7 的导出权限，再把判定及其策略修订号一起返回。视图留在本次执行中，脚本结果和 Workbench RPC 只传输数据。

```ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Permissions } from '@pluxel/plugin-permissions/control'
import { discordChannel } from './discord-perms'
import { reportPerms } from './reports'

export default (async (sdk, { signal }) => {
	const { instance } = await sdk.plugin(Permissions.nodeAddress()).instance()
	const subjectKey = 'discord:42'
	const { policyRevision } = await instance.status()
	const saved = await instance.setGrant({
		expectedRevision: policyRevision,
		owner: { kind: 'subject', subjectKey },
		target: reportPerms.actions.exportDetails,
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
		allowed: access.can(reportPerms.actions.exportDetails),
		policyRevision: access.policyRevision,
	}
}) satisfies Script
```

`selector` 支持直接传入静态 `ScopeDef` / 已注册 `ScopeKey` 构造的原生选择器（如 `allOf(discordChannel.eq(7n), reportPerms.scopes.project.eq('A'))`），也接受规范 wire DTO `{ definition?, key, values }[]`（省略或 `[]` 表示全局，每维最多 128 个值，保存时规范文本去重排序）。`setGrant` / `applyChanges` 的目标支持直接传入 `target: ActionDef | ActionPatternDef`（例如 `reportPerms.actions.exportDetails`、`reportPerms.pattern('report.*')`、`reportPerms.all`），也支持 wire 形式 `{ definition, pattern }`；`listByScope` / `clearScopePolicy` 支持 `scope: scopeDef.of(value)`、`{ scopeId, value }` 或 `{ definition?, key, value }`。

`status()` 提供 `enforce`、`policyRevision` 和 `catalogRevision`。写入时携带 `expectedRevision`，用 `applyChanges` 在单次原子批次内组合多条编辑：

- 角色与继承：`create-role`（可带批次内 `ref`、`description` 与 `parents`）、`update-role`、`delete-role`、`set-role-parents`；单步便捷方法另有 `createRole`、`updateRole`、`deleteRole`、`setRoleParents`。
- 规则：`set-grant`（`owner` 支持 `{ kind: 'new-role', ref }`）、`update-grant`（原地修改 `pattern / selector / effect / expiresAt`）、`revoke-grant`、`revoke-grant-by-key`。
- 成员：`assign-role`（支持 `roleId` 或 `roleRef`）、`update-membership`（原地修改 `selector / expiresAt`）、`revoke-membership`、`revoke-membership-by-key`。

`applyChanges` 返回 `policyRevision` 以及新建角色的 `createdRoles`（`ref -> roleId` 映射）。`REVISION_CONFLICT` 带当前版本，`INVALID_POLICY` 提供字段位置。`COMMIT_UNKNOWN` 后先等恢复再读取事实。`setGrant` 默认要求 pattern 匹配当前动作，`allowInactive: true` 可显式预置离线动作。`pruneExpired()` 省略版本时在串行写入内取当前版本。

聚合读取接口适合管理台和巡检脚本：`getWorkspaceOverview({ locale? })` 一次返回状态、角色概览（含 `grantCount / memberCount / parentIds`）和已注册维度；`listActions({ plugin?, query?, locale?, cursor?, limit? })` 支持 1–500 条分页（默认 50）；`getOwnerPolicy({ owner })` 返回指定角色或主体的直接规则、展开后的继承规则（含来源角色 `fromRoleId`）和成员绑定；`listPolicySubjects({ query?, roleId?, cursor? })` 按索引分页列出已有策略的主体。`listGrants` 和 `listSubjectRoles` 返回规范 selector。当前可解析的 selector 可传回编辑接口，含离线维度的规则仍可按 `grantId` 或 `membershipId` 撤销。`listByScope` 和 `clearScopePolicy` 按单键单值查询或清理。`subjectRoleSummary({ context })` 返回该情境的有效角色（继承激活的角色带 `inheritedFromRoleId`）和最高等级，传入 `outranks` 还可比较主体或指定等级。分页修订变化后从首页重新读取。

需要定位命中规则时，调用官方插件的 `await permissions.explain({ ...address, context })`。返回的 `allowed` 是实际结果，`decision` 给出真实策略的裁决和原因。`decision.until` 是胜出拒绝的期限，`expiresAt` 是本次动作解释下次可能变化的时间。`explain` 和 `effectivePermissions` 的请求也可用 `subjectKey`、`scopes` 与 `signal` 指定情境。`effectivePermissions` 在动作说明生成后复核事件与快照，期间取消会传播原始原因，目录、策略或期限失效会抛 `STALE_VIEW`。

`PermissionsConfig.enforce` 默认为 `true`。设为 `false` 时启用预演，业务句柄和管理地址对当前有效动作都报告放行。`explain().decision`、`effectivePermissions` 和角色摘要仍报告真实策略。Workbench 使用已认证会话，按 `workbench.readers` 和 `workbench.writers` 的 `{ provider, subject }` 匹配权限，并按界面语言读取动作说明。省略 `workbench` 时使用 Host 已认证会话，显式 `{}` 拒绝所有会话。

### 在权限工作台编排策略与选择候选

目录插件可以在 `init()` 通过 `permissions.registerCandidates(source)` 把人、账号或资源接入权限页。`source` 接收 `PermissionCandidateQuery` 和当前管理会话的 `{ principal, signal }`，按会话可见范围、查询文本和 `limit` 返回候选。`kind: 'subject'` 返回稳定的 `subjectKey`，`kind: 'scope'` 返回指定维度的 `key` 和该维度接受的规范文本 `value`。两类候选均包含 `label`，可附 `description` 来区分重名条目。查询若含 `action` 或已选择的 `scopes`，来源可以据此筛选并返回 `hint`。权限页等待搜索完成，登记解除或会话关闭会取消来源调用，迟到结果会丢弃。登记随调用插件停止撤回，也可调用返回的注销函数。

权限页采用主从暂存编辑器布局，并面向大规模插件、角色与主体做了渐进式披露：

- **左侧实体导航**：顶部以 `角色 (N) | 主体` 分页切换，并保留「最近访问」快速条与「仅看已改」筛选；`@everyone`（默认基线基础组）置顶固定在角色列表首位，一键直达；其下支持按职级（可折叠分组，拖拽或上下键批量重排 `rank`）或继承树浏览及新建角色；主体页融合候选搜索、`按角色筛选`、防抖过滤与游标分页，快速打开任意主体编辑。
- **右侧主编辑区**：内联编辑角色名称、等级、备注、继承关系（自动过滤成环选项，父组等级高于或等于子组时内联提示并支持一键拉升，子角色超过 4 个自动折叠为计数 Popover）与可检索分页的成员绑定；权限表格采用惰性挂载 Popover、原生轻提示、按插件/维度/效果/暂存多维筛选、可折叠「按插件分组」、50 条分页与截断服务端检索兜底，以及继承规则智能折叠与一键覆写；底部快捷添加条内置插件级与前缀级通配符选项、`limit` 渲染上限、「按插件批量选」双栏目录树选择器、离线动作预置、按所属插件分组的作用域选择器（同名本地键自动按插件消歧）与「锁定情境 / 最近情境」连续录入。
- **多组矩阵与滑出抽屉**：顶栏可一键切换到「多组矩阵」，支持按插件折叠、粘性表头与首列、「职级前 6 / 功能组 / 含基础组」列预设以及「全部 / 已配置 / 仅看差异」视图切换；所有编辑先进入暂存草稿，可在按对象分组的 Diff 预览中按对象或逐项撤销后原子保存（遇版本冲突保留草稿）。「模拟测试」与「范围与维护」以右侧抽屉滑出，不打断当前编辑，命中的规则和角色名均可一键跳转归属编辑。只读管理会话可完整浏览、搜索候选和运行模拟测试；候选来源未登记时可直接填写主体键和资源值。

## 迁移已有数据库

默认 `Permissions` 节点沿用原地址、迁移 lineage 和 SQLite 目录。保留业务插件定义地址、动作字符串及范围名，即可读回规则、ID 和策略修订。使用旧默认范围的业务须登记 `definePerm.scope('scope', String)`，原先省略的动作效果填入 `'deny'`。

使用多个 `Permissions` fork 的部署须为每个策略域建立独立 Host、SQLite 目录和默认节点，保留各域的 `superSubjects`、全局授权及业务定义地址。停写并备份后，核对每个源节点与目标节点的映射，将源库复制到目标目录。libSQL 文件名由目标节点地址和迁移 lineage 决定。启动后逐域核对策略修订、授权与绑定 ID，并各验证一个允许和拒绝场景。[数据库迁移](../plugin-development/database.md#数据库迁移migration-evolution)
