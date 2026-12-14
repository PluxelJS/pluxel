---
title: 声明和更新插件配置
description: 使用 Valibot Schema 统一定义插件配置的类型推导、默认值填充、运行时校验与 Workbench 表单。
---

配置项用于管理随部署环境或用户意图动态调整的参数（例如服务地址、请求超时、并发上限等）。用 Valibot 声明输入、默认值和转换，Host 在启动或配置变更时运行同一份 schema。Workbench 根据可展示的输入字段生成表单，也可直接编辑 YAML。

## 配置凭据

用 `secret()` 标记一个凭据输入。它保留 schema 的校验和输出类型。插件通过正常的 `configs.use()` 注入和 `configs.onUpdate()` 收到原始凭据对应的已校验输出。

```ts no-twoslash
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, Plugin, secret } from '@pluxel/core'
import * as v from 'valibot'

const Config = v.object({
	bots: v.record(
		v.string(),
		v.object({
			enabled: v.optional(v.boolean(), true),
			token: v.optional(secret(v.pipe(v.string(), v.minLength(1)))),
		}),
	),
})

@Plugin()
export class BotsPlugin extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: typeof Config
	private readonly config = this.configs.use(Config)
}
```

有凭据的集合使用具有稳定键的 `v.record()`。凭据字段可选时，插件可以独立报告该条目缺凭据。整个插件依赖的凭据可设为必填。每个 `secret()` 对应一个原子值，支持多字段 JSON 对象整项替换。TypeScript 会标出根、数组或元组下的 `secret()`、嵌套凭据以及凭据的显式默认值，例如 `secret(v.pipe(v.optional(v.string(), 'x'), ...))`。`v.optional(secret(v.string()))` 和 `secret(v.optional(v.string()))` 均可表示可选凭据。构建和运行时也会检查位置与默认值。

管理查询的 `secrets` 列出已配置的路径、来源和只读状态。配置表单留空保留当前值，输入新值进行替换，清除删除保存层的值。API 使用同一 `patch({ set, remove })` 结构，例如 `remove: [['bots', 'support', 'token']]`。`saved-first` 下清除后恢复原有部署绑定。Vault 锁定时由全局 Vault 状态给出解锁操作。

保存的凭据进入 Vault，YAML 只存普通字段。离线校验仍核验普通配置，并用 `unverifiedSecrets` 列出无法验证的必填凭据。 [宿主声明与外部来源](../host/configuration.md#绑定部署环境与-json-文件)

## 先添加一个有默认值的字段

在插件类中使用 `this.configs.use()` 传入 Valibot Schema：

```ts twoslash
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, Plugin } from '@pluxel/core'
import * as v from 'valibot'

// 1. 定义配置 Schema
export const WorkerConfig = v.object({
	concurrency: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1)), 4),
})

@Plugin({ displayName: 'Worker' })
export class WorkerPlugin extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: typeof WorkerConfig
	// 2. 注入配置：得到经过校验与默认值填充的冻结对象
	private readonly config = this.configs.use(WorkerConfig)

	protected override init() {
		// 3. 读取配置项
		this.ctx.logger.info('Worker initialized', { concurrency: this.config.concurrency })
	}
}
```

首次运行且无外部配置时，`this.config.concurrency` 会自动采用默认值 `4`。如果传入了非法数值（例如 `0`），配置校验将失败并阻止插件进入运行状态，同时输出具体字段的校验报错。

## 配置字段与注入

`this.configs.use(schema)` 直接初始化 Plugin 或 PluginPart 的一个实例字段。可内联 schema，也可传入具名常量。字段位置、数量和可赋值性由 `pluxel lint` 与构建共同检查。

Core 接受输入和输出均为普通对象的 Standard Schema。Workbench 可展开 Valibot 对象、严格对象及其交集。运行时在 `init()` 前注入配置。普通对象与数组深冻结，Date、Map、Set 等按运行代拷贝。

## 配置文件中的类型

`pluxel.yaml` 的节点 `config` 和 Workbench 的 YAML 编辑器接收同一种映射。例如，下列片段表达一个截止时间、超过安全整数范围的计数和两种不同类型的 Map 键。

```yaml
expiresAt: !!timestamp 2026-12-01T09:00:00.000Z
quota: !bigint 9007199254740993
routes: !!omap [{ 1: east }, { '1': west }]
regions: !!set { east: null, west: null }
payload: !!binary SGk=
override: !undefined ''
```

| 配置值                                              | 文件表示及约束                                                                                                                                                               |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| string、boolean、number、null、普通对象、数组或元组 | 使用常规 YAML。日期形状的无标签文本保持字符串。`.nan`、`.inf`、`-.inf` 和 `-0.0` 可表达特殊浮点值。超出安全整数范围的整数使用 `!bigint` 保留精度。                           |
| Date、bigint、undefined                             | 分别用 `!!timestamp`、`!bigint` 和 `!undefined`。日期精确到毫秒，保存时年份须在 0000 至 9999 之间。删除键可恢复继承，显式写入 undefined 会保留该键。                         |
| Map、Set                                            | `!!omap` 使用一系列单键映射，`!!set` 使用值为 null 的映射。两者均保留顺序。同一集合内的键或成员按 YAML 值唯一，包括结构相同的对象。                                          |
| Uint8Array、Blob、File                              | `!!binary` 接受 Base64。例：`!blob { type: text/plain, bytes: !!binary SGk= }`。使用 `!file` 时另外给出字符串 `name` 和整数毫秒 `lastModified`。宿主须提供对应的原生构造器。 |

校验、默认值、联合类型和 transform 都由原 schema 执行。例如，从字符串转换成 Date 的 schema 在文件中仍填写字符串，运行代收到 Date。输入和输出的根均为普通对象，字段可包含上表的数据。函数、symbol、自定义实例（包括 URL、RegExp）、循环引用和对象访问器无法作为快照值。可以保存 URL 或正则的描述字段，再在 `init()` 和更新回调里构造业务对象。YAML 普通映射使用安全字符串键，数组使用连续元素。每份文件只含一个文档，不使用别名、合并键或未知标签。

普通对象按属性递归合并，数组、Map、Set 和附件按字段整体替换。机器人启用项、路由和有界基础设施目录适合由操作者离线维护为配置（敏感凭据用 `secret()` 存入 Vault `$config`，不进入 YAML）。消息历史、逐条游标或高频计数属于业务状态，持久化配置变化需要验证节点并写出整份部署文件。 [部署文件与离线校验](../host/configuration.md#离线部署文件与在线采用) · [插件状态](./state.md)

## 增强表单展示（valibot-form）

使用 `valibot-form` 为 Workbench 字段添加标题、输入提示和步长控制。

```ts twoslash
// @filename: config.ts
import * as f from 'valibot-form'
import * as v from 'valibot'

export const WorkerConfig = v.object({
	enabled: v.optional(v.pipe(v.boolean(), f.formMeta({ title: '启用任务' })), true),
	endpoint: v.pipe(v.string(), v.url(), f.formMeta({ title: '上游服务地址' })),
	concurrency: v.optional(
		v.pipe(
			v.number(),
			v.integer(),
			v.minValue(1),
			v.maxValue(32),
			f.formMeta({ title: '并发线程数' }),
			f.numberMeta({ step: 1 }),
		),
		4,
	),
})

// @filename: WorkerPlugin.ts
import { BasePlugin, Plugin } from '@pluxel/core'
import { WorkerConfig } from './config.ts'

@Plugin({ displayName: 'Worker' })
export class WorkerPlugin extends BasePlugin {
	private readonly config = this.configs.use(WorkerConfig)
}
```

表单从 transform 前的声明提取输入约束。Host 用原 schema 校验提交后的有效输入，再执行转换。用 `v.optional` 允许缺键，用 `v.nullable` 允许显式 `null`，用 `v.nullish` 同时允许两者。控件与元数据见 [Workbench 表单用法](../workbench/valibot-form.mdx)。

## 让运行中的 Plugin 接收配置更新

Host 确认保存有效输入后，将更新投递给运行中的 Plugin/Part。插件在 `init()` 注册自己的监听器。只改一条 bot 的规则或 `secret()` 凭据时，可以只调整它的资源，其他连接继续工作。停机节点在下次启动时读取最新配置。

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import * as v from 'valibot'

const GatewayConfig = v.object({
	timeoutMs: v.optional(v.number(), 5_000),
	concurrency: v.optional(v.number(), 4),
})

@Plugin()
export class GatewayPlugin extends BasePlugin {
	private readonly config = this.configs.use(GatewayConfig)
	private runtimeOptions = { timeoutMs: 5_000, concurrency: 4 }

	protected override init() {
		this.runtimeOptions = { ...this.config }

		// 注册配置更新回调
		this.configs.onUpdate(this.config, ({ desired }) => {
			this.runtimeOptions = {
				timeoutMs: desired.timeoutMs,
				concurrency: desired.concurrency,
			}
		})
	}
}
```

所有变化的声明均有监听器且全部成功后，Host 确认整节点的 `appliedRevision`。缺少监听器或回调失败可在管理查询看到 `saved-not-applied` 和原因，框架保留已保存的 desired。监听器按实际资源状态收敛，重试时避免重复启动先前已成功的连接。Workbench 的「重试采用」调用同一 Host 用例。程序从查询取得 `desiredRevision` 后可调用 `host.config.apply(owner, desiredRevision)` 或脚本中的 `plugin.config.apply(desiredRevision)`。Host 重用已确认的目标快照，运行代已采用该修订时直接返回，过期修订返回 `revision_conflict`。凭据本身的轮换结果由插件的业务状态报告。

影响命令集合、依赖或其他初始化资源时，先判断变更是否需要换代。监听器返回 `{ restartRequired: true }` 后，管理查询显示 `saved-not-applied` 和 `applyFailure.code: 'restart_required'`。通过 Workbench 或 Host 重启该节点，下一代从保存配置重新执行 `init()` 并登记命令。

### 按键隔离与收敛多条目资源（`createKeyedReconciler`）

配置包含多个独立资源（例如多个连接、存储桶或机器人）时，可使用 `@pluxel/core` 提供的纯内存原语 `createKeyedReconciler` 隔离单条运行期故障，并在配置变更时只重启变化条目：

```ts no-twoslash
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, createKeyedReconciler, Plugin, secret } from '@pluxel/core'
import * as v from 'valibot'

const BotSpec = v.object({
	enabled: v.optional(v.boolean(), true),
	token: v.optional(secret(v.pipe(v.string(), v.minLength(1)))),
})
const BotsConfig = v.object({
	bots: v.optional(v.record(v.string(), BotSpec), {}),
})

@Plugin()
export class BotsPlugin extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: typeof BotsConfig
	private readonly config = this.configs.use(BotsConfig)
	private readonly bots = createKeyedReconciler(this.ctx, {
		name: 'bots',
		async run(_id, spec: v.InferOutput<typeof BotSpec>, itemCtx) {
			if (!spec.enabled) return { state: 'disabled' }
			const { token } = spec
			if (!token) {
				return {
					state: 'error',
					code: 'missing_credential',
					message: 'Bot token is not configured.',
				}
			}
			const client = await itemCtx.effects.acquire(
				() => connectBot(token, itemCtx.signal),
				(client) => client.close(),
			)
			return { state: 'ready', handle: client }
		},
	})

	protected override async init() {
		await this.bots.reconcile(this.config.bots)
		this.configs.onUpdate(this.config, async ({ desired }) => {
			await this.bots.reconcile(desired.bots)
		})
	}
}
```

`reconcile()` 先比较整批配置。自定义 `equals` 抛错时，本次调用失败，已有连接保持原状。比较成功后，同一 ID 串行更新，不同 ID 并行。单条启动失败或缺少凭据不阻断其他条目或整插件启动。运行中用 `itemCtx.setStatus()` 上报 `degraded` 或 `error`，用 `retry(id)` 单独重试。

每次 `run` 都有独立的 `itemCtx.effects`。条目替换、移除或插件停机时自动释放。清理失败会记录日志，其他条目继续清理。即使后续重试成功，插件换代或停机时仍会在生命周期报告里收到原先的 `drain_failed`。

## 从插件的业务方法写入

插件或 Part 使用已注入的字段或在 `configs.use()` 声明中使用的同一份 schema 读取保存基线。两种写法都能让 `patch` 推导转换前的输入类型，内联 schema 也可通过注入字段推导。业务 API 应先核对调用者对该业务操作的权限。下面的方法放在声明了 `this.configs.use(WorkerConfig)` 的 Worker 中。

```ts
readSettings() {
	return this.configs.get(this.config)
}

setConcurrency(concurrency: number, expectedManagedRevision: string) {
	return this.configs.patch(this.config, { set: { concurrency } }, { expectedManagedRevision })
}

restoreConcurrency(expectedManagedRevision: string) {
	return this.configs.reset(this.config, { expectedManagedRevision, paths: [['concurrency']] })
}
```

传给 `patch.remove` 和 `reset.paths` 的路径按输入字段检查。凭据对象、数组、元组及 Date、Map、Set、Uint8Array、Blob 只能整项删除。提前定义路径时可用 `['concurrency'] as const satisfies ConfigPath<typeof WorkerConfig>`，其中 `ConfigPath` 从 `@pluxel/core` 导入。

调用方先检查回执的 `ok`。成功时 `config` 为该声明的有效输出，`managedInput` 是该声明的保存输入，`application` 区分已采用、待启动和保存后未采用。Part 内的路径相对于自己的声明；每次提交仍验证整个节点。省略 `reset` 的 `paths` 可清空本声明的保存输入。用 `set: { concurrency: undefined }` 写入显式 undefined。旧基线返回 `revision_conflict`，所属运行代撤回返回 `generation_changed`。协调用例正在执行时插件入口返回 `host_busy`，避免插件在初始化、监听器或关闭期间等待占用自己的队列。待当前操作结束后重新读取基线。保存回执不确定时先回读原 Host。

## 嵌套相关设置与 Part config

当配置项较多时，可以在单个 Schema 内使用嵌套对象清晰划分配置域：

```ts twoslash
import * as v from 'valibot'

export const ServerConfig = v.object({
	http: v.object({
		port: v.optional(v.number(), 3000),
		timeoutMs: v.optional(v.number(), 10_000),
	}),
	rateLimit: v.object({
		maxRequests: v.optional(v.number(), 100),
		windowSeconds: v.optional(v.number(), 60),
	}),
})
```

PluginPart 可以拥有自己的配置 schema。用 `CompositeConfigSchema` 公开 Host 的输入形状，Part 键与所在类的字段名一致。

```ts no-twoslash
import { CONFIG_SCHEMA } from '@pluxel/core/toolchain'
import { BasePlugin, Plugin, PluginPart, type CompositeConfigSchema } from '@pluxel/core'
import * as v from 'valibot'

const SearchConfig = v.object({ enabled: v.optional(v.boolean(), true) })
const CacheConfig = v.object({ maxEntries: v.optional(v.number(), 1_000) })

class CachePart extends PluginPart {
	declare static readonly [CONFIG_SCHEMA]: typeof CacheConfig
	private readonly config = this.configs.use(CacheConfig)
}

@Plugin()
class SearchPlugin extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: CompositeConfigSchema<
		typeof SearchConfig,
		{ cache: typeof CachePart }
	>
	private readonly cache = this.parts.use(CachePart)
	private readonly config = this.configs.use(SearchConfig)
}
```

`plugin(SearchPlugin, { config: { cache: { maxEntries: 500 } } })` 将输入交给 `CachePart`。Owner 的配置键与 Part 字段名必须互异。只有 Part 提供配置时，Composite 的第一个参数用 `never`。Plugin 及所挂 Part 均无配置时，可声明 `declare static readonly [CONFIG_SCHEMA]: never`，让 Host 拒绝默认节点和 fork 的 `config`。 [在宿主中声明配置与绑定](../host/configuration.md#绑定部署环境与-json-文件)

## 配置表单

Workbench 的「编辑 YAML」可编辑完整保存层，包括富类型字段和显式 undefined；表单与 YAML 共用条件写入、校验和采用回执。插件主配置会默认归入“常规”分区，各个 Part 的配置会按路径呈现为独立分区。在表单中还可使用以下快捷键。

- `Ctrl/⌘ + S`：保存当前分区所做的修改；
- `Ctrl/⌘ + Shift + S`：一次性保存当前插件所有分区的改动。

表单编辑 Host 已保存的原始输入。布尔属性可选择「继承」「开」「关」，可空字段可显式保存 `null`。声明优先时，被遮盖的保存值仍可编辑，字段说明会显示当前生效的来源和值。「撤销」还原本地草稿，「恢复继承」删除当前分区可写的已保存值。Host 校验合成后的有效输入，校验失败时保留草稿。

将字段改回保存值即可关闭文档。若删除整行、切换分支或恢复分区会连带删除隐藏或无法展示的保存值，编辑器会保护该项。Record 行可以在本地调整显示顺序，需要持久化顺序时请用数组。

## 敏感信息说明

普通的配置项会被宿主配置系统和 Workbench 界面读取，因此请勿在常规配置中明文存储数据库密码、个人令牌或私钥。对于此类机密凭据，请配合使用 [Vault 凭据能力](./vault.md)。
