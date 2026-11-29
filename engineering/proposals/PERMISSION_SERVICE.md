# 权限声明、调用身份与官方实现

应用拟安装 `PermissionPolicy` Host Service。业务插件从 `ctx.service(PermissionPolicy)` 取得动作和范围注册能力，官方 `Permissions` 插件管理 SQLite 授权数据和 Workbench。两者共用同一策略域的目录和引擎。

下文以「Discord 用户在指定频道导出报表」为例。服务入口和 Chimel 接入均为提案；已实现的官方插件通过构造函数 DI 使用。[当前权限指南](../../docs/plugins/permissions.md)

## 业务插件怎样声明和检查

`Reports` 导出一个报表项目的明细。它拥有动作 `report.export-details` 和范围 `report.project`。动作 ID 标识操作，范围键标识请求中的维度。两者在模块顶层分别定义，报表在初始化时分别注册。

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import {
	PermissionPolicy,
	codecs,
	definePermissions,
	defineScopeKey,
	type PermissionRequest,
	type RegisteredPermissions,
	type ScopeKey,
} from '@pluxel/services/permission-policy'
import { m } from '#i18n'
import { ReportStore } from './report-store'

export const reportProject = defineScopeKey('report.project', codecs.stringId)

export const reportPermissions = definePermissions({
	exportDetails: {
		action: 'report.export-details',
		description: m['permissions.exportDetails'],
		defaultEffect: 'deny',
	},
	read: {
		action: 'report.read',
		description: m['permissions.read'],
		defaultEffect: 'allow',
	},
})

@Plugin()
export class Reports extends BasePlugin {
	private readonly permissions = this.ctx.service(PermissionPolicy)
	private project!: ScopeKey<string>
	private actions!: RegisteredPermissions<typeof reportPermissions>

	constructor(private readonly store: ReportStore) {
		super()
	}

	protected override init() {
		this.project = this.permissions.registerScopes(reportProject)[0]
		this.actions = this.permissions.register(reportPermissions)
	}

	async exportDetails(request: PermissionRequest) {
		const projectId = this.project.read(request.context)
		if (projectId === undefined) return Result.err({ code: 'PROJECT_REQUIRED' } as const)
		if (!(await this.permissions.can(this.actions.exportDetails, request))) {
			return Result.err({ code: 'DETAILS_FORBIDDEN' } as const)
		}
		return Result.ok(await this.store.readDetails(projectId))
	}
}
```

`definePermissions` 在模块加载时校验动作 ID、说明和必填的 `defaultEffect`。`exportDetails` 是 TypeScript 成员名，持久授权使用插件定义地址与 `'report.export-details'`；重命名成员不会改变已有授权。迁移官方插件原先省略默认效果的声明时显式填 `'deny'`。[动作地址](../../plugins/permissions/src/contracts.ts) · [当前默认效果](../../plugins/permissions/src/index.ts)

`register(reportPermissions)` 一次解析整批 ID，返回同名的只读句柄集合。Host 的服务视图已绑定消费方 Context，每个 fork 和运行代分别取得自己的原生 `PermissionHandle`。再次注册相同定义会复用句柄；同定义下同时活动的 fork 须对同一动作给出一致的说明和默认效果。[动作目录](../../plugins/permissions/src/catalog.ts)

单次 `can(actions.exportDetails, request)` 直接从句柄取得登记记录，校验归属和有效状态，再用预编译动作的 `word`、`bit` 裁决。一个事件内要检查多个动作时，用 `const view = await permissions.access(request)` 取得原生同步快照，再调用 `view.checkMany([actions.read, actions.exportDetails])`。两条路径都在注册阶段完成动作名查找。两者沿用官方裁决顺序：超级主体、主体规则、显式角色、基础组、动作默认效果。快照保留 `decide` 的原因与临时拒绝截止时间，也支持角色等级、筛选和批量检查。修订变化或授权到期后重新取得快照。[单次检查](../../plugins/permissions/src/runtime.ts) · [快照与批量判定](../../plugins/permissions/src/evaluator.ts)

`registerScopes(...definitions)` 按参数顺序返回各自 codec 对应的 `ScopeKey<T>`，同一域中的插件可共享注册键。报表用拟议的 `project.read(request.context)` 取得实际要读的项目；缺少该维度时返回 `undefined`，属于其他策略域或已失效注册表的上下文报错。[原生范围键与归属检查](../../plugins/permissions/src/scope.ts)

## Chimel 怎样带入用户和频道

Chimel 从已验证的 Discord 事件取得发送者 `userId` 和频道 `channelId`。报表集成把频道映射到项目，将两项范围和已认证的主体一起传给 `Reports`。每个请求维度只有一个值，频道 bigint 在内存中保留原有精度。

```ts
// 模块顶层定义平台维度；reportProject 由报表包导出。
const discordChannel = defineScopeKey('discord.channel', codecs.bigintId)

// 建立连接时绑定两个范围键，分别得到 ScopeKey<bigint>、ScopeKey<string>。
const [channel, project] = permissions.registerScopes(discordChannel, reportProject)

// 在可信的 Chimel 消息处理器内。消息正文和命令选项仅作为业务输入。
async function onExport(message: VerifiedDiscordMessage) {
	const channelId = BigInt(message.channelId)
	const projectId = await projects.forDiscordChannel(channelId)
	if (projectId === undefined) return message.reply('本频道没有绑定报表项目')

	const request = {
		subjectKey: `discord:${message.userId}`,
		context: permissions.context(channel.value(channelId), project.value(projectId)),
		signal: message.signal,
	} satisfies PermissionRequest
	const result = await reports.exportDetails(request)
	if (result.isErr()) return message.reply(result.error.code)
	return message.replyFile(result.value)
}
```

`VerifiedDiscordMessage`、`projects` 和回复函数是应用的事件、频道绑定和回复接口。经过聊天命令路由时，入口调用 `bot.dispatch(message, request)`，handler 调用 `reports.exportDetails(chat.permissionRequest)`。报表插件只导入自己的项目键。每条消息单独构造普通 `PermissionRequest`，并发处理时各自传参。[聊天命令提案](COMMAND_PUBLICATION.md)

应用信任同进程插件提供的主体和范围。聊天与 RPC 入口负责从已验证事件或已认证会话提取身份，外部命令参数只表达业务输入。`PermissionRequest` 的 `subjectKey` 必填，`context` 和 `signal` 可选。引擎返回 `false` 时，报表方法返回领域拒绝并跳过明细读取。

管理员要允许用户 `42` 在频道 `7` 导出时，使用同一策略域的官方 `Permissions` 管理实例和频道键写入授权。

```ts
const { policyRevision } = await permissions.listRoles()
const saved = await permissions.setGrant({
	expectedRevision: policyRevision,
	owner: { kind: 'subject', subjectKey: 'discord:42' },
	definition: Reports.address(),
	pattern: reportPermissions.exportDetails.action,
	selector: channel.eq(7n),
	effect: 'allow',
})
if (saved.isErr()) return saved.error
```

假设频道 `7`、`8` 都已绑定项目，库中只有这条授权。用户 `42` 在频道 `7` 导出时命中规则，报表读取该频道绑定的项目。同一用户换到频道 `8`，或用户 `43` 在频道 `7` 调用，动作都落到默认拒绝，明细读取次数为零。若授权还要求项目 A，可写 `allOf(channel.eq(7n), project.eq('A'))`。[现有 selector 和授权 API](../../docs/plugins/permissions.md#多维范围和事件视图)

作业调度器传已认证作业账号的 `subjectKey` 和 `permissions.context(project.value(projectId))`。只有项目维度的请求可以命中项目授权，无法命中上述频道规则。全局调用可直接传 `{ subjectKey }`。入口有取消信号时通过 `request.signal` 传递；取消传播原始 reason，存储和引擎故障按原协议报告。[官方请求与失败语义](../../docs/plugins/permissions.md#装配和声明)

## Host 装配与官方实现

应用把安装器 `permissionPolicy()` 放在 `services`，把管理插件 `Permissions` 放在 `plugins`。前者提供业务服务，后者负责打开数据库和发布管理界面。

```ts
import { defineHostApplication } from '@pluxel/host'
import { Permissions, permissionPolicy } from '@pluxel/plugin-permissions'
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
	services: [sqlite(libsql({ directory: './data/sqlite' })), permissionPolicy()],
}))
```

`PermissionPolicy` 从 `@pluxel/services/permission-policy` 导出，为普通服务声明类。官方安装器用 `defineHostService` 和 `installOwnerViewService` 创建原生 owner 视图，将动作登记、句柄检查与调用插件的 Context 绑定。业务检查和管理查询直接使用本域的官方引擎。[服务安装](../../docs/host/services.md#自定义服务扩展) · [Commands 的 owner 视图](../../packages/services/src/commands.ts)

`Permissions` 在自身节点内用 Host 选定的 SQLite 驱动加载授权，提供角色管理、版本化写入、`explain`、`effectivePermissions` 和 Workbench。单次检查、批量快照与管理查询共享同一份动作目录和默认效果。每个策略域持有一份范围注册表，沿用原文字符串、安全整数和 bigint 三种 codec，以及 `defaultScope`、`value`、`eq`、`oneOf` 和 `allOf`。规则的多候选 selector 和持久化文本继续使用官方格式。[官方插件入口](../../plugins/permissions/src/index.ts) · [权限管理](../../docs/plugins/permissions.md#修改解释和清理)

默认使用 `Permissions.nodeAddress()` 对应的策略域。现有应用用插件 DI override 做同 Host 多域隔离时，迁移为在官方安装器上按消费节点选择 `Permissions` 节点地址。选择在创建 owner 视图时完成一次，同一组 Chimel 和业务插件使用同一域。各域的目录、范围身份、缓存与持久授权独立。[现有多域隔离用例](../../plugins/permissions/tests/permissions.test.ts)

业务 owner 可以在策略数据加载前准备注册。动作批次完整核对 ID、默认效果与说明，范围批次核对键名与 codec。启动成功后一次发布该代的目录变化；重复的相同登记不递增修订，冲突或启动失败不会发布部分结果。owner 退出时撤回其动作句柄。已提交的共享范围键随策略域持有。

漏装服务时，`ctx.service(PermissionPolicy)` 抛出 `ContextServiceMissingError`。已装服务但管理节点尚未就绪时，检查报告 `NOT_READY`。管理节点停机或换代会使旧引擎的在途检查与快照失效，存活的业务 owner 保留动作登记，新引擎接入同一目录。[Host 提交阶段](../../packages/host/src/services.ts) · [引擎就绪与撤回](../../plugins/permissions/src/runtime.ts)

若部署显式关闭策略，拟在选中的 `Permissions` 节点配置 `enforce: false`，默认启用。该节点仍校验请求字段、动作句柄的归属和有效状态、上下文和取消状态；有效动作的单次与批量检查均放行，解释显示已停用，角色查询与策略管理仍读取实际记录。业务方法仍自行验证必需资源。只有显式配置关闭策略的就绪节点才能按此模式放行。[节点配置](../../docs/host/configuration.md#插件装配与地址选择)

## 授权界面怎样显示说明

报表作者在包内消息目录维护译文，在声明里引用无参纯文本词条 `m['permissions.exportDetails']`。拟由 i18n 生成器提供来源包和原始词条 ID。官方动作目录直接持有可序列化引用，Workbench 按管理员的 `host.locale` 加载文本。资源缺失时页面显示动作名和可定位的诊断，译文更新不影响持久授权地址。[包内 i18n](../../docs/plugin-development/i18n.md#按请求语言调用) · [Workbench 动作表](../../plugins/permissions/src/ui/actions.tsx)

## 第一阶段验收

1. **定义、注册与类型。** 模块加载时目录不变。缺少 `defaultEffect` 或传入非法效果时，TypeScript 和运行时校验均失败。用负向类型用例覆盖误拼成员名、给 `can` 传字符串或静态定义、动作与 scope 交叉注册。核对 scope 类型推导、批末冲突、fork 冲突、重复登记复用句柄和启动失败回滚。[引擎用例](../../plugins/permissions/tests/engine.test.ts)
2. **业务调用。** 在同一 Host 运行聊天与作业示例。覆盖同用户换频道、同频道换用户、缺少项目、并发消息及外部参数自报其他身份；记录实际读取的项目和次数。两次检查之间撤销授权，下一次 `can` 应读到新裁决，旧快照应失效。[权限用例](../../plugins/permissions/tests/permissions.test.ts)
3. **策略域与生命周期。** 核对跨域上下文、伪造与跨 fork、跨代的句柄，同名动作的插件定义隔离，以及管理节点换代和业务 owner 撤回。覆盖已取消请求、漏装服务、策略未就绪、存储故障和显式停用。超级主体和停用策略的节点也应核对句柄归属。
4. **官方能力与数据。** 用已有授权对照单次、批量、解释与管理列表。覆盖字符串 `'007'`、安全整数、大整数、复合范围、多候选、两种默认效果、临时拒绝截止、角色等级及版本化写入。确认不同语言、无 renderer 的插件和词条故障下的说明展示。[存储用例](../../plugins/permissions/tests/storage.test.ts) · [Workbench 用例](../../plugins/permissions/tests/workbench.test.ts)
5. **热路径。** 在已预热的内存场景，对比官方原生句柄与服务入口的 `can`、`view.can`、`view.checkMany`。分别记录吞吐，并验证检查期间按动作名查目录、scope 文本编解码、重建目录与存储读取的次数均为零。另测冷加载的读取与取消。通过真实 Host 验收后进入 [Command 阶段](COMMAND_PUBLICATION.md)。[现有基准](../../plugins/permissions/bench/hot-path.mjs)
