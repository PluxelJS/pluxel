import { definePluginRef } from '@pluxel/core'
import { definePluginPermissions } from '@pluxel/services/permissions'
import type {
	PermissionsShowcasePlugin,
	ReportPermissionsShowcasePlugin,
	DeployOpsDemoPlugin,
	BillingDemoPlugin,
	ModerationDemoPlugin,
	BotAutomationDemoPlugin,
	KnowledgeBaseDemoPlugin,
	SecurityAdminDemoPlugin,
} from './PermissionsShowcasePlugin'

const ChatRef = definePluginRef<PermissionsShowcasePlugin>()
export const chatPerms = definePluginPermissions(ChatRef, {
	scopes: {
		guild: { type: String, label: '社区 / 群组', description: '所属社区或群组标识' },
		channel: {
			type: BigInt,
			label: '频道',
			description: '具体文字或语音频道 ID（BigInt）',
		},
		thread: {
			type: String,
			label: '子话题',
			description: '频道内的讨论线程或帖子 ID',
		},
	},
	actions: {
		'chat.send': {
			description: '在频道内发送普通消息',
			defaultEffect: 'allow',
			scopes: ['guild', 'channel'],
		},
		'chat.attach-file': {
			description: '上传图片、视频与附件',
			defaultEffect: 'deny',
			scopes: ['guild', 'channel'],
		},
		'chat.embed-links': {
			description: '发送富文本链接卡片',
			defaultEffect: 'allow',
			scopes: ['guild', 'channel'],
		},
		'chat.mention-everyone': {
			description: '在频道内 @全体成员',
			defaultEffect: 'deny',
			scopes: ['guild', 'channel'],
		},
		'chat.pin': {
			description: '置顶或取消置顶消息',
			defaultEffect: 'deny',
			scopes: ['guild', 'channel'],
		},
		'chat.delete-others': {
			description: '删除他人发送的消息',
			defaultEffect: 'deny',
			scopes: ['guild', 'channel'],
		},
		'chat.manage-slowmode': {
			description: '调整频道慢速发言间隔',
			defaultEffect: 'deny',
			scopes: ['guild', 'channel'],
		},
		'thread.create': {
			description: '创建公开或私密子话题',
			defaultEffect: 'allow',
			scopes: ['guild', 'channel', 'thread'],
		},
		'thread.archive': {
			description: '归档或锁定子话题',
			defaultEffect: 'deny',
			scopes: ['guild', 'channel', 'thread'],
		},
		'voice.join': {
			description: '加入语音频道并收听',
			defaultEffect: 'allow',
			scopes: ['guild', 'channel'],
		},
		'voice.speak': {
			description: '在语音频道开麦发言',
			defaultEffect: 'allow',
			scopes: ['guild', 'channel'],
		},
		'voice.move-members': {
			description: '跨语音频道调度成员',
			defaultEffect: 'deny',
			scopes: ['guild', 'channel'],
		},
	},
})

const ReportRef = definePluginRef<ReportPermissionsShowcasePlugin>()
export const reportPerms = definePluginPermissions(ReportRef, {
	scopes: {
		workspace: {
			type: String,
			label: '工作区',
			description: '组织下的业务工作区代号',
		},
		project: { type: String, label: '项目', description: '业务项目与报表所属代号' },
		team: { type: String, label: '团队', description: '职能团队或小组标识' },
	},
	actions: {
		'report.view-summary': {
			description: '查看项目概览报表',
			defaultEffect: 'deny',
			scopes: ['workspace', 'project'],
		},
		'report.run-adhoc-query': {
			description: '执行自定义即席明细查询',
			defaultEffect: 'deny',
			scopes: ['project'],
		},
		'report.export-details': {
			description: '导出 CSV / Excel 报表明细',
			defaultEffect: 'deny',
			scopes: ['project', chatPerms.scopes.channel],
		},
		'report.publish-schedule': {
			description: '配置并推送定时报表任务',
			defaultEffect: 'deny',
			scopes: ['project', chatPerms.scopes.channel],
		},
		'report.delete-snapshot': {
			description: '删除历史报表快照',
			defaultEffect: 'deny',
			scopes: ['project'],
		},
		'dashboard.view': {
			description: '浏览业务指标看板',
			defaultEffect: 'deny',
			scopes: ['workspace', 'project'],
		},
		'dashboard.edit-layout': {
			description: '编排看板图表与筛选器',
			defaultEffect: 'deny',
			scopes: ['workspace', 'project'],
		},
		'dashboard.share-external': {
			description: '生成外部只读分享链接',
			defaultEffect: 'deny',
			scopes: ['workspace', 'project'],
		},
		'export.include-pii': {
			description: '导出报表时解除敏感字段脱敏',
			defaultEffect: 'deny',
			scopes: ['project'],
		},
		'export.bulk-archive': {
			description: '批量打包跨项目历史数据',
			defaultEffect: 'deny',
			scopes: ['workspace'],
		},
	},
})

const OpsRef = definePluginRef<DeployOpsDemoPlugin>()
export const opsPerms = definePluginPermissions(OpsRef, {
	scopes: {
		env: {
			type: String,
			label: '部署环境',
			description: 'prod / staging / dev 运行环境',
		},
		region: { type: String, label: '区域集群', description: '机房或云可用区集群' },
		service: {
			type: String,
			label: '微服务',
			description: '受保护的服务或网关名称',
		},
	},
	actions: {
		'deploy.trigger': {
			description: '触发应用构建与灰度发布',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'deploy.approve-prod': {
			description: '审批生产环境上线变更单',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'deploy.rollback': {
			description: '一键回滚到上一稳定版本',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'cluster.view-nodes': {
			description: '查看节点拓扑与健康状态',
			defaultEffect: 'deny',
			scopes: ['env', 'region'],
		},
		'cluster.scale-replicas': {
			description: '手动扩缩容服务副本数',
			defaultEffect: 'deny',
			scopes: ['env', 'region', 'service'],
		},
		'cluster.drain-node': {
			description: '驱逐节点工作负载并维护',
			defaultEffect: 'deny',
			scopes: ['env', 'region'],
		},
		'secret.read-metadata': {
			description: '查看密钥名称与轮换记录',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'secret.rotate-value': {
			description: '更新并轮换运行时密钥',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'secret.reveal-plaintext': {
			description: '明文查看生产密钥内容',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'logs.read-stream': {
			description: '实时查看服务运行日志流',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'logs.inspect-traces': {
			description: '检索分布式调用链追踪详情',
			defaultEffect: 'deny',
			scopes: ['env', 'service'],
		},
		'logs.manage-retention': {
			description: '修改日志留存周期与归档策略',
			defaultEffect: 'deny',
			scopes: ['env'],
		},
	},
})

const BillingRef = definePluginRef<BillingDemoPlugin>()
export const billingPerms = definePluginPermissions(BillingRef, {
	scopes: {
		account: {
			type: Number,
			label: '计费账户',
			description: '企业结算账户数字编号（Integer）',
		},
	},
	actions: {
		'billing.view-balance': {
			description: '查看账户余额与消耗概览',
			defaultEffect: 'deny',
			scopes: ['account', reportPerms.scopes.workspace],
		},
		'billing.view-usage-details': {
			description: '查看按服务拆分的用量账单',
			defaultEffect: 'deny',
			scopes: ['account', reportPerms.scopes.project],
		},
		'billing.manage-budget': {
			description: '设置预算上限与超额告警',
			defaultEffect: 'deny',
			scopes: ['account'],
		},
		'invoice.read': {
			description: '下载月度电子账单与发票',
			defaultEffect: 'deny',
			scopes: ['account'],
		},
		'invoice.approve-payout': {
			description: '审批大额账单支付与对公打款',
			defaultEffect: 'deny',
			scopes: ['account'],
		},
		'invoice.issue-refund': {
			description: '发起退款与调账单',
			defaultEffect: 'deny',
			scopes: ['account'],
		},
		'plan.view-tier': {
			description: '查看当前订阅套餐与配额',
			defaultEffect: 'allow',
			scopes: [reportPerms.scopes.workspace],
		},
		'plan.change-subscription': {
			description: '变更订阅等级与增购席位',
			defaultEffect: 'deny',
			scopes: ['account', reportPerms.scopes.workspace],
		},
		'plan.cancel-subscription': {
			description: '注销或降级组织付费方案',
			defaultEffect: 'deny',
			scopes: ['account', reportPerms.scopes.workspace],
		},
		'billing.edit-payment-method': {
			description: '增删企业付款方式与税号',
			defaultEffect: 'deny',
			scopes: ['account'],
		},
	},
})

const ModerationRef = definePluginRef<ModerationDemoPlugin>()
export const moderationPerms = definePluginPermissions(ModerationRef, {
	actions: {
		'mod.warn': {
			description: '向违规成员发出警告记录',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
		'mod.mute': {
			description: '临时禁言违规成员',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild, chatPerms.scopes.channel],
		},
		'mod.kick': {
			description: '将成员移出社区',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
		'mod.ban': {
			description: '封禁并拉黑成员',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
		'mod.unban': {
			description: '解除成员封禁状态',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
		'automod.view-rules': {
			description: '查看敏感词与反垃圾规则',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
		'automod.edit-rules': {
			description: '编辑自动风控策略',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
		'audit.read-log': {
			description: '查阅社区管理操作审计日志',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild, reportPerms.scopes.workspace],
		},
		'audit.export-log': {
			description: '导出全量合规审计归档',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'admin.manage-settings': {
			description: '修改社区基础配置与路由',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
	},
})

const BotRef = definePluginRef<BotAutomationDemoPlugin>()
export const botPerms = definePluginPermissions(BotRef, {
	scopes: {
		// Intentional same local key ('channel') as CommunityChat's BigInt channel — String codec, zero collision!
		channel: {
			type: String,
			label: '转发通道',
			description: '跨端机器人转发通道标识',
		},
	},
	actions: {
		'bot.view-status': {
			description: '查看机器人在线状态与配额',
			defaultEffect: 'allow',
			scopes: [chatPerms.scopes.guild, reportPerms.scopes.workspace],
		},
		'bot.manage-instances': {
			description: '启停与切换机器人接入实例',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, opsPerms.scopes.env],
		},
		'bot.configure-commands': {
			description: '开关或重绑聊天斜杠命令',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild],
		},
		'bot.send-broadcast': {
			description: '向多个频道批量发送公告',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild, chatPerms.scopes.channel, 'channel'],
		},
		'webhook.list': {
			description: '查看已注册出站 Webhook',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.project],
		},
		'webhook.manage': {
			description: '新建、测试或禁用 Webhook',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.project],
		},
		'schedule.view': {
			description: '查看定时任务与触发历史',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.project],
		},
		'schedule.trigger-manual': {
			description: '手动立即触发后台定时任务',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, opsPerms.scopes.env],
		},
		'schedule.edit-cron': {
			description: '编辑 Cron 表达式与重试策略',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.project],
		},
		'bot.manage-relay': {
			description: '配置跨平台消息双向转发路由',
			defaultEffect: 'deny',
			scopes: [chatPerms.scopes.guild, chatPerms.scopes.channel, 'channel'],
		},
	},
})

const KnowledgeRef = definePluginRef<KnowledgeBaseDemoPlugin>()
export const knowledgePerms = definePluginPermissions(KnowledgeRef, {
	actions: {
		'docs.read': {
			description: '阅读内部文档与知识库页面',
			defaultEffect: 'allow',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.team],
		},
		'docs.comment': {
			description: '在文档段落发表批注与讨论',
			defaultEffect: 'allow',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.team],
		},
		'docs.edit': {
			description: '编辑文档正文与目录结构',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.team],
		},
		'docs.publish-public': {
			description: '将文档发布到对外公开站点',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'wiki.archive-space': {
			description: '归档或迁移整个知识空间',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.team],
		},
		'wiki.delete-permanently': {
			description: '永久清空回收站文档',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'media.upload-assets': {
			description: '上传品牌图库与演示资源',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.team],
		},
		'media.manage-cdn': {
			description: '刷新静态资源 CDN 缓存',
			defaultEffect: 'deny',
			scopes: [opsPerms.scopes.env, reportPerms.scopes.workspace],
		},
	},
})

const SecurityRef = definePluginRef<SecurityAdminDemoPlugin>()
export const securityPerms = definePluginPermissions(SecurityRef, {
	actions: {
		'security.view-posture': {
			description: '查看安全合规评分与异常登录',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'security.revoke-sessions': {
			description: '强制踢出任意成员活动会话',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'security.manage-ip-allowlist': {
			description: '配置管理后台 IP 白名单',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, opsPerms.scopes.env],
		},
		'sso.manage-providers': {
			description: '配置 OIDC / SAML 单点登录',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'sso.sync-directory': {
			description: '管理 SCIM 组织架构同步任务',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'role.inspect-policy': {
			description: '只读查阅系统角色与权限策略',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'role.edit-policy': {
			description: '修改角色、继承关系与授权规则',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace],
		},
		'role.assign-members': {
			description: '为团队成员分配或撤销角色',
			defaultEffect: 'deny',
			scopes: [reportPerms.scopes.workspace, reportPerms.scopes.team],
		},
	},
})
