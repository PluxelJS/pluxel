# 权限声明、调用身份与官方实现

业务插件与入口层通过标准 Host Service `this.ctx.service(Perm)`（从 `@pluxel/services/permissions` 具名导入唯一的整体入口 `Perm`）登记动作与范围维度，用单一的不可变 `Perm.Context` 承载主体身份、范围维度与取消信号，并通过纯布尔 `can()`（及同事件多动作快照 `access()`）完成权限判定。宿主通过 `permissions(options?)` 显式声明安全姿态（生产默认 `mode: 'provider'` 严格 fail-closed，单机或非权限测试显式选择 `mode: 'allow-all'`，无库权限测试选择 `mode: 'default-effect'`），杜绝因漏装服务而静默放行；官方 `@pluxel/plugin-permissions` 经 `ctx.service(PermissionEngine)` 接入同一目录，提供 SQLite 策略存储、角色管理、`explain` 诊断和 Workbench 界面。

下文以「Discord 用户在指定频道导出项目报表明细」贯穿标准服务获取、纯布尔检查、`Perm.Context` 一次性构造与下游追加、Agent 脚本运维与宿主装配。服务拆分与 Chimel 接入均为提案；当前基于构造函数 DI 的官方插件用法见[现行权限指南](../../docs/plugins/permissions.md)。

## 业务插件怎样声明和检查

`Reports` 拥有动作 `report.export-details`、`report.read` 以及资源维度 `report.project`。只需从 `@pluxel/services/permissions` 具名导入一个 `Perm`，它既是标准的 `this.ctx.service(Perm)` 服务令牌与实例类型，也是静态定义与上下文构造入口，并合并 `Perm.*` 类型命名空间；维度值类型直接传入原生构造器 `String` / `Number` / `BigInt`，无需再导入 `codecs` 或散装 `define*` 函数。业务插件收到 `Perm.Context` 后用 `context.with(this.project, projectId)` 追加本插件资源维度，再通过 `can()` 取得纯布尔结果，按自身领域契约决定拒绝分支（返回 `Result.err`、HTTP 403、回复提示或走降级路径）。

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { Perm } from '@pluxel/services/permissions'
import { m, resolveLocale } from '#i18n'
import { ReportStore } from './report-store'

export const reportProject = Perm.defineScope('report.project', String)

export const reportActions = Perm.defineActions({
	exportDetails: {
		action: 'report.export-details',
		description: (locale) => m['permissions.exportDetails']({}, { locale: resolveLocale(locale) }),
		defaultEffect: 'deny',
	},
	read: {
		action: 'report.read',
		description: '读取项目报表摘要',
		defaultEffect: 'allow',
	},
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
		const allowed = await this.perm.can(
			this.actions.exportDetails,
			context.with(this.project, projectId),
		)
		if (!allowed) {
			return Result.err({ code: 'FORBIDDEN', message: '无权导出报表明细' } as const)
		}
		const details = await this.store.readDetails(projectId)
		if (details === undefined) return Result.err({ code: 'PROJECT_NOT_FOUND' } as const)
		return Result.ok(details)
	}
}
```

### 整体服务入口、声明句柄与裁决契约

- **单一具名服务类 `Perm`**：`export abstract class Perm` 合并纯类型 `export namespace Perm`（兼容 `verbatimModuleSyntax` 与 `isolatedModules`），完全遵守 Pluxel「服务身份由规范入口与具名导出生成，唯一解析入口为 `ctx.service(...)`」的契约，不另开 `Perm.use(this.ctx)` 旁路。必需消费方直接 `this.ctx.service(Perm)`，可选消费方沿用标准 `const PermRef = defineServiceRef<Perm>()` 与 `this.ctx.service(PermRef)`。静态方法收口所有作者工具：`Perm.defineActions`、`Perm.defineScope`、`Perm.defineSubject`、`Perm.createContext`、`Perm.allOf`；类型收口在 `Perm.Context`、`Perm.Access`、`Perm.Handle`、`Perm.ScopeKey`、`Perm.ScopeEntry`、`Perm.ScopeSelector`、`Perm.ScopeResource`（同时提供 `export type PermissionContext = Perm.Context` 供跨包类型引用）。宿主安装器 `permissions` 与引擎插槽 `PermissionEngine` 保持独立具名导出。[Host 服务与可选引用](../../docs/host/services.md#必需服务与可选集成)
- **边界归一化，热路径无条件调用，昂贵参数按需短路**：
  - **常规/安全敏感插件默认用必需 `this.ctx.service(Perm)`**：绝大多数业务方法手头已有廉价参数（如 `projectId`、`channelId`），由宿主通过 `permissions({ mode })` 显式决定治理姿态，插件构造期拿到非空 `Perm` 后热路径无 `?.`、无 `!`、`context: Perm.Context` 编译期必填，也杜绝 `!(await this.perm?.can(...))` 把 `undefined` 误判为拒绝的反逻辑缺陷。服务内部同样在装配与 `provide(engine)` / 撤回边界将活动裁决器归一化为单一非空求值器（活跃引擎、`allowAllEvaluator`、`defaultEffectEvaluator` 或抛 `NOT_READY` 的 `notReadyEvaluator`），消除热路径 `mode`/空值分支。
  - **需要跳过昂贵参数准备或面向裸宿主的插件用标准可选 `defineServiceRef<Perm>()`**：当权限检查前需额外查库/调 RPC 才能拿到 scope，或通用插件希望在不装 `permissions()` 的宿主上零成本运行时，通过 `defineServiceRef<Perm>()` 把服务与已登记句柄收拢为一个可空对象，未安装时 `if (this.auth)` 整体短路，连登记、查库和上下文缩窄都跳过；已安装时若调用方漏传 `context` 则立即抛 `TypeError`，绝不静默放行。文案求值 `description(locale)`、诊断序列化 `context.toScopes()` 与超大 owner 告警同样保持按需惰性计算，热路径 `can()` 零开销。
- **`Perm.defineActions<const T>`**：保留成员名、字面量 `action` 与 `defaultEffect` 类型；模块加载时即校验动作语法（`^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$`）、同表重复 `action`、必填 `defaultEffect`（`'allow' | 'deny'`）与 `description`。`exportDetails` 仅为代码成员名，持久授权绑定插件定义地址与 `'report.export-details'`，重命名属性不影响已存规则。[动作语法](../../plugins/permissions/src/catalog.ts)
- **`registerActions` / `registerScope` 对称分工与代际归属**：
  - **`registerActions(definitions)`**（仅限 Plugin `Context`）：按定义表返回同名只读 `Perm.Handle<Action>` 映射，无需手写类型标注或 `!` 断言。每个句柄携带私有品牌与只读元数据 `{ definition, action, defaultEffect }`。归属键固定在运行代 `ctx.pluginInfo`（而非裸 `Context` 对象），因此同一运行代的插件根、内部 `PluginPart` 以及跨插件调用时的 `caller-view` 共享句柄与快照；跨插件、跨宿主或伪造句柄属于编程错误，立即抛 `TypeError`。[代际 Context](../../packages/core/src/context/Context.ts) · [调用方视图](../../packages/core/src/plugins/composition/caller-view.ts)
  - **`registerScope(definition)`**（根与 Plugin `Context` 皆可）：登记到 Host root 的 `ScopeRegistry`，跨插件重启持续有效。同一 Host 下多处登记同一 `ScopeDefinition`（如上游入口与下游审计插件各自登记 `discordChannel`）幂等返回同一个 `Perm.ScopeKey<T>`，类型冲突则抛 `TypeError`。
  - **按代际原子提交**：字段初始化期或 `init()` 内的 `registerActions` / `registerScope` 先暂存到本代，经 `HostService.lifecycle` 在 `settleGenerations` 统一核对同定义多节点的一致性，在 `publishCommit` 一次性更新目录修订。初始化抛错或中止不会发布部分目录，句柄随 generation effects 自动撤回。[Host 生命周期钩子](../../packages/core/src/plugins/runtime/plugin-service/HostLifecycle.ts)
- **纯布尔裁决，不混入 `better-result`，不泄漏策略内部原因**：
  - **`can(handle, context): Promise<boolean>`（唯一默认入口）**：放行返回 `true`，拒绝返回 `false`。业务检查只需要二元判定，不向业务方暴露 `'default-deny'`、`'explicit-deny'`、`'super-subject'` 等引擎内部来源，也不在底层包装与 `boolean` 信息量等价的 `Result<void, { code: 'FORBIDDEN', message }>`——既避免底层 Host 服务反向耦合上层错误格式与文案语言、省去热路径 `Result` 分配，也消除类似 `await authorize(...)` 因 TypeScript 无强制消费返回值而静默跳过权限校验的安全隐患。无论阻断执行还是条件降级，都只通过 `can()` 判断，由业务插件自行表达领域失败。[Better Result 选型规范](../../docs/plugin-development/better-result.md)
  - **`access(context): Promise<Perm.Access>`（单事件多动作同步快照）**：面向同一事件内批量检查或过滤多个动作的场景（例如 `/help` 或命令目录裁剪，避免 N 次 `await`、重复排序角色与跨版本撕裂），同样只提供纯布尔同步方法：`view.can(handle)`、`view.canAll`、`view.canAny`、`view.checkMany` 与 `view.filterAllowed`（以及只读属性 `subjectKey`、`policyRevision`、`catalogRevision`、`expiresAt: number | null`、`isFresh`）。角色与等级属于官方 RBAC 插件能力，不混入通用 `Perm`。策略或目录变化、或到达 `expiresAt`（`null` 表示永久）后调用视图同步抛 `PermissionEngineError('STALE_VIEW')`。
  - **系统级故障与编程错误继续走异常**：引擎未就绪、过载或竞争通过 Promise 拒绝报告 `PermissionEngineError`（`NOT_READY` / `OVERLOADED` / `POLICY_BUSY`）；`context.signal` 已取消则透传 `AbortSignal.reason`；非法或跨宿主句柄/上下文抛 `TypeError`。[单次检查](../../plugins/permissions/src/runtime.ts) · [同步快照](../../plugins/permissions/src/evaluator.ts)

当插件需要支持无 `permissions()` 的裸宿主或跳过昂贵 scope 查询时，按标准可选引用收拢绑定，避免散落 `?.` 与 `!` 断言：

```ts
import { BasePlugin, Plugin, defineServiceRef } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { Perm } from '@pluxel/services/permissions'
import { ReportStore } from './report-store'

const PermRef = defineServiceRef<Perm>()
export const reportOrg = Perm.defineScope('report.org', String)

@Plugin()
export class OptionalReports extends BasePlugin {
	private readonly auth = this.initAuth()

	constructor(private readonly store: ReportStore) {
		super()
	}

	private initAuth() {
		const perm = this.ctx.service(PermRef)
		if (!perm) return undefined
		return {
			perm,
			project: perm.registerScope(reportProject),
			org: perm.registerScope(reportOrg),
			actions: perm.registerActions(reportActions),
		}
	}

	async exportDetails(projectId: string, context?: Perm.Context) {
		if (this.auth) {
			if (!context) throw new TypeError('Perm.Context is required when permissions is installed')
			const { perm, project, org, actions } = this.auth
			const orgId = await this.store.readOrgId(projectId) // 未装 permissions() 时彻底跳过
			const allowed = await perm.can(
				actions.exportDetails,
				context.with([project, projectId], [org, orgId]),
			)
			if (!allowed) return Result.err({ code: 'FORBIDDEN', message: '无权导出报表明细' } as const)
		}
		const details = await this.store.readDetails(projectId)
		if (details === undefined) return Result.err({ code: 'PROJECT_NOT_FOUND' } as const)
		return Result.ok(details)
	}
}
```

## Chimel 怎样带入用户和频道

主体身份（`subjectKey`）、范围维度与取消信号统一归属同一个不可变 `Perm.Context`。入口层在 `Perm.createContext(...)` 时即可一次性备齐所有已知的环境维度（如 `guild`、`channel`）并单次构造完成，不必逐个链式 `.with()`；下游业务插件只在需要追加本层资源维度时调用 `context.with(...)`（支持单个或一次追加多个），两侧无需互相导入对方的维度定义。

```ts
import { Perm } from '@pluxel/services/permissions'

export const discordSubject = Perm.defineSubject('discord', BigInt)
export const discordGuild = Perm.defineScope('discord.guild', BigInt)
export const discordChannel = Perm.defineScope('discord.channel', BigInt)

// Chimel 节点初始化时通过标准 ctx.service(Perm) 登记平台维度。
const perm = this.ctx.service(Perm)
const guild = perm.registerScope(discordGuild)
const channel = perm.registerScope(discordChannel)

// 在已验证的 Chimel 消息处理器内；消息正文和命令选项只作业务输入。
async function onExport(message: VerifiedDiscordMessage) {
	const guildId = BigInt(message.guildId)
	const channelId = BigInt(message.channelId)
	const projectId = await projects.forDiscordChannel(channelId)
	if (projectId === undefined) return message.reply('本频道没有绑定报表项目')

	const context = Perm.createContext(discordSubject.key(BigInt(message.userId)), {
		scopes: [
			[guild, guildId],
			[channel, channelId],
		],
		signal: message.signal,
	})
	const result = await reports.exportDetails(projectId, context)
	if (result.isErr()) return message.reply(result.error.code)
	return message.replyFile(result.value)
}
```

- **原生类型构造器驱动编解码（`String | Number | BigInt`）**：
  - `Perm.defineScope(key, type)` 与 `Perm.defineSubject(prefix, type)` 的第二个参数直接接受原生构造器 `String`、`Number`、`BigInt`（其他值在编译期与运行期均拒绝），消除独立的 `codecs` 导入。
  - `String` 要求非空、良构、无 NUL 字符；`BigInt` 要求 `bigint` 并按规范十进制文本编码；**`Number` 约束为安全整数 ID**（`Number.isSafeInteger`，`-0` 归一为 `0`，按规范十进制文本编码；浮点数、`NaN`、`Infinity` 立即抛 `TypeError`，管理目录与 Workbench 仍以 `stringId` / `integerId` / `bigintId` 展示编码约束）。
  - `Perm.defineSubject(prefix, type)` 同时提供对称的 **`key(value: T): string`** 与 **`parse(subjectKey: string): T | undefined`**（如 `discordSubject.key(42n) === 'discord:42'`、`discordSubject.parse('discord:42') === 42n`，前缀不匹配或编码非法返回 `undefined`），供入口构造与审计/管理脚本反解共用，消除前导零或分隔符错配。
- **一次性构造与单/批量追加的 `Perm.Context`**：
  - **强类型元组条目 `Perm.ScopeEntry`**：利用封闭的值域集合定义为分布联合 `readonly [ScopeKey<string>, string] | readonly [ScopeKey<number>, number] | readonly [ScopeKey<bigint>, bigint]`（配合 `ScopeKey<T>` 对 `T` 不变），在 `[guild, guildId]`、`[channel, channelId]` 等异构数组里逐项精确校验键值类型匹配，无需 `as const` 或 `ScopeValueToken`。
  - **`Perm.createContext(subjectKey, options?)`**：接收可选 `{ scopes?: readonly Perm.ScopeEntry[], signal?: AbortSignal }`。构造时一次性校验 `subjectKey`、`signal` 与全部初始维度并**单次分配**定形对象（直接平铺前两维 `ordinal0/value0`、`ordinal1/value1`，空槽用 `-1` 哨兵归一化）；定时任务（`Perm.createContext('job:nightly', { signal })`）或单测无 scope 时无需先获取 `ctx.service(Perm)`。热路径 `can()` / `access()` 只验私有品牌、宿主归属与 `signal?.throwIfAborted()`，不再对裸对象跑 `Reflect.ownKeys` 或重复校验字符串。[旧请求校验](../../plugins/permissions/src/input.ts)
  - **`context.with(...)` 追加单个或多个维度**：
    - 单维追加：`context.with(this.project, projectId)`（热路径零数组分配）；
    - 多维一次追加：`context.with([this.project, projectId], [this.env, 'prod'])`（或 `context.with(...entries)`，单次分配新 `Perm.Context`）。
    - 归属与冲突规则在 `createContext` 与 `with` 上完全一致：首次出现 `ScopeKey` 时锁定所属 Host `ScopeRegistry`，跨 Host 混用抛 `TypeError`；同键同值（`Object.is`）幂等去重（若无新增维度直接返回 `this`）；**同键异值立即抛 `TypeError` 拒绝**，防止上游范围约束被覆盖或产生 confused deputy。两维以内零溢出数组分配。[范围索引结构](../../plugins/permissions/src/scope.ts)
  - **`context.get(key): T | undefined`**：校验 `ScopeKey` 归属后以 O(1) 读取已绑定维度；下游插件登记同一 `ScopeDefinition` 后即可跨插件类型安全地读取上游写入的维度。
  - **`context.toScopes(): readonly Perm.ScopeResource[]`**：按需惰性编码为 `{ key, value }[]`（热路径 `can()` 不调用），供通用日志、审计中间件及跨边界诊断在不导入各平台 `ScopeKey` 的情况下观测上下文维度。
  - **`context.withSignal(signal): Perm.Context`**：只允许收紧取消信号——若已有上游 `signal` 且与新信号不同，自动以 `AbortSignal.any([existing, signal])` 合并，防止下游无意丢弃入口取消；`subjectKey` 始终只读不可变更。
- **`Perm.ScopeKey<T>` 收敛为纯维度句柄**：公开成员只保留 `readonly key: string`、`eq(value)` 与 `oneOf(values)`，彻底移除 `ScopeValueToken`、`key.value()` 与 `key.read()`。
- **与标准命令和调度器组合**：标准命令边界通过 `context.withSignal(...)` 合并入口取消、截止时间与 owner 撤回，在执行上下文中传递 `ctx.permissionContext`；命令 handler 直接调用 `reports.exportDetails(project, ctx.permissionContext)` 或在降级路径调用 `await perm.can(...)`，由命令与业务层按各自领域协议处理 `FORBIDDEN` 或降级分支，底层服务保持与 `@pluxel/commands` 解耦。[命令发布提案](COMMAND_PUBLICATION.md) · [命令失败协议](../../packages/commands/src/types.ts)

## 官方管理面、脚本与排障

热路径 `Perm` 保持纯布尔与强类型 `Perm.ScopeKey<T>`；官方 `Permissions` 插件的管理写接口因存在 `REVISION_CONFLICT`（含 `currentRevision`）、`INVALID_POLICY`（含 `field`）与 `COMMIT_UNKNOWN` 等多种需要程序分支恢复的领域错误，继续使用 `PermissionEditResult`（`Result`），并在写接口与诊断查询上同时接受强类型句柄与规范 DTO（`Perm.ScopeSelector | SerializedScopeSelector`；诊断查询互斥接受进程内 `{ context: Perm.Context }` 或跨边界 `{ subjectKey, scopes?, signal? }`）。无论是同进程插件、Workbench RPC，还是仅持有 `/control` 控制材料的远程 `pluxel script run` Agent，都无需导入业务包的运行时模块即可完成授权读写与 `explain` 验证。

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

同进程代码若持有 `Perm.ScopeKey` 或 `Perm.Context`，同样可写 `selector: Perm.allOf(channel.eq(7n), project.eq('A'))` 以及 `permissions.explain({ definition: Reports.address(), action: 'report.export-details', context })`；跨边界脚本也可直接转发 `{ subjectKey: context.subjectKey, scopes: context.toScopes() }`。`listGrants()`、`listSubjectRoles()` 返回的 `SerializedScopeSelector` 可原样传回 `setGrant`、`revokeGrant`、`assignRole`、`revokeMembership` 与 `replaceSubjectRoles`。角色等级查询（如 `subjectAccess` 的生效角色、`maxRank` 与 `outranks`）保留在官方 `Permissions` 插件自身接口上，不向通用 `Perm` 渗透。[自动化脚本约束](../../docs/development/scripts.md) · [控制材料](../../docs/development/plugin-control.md)

### 管理与诊断细则

- **`status()` 与版本条件**：`permissions.status()` 以 O(1) 返回 `{ enforce: boolean, policyRevision: number, catalogRevision: number }`，替代原先借 `listRoles()` 读取版本号的写法。修改有效策略的操作保留必填 `expectedRevision`；`pruneExpired({ expectedRevision? })` 的版本条件改为可选，避免后台清理已过期记录时与人工编辑无意义冲突。
- **区分插件未启动与模式拼写错误**：`setGrant` / `applyChanges` 默认要求 `pattern` 至少命中一个当前已注册动作；未命中时明确区分 `definition` 当前无任何活跃动作（目标插件未启动）与 `pattern` 不匹配活跃动作列表。显式传入 `allowInactive: true` 时允许为尚未启动的插件预置规则（例如在启动含 `defaultEffect: 'allow'` 动作的插件前先行写入拒绝规则）。[策略输入校验](../../plugins/permissions/src/policy-input.ts)
- **规则来源仅在管理诊断 `explain()` 暴露**：`explain()` 面向管理员与运维脚本返回 `{ allowed, policyRevision, catalogRevision, source, steps, truncated, maxRank, expiresAt }`，并将明细步骤按 `matched → shadowed → unregistered-scope → expired → scope-mismatch` 排序后截取有界长度（32 步），避免主体在其他频道的大量 `scope-mismatch` 成员关系挤掉当前上下文真正命中、被遮蔽或未登记 scope 的关键证据。[解释实现](../../plugins/permissions/src/inspection.ts)

## Host 装配、显式模式与官方引擎

一个 Host root 对应唯一策略域。业务插件统一走标准 `this.ctx.service(Perm)`（或可选 `defineServiceRef<Perm>()`），宿主在 `services` 中显式安装 `permissions(options?)` 决定安全姿态，避免靠“漏装服务”触发静默放行，也避免单机应用被迫接数据库。[可选能力零运行成本](../DESIGN_PRINCIPLES.md#可选能力关闭即无运行成本) · [移除非必要 fork 提案](REMOVE_PLUGIN_FORKS.md)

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

### 宿主装配矩阵与运行模式

`permissions(options?)` 从 `@pluxel/services/permissions` 具名导出（也可由 `servicesPreset({ permissions: ... })` 显式配置），同时安装消费方服务 `Perm`（`access: 'all'`，根 `Context` 可登记范围，动作登记仅限 Plugin `Context`）和引擎插槽 `PermissionEngine`（`access: 'owner'`，供 `Permissions` 在 `init()` 中调用 `provide(engine)` 接入并在停机时自动撤回，同一 root 重复接入活跃引擎立即报错）。[ManagementAccess 插槽先例](../../packages/services/src/management/access.ts)

| 宿主状态                                                           | 语义                        | 行为                                                                                                                                                                                                        |
| ------------------------------------------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **未安装 `permissions()`**                                         | 未提供权限服务              | 必需消费 `this.ctx.service(Perm)` 与 `Permissions.init()` 在启动期立即报 `ContextServiceMissingError`，杜绝生产漏装静默裸奔；可选消费 `this.ctx.service(PermRef)` 返回 `undefined` 并跳过登记与昂贵参数计算 |
| **安装 `permissions({ mode: 'allow-all' })`**                      | 显式直通（单机/非权限测试） | 边界归一化为共享轻量求值器（零目录/存储开销，不接受外部引擎接入），仍校验 `Perm.Context`、`AbortSignal`、类型冲突、同键异值与存活代际句柄，**有效句柄直接返回 `true`**                                      |
| **安装 `permissions()`（默认 `mode: 'provider'`），引擎未就绪**    | 已启用治理但引擎不可用      | 归一化为 `notReadyEvaluator`，**严格 fail-closed**：未装、未启动或恢复中的 `Permissions` 均抛 `PermissionEngineError('NOT_READY')`，绝不退回放行                                                            |
| **安装 `permissions()` + `Permissions` 就绪**                      | 完整生产策略裁决            | `provide(engine)` 切换为活跃引擎，按超级主体 → 主体规则 → 显式角色等级 → 基础组 `@everyone` → 动作 `defaultEffect` 裁决                                                                                     |
| **安装 `permissions({ mode: 'default-effect', superSubjects? })`** | 无 SQLite 隔离权限测试      | 归一化为纯内存默认效果求值器，按动作声明的 `defaultEffect` 与可选 `superSubjects` 裁决，不接受外部引擎接入；供 `@pluxel/test` 在无数据库条件下测试拒绝与放行分支                                            |

安装 `permissions()` 后，目录与 `ScopeRegistry` 随 Host root 存活：`Permissions` 插件（取消 `forkable: true`，多租户统一用 `Perm.ScopeKey` 表达）重启或 HMR 换代时，旧引擎撤回并切回 `notReadyEvaluator`、在途读取取消、已发出的 `Perm.Access` 标记失效（`STALE_VIEW`），但存活业务插件与入口层已持有的 `Perm.Handle`、`Perm.ScopeKey` 和 `Perm.Context` 持续有效，新引擎接入后直接接回同一目录。

### `Permissions` 节点的 `enforce: false` 预演模式

在已部署 SQLite `Permissions` 的多用户环境中，`PermissionsConfig` 提供 `enforce?: boolean`（默认 `true`，生产环境建议与 `superSubjects` 一并通过只读宿主输入绑定）。设为 `false` 时：

- `Perm.Context` 校验、取消信号、范围冲突与句柄有效性检查保持不变（已撤回代际句柄仍返回 `false`）；
- 有效动作的 `can()` 与 `view.can()` 返回 `true`；
- 角色与授权管理读写仍操作真实存储数据；
- `explain()` 返回 `enforced: false`、`allowed: true`，同时保留真实规则算出的 `policyAllowed`、`source` 与完整 `steps`，供管理员与 Agent 在开启强制拦截前在线验收策略。

## 授权界面怎样显示说明

`Perm.defineActions` 的 `description` 接受普通字符串或同步无副作用函数 `(locale?: string) => string`：

- 未接入 i18n 的插件直接填写纯文本字符串；
- 接入包级 Paraglide 的插件写成 `(locale) => m['permissions.exportDetails']({}, { locale: resolveLocale(locale) })`，保留字面量 `m[...](...)` 调用以兼容 Sherlock 行内预览、未使用词条检查与 Rolldown 函数级 tree-shaking，且无需在发布 tarball 中附带 `messages/*.json`。[包级 Paraglide 规范](../../docs/plugin-development/i18n.md)

由于动作目录仅列出当前在线的注册动作，且 `Permissions` 与业务插件位于同一 Host 进程：`Perm.defineActions` / `registerActions` 以 `undefined` 预调用一次校验非空良构文本；`Permissions.listActions({ locale, ... })` 与 `effectivePermissions({ locale, ... })` 在服务端按需同步求值并返回 `{ definition, action, description, defaultEffect }`（热路径 `can()` 永不调用），Workbench 传入管理员的 `host.locale` 直接展示。求值抛错在注册边界即失败，不在查询期制造半残目录。[Workbench 动作面板](../../plugins/permissions/src/ui/actions.tsx)

## 第一阶段验收

1. **标准服务身份、原生类型构造器与代际归属。** 验证单一具名导出 `Perm` 同时兼容 `this.ctx.service(Perm)`、`defineServiceRef<Perm>()`、`verbatimModuleSyntax` 与 `Perm.*` 类型；模块加载时不修改目录；校验缺失/非法 `defaultEffect`、同表重复 `action`、空或抛错 `description`、非法类型构造器（如 `Boolean`/`Date`）及 `Number` 拒绝非安全整数（浮点/`NaN`/`Infinity`）。用负向类型测试覆盖错拼成员名、向 `can` 传字符串/静态定义对象/裸对象、`createContext` 与 `with` 中 `[key, value]` 键值类型不匹配。验证未安装 `permissions()` 时必需消费报 `ContextServiceMissingError`、可选 `PermRef` 返回 `undefined` 且不触发昂贵参数准备；验证 `permissions({ mode: 'allow-all' })` 显式直通与 `permissions({ mode: 'default-effect' })` 下无 SQLite 返回 `false`/`true`、主插件与 `PluginPart` 共用句柄、跨插件 `caller-view` 调用、同定义冲突回滚与停止后的句柄撤回。[引擎用例](../../plugins/permissions/tests/engine.test.ts)
2. **纯布尔 `can`、`Perm.Context` 一次性构造、跨插件读取与多入口调用。** 在同一 Host 运行 Chimel 聊天、标准命令与定时任务：验证无权限时 `can()` 返回 `false` 且底层 `ReportStore` 读取次数为零；验证 `Perm.defineSubject` 的 `key()` / `parse()` 往返、`Perm.createContext` 一次性带入多维 `scopes`、`context.with(key, value)` 单维追加、`context.with([k1, v1], [k2, v2])` 批量追加、同键同值幂等返回、同键异值抛 `TypeError`、跨 Host 混用抛 `TypeError`、不同插件幂等 `registerScope` 后用 `context.get(key)` 跨插件读取、`context.toScopes()` 按需序列化与 `context.withSignal()` 组合上游取消不丢失；验证授权变更后下一次 `can()` 立即生效，旧 `Perm.Access` 同步抛 `STALE_VIEW`。[权限用例](../../plugins/permissions/tests/permissions.test.ts)
3. **引擎生命周期与预演模式。** 覆盖只装 `Permissions` 漏装 `permissions()` 的启动期报错、已装 `permissions()` 未启动 `Permissions` 时的 `NOT_READY`、`Permissions` 重启/HMR 换代期间回落 `notReadyEvaluator` 且恢复后既有 `Perm.ScopeKey`/`Perm.Handle`/`Perm.Context` 免重登继续可用、已取消信号透传原始 reason。核对 `enforce: false` 仍拒绝失效句柄，且 `explain()` 同时返回 `enforced: false` 与真实 `policyAllowed` 步骤。
4. **管理 DTO、Agent 脚本与 i18n。** 仅通过 `/control` 控制入口运行脚本：用 `status()` 取版本，用 `SerializedScopeSelector` 与 `scopes: Perm.ScopeResource[]` 完成授权写入、按原查询结果撤回、离线 `allowInactive: true` 预封禁与 `explain()` 核对，同时验证进程内 `{ context }` 与 `{ subjectKey, scopes: context.toScopes() }` 路径及互斥字段校验。验证含数十条异频道 `scope-mismatch` 绑定时，`explain()` 仍保留 `matched`、`shadowed` 与 `unregistered-scope` 步骤；核对所有公开返回不含 `Infinity` 或裸 `BigInt`；验证多语言与纯文本 `description` 在不同 `locale` 下的输出。[存储用例](../../plugins/permissions/tests/storage.test.ts) · [Workbench 用例](../../plugins/permissions/tests/workbench.test.ts)
5. **热路径基准。** 在预热内存场景对比 `mode: 'allow-all'`、`Perm.createContext`（带 2 维 `scopes`）、`context.with(key, value)`、`context.with([k1, v1], [k2, v2])`、`can`、快照的 `view.can` 与 `view.checkMany`，确认检查期间 `Reflect.ownKeys`、按动作名查表、scope 文本编解码、`description` 求值、`Result` 包装、2 维以内溢出数组与存储读取次数均为零；另测冷加载合并读取与取消。通过真实 Host 验收后进入 [Command 阶段](COMMAND_PUBLICATION.md)。[现有基准](../../plugins/permissions/bench/hot-path.mjs)
