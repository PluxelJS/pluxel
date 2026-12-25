import { BasePlugin, Plugin, PluginPart, type PluginInit } from '@pluxel/core'
import * as f from 'valibot-form'
import * as v from 'valibot'

const RootPipelineConfig = v.pipe(
	v.object({
		pipelineName: v.pipe(
			v.optional(v.pipe(v.string(), v.minLength(1)), 'default-pipeline'),
			f.formMeta({
				title: { 'zh-CN': '流水线名称', en: 'Pipeline Name' },
				description: {
					'zh-CN': '用于日志和监控面板识别当前流水线',
					en: 'Identifies this pipeline in logs and monitoring dashboards',
				},
			}),
		),
		mode: v.pipe(
			v.optional(v.picklist(['realtime', 'batch', 'hybrid']), 'hybrid'),
			f.formMeta({
				title: { 'zh-CN': '调度模式', en: 'Dispatch Mode' },
				description: {
					'zh-CN': '实时低延迟、定时批处理或混合调度',
					en: 'Choose low-latency streaming, scheduled batching, or hybrid execution',
				},
			}),
			f.picklistMeta({
				labels: {
					realtime: { 'zh-CN': '实时流处理', en: 'Real-time Streaming' },
					batch: { 'zh-CN': '定时批处理', en: 'Scheduled Batch' },
					hybrid: { 'zh-CN': '混合模式', en: 'Hybrid' },
				},
			}),
		),
		enabled: v.pipe(
			v.optional(v.boolean(), true),
			f.formMeta({
				title: { 'zh-CN': '启用流水线', en: 'Enable Pipeline' },
				description: {
					'zh-CN': '关闭后暂停新任务接收，保留当前配置',
					en: 'Pause new task intake while keeping current configuration intact',
				},
			}),
		),
		maxConcurrency: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(64)), 8),
			f.formMeta({
				title: { 'zh-CN': '最大并发度', en: 'Max Concurrency' },
				description: {
					'zh-CN': '同时运行的 worker 上限（1~64）',
					en: 'Maximum number of concurrent workers (1–64)',
				},
			}),
			f.numberMeta({ step: 1 }),
		),
		timeoutMs: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(500), v.maxValue(300_000)), 15_000),
			f.formMeta({
				title: { 'zh-CN': '单次超时 (ms)', en: 'Execution Timeout (ms)' },
				description: {
					'zh-CN': '任务执行超过该时长后中断并进入重试',
					en: 'Abort execution and hand off to retry policy after this duration',
				},
			}),
			f.numberMeta({ step: 500 }),
		),
		batchSize: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(1000)), 50),
			f.formMeta({
				title: { 'zh-CN': '批次大小', en: 'Batch Size' },
				description: {
					'zh-CN': '每次拉取与合并提交的事件条数',
					en: 'Number of events pulled and committed per batch',
				},
			}),
			f.numberMeta({ step: 10 }),
		),
		tags: v.pipe(
			v.optional(v.array(v.string()), ['showcase', 'multi-part']),
			f.formMeta({
				title: { 'zh-CN': '路由标签', en: 'Routing Tags' },
				description: {
					'zh-CN': '用于区分部署环境或流量分组',
					en: 'Tags used to partition environments or traffic lanes',
				},
			}),
		),
		labels: v.pipe(
			v.optional(v.record(v.string(), v.string()), { team: 'platform', tier: 'standard' }),
			f.formMeta({
				title: { 'zh-CN': '自定义元数据', en: 'Custom Labels' },
				description: {
					'zh-CN': '附加到每次任务上下文的键值标签',
					en: 'Key-value metadata attached to every task execution context',
				},
			}),
		),
	}),
	f.formMeta({
		title: { 'zh-CN': '常规设置', en: 'General' },
		description: {
			'zh-CN': '流水线主控调度与全局并发参数',
			en: 'Core pipeline scheduling and global concurrency parameters',
		},
	}),
)

const CachePartConfig = v.pipe(
	v.object({
		enabled: v.pipe(
			v.optional(v.boolean(), true),
			f.formMeta({
				title: { 'zh-CN': '启用本地缓存', en: 'Enable Local Cache' },
				description: {
					'zh-CN': '命中后跳过重复上游查询',
					en: 'Skip redundant upstream queries on cache hits',
				},
			}),
		),
		maxEntries: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(10), v.maxValue(100_000)), 2_000),
			f.formMeta({
				title: { 'zh-CN': '最大条目数', en: 'Max Entries' },
				description: {
					'zh-CN': '超过上限后按淘汰策略回收',
					en: 'Evict items according to policy once capacity is exceeded',
				},
			}),
			f.numberMeta({ step: 100 }),
		),
		ttlSeconds: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(86_400)), 60),
			f.formMeta({
				title: { 'zh-CN': '过期时间 (秒)', en: 'TTL (seconds)' },
				description: {
					'zh-CN': '缓存条目默认存活时长',
					en: 'Default lifetime for cached items',
				},
			}),
			f.numberMeta({ step: 10 }),
		),
		evictionPolicy: v.pipe(
			v.optional(v.picklist(['lru', 'lfu', 'fifo']), 'lru'),
			f.formMeta({
				title: { 'zh-CN': '淘汰策略', en: 'Eviction Policy' },
				description: {
					'zh-CN': '容量满时的淘汰算法',
					en: 'Replacement strategy used when cache reaches capacity',
				},
			}),
			f.picklistMeta({
				labels: {
					lru: { 'zh-CN': 'LRU（最近最少使用）', en: 'LRU (Least Recently Used)' },
					lfu: { 'zh-CN': 'LFU（最不经常使用）', en: 'LFU (Least Frequently Used)' },
					fifo: { 'zh-CN': 'FIFO（先进先出）', en: 'FIFO (First In First Out)' },
				},
			}),
		),
	}),
	f.formMeta({
		title: { 'zh-CN': '本地缓存', en: 'Local Cache' },
		description: {
			'zh-CN': '控制本地结果缓存容量、TTL 与淘汰策略',
			en: 'Configure local cache capacity, TTL, and eviction policy',
		},
	}),
)

const RetryPartConfig = v.pipe(
	v.object({
		maxAttempts: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10)), 3),
			f.formMeta({
				title: { 'zh-CN': '最大重试次数', en: 'Max Attempts' },
				description: {
					'zh-CN': '设为 0 表示失败后立即放弃',
					en: 'Set to 0 to disable retries after first failure',
				},
			}),
			f.numberMeta({ step: 1 }),
		),
		initialDelayMs: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(50), v.maxValue(60_000)), 250),
			f.formMeta({
				title: { 'zh-CN': '初始退避延迟 (ms)', en: 'Initial Backoff (ms)' },
				description: {
					'zh-CN': '首次失败后的等待时间',
					en: 'Delay before the first retry attempt',
				},
			}),
			f.numberMeta({ step: 50 }),
		),
		backoffFactor: v.pipe(
			v.optional(v.pipe(v.number(), v.minValue(1), v.maxValue(5)), 2),
			f.formMeta({
				title: { 'zh-CN': '退避倍率', en: 'Backoff Factor' },
				description: {
					'zh-CN': '每次重试间隔的指数乘数',
					en: 'Exponential multiplier applied between retry attempts',
				},
			}),
			f.numberMeta({ step: 0.25 }),
		),
		retryOnTimeout: v.pipe(
			v.optional(v.boolean(), true),
			f.formMeta({
				title: { 'zh-CN': '超时自动重试', en: 'Retry on Timeout' },
				description: {
					'zh-CN': '是否在请求超时时触发重试',
					en: 'Automatically retry tasks that time out',
				},
			}),
		),
	}),
	f.formMeta({
		title: { 'zh-CN': '重试策略', en: 'Retry Policy' },
		description: {
			'zh-CN': '失败任务的退避与重试上限',
			en: 'Backoff and retry limits for failed executions',
		},
	}),
)

function createIngressEndpointConfig(title: f.LocalizedText, description: f.LocalizedText) {
	return v.pipe(
		v.object({
			enabled: v.pipe(
				v.optional(v.boolean(), true),
				f.formMeta({
					title: { 'zh-CN': '启用接入通道', en: 'Enable Ingress' },
					description: {
						'zh-CN': '控制当前接入端是否接收外部事件',
						en: 'Toggle whether this endpoint accepts incoming events',
					},
				}),
			),
			endpoint: v.pipe(
				v.optional(v.pipe(v.string(), v.url()), 'https://events.example.invalid/ingest'),
				f.formMeta({
					title: { 'zh-CN': '接入地址', en: 'Endpoint URL' },
					description: {
						'zh-CN': '目标 Webhook 或轮询上游 URL',
						en: 'Target webhook or upstream polling URL',
					},
				}),
			),
			secretHeader: v.pipe(
				v.optional(v.string(), ''),
				f.formMeta({
					title: { 'zh-CN': '签名 Header 密钥', en: 'Signing Secret Header' },
					description: {
						'zh-CN': '用于校验请求来源的可选密钥',
						en: 'Optional shared secret used to verify request origin',
					},
				}),
				f.stringMeta({ control: 'password' }),
			),
			verifyTls: v.pipe(
				v.optional(v.boolean(), true),
				f.formMeta({
					title: { 'zh-CN': '校验 TLS 证书', en: 'Verify TLS Certificate' },
					description: {
						'zh-CN': '生产环境请保持开启',
						en: 'Keep enabled in production environments',
					},
				}),
			),
			rateLimitPerMin: v.pipe(
				v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100_000)), 600),
				f.formMeta({
					title: { 'zh-CN': '每分钟限流阈值', en: 'Rate Limit (req/min)' },
					description: {
						'zh-CN': '超过阈值后返回 429 或排队',
						en: 'Throttle or queue incoming events beyond this rate',
					},
				}),
				f.numberMeta({ step: 50 }),
			),
		}),
		f.formMeta({ title, description }),
	)
}

const WebhookIngressConfig = createIngressEndpointConfig(
	{ 'zh-CN': 'Webhook 接入', en: 'Webhook Ingress' },
	{ 'zh-CN': '被动推送事件接收通道', en: 'Push-based incoming webhook receiver' },
)

const PollingIngressConfig = createIngressEndpointConfig(
	{ 'zh-CN': '轮询接入', en: 'Polling Ingress' },
	{ 'zh-CN': '主动定时拉取事件通道', en: 'Scheduled upstream polling collector' },
)

const AuditPartConfig = v.pipe(
	v.object({
		enabled: v.pipe(
			v.optional(v.boolean(), false),
			f.formMeta({
				title: { 'zh-CN': '开启审计记录', en: 'Enable Audit Log' },
				description: {
					'zh-CN': '记录关键配置变更与任务投递轨迹',
					en: 'Record configuration changes and delivery audit trails',
				},
			}),
		),
		retentionDays: v.pipe(
			v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(365)), 30),
			f.formMeta({
				title: { 'zh-CN': '保留天数', en: 'Retention (days)' },
				description: {
					'zh-CN': '超过保留期的审计记录将自动清理',
					en: 'Automatically purge audit entries older than this window',
				},
			}),
			f.numberMeta({ step: 1 }),
		),
		includePayload: v.pipe(
			v.optional(v.boolean(), false),
			f.formMeta({
				title: { 'zh-CN': '记录原始载荷', en: 'Include Raw Payload' },
				description: {
					'zh-CN': '调试排障时可临时开启',
					en: 'Temporarily enable for troubleshooting payloads',
				},
			}),
		),
		redactedFields: v.pipe(
			v.optional(v.array(v.string()), ['authorization', 'token', 'password']),
			f.formMeta({
				title: { 'zh-CN': '脱敏字段列表', en: 'Redacted Fields' },
				description: {
					'zh-CN': '写入审计前自动替换为掩码的键名',
					en: 'Field names masked before writing audit logs',
				},
			}),
		),
	}),
	f.formMeta({
		title: { 'zh-CN': '审计日志', en: 'Audit Trail' },
		description: {
			'zh-CN': '配置审计留存周期与敏感字段脱敏规则',
			en: 'Configure audit retention and sensitive field redaction rules',
		},
	}),
)

class CachePart extends PluginPart<ConfigPartsShowcasePlugin> {
	declare static readonly $spec: typeof CachePartConfig
	readonly config = this.$use.config(CachePartConfig)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			this.ctx.logger.debug('CachePart config updated', desired)
		})
	}
}

class RetryPart extends PluginPart<ConfigPartsShowcasePlugin> {
	declare static readonly $spec: typeof RetryPartConfig
	readonly config = this.$use.config(RetryPartConfig)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			this.ctx.logger.debug('RetryPart config updated', desired)
		})
	}
}

class WebhookIngressPart extends PluginPart<IngressGroupPart> {
	declare static readonly $spec: typeof WebhookIngressConfig
	readonly config = this.$use.config(WebhookIngressConfig)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			this.ctx.logger.debug('WebhookIngressPart config updated', desired)
		})
	}
}

class PollingIngressPart extends PluginPart<IngressGroupPart> {
	declare static readonly $spec: typeof PollingIngressConfig
	readonly config = this.$use.config(PollingIngressConfig)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			this.ctx.logger.debug('PollingIngressPart config updated', desired)
		})
	}
}

class IngressGroupPart extends PluginPart<ConfigPartsShowcasePlugin> {
	declare static readonly $spec: {
		readonly parts: {
			readonly webhook: typeof WebhookIngressPart
			readonly polling: typeof PollingIngressPart
		}
	}
	readonly webhook = this.$use.part(WebhookIngressPart)
	readonly polling = this.$use.part(PollingIngressPart)
}

class AuditPart extends PluginPart<ConfigPartsShowcasePlugin> {
	declare static readonly $spec: typeof AuditPartConfig
	readonly config = this.$use.config(AuditPartConfig)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			this.ctx.logger.debug('AuditPart config updated', desired)
		})
	}
}

/** 演示主插件与多层级 PluginPart 各自声明 this.$use.config 的独立、聚合与双语本地化配置管理。 */
@Plugin({
	displayName: '多分区配置演示 · Pipeline',
})
export class ConfigPartsShowcasePlugin extends BasePlugin {
	declare static readonly $spec: {
		readonly config: typeof RootPipelineConfig
		readonly parts: {
			readonly cache: typeof CachePart
			readonly retry: typeof RetryPart
			readonly ingress: typeof IngressGroupPart
			readonly audit: typeof AuditPart
		}
	}
	readonly config = this.$use.config(RootPipelineConfig)
	readonly cache = this.$use.part(CachePart)
	readonly retry = this.$use.part(RetryPart)
	readonly ingress = this.$use.part(IngressGroupPart)
	readonly audit = this.$use.part(AuditPart)

	protected override init(setup: PluginInit): void {
		setup.onConfigUpdate(this.config, ({ desired }) => {
			this.ctx.logger.debug('RootPipelineConfig updated', desired)
		})
		this.ctx.logger.info('ConfigPartsShowcasePlugin initialized', {
			pipeline: this.config.pipelineName,
			cacheTtl: this.cache.config.ttlSeconds,
			retryMax: this.retry.config.maxAttempts,
			webhook: this.ingress.webhook.config.endpoint,
			polling: this.ingress.polling.config.endpoint,
			auditEnabled: this.audit.config.enabled,
		})
	}
}
