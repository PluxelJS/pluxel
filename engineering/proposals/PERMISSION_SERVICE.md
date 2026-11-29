# 权限声明、调用身份与策略提供者

先用一项自动化作业交付 Permission。调度器验证作业账号，报表插件决定读取明细前检查哪个动作，Host 选中的策略插件查询授权。三方可以独立替换。CLI 和聊天在第二阶段使用相同的调用凭据。[命令提案](COMMAND_PUBLICATION.md)

以下签名均为提案。现有官方插件已经实现动作句柄、作用域、布尔检查、角色和授权管理，今天的调用方通过 DI 取得 `Permissions` 并自行构造请求。[当前用法](../../docs/plugins/permissions.md) · [公开类型](../../plugins/permissions/src/contracts.ts)

## 业务插件怎样声明和检查

```ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import {
	PermissionPolicy,
	codecs,
	defineScopeKey,
	type PermissionHandle,
	type PermissionInvocation,
	type ScopeKey,
} from '@pluxel/services/permission-policy'
import { m } from '#i18n'
import { ReportStore } from './report-store'

export const reportProject = defineScopeKey('report.project', codecs.stringId)

@Plugin()
export class Reports extends BasePlugin {
	private readonly permissions = this.ctx.service(PermissionPolicy)
	private project!: ScopeKey<string>
	private exportDetailsAction!: PermissionHandle

	constructor(private readonly store: ReportStore) {
		super()
	}

	protected override init() {
		this.project = this.permissions.registerScope(reportProject)
		this.exportDetailsAction = this.permissions.declare({
			action: 'report.export-details',
			description: m['permissions.exportDetails'],
			defaultEffect: 'deny',
		})
	}

	async exportDetails(access: PermissionInvocation) {
		const projectId = this.project.read(access)
		if (projectId === undefined) return Result.err({ code: 'PROJECT_REQUIRED' } as const)
		if (!(await this.permissions.can(this.exportDetailsAction, access))) {
			return Result.err({ code: 'DETAILS_FORBIDDEN' } as const)
		}
		return Result.ok(await this.store.readDetails(projectId))
	}
}
```

`declare` 的三个字段都必填。动作名用于持久授权，说明告诉管理员授予它能做什么，`defaultEffect` 明确写出规则均未表态时采用的 `'allow'` 或 `'deny'`。插件定义地址和代际来自声明方的 Context。TypeScript 在调用点检查声明，运行时在发布前拒绝缺失字段、非法效果或无效词条引用。初始化失败的声明随整代撤回。

`can(handle, access)` 有两个需要分别核对的事实。服务视图绑定执行检查的插件，handle 必须属于这个 owner 的当前代。access 绑定入口已经验证的主体、范围和本次调用的寿命，沿调用链显式传递。兄弟 fork 可以各自检查相同动作，互换 handle 则报错。这也是保留 owner 上的 `can` 的原因。若只接收一个可转交的 `handle.can(access)`，调用点就失去了独立核对 owner 的依据。[现有 fork 隔离用例](../../plugins/permissions/tests/permissions.test.ts)

`false` 由业务方法处理。报表返回领域拒绝，聊天可以据此回复，调度器可以记录作业结果。策略未就绪、存储失败或协议返回值非法时，`can` 抛出拟议的 `PermissionUnavailableError`，保留 cause；取消透传 signal 的 reason。每次检查都读当时有效的策略。官方插件用于批量判断的同步快照有自己的修订号和有效期，继续服务已有的管理和查询用例。[当前事件视图](../../docs/plugins/permissions.md#多维范围和事件视图)

## Host 装配与签发权

```ts
import { defineHostApplication } from '@pluxel/host'
import { Permissions } from '@pluxel/plugin-permissions'
import { permissionPolicy } from '@pluxel/services/permission-policy'
import { sqlite } from '@pluxel/services/sqlite'
import { libsql } from '@pluxel/services/sqlite/libsql'
import { Reports } from './reports'
import { ReportStore } from './report-store'
import { startReportJobs } from './report-jobs'

export default defineHostApplication(() => {
	const policy = permissionPolicy(Permissions)
	return {
		plugins: [
			{ plugin: ReportStore, autoStart: true },
			{ plugin: Reports, autoStart: true },
			{ plugin: Permissions, autoStart: true },
		],
		services: [sqlite(libsql({ directory: './data/sqlite' })), policy],
		async launch({ host }) {
			const stop = await startReportJobs(host, policy)
			host.ctx.effects.defer(stop)
		},
	}
})
```

`policy` 是这次装配创建的 HostService。启动验收通过后，应用在 `launch` 中把它交给可信作业入口并登记停止函数。装配对象提供 `policy.withRequest(root, request, run)`，等待回调结算，返回其结果或传播其失败。业务插件经 `ctx.service(PermissionPolicy)` 取得的是动作声明、范围和检查视图。[Host 启动入口](../../packages/host/src/host.ts)

**签发权来自已安装的装配对象**。签发时要用该 root 实际安装的服务私有状态核对安装身份和存活状态。新建另一个安装器、只持有 `ctx.root`、把安装对象用于未安装它的 Host，都不能签发该域的凭据。仓库的 `Context` 公开了 `root`，因此单凭 root 参数无法区分入口和业务插件。这是进程内能力分配，同进程运行的插件仍属于应用信任边界。[Context 契约](../../packages/context/src/kernel.ts) · [Host 装配与代际提交](../../packages/host/src/services.ts)

`permissionPolicy(Permissions)` 选择默认节点。部署需要已有 fork 时传类型化节点地址，如 `permissionPolicy(Permissions.nodeAddress('ops'))`。节点加载、配置、启停仍由插件图管理。官方插件在 `init` 通过 `this.ctx.service(Sqlite).use(PermissionsDatabase)` 使用 Host 选定的驱动。部署有意关闭策略时显式装配 `permissionPolicy(false)`，合法调用的检查返回 true，诊断显示已关闭。需要权限的组件漏装服务时初始化失败。[节点地址](../../packages/core/src/plugins/composition/BasePlugin.ts) · [SQLite 与官方插件](../../plugins/permissions/src/index.ts)

## 一次作业怎样带入身份和范围

下面是作业入口的处理片段。`project` 是入口在同一策略域用 `permissions.registerScope(reportProject)` 取得的键，`account` 来自已认证的作业来源。项目只在入口确定一次。

```ts
const projectId = await projects.resolveJobTarget(account, job)
return policy.withRequest(
	root,
	{
		subjectKey: account.subjectKey,
		context: permissions.context(project.value(projectId)),
		signal: job.signal,
	},
	(access) => reports.exportDetails(access),
)
```

主体和 context 都必填。真正的全局调用明确传 `permissions.context()`。新增 `ScopeKey<T>.read(access): T | undefined` 解决报表的一个具体需要：用于读库的项目必须就是本次检查针对的项目。它验证策略域和调用寿命，按键返回原 codec 类型，只有该维度缺席时才返回 `undefined`。这样即使从 CLI 换到聊天，报表方法也没有第二个可被替换的项目参数。[现有 ScopeKey 与 codec](../../plugins/permissions/src/scope.ts)

上游有取消信号时传入 signal。服务还须响应自身和本次调用的结束，凭据只在回调及其等待的工作期间有效。排队成另一项作业时，接单方重新绑定。

Chimel 也通过这一处签发。应用将装配能力交给验证平台事件的适配器。它从可信平台账号和会话构造请求，在回调内调用 `bot.dispatch(event, access)`。若接收连接由机器人插件持有，装配层可以把已绑定本 root 的回调交给选中的机器人实例，随该连接和实例一起撤回。功能插件只在 ChatContext 收到本次 access。远程入口用经过认证的账号（例如 `agent-01`）走同一路径，RPC 参数只表达业务输入。

## 策略插件真正需要实现什么

```ts
interface PermissionProvider {
	evaluate(
		action: PermissionAddress,
		request: {
			readonly subjectKey: string
			readonly scope: readonly { readonly key: string; readonly value: string }[]
			readonly signal: AbortSignal
		},
	): Promise<PermissionEffect | 'unset'>
}
```

`PermissionAddress` 沿用插件定义地址和动作名。`request.scope` 是服务校验后用各键 codec 编码的只读值，按键排序，空数组表示全局。第三方实现可以直接匹配项目或频道，无须导入官方插件去解开私有 scope token。请求事实在绑定时生成一次，signal 随本次检查和提供方代际取消。

提供方报告规则的结果。显式允许或拒绝直接生效，`'unset'` 才由服务采用声明的 `defaultEffect`。服务对业务侧始终返回布尔值。官方引擎已经区分规则命中与默认裁决，迁移在它应用默认效果之前取结果，批量查询与解释继续使用同一声明中的默认值。非法返回值、存储故障、已撤回实例晚到的 allow 都属于检查失败；即使声明了默认允许也不得放行。[官方裁决顺序](../../plugins/permissions/DESIGN.md#裁决与有效期) · [单动作裁决](../../plugins/permissions/src/evaluator.ts)

服务维护唯一的已接纳动作和范围目录，按「插件定义地址 + 动作名」合并展示。同一 owner 重复相同声明取得同一 handle，同时活动的 fork 必须就默认效果与说明引用达成一致。一个 fork 停止只撤销它的 handle。官方插件用 `permissions.subscribe(listener)` 接收当前完整目录及后续按修订排序的快照，订阅随 owner 撤回。动作列表、策略位图和 Workbench 从同一修订生成；位图和缓存可重建，持久角色与授权仍在官方插件自己的数据库中。替换提供方时先接入当前目录，再开始裁决。新实例尚未就绪时，受保护的操作报告不可用。[已有目录](../../plugins/permissions/src/catalog.ts) · [策略编译](../../plugins/permissions/src/compiler.ts)

一次 Host 装配选择一个活动策略域。今天通过 DI override 将不同业务 fork 指向独立 Permissions 数据库的应用，迁移前须明确选择哪个域，仍需同时隔离两个权威域时应分别装配 Host。迁移不合并角色或授权。已有单域应用的动作地址、范围键与授权记录保持原义。[当前多域隔离用例](../../plugins/permissions/tests/permissions.test.ts)

## 授权界面怎样显示说明

报表作者在包内消息目录维护译文，在声明里直接引用生成的无参纯文本词条 `m['permissions.exportDetails']`。Workbench 按当前管理员的 `host.locale` 显示。拟由 Pluxel 的 i18n 生成器给词条附上来源包和原始词条 ID，并交付可独立于业务 renderer 加载的语言资源。动作目录只携带可序列化的引用；资源缺失时，页面显示动作名及可定位的诊断。改译文只更新展示，持久授权按动作地址继续生效。这部分仍需工具链实现。[现有包内 i18n](../../docs/plugin-development/i18n.md#按请求语言调用) · [现有 Workbench 动作表](../../plugins/permissions/src/ui/actions.tsx)

## 第一阶段验收

1. 从新服务入口迁移官方权限用例、存储用例、Workbench 和公开示例，逐一补上说明与原有默认效果。用同一组已有授权核对普通检查、批量判断、解释和管理列表。覆盖 `allow`、`deny`、`unset` × 两种默认效果，另测异常、取消与关闭策略。[权限用例](../../plugins/permissions/tests/permissions.test.ts) · [存储用例](../../plugins/permissions/tests/storage.test.ts) · [管理用例](../../plugins/permissions/tests/workbench.test.ts)
2. 并发运行不同项目和主体的作业，断言拒绝时敏感读取次数为零。项目 A 调用中即使外部参数另写 B，报表也只能读取绑定的 A；缺少项目范围时必须拒绝，显式关闭策略时也一样。两次检查之间撤销授权，后一次读到新裁决。验证外部参数、伪造或过期调用凭据、兄弟 fork 的 handle 均不能代替有效能力。
3. 只拿业务视图和 `ctx.root`、自行创建安装对象、跨 Host 或在回调结束后调用，分别验证拒绝。切换官方与一个仅读取标准范围事实的第三方提供者，核对启动、在途撤回、重新接入目录、失败和缺少服务的行为。
4. 缺少三个声明字段中的任意一个均在 TS 与运行时失败，目录保持原状；同时活动的 fork 的冲突使候选声明失败。验证无 renderer 的插件、同名跨包词条、并行中英文界面、语言回退和资源故障。通过真实 Host 验收后再进入 Command 阶段。
