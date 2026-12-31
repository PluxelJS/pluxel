import { BasePlugin, Plugin } from '@pluxel/core'
import {
	PermissionsPlugin,
	definePermissionScopeCandidates,
	type PermissionSubjectCandidate,
	type PermissionScopeCandidate,
	type PermissionPolicyChange,
} from '@pluxel/plugin-permissions'
import { allOfScopes, Perm } from '@pluxel/services/permissions'
import {
	chatPerms,
	reportPerms,
	opsPerms,
	billingPerms,
	moderationPerms,
	botPerms,
	knowledgePerms,
	securityPerms,
} from './PermissionsShowcase.permissions'

// 60 realistic directory candidates (humans + bots + service accounts)
const PEOPLE_SEED = [
	['alice', 'Alice Chen', '平台总负责人 · 核心架构'],
	['bob', 'Bob Lin', '社区高级版主 · 秩序维护'],
	['charlie', 'Charlie Wu', '社区协管 / VIP · 开发者关系'],
	['diana', 'Diana Zhao', '高级数据分析师 · 商业智能'],
	['evan', 'Evan Zhou', '新加入社区成员'],
	['fiona', 'Fiona Sun', '安全负责人 · SecOps'],
	['george', 'George Ma', '运维负责人 · SRE'],
	['hannah', 'Hannah Xu', '财务主管 · 结算中心'],
	['ivan', 'Ivan He', '发布经理 · CI/CD'],
	['julia', 'Julia Song', '产品经理 · 增长团队'],
	['kevin', 'Kevin Tang', '后端研发 · 核心引擎'],
	['lily', 'Lily Gao', '前端研发 · Workbench'],
	['mason', 'Mason Feng', 'SRE 工程师 · 亚太集群'],
	['nina', 'Nina Luo', '知识库主编 · 文档团队'],
	['oscar', 'Oscar Deng', '社区版主 · 晚班值守'],
	['paula', 'Paula Ye', '审计合规专员'],
	['quinn', 'Quinn Cai', '财务结算专员'],
	['rachel', 'Rachel Pan', '社区活动策划'],
	['sam', 'Sam Wei', '外部顾问 · 短期项目'],
	['tina', 'Tina Shi', '客服技术支持'],
	['uma', 'Uma Jin', '测试工程师 · QA'],
	['victor', 'Victor Ren', '全栈开发 · 插件生态'],
	['wendy', 'Wendy Shen', '数据分析师 · 增长分析'],
	['xavier', 'Xavier Gu', '基础设施工程师'],
	['yuna', 'Yuna Bai', '设计系统负责人'],
	['zack', 'Zack Hu', '社区志愿者 · 答疑组'],
	['aaron', 'Aaron Liu', '后端开发 · 存储层'],
	['bella', 'Bella Wang', '内容运营 · 品牌中心'],
	['caleb', 'Caleb Zhang', '安全研究员 · 红队'],
	['daisy', 'Daisy Yang', '数据平台研发'],
	['ethan', 'Ethan Huang', '客户端开发 · 桌面端'],
	['grace', 'Grace Wu', '项目经理 · 交付组'],
	['henry', 'Henry Zheng', 'SRE 值班工程师'],
	['iris', 'Iris Xie', '法务与合规审核'],
	['jack', 'Jack Han', '插件开发者 · 社区贡献'],
	['kate', 'Kate Cao', '增长运营 · 渠道投放'],
	['leo', 'Leo Peng', '数据工程师 · ETL'],
	['mia', 'Mia Zeng', '社区版主 · 国际区'],
	['noah', 'Noah Xiao', 'DevOps 自动化研发'],
	['olivia', 'Olivia Tian', '客户成功经理'],
	['peter', 'Peter Dong', '财务复核专员'],
	['ruby', 'Ruby Yuan', '技术文档工程师'],
	['sean', 'Sean Yu', '数据库管理员 · DBA'],
	['sophia', 'Sophia Lu', '资深 VIP 赞助者'],
	['toby', 'Toby Cheng', 'Beta 测试计划成员'],
	['vera', 'Vera Fu', '社区活动主持人'],
	['will', 'Will Ding', '移动端研发'],
	['zoe', 'Zoe Jiang', '企业客户对接'],
] as const

const BOT_SEED = [
	['bot:reporter', 'Report Bot', '定时报表自动播报机器人'],
	['bot:automod', 'AutoMod Sentinel', '全天候风控与反垃圾机器人'],
	['bot:relay-qq', 'QQ Relay Bridge', 'QQ ↔ 主社区消息转发机器人'],
	['bot:relay-tg', 'Telegram Relay Bridge', 'Telegram ↔ 主社区转发机器人'],
	['bot:deployer', 'CI Deployer Bot', 'GitHub Actions 发布流水线账号'],
	['bot:pager', 'OnCall Pager Bot', '生产告警值班通知机器人'],
	['svc:billing-sync', 'Billing Sync Worker', '夜间账单同步作业账号'],
	['svc:audit-archiver', 'Audit Archiver', '合规日志定期归档服务账号'],
	['svc:scim-sync', 'SCIM Directory Sync', '企业身份目录同步服务'],
	['svc:backup-runner', 'Backup Runner', 'SQLite / S3 自动备份作业'],
	['svc:metrics-exporter', 'Metrics Exporter', '监控指标采集与汇总服务'],
	['svc:docs-builder', 'Docs Publisher', '文档站点 CI 发布账号'],
] as const

const DEMO_SUBJECTS: readonly PermissionSubjectCandidate[] = [
	...PEOPLE_SEED.map(([id, name, desc]) => ({
		subjectKey: `user:${id}`,
		label: name,
		description: `user:${id} · ${desc}`,
	})),
	...BOT_SEED.map(([subjectKey, label, desc]) => ({
		subjectKey,
		label,
		description: `${subjectKey} · ${desc}`,
	})),
]

const GUILD_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'main', label: 'Pluxel 主社区', description: '官方核心交流社区' },
	{ value: 'dev-lab', label: '开发者实验室', description: '插件开发与内测讨论' },
	{ value: 'enterprise', label: '企业客户支持群', description: '商业版 SLA 专属支持' },
	{ value: 'intl-en', label: 'Global Community', description: '英文国际社区' },
]

const CHAT_CHANNEL_CANDIDATES: readonly PermissionScopeCandidate<bigint>[] = [
	{ value: 1001n, label: '#公告频道', description: '只读官方公告区 · 1001' },
	{ value: 1002n, label: '#综合讨论', description: '日常交流主频道 · 1002' },
	{ value: 1003n, label: '#插件发布', description: '新插件展示与评审 · 1003' },
	{ value: 1004n, label: '#问题排查', description: '社区互助答疑频道 · 1004' },
	{ value: 2001n, label: '#语音频道-大会议室', description: '周会与语音分享 · 2001' },
	{
		value: 9007199254740999n,
		label: '#运维告警（BigInt）',
		description: '大整数精度验证 · 9007199254740999',
	},
]

const THREAD_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'rfc-permissions-v2', label: 'RFC: 权限工作台 v2', description: '架构评审子话题' },
	{ value: 'incident-2026-12', label: '故障复盘 #12', description: '生产应急响应线程' },
]

const BOT_CHANNEL_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'qq-main', label: 'QQ 主群桥接通道', description: 'QQ ↔ #综合讨论 双向转发' },
	{ value: 'tg-alerts', label: 'Telegram 告警通道', description: 'TG 运维值班群单向播报' },
	{ value: 'discord-intl', label: 'Discord 国际区通道', description: 'Discord ↔ 国际社区转发' },
]

const WORKSPACE_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'pluxel-hq', label: 'Pluxel 总部', description: '核心组织工作区' },
	{ value: 'cloud-prod', label: '云托管业务线', description: 'SaaS 生产运营工作区' },
	{ value: 'sandbox', label: '沙盒演练区', description: '内部实验与压测工作区' },
]

const PROJECT_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'core-metrics', label: '核心业务大盘', description: 'DAU / 留存与性能指标' },
	{ value: 'finance', label: '财务核算明细', description: '受限高敏感财务数据' },
	{ value: 'growth', label: '用户增长实验', description: 'AB 实验与转化漏斗' },
	{ value: 'plugin-market', label: '插件市场分析', description: '下载量与生态质量报表' },
	{ value: 'security-audit', label: '安全审计追踪', description: '合规审计与告警报表' },
]

const TEAM_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'core-eng', label: '核心架构组', description: 'Runtime 与 Host 团队' },
	{ value: 'workbench-ui', label: '工作台前端组', description: 'Workbench 与组件体系' },
	{ value: 'community-ops', label: '社区运营组', description: '社区治理与文档维护' },
	{ value: 'sre-infra', label: 'SRE 基础设施组', description: '集群部署与稳定性' },
]

const ENV_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'prod', label: '生产环境 (prod)', description: '线上核心生产集群' },
	{ value: 'staging', label: '预发环境 (staging)', description: '灰度验证与回归环境' },
	{ value: 'dev', label: '开发环境 (dev)', description: '日常联调与测试环境' },
]

const REGION_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'ap-east-1', label: '亚太东一区', description: '低延迟主集群' },
	{ value: 'us-west-2', label: '美西二区', description: '北美边缘节点集群' },
	{ value: 'eu-central-1', label: '欧洲中一区', description: 'GDPR 合规节点集群' },
]

const SERVICE_CANDIDATES: readonly PermissionScopeCandidate<string>[] = [
	{ value: 'gateway', label: '边缘网关 (gateway)', description: '核心流量入口' },
	{ value: 'auth-core', label: '认证服务 (auth-core)', description: '会话与身份签发' },
	{ value: 'relay-hub', label: '消息中枢 (relay-hub)', description: '跨端消息路由' },
	{ value: 'billing-api', label: '计费引擎 (billing-api)', description: '账单与配额结算' },
]

const BILLING_ACCOUNT_CANDIDATES: readonly PermissionScopeCandidate<number>[] = [
	{ value: 10001, label: '主企业结算户 #10001', description: 'Pluxel 主体结算账户' },
	{ value: 10002, label: '研发测试预算户 #10002', description: '研发资源独立预算' },
	{ value: 20001, label: '亚太生态基金 #20001', description: '开发者激励与赞助账户' },
]

@Plugin({ displayName: 'Moderation & Audit' })
export class ModerationDemoPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Perm).register(moderationPerms)
	}
}

@Plugin({ displayName: 'Reports & Analytics' })
export class ReportPermissionsShowcasePlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Perm).register(reportPerms)
	}
}

@Plugin({ displayName: 'Billing & Finance' })
export class BillingDemoPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Perm).register(billingPerms)
	}
}

@Plugin({ displayName: 'Deploy & Cloud Ops' })
export class DeployOpsDemoPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Perm).register(opsPerms)
	}
}

@Plugin({ displayName: 'Bot & Automation' })
export class BotAutomationDemoPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Perm).register(botPerms)
	}
}

@Plugin({ displayName: 'Knowledge Base' })
export class KnowledgeBaseDemoPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Perm).register(knowledgePerms)
	}
}

@Plugin({ displayName: 'Security & Identity' })
export class SecurityAdminDemoPlugin extends BasePlugin {
	protected override init() {
		this.ctx.service(Perm).register(securityPerms)
	}
}

@Plugin({ displayName: 'Community Chat' })
export class PermissionsShowcasePlugin extends BasePlugin {
	constructor(private readonly permissions: PermissionsPlugin) {
		super()
	}

	protected override init(): void {
		this.ctx.service(Perm).register(chatPerms)
		const filterPool =
			<V extends Perm.ScopeValue>(pool: readonly PermissionScopeCandidate<V>[]) =>
			(query: { readonly query: string; readonly limit: number }) => {
				const needle = query.query.trim().toLowerCase()
				const items: PermissionScopeCandidate<V>[] = []
				for (const item of pool) {
					if (
						needle &&
						!item.label.toLowerCase().includes(needle) &&
						!String(item.value).toLowerCase().includes(needle) &&
						!(item.description?.toLowerCase().includes(needle) ?? false)
					) {
						continue
					}
					items.push(item)
					if (items.length >= query.limit) break
				}
				return { items }
			}

		this.permissions.registerCandidates({
			subjects: (query) => {
				const needle = query.query.trim().toLowerCase()
				const items = DEMO_SUBJECTS.filter(
					(item) =>
						!needle ||
						item.label.toLowerCase().includes(needle) ||
						item.subjectKey.toLowerCase().includes(needle) ||
						(item.description?.toLowerCase().includes(needle) ?? false),
				).slice(0, query.limit)
				return {
					items,
					hint: `共 ${DEMO_SUBJECTS.length} 个示例目录主体（含成员、机器人与服务账号）`,
				}
			},
			scopes: [
				definePermissionScopeCandidates(chatPerms.scopes.guild, filterPool(GUILD_CANDIDATES)),
				definePermissionScopeCandidates(
					chatPerms.scopes.channel,
					filterPool(CHAT_CHANNEL_CANDIDATES),
				),
				definePermissionScopeCandidates(chatPerms.scopes.thread, filterPool(THREAD_CANDIDATES)),
				definePermissionScopeCandidates(
					reportPerms.scopes.workspace,
					filterPool(WORKSPACE_CANDIDATES),
				),
				definePermissionScopeCandidates(reportPerms.scopes.project, filterPool(PROJECT_CANDIDATES)),
				definePermissionScopeCandidates(reportPerms.scopes.team, filterPool(TEAM_CANDIDATES)),
				definePermissionScopeCandidates(opsPerms.scopes.env, filterPool(ENV_CANDIDATES)),
				definePermissionScopeCandidates(opsPerms.scopes.region, filterPool(REGION_CANDIDATES)),
				definePermissionScopeCandidates(opsPerms.scopes.service, filterPool(SERVICE_CANDIDATES)),
				definePermissionScopeCandidates(
					billingPerms.scopes.account,
					filterPool(BILLING_ACCOUNT_CANDIDATES),
				),
				definePermissionScopeCandidates(
					botPerms.scopes.channel,
					filterPool(BOT_CHANNEL_CANDIDATES),
				),
			],
		})

		let timer: ReturnType<typeof setTimeout> | undefined
		let stopped = false
		let attempts = 0
		const scheduleSeed = () => {
			if (stopped) return
			timer = setTimeout(() => {
				void (async () => {
					if (stopped) return
					attempts += 1
					const [scopesPage, actionsPage] = await Promise.all([
						this.permissions.listScopes(),
						this.permissions.listActions({ limit: 500 }),
					])
					if (stopped) return
					if ((scopesPage.items.length < 11 || actionsPage.items.length < 80) && attempts < 60) {
						scheduleSeed()
						return
					}
					await this.seedDemoIfEmpty()
				})().catch((error: unknown) => {
					this.ctx.logger.warn('Permissions demo seed skipped', { error })
				})
			}, 200)
		}
		scheduleSeed()
		this.ctx.effects.defer(() => {
			stopped = true
			if (timer) clearTimeout(timer)
		})
	}

	async seedDemoIfEmpty(): Promise<void> {
		const { policyRevision } = this.permissions.getStatus()
		if (policyRevision !== 0) return

		// Batch 1: Create 24 roles (13 ranked with multi-hop & diamond DAG + 11 functional)
		const roleChanges: PermissionPolicyChange[] = [
			// Functional roles (rank: null)
			{
				kind: 'create-role',
				ref: 'vip',
				name: 'VIP',
				rank: null,
				description: '无职级功能组：附件上传与语音频道特权',
			},
			{
				kind: 'create-role',
				ref: 'beta',
				name: 'Beta Tester',
				rank: null,
				description: '内测体验组：访问沙盒与预发特性',
			},
			{
				kind: 'create-role',
				ref: 'analyst',
				name: 'Report Analyst',
				rank: null,
				description: '报表查看、即席查询与明细导出',
			},
			{
				kind: 'create-role',
				ref: 'dash_editor',
				name: 'Dashboard Editor',
				rank: null,
				description: '业务看板编辑与外部分享',
				parents: [{ kind: 'new-role', ref: 'analyst' }],
			},
			{
				kind: 'create-role',
				ref: 'auditor',
				name: 'Audit Reviewer',
				rank: null,
				description: '只读审计日志与安全合规巡检',
			},
			{
				kind: 'create-role',
				ref: 'billing_op',
				name: 'Billing Operator',
				rank: null,
				description: '日常账单查看、发票下载与预算监控',
			},
			{
				kind: 'create-role',
				ref: 'event_mgr',
				name: 'Event Manager',
				rank: null,
				description: '社区活动公告、置顶与语音调度',
			},
			{
				kind: 'create-role',
				ref: 'wiki_ed',
				name: 'Wiki Maintainer',
				rank: null,
				description: '文档编排、素材上传与对外发布',
			},
			{
				kind: 'create-role',
				ref: 'bot_op',
				name: 'Bot Operator',
				rank: null,
				description: '机器人命令配置、Webhook 与跨端转发',
			},
			{
				kind: 'create-role',
				ref: 'support',
				name: 'Read-Only Support',
				rank: null,
				description: '客服工单只读巡检（无写权限）',
			},
			{
				kind: 'create-role',
				ref: 'contractor',
				name: 'External Contractor',
				rank: null,
				description: '外协人员受限沙盒权限包',
			},

			// Ranked hierarchy (10..120, multi-tier & diamond inheritance)
			{
				kind: 'create-role',
				ref: 'member',
				name: 'Member',
				rank: 10,
				description: '已认证正式社区成员',
			},
			{
				kind: 'create-role',
				ref: 'helper',
				name: 'Helper',
				rank: 20,
				description: '基础答疑与频道秩序协管',
				parents: [{ kind: 'new-role', ref: 'member' }],
			},
			{
				kind: 'create-role',
				ref: 'dev',
				name: 'Developer',
				rank: 30,
				description: '研发工程师：开发/预发部署与日志排查',
				parents: [{ kind: 'new-role', ref: 'member' }],
			},
			{
				kind: 'create-role',
				ref: 'mod',
				name: 'Moderator',
				rank: 45,
				description: '社区版主：内容治理与违纪处罚',
				parents: [{ kind: 'new-role', ref: 'helper' }],
			},
			{
				kind: 'create-role',
				ref: 'sre',
				name: 'SRE Engineer',
				rank: 50,
				description: '集群稳定性维护、扩缩容与密钥轮换',
				parents: [{ kind: 'new-role', ref: 'dev' }],
			},
			{
				kind: 'create-role',
				ref: 'release_mgr',
				name: 'Release Manager',
				rank: 55,
				description: '发布审批、回滚与定时任务调度',
				parents: [{ kind: 'new-role', ref: 'dev' }],
			},
			{
				kind: 'create-role',
				ref: 'sr_mod',
				name: 'Senior Moderator',
				rank: 60,
				description: '高级版主：解封、风控规则与审计查阅',
				parents: [{ kind: 'new-role', ref: 'mod' }],
			},
			{
				kind: 'create-role',
				ref: 'fin_admin',
				name: 'Finance Admin',
				rank: 75,
				description: '财务管理员：打款审批、退款与套餐变更',
				parents: [{ kind: 'new-role', ref: 'billing_op' }],
			},
			{
				kind: 'create-role',
				ref: 'comm_admin',
				name: 'Community Admin',
				rank: 80,
				description: '社区总管理：全量社区配置与活动统筹',
				parents: [
					{ kind: 'new-role', ref: 'sr_mod' },
					{ kind: 'new-role', ref: 'event_mgr' },
				],
			},
			{
				kind: 'create-role',
				ref: 'ops_lead',
				name: 'Ops Lead',
				rank: 80,
				description: '运维负责人：生产集群、密钥与机器人实例管理',
				parents: [
					{ kind: 'new-role', ref: 'sre' },
					{ kind: 'new-role', ref: 'release_mgr' },
				],
			},
			{
				kind: 'create-role',
				ref: 'sec_lead',
				name: 'Security Lead',
				rank: 95,
				description: '安全负责人：SSO、会话吊销与全局审计',
				parents: [
					{ kind: 'new-role', ref: 'ops_lead' },
					{ kind: 'new-role', ref: 'auditor' },
				],
			},
			{
				kind: 'create-role',
				ref: 'plat_admin',
				name: 'Platform Admin',
				rank: 100,
				description: '平台管理员：跨社区、运维、财务与文档统筹',
				parents: [
					{ kind: 'new-role', ref: 'comm_admin' },
					{ kind: 'new-role', ref: 'ops_lead' },
					{ kind: 'new-role', ref: 'fin_admin' },
				],
			},
			{
				kind: 'create-role',
				ref: 'owner',
				name: 'Super Owner',
				rank: 120,
				description: '组织最高负责人（覆盖全部领域）',
				parents: [
					{ kind: 'new-role', ref: 'plat_admin' },
					{ kind: 'new-role', ref: 'sec_lead' },
				],
			},
		]

		const r1 = await this.permissions.applyChanges({ expectedRevision: 0, changes: roleChanges })
		if (r1.isErr()) {
			this.ctx.logger.warn('Failed to seed demo roles', { error: r1.error })
			return
		}
		const ids = r1.value.createdRoles ?? {}
		const roleOwnerOf = (ref: string) => ({ kind: 'role' as const, roleId: ids[ref]! })
		const future7d = Date.now() + 7 * 24 * 60 * 60_000
		const future2h = Date.now() + 2 * 60 * 60_000

		// Batch 2: Realistic typed grants across all 8 plugins, owner-bound scopes, wildcards, and expiries
		const grantChanges: PermissionPolicyChange[] = [
			// Base role (@everyone)
			{
				kind: 'set-grant',
				owner: { kind: 'role', roleId: 1 },
				target: chatPerms.actions['chat.send'],
				selector: chatPerms.scopes.channel.eq(1001n),
				effect: 'deny',
			},
			{
				kind: 'set-grant',
				owner: { kind: 'role', roleId: 1 },
				target: knowledgePerms.actions['docs.read'],
				selector: reportPerms.scopes.workspace.eq('pluxel-hq'),
				effect: 'allow',
			},

			// Member & Helper & Mod & SrMod & Community Admin
			{
				kind: 'set-grant',
				owner: roleOwnerOf('member'),
				target: chatPerms.actions['chat.embed-links'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('member'),
				target: chatPerms.actions['thread.create'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('member'),
				target: knowledgePerms.actions['docs.comment'],
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('helper'),
				target: chatPerms.actions['chat.pin'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('helper'),
				target: chatPerms.actions['thread.archive'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('helper'),
				target: moderationPerms.actions['mod.warn'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('helper'),
				target: moderationPerms.actions['mod.mute'],
				selector: chatPerms.scopes.guild.oneOf(['main', 'dev-lab']),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('mod'),
				target: chatPerms.actions['chat.delete-others'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('mod'),
				target: chatPerms.actions['chat.manage-slowmode'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('mod'),
				target: moderationPerms.actions['mod.kick'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('mod'),
				target: moderationPerms.actions['automod.view-rules'],
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('sr_mod'),
				target: moderationPerms.actions['mod.ban'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sr_mod'),
				target: moderationPerms.actions['mod.unban'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sr_mod'),
				target: moderationPerms.actions['automod.edit-rules'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sr_mod'),
				target: moderationPerms.actions['audit.read-log'],
				selector: chatPerms.scopes.guild.oneOf(['main', 'dev-lab', 'enterprise']),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('event_mgr'),
				target: chatPerms.actions['chat.mention-everyone'],
				selector: chatPerms.scopes.channel.oneOf([1001n, 1003n]),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('event_mgr'),
				target: chatPerms.actions['voice.move-members'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('event_mgr'),
				target: botPerms.actions['bot.send-broadcast'],
				selector: chatPerms.scopes.guild.eq('main'),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('comm_admin'),
				target: chatPerms.actions['chat.send'],
				selector: chatPerms.scopes.channel.eq(1001n),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('comm_admin'),
				target: moderationPerms.actions['admin.manage-settings'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('comm_admin'),
				target: botPerms.actions['bot.configure-commands'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('comm_admin'),
				target: securityPerms.actions['role.assign-members'],
				selector: reportPerms.scopes.team.eq('community-ops'),
				effect: 'allow',
			},

			// Dev & SRE & Release Manager & Ops Lead
			{
				kind: 'set-grant',
				owner: roleOwnerOf('dev'),
				target: opsPerms.actions['deploy.trigger'],
				selector: opsPerms.scopes.env.oneOf(['dev', 'staging']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('dev'),
				target: opsPerms.actions['logs.read-stream'],
				selector: opsPerms.scopes.env.oneOf(['dev', 'staging']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('dev'),
				target: opsPerms.actions['logs.inspect-traces'],
				selector: opsPerms.scopes.env.oneOf(['dev', 'staging']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('dev'),
				target: opsPerms.actions['cluster.view-nodes'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('dev'),
				target: botPerms.actions['webhook.list'],
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('sre'),
				target: opsPerms.actions['cluster.scale-replicas'],
				selector: opsPerms.scopes.env.oneOf(['prod', 'staging']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sre'),
				target: opsPerms.actions['cluster.drain-node'],
				selector: opsPerms.scopes.region.oneOf(['ap-east-1', 'us-west-2']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sre'),
				target: opsPerms.pattern('logs.*'),
				selector: opsPerms.scopes.env.eq('prod'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sre'),
				target: opsPerms.actions['secret.read-metadata'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sre'),
				target: opsPerms.actions['secret.rotate-value'],
				selector: opsPerms.scopes.env.oneOf(['staging', 'prod']),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('release_mgr'),
				target: opsPerms.actions['deploy.trigger'],
				selector: opsPerms.scopes.env.eq('prod'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('release_mgr'),
				target: opsPerms.actions['deploy.approve-prod'],
				selector: opsPerms.scopes.service.oneOf(['gateway', 'relay-hub']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('release_mgr'),
				target: opsPerms.actions['deploy.rollback'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('release_mgr'),
				target: botPerms.actions['schedule.trigger-manual'],
				selector: opsPerms.scopes.env.oneOf(['staging', 'prod']),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('ops_lead'),
				target: opsPerms.pattern('deploy.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('ops_lead'),
				target: opsPerms.pattern('cluster.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('ops_lead'),
				target: botPerms.actions['bot.manage-instances'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('ops_lead'),
				target: opsPerms.actions['secret.reveal-plaintext'],
				selector: opsPerms.scopes.env.eq('prod'),
				effect: 'deny',
			},

			// Billing & Finance
			{
				kind: 'set-grant',
				owner: roleOwnerOf('billing_op'),
				target: billingPerms.actions['billing.view-balance'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('billing_op'),
				target: billingPerms.actions['billing.view-usage-details'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('billing_op'),
				target: billingPerms.actions['billing.manage-budget'],
				selector: billingPerms.scopes.account.oneOf([10001, 10002]),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('billing_op'),
				target: billingPerms.actions['invoice.read'],
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('fin_admin'),
				target: billingPerms.actions['invoice.approve-payout'],
				selector: billingPerms.scopes.account.eq(10001),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('fin_admin'),
				target: billingPerms.actions['invoice.issue-refund'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('fin_admin'),
				target: billingPerms.actions['plan.change-subscription'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('fin_admin'),
				target: billingPerms.actions['billing.edit-payment-method'],
				effect: 'allow',
			},

			// Functional bundles (VIP, Beta, Analyst, Dashboard, Auditor, Wiki, BotOp, Support, Contractor)
			{
				kind: 'set-grant',
				owner: roleOwnerOf('vip'),
				target: chatPerms.actions['chat.attach-file'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('vip'),
				target: chatPerms.actions['voice.speak'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('beta'),
				target: opsPerms.actions['logs.read-stream'],
				selector: opsPerms.scopes.env.eq('dev'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('beta'),
				target: botPerms.actions['schedule.view'],
				selector: reportPerms.scopes.workspace.eq('sandbox'),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('analyst'),
				target: reportPerms.actions['report.view-summary'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('analyst'),
				target: reportPerms.actions['report.run-adhoc-query'],
				selector: reportPerms.scopes.project.oneOf(['core-metrics', 'growth', 'plugin-market']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('analyst'),
				target: reportPerms.actions['report.export-details'],
				selector: reportPerms.scopes.project.oneOf(['core-metrics', 'growth']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('analyst'),
				target: reportPerms.actions['dashboard.view'],
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('dash_editor'),
				target: reportPerms.actions['dashboard.edit-layout'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('dash_editor'),
				target: reportPerms.actions['dashboard.share-external'],
				selector: reportPerms.scopes.workspace.eq('pluxel-hq'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('dash_editor'),
				target: reportPerms.actions['report.publish-schedule'],
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('auditor'),
				target: moderationPerms.pattern('audit.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('auditor'),
				target: securityPerms.actions['security.view-posture'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('auditor'),
				target: securityPerms.actions['role.inspect-policy'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('auditor'),
				target: reportPerms.actions['report.view-summary'],
				selector: reportPerms.scopes.project.oneOf(['security-audit', 'finance']),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('wiki_ed'),
				target: knowledgePerms.actions['docs.edit'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('wiki_ed'),
				target: knowledgePerms.actions['docs.publish-public'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('wiki_ed'),
				target: knowledgePerms.actions['media.upload-assets'],
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('bot_op'),
				target: botPerms.pattern('bot.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('bot_op'),
				target: botPerms.pattern('webhook.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('bot_op'),
				target: botPerms.pattern('schedule.*'),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('support'),
				target: reportPerms.actions['report.view-summary'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('support'),
				target: billingPerms.actions['billing.view-balance'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('support'),
				target: opsPerms.actions['logs.read-stream'],
				selector: opsPerms.scopes.env.eq('prod'),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('contractor'),
				target: knowledgePerms.actions['docs.read'],
				selector: reportPerms.scopes.workspace.eq('sandbox'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('contractor'),
				target: opsPerms.actions['deploy.trigger'],
				selector: opsPerms.scopes.env.eq('dev'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('contractor'),
				target: reportPerms.actions['export.include-pii'],
				effect: 'deny',
			},

			// Security Lead, Platform Admin, Super Owner
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sec_lead'),
				target: securityPerms.pattern('security.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sec_lead'),
				target: securityPerms.pattern('sso.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sec_lead'),
				target: securityPerms.pattern('role.*'),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('sec_lead'),
				target: opsPerms.actions['secret.reveal-plaintext'],
				selector: opsPerms.scopes.env.eq('prod'),
				effect: 'allow',
			},

			{
				kind: 'set-grant',
				owner: roleOwnerOf('plat_admin'),
				target: knowledgePerms.all,
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('plat_admin'),
				target: reportPerms.actions['export.bulk-archive'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('plat_admin'),
				target: billingPerms.actions['plan.cancel-subscription'],
				effect: 'deny',
			},

			{ kind: 'set-grant', owner: roleOwnerOf('owner'), target: chatPerms.all, effect: 'allow' },
			{
				kind: 'set-grant',
				owner: roleOwnerOf('owner'),
				target: moderationPerms.all,
				effect: 'allow',
			},
			{ kind: 'set-grant', owner: roleOwnerOf('owner'), target: reportPerms.all, effect: 'allow' },
			{ kind: 'set-grant', owner: roleOwnerOf('owner'), target: billingPerms.all, effect: 'allow' },
			{ kind: 'set-grant', owner: roleOwnerOf('owner'), target: opsPerms.all, effect: 'allow' },
			{ kind: 'set-grant', owner: roleOwnerOf('owner'), target: botPerms.all, effect: 'allow' },
			{
				kind: 'set-grant',
				owner: roleOwnerOf('owner'),
				target: knowledgePerms.all,
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: roleOwnerOf('owner'),
				target: securityPerms.all,
				effect: 'allow',
			},
		]

		const r2 = await this.permissions.applyChanges({
			expectedRevision: r1.value.policyRevision,
			changes: grantChanges,
		})
		if (r2.isErr()) {
			this.ctx.logger.warn('Failed to seed demo grants', { error: r2.error })
			return
		}

		// Batch 3: 36 subjects with realistic multi-role memberships, scopes, expiries, and direct rules
		const membershipChanges: PermissionPolicyChange[] = [
			{
				kind: 'set-membership',
				subjectKey: 'user:alice',
				role: { kind: 'role', roleId: ids.owner! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:bob',
				role: { kind: 'role', roleId: ids.sr_mod! },
				selector: chatPerms.scopes.guild.oneOf(['main', 'dev-lab']),
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:charlie',
				role: { kind: 'role', roleId: ids.helper! },
				selector: chatPerms.scopes.guild.eq('main'),
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:charlie',
				role: { kind: 'role', roleId: ids.vip! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:diana',
				role: { kind: 'role', roleId: ids.dash_editor! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:diana',
				role: { kind: 'role', roleId: ids.member! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:fiona',
				role: { kind: 'role', roleId: ids.sec_lead! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:george',
				role: { kind: 'role', roleId: ids.ops_lead! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:hannah',
				role: { kind: 'role', roleId: ids.fin_admin! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:ivan',
				role: { kind: 'role', roleId: ids.release_mgr! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:julia',
				role: { kind: 'role', roleId: ids.dash_editor! },
				selector: reportPerms.scopes.project.oneOf(['growth', 'core-metrics']),
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:kevin',
				role: { kind: 'role', roleId: ids.dev! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:kevin',
				role: { kind: 'role', roleId: ids.bot_op! },
			},
			{ kind: 'set-membership', subjectKey: 'user:lily', role: { kind: 'role', roleId: ids.dev! } },
			{
				kind: 'set-membership',
				subjectKey: 'user:lily',
				role: { kind: 'role', roleId: ids.wiki_ed! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:mason',
				role: { kind: 'role', roleId: ids.sre! },
				selector: opsPerms.scopes.region.eq('ap-east-1'),
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:nina',
				role: { kind: 'role', roleId: ids.wiki_ed! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:oscar',
				role: { kind: 'role', roleId: ids.mod! },
				selector: chatPerms.scopes.guild.eq('main'),
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:paula',
				role: { kind: 'role', roleId: ids.auditor! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:quinn',
				role: { kind: 'role', roleId: ids.billing_op! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:rachel',
				role: { kind: 'role', roleId: ids.event_mgr! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:rachel',
				role: { kind: 'role', roleId: ids.comm_admin! },
				selector: chatPerms.scopes.guild.eq('main'),
				expiresAt: future7d,
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:sam',
				role: { kind: 'role', roleId: ids.contractor! },
				expiresAt: future7d,
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:tina',
				role: { kind: 'role', roleId: ids.support! },
			},
			{ kind: 'set-membership', subjectKey: 'user:uma', role: { kind: 'role', roleId: ids.dev! } },
			{ kind: 'set-membership', subjectKey: 'user:uma', role: { kind: 'role', roleId: ids.beta! } },
			{
				kind: 'set-membership',
				subjectKey: 'user:victor',
				role: { kind: 'role', roleId: ids.dev! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:wendy',
				role: { kind: 'role', roleId: ids.analyst! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:xavier',
				role: { kind: 'role', roleId: ids.sre! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:yuna',
				role: { kind: 'role', roleId: ids.wiki_ed! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:zack',
				role: { kind: 'role', roleId: ids.helper! },
				selector: chatPerms.scopes.guild.eq('dev-lab'),
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:aaron',
				role: { kind: 'role', roleId: ids.dev! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:bella',
				role: { kind: 'role', roleId: ids.event_mgr! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:caleb',
				role: { kind: 'role', roleId: ids.auditor! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:daisy',
				role: { kind: 'role', roleId: ids.analyst! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:henry',
				role: { kind: 'role', roleId: ids.sre! },
				expiresAt: future2h,
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:mia',
				role: { kind: 'role', roleId: ids.mod! },
				selector: chatPerms.scopes.guild.eq('intl-en'),
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:sophia',
				role: { kind: 'role', roleId: ids.vip! },
			},
			{
				kind: 'set-membership',
				subjectKey: 'user:toby',
				role: { kind: 'role', roleId: ids.beta! },
			},

			// Direct subject overrides & bot/service accounts (proving CommunityChat channel BigInt + BotAutomation channel String coexist)
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'user:evan' },
				target: chatPerms.actions['chat.send'],
				selector: chatPerms.scopes.channel.eq(1002n),
				effect: 'deny',
				expiresAt: future2h,
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'user:diana' },
				target: reportPerms.actions['export.include-pii'],
				selector: reportPerms.scopes.project.eq('finance'),
				effect: 'allow',
				expiresAt: future7d,
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'bot:reporter' },
				target: reportPerms.actions['report.publish-schedule'],
				selector: chatPerms.scopes.channel.oneOf([1001n, 9007199254740999n]),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'bot:automod' },
				target: moderationPerms.actions['mod.mute'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'bot:automod' },
				target: chatPerms.actions['chat.delete-others'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'bot:relay-qq' },
				target: botPerms.actions['bot.manage-relay'],
				selector: allOfScopes(
					chatPerms.scopes.guild.eq('main'),
					botPerms.scopes.channel.eq('qq-main'),
				),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'bot:deployer' },
				target: opsPerms.actions['deploy.trigger'],
				selector: opsPerms.scopes.env.oneOf(['dev', 'staging']),
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'svc:billing-sync' },
				target: billingPerms.actions['billing.view-usage-details'],
				effect: 'allow',
			},
			{
				kind: 'set-grant',
				owner: { kind: 'subject', subjectKey: 'svc:audit-archiver' },
				target: moderationPerms.actions['audit.export-log'],
				effect: 'allow',
			},
		]

		const r3 = await this.permissions.applyChanges({
			expectedRevision: r2.value.policyRevision,
			changes: membershipChanges,
		})
		if (r3.isErr()) {
			this.ctx.logger.warn('Failed to seed demo memberships', { error: r3.error })
		} else {
			this.ctx.logger.info('Seeded large-scale permissions demo policy at revision {rev}', {
				rev: r3.value.policyRevision,
			})
		}
	}
}
