# 配置内联凭据（`secret`）、统一 Host 绑定与存储无关的 Keyed Reconciler

## 问题与诊断

Pluxel 当前在“带凭据的部署配置”和“单插件多条目运行资源”（如 Telegram Bots、S3 Buckets、Redis Connections、OIDC Providers）上存在三处结构性割裂，集中在配置 Schema、Host 绑定与插件运行期收敛三层：

1. **配置 Schema 与 Vault 凭据分裂**
   - `configs.use()` 无法表达敏感字段，导致插件被迫维护两套平行的 Schema 与手写字符串关联键。例如 [S3Plugin](../../plugins/storage/src/s3.ts) 必须同时定义 `S3Config`、`RemoteCredentialsConfig`（手填 `vault.key` / `namespace`）、`S3VaultSchema`、`S3CredentialsError`、手写 `vault.kv().watch()` 以及独立的 [凭据轮换表单](../../plugins/storage/src/workbench.ts)；[Bot 联调测试](../../packages/services/tests/management/bot-config-vault.test.ts) 也必须手工维护 `tokenKey` 与 `vault.kv().watchPrefix()` 同步。
2. **Host 绑定 API 割裂、重复导入 Schema 且与动态集合冲突**
   - 现有 [bindings.ts](../../packages/host/src/bindings.ts) 与 [node-declarations.ts](../../packages/host/src/node-declarations.ts) 将部署输入拆成 `config`、`envBindings`、`fileBindings` 与顶层 `vaultBindings` 四套入口，反复要求 Host 导入并传入 `schema: WorkerConfig` / `schema: MailVault`。
   - `InputMapping<T>` 在 `config` 路径显式禁止动态 `v.record(...)`（`string extends keyof NonNullable<T> ? never`），导致 Host 无法将环境变量绑定到类似 `bots.support.token` 的动态记录字段；`fileBinding` 也仅支持 JSON，无法直接挂载 Docker/Kubernetes 的纯文本 secret 文件。
   - `plugins: [{ plugin, config }]` 受限于 TypeScript 无法在异构数组字面量中做逐元素泛型关联，Host 声明长期缺失免导 Schema 的原生类型补全与编译期校验。
3. **运行期多条目收敛缺乏通用原语，导致启动连坐与大量样板代码**
   - [S3Plugin](../../plugins/storage/src/s3.ts) 与 [RedisPlugin](../../plugins/redis/src/client.ts) 使用数组结构存储集合条目且启动时单条失败即连坐拖垮整个插件；想要做到“单条失败不阻断启动、热更新只重启变更条目、实时暴露每条状态”的插件必须重复手写 `intent` / `connections` / `AbortController` / 逐条 diff 与并发串行逻辑。

## 设计立场、硬边界与彻底废除清单

本设计执行**彻底重构**：删除全部旧绑定与旧凭据胶水设计，不保留兼容 alias 或过渡入口，全仓只保留唯一新契约。确立四条不可妥协的架构边界：

1. **持久化严格保持两极，不引入第三套存储层**
   - **部署与声明极：`pluxel.yaml` + `Vault`**——人类可读、Git 可审、离线可编辑、Host 可外部绑定的低频运维配置（包括有界的基础设施目录：S3 Buckets、Redis Connections、少量静态部署的 Bots）。
   - **业务数据极：`TinyBase` / `SQLite` / `Pg`（+ `Vault`）**——高频读写、需要查询/关联/多租户规模的动态业务对象（如大量用户自助创建的机器人、会话、游标）。
   - 拒绝在两者之间再造“独立 per-node 条目文件”第三套存储。
2. **Host 拥有 100% 外部绑定，插件绝不感知环境变量或文件路径**
   - 插件只声明自己的输入 Schema（含哪些节点是 `secret()`）；环境变量、文件挂载、内存密文完全由 Host 在装配层声明。
3. **静态 Schema 保持 fail-fast，运行期故障由存储无关的 Reconciler 隔离**
   - 离线 `pluxel.yaml` 语法、类型或明文密钥错误在启动/预检门禁明确失败；
   - 401 Token 失效、网络超时、集合条目缺凭据等**运行期故障**绝不拖垮插件 `init()` 或 `onUpdate()`，由纯内存、与存储解耦的 `KeyedReconciler` 逐条隔离与收敛。
4. **`[配置]` 页保持纯粹，不把 Workbench View 混嵌进 `ConfigForm`**
   - `[配置]` 页只负责声明式配置（普通字段 + `secret()` 脱敏三态控件 + YAML 编辑器）。
   - 试连探测、单条实时健康灯、手动重连等运维交互由插件自己的普通 Workbench `tab` / `route` / `Content` 承载。

### 彻底废除清单（零兼容保留）

| 模块 / 插件                                      | 彻底删除的旧设计                                                                                                                                                     | 唯一替代                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `@pluxel/host`                                   | `envBinding()`、`fileBinding()`、`HostEnvironmentBinding`、`HostFileBinding`、`InputMapping`、`VaultInputMapping`                                                    | `fromEnv()`、`fromFile()`、`fromSecret()`                                                                  |
| `@pluxel/host`                                   | 节点级 `envBindings`、`fileBindings`；`createHost` / `startHost` / `createWorkerHost` 顶层 `vaultBindings` 与 `WorkerHostOptions`；裸对象 `{ plugin, ... }` 节点写法 | `plugin(PluginClass, options?)` + 节点级 `config`（支持单层或数组叠层） / `vault` + `createHost({ env? })` |
| `@pluxel/rolldown`                               | 旧 `envBindings` / `fileBindings` AST 解析逻辑                                                                                                                       | 统一扫描 `plugin(...)` 下的 `config` / `vault` 中的 `fromEnv` / `fromFile`                                 |
| [S3Plugin](../../plugins/storage/src/s3.ts)      | `buckets: v.array(...)`、`RemoteCredentialsConfig(type: 'vault')`、`S3VaultSchema`、`S3CredentialsError`、手动 `vault.kv().watch()` 与独立凭据轮换表单               | `buckets: v.record(S3BucketId, ...)` + 叶子 `secret()` + `KeyedReconciler`                                 |
| [RedisPlugin](../../plugins/redis/src/client.ts) | `connections: v.array(...)`、启动连坐循环                                                                                                                            | `connections: v.record(RedisConnectionId, ...)` + 叶子 `secret()` + `KeyedReconciler`                      |

---

## 一、配置内联凭据：`secret(schema)`

### 1. 插件侧声明与 Schema 硬约束

在 `@pluxel/core` 提供 Schema 包装器 `secret<S extends StandardSchemaV1>(inner: S): SecretSchema<S>`。它返回保留原 Valibot / Standard Schema 运行时行为（`'~run'` / `'~standard'`）的浅克隆对象并挂载不可枚举 Symbol brand；在类型层仅对 `input` 打上 `SecretInput<T>` 品牌，**`output` 保持原类型不变**。因此：

- 天然兼容 `v.optional`、`v.pipe(..., f.formMeta(...))`、`v.record`、`v.variant`，且不污染插件内 `this.config` 的输出类型；
- `PluginConfigs.patch` 自动解包 `SecretInput<T> → T`，而 Host 的 `ConfigDeclarationInput` 自动将 `SecretInput<T>` 映射为 `EnvValueRef | FileValueRef | SecretValueRef<T>`，无需编写脆弱的 Valibot AST 类型递归即可在编译期拦截裸字面量。

集合条目需要**单条运行期隔离**时，凭据字段显式声明为 `v.optional(secret(...))`，把“缺凭据”交由 `KeyedReconciler` 标记为单条 `error`；只有整个插件无此凭据绝不可启动的全局字段才使用必填 `secret(...)` 走 Schema fail-fast：

```ts
import { CONFIG_SCHEMA, secret } from '@pluxel/core'
import * as v from 'valibot'

const BotSpec = v.object({
	enabled: v.optional(v.boolean(), true),
	// 集合条目凭据用 optional：允许先建条目、后配 token，缺凭据仅隔离该条目
	token: v.optional(secret(v.pipe(v.string(), v.minLength(1)))),
	webhookPath: v.optional(v.string()),
})

export const TelegramConfig = v.object({
	apiUrl: v.optional(v.pipe(v.string(), v.url()), 'https://api.telegram.org'),
	bots: v.optional(v.record(v.string(), BotSpec), {}),
})
```

多字段独立输入/绑定的凭据（如 S3 的 `accessKeyId` 与 `secretAccessKey`）直接标在叶子字段；只有天然作为单份 JSON/PEM 整体交付的凭据（如 GCP Service Account JSON）才使用 `secret(v.object(...))`：

```ts
const RemoteCredentials = v.variant('type', [
	v.object({ type: v.literal('anonymous') }),
	v.object({
		type: v.literal('accessKey'),
		accessKeyId: v.optional(secret(CredentialId)),
		secretAccessKey: v.optional(secret(CredentialSecret)),
	}),
])

export const S3Config = v.object({
	buckets: v.pipe(
		v.optional(v.record(S3BucketId, S3BucketSpec), {
			default: {
				backend: { type: 'local', rootDir: '.pluxel/s3', bucketName: 'local', syncWrites: true },
			},
		}),
		v.check((b) => Object.keys(b).length >= 1 && Object.keys(b).length <= MAX_BUCKETS),
	),
})
```

**五条结构硬约束**（Schema 注册期与 `pluxel lint` 均 fail-fast）：

1. **严禁 `secret()` 出现在 `v.array(...)` 或 `v.tuple(...)` 下**：位置下标会在删改/重排时引发凭据错绑，也无法在 `config` 多层叠合时按条目深合并。所有含凭据的集合一律使用 `v.record(StableId, Spec)`。
2. **严禁嵌套**：拒绝 `secret(secret(...))` 及 `secret(v.object({ a: secret(...) }))`。
3. **严禁非 `undefined` 默认值**：拒绝 `v.optional(secret(v.string()), 'hardcoded')`，防止凭据字面量固化在 Schema 中。
4. **严禁根节点 `secret()`**：`configs.use()` 根必须是普通 `v.object`。
5. **单节点原子单元**：一个 `secret()` 节点对应一个 Vault 记录、一条 `HostConfigSecret`、一个表单控件、一个外部绑定目标；不在单个 `secret(v.object(...))` 内部拆分局部字段补丁或局部 `fromEnv`。

### 2. Vault 物理隔离与安全不变量

Core Vault 将所有 **`$` 前缀的命名空间**保留给框架内部设施（公开 `ctx.vault.kv({ namespace })` / `blobs({ namespace })` 与 `vaultInventory` 拒绝 `$` 开头命名空间）：

- 配置凭据统一存入所属节点 Vault 的内部保留命名空间 **`namespace: '$config'`**，与插件私有 `ctx.vault.kv()` 100% 物理隔离（插件调用 `keys()` / `watchPrefix('')` 绝不会撞见配置凭据；而 `exportSealed`、`rekey`、`rotateDataKey`、`verify`、`compact` 自动覆盖 `$config`）。
- 键名采用可逆、无歧义的 **RFC 6901 JSON Pointer**（相对节点完整复合配置路径，转义 `~0` / `~1`，例如 `bots/support/token`、`buckets/uploads/backend/credentials/secretAccessKey`；`PluginPart` 内的 `secret()` 字段自然落在其 occurrence 路径下，如 `auth/clientSecret`，`PluginOwnConfigResult` 裁剪为相对路径）。
- 内部 `VaultBindingRecord.source` 与 `VaultRecordSnapshot.source` 同步扩展支持 `'code'`（对应 `fromSecret(...)`），`VaultBindingRecord` 收口为 `@pluxel/core/internal` 内部契约。

| 边界                                                   | 普通字段行为                                      | `secret()` 字段行为                                                                                                                                                               |
| ------------------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pluxel.yaml` 持久化                                   | 明文读写                                          | **永不写入 `pluxel.yaml`**；若文件在 `secret()` 路径包含任何键，启动、`reload` 与离线预检均 fail-fast 报错 `SECRET_IN_PLAINTEXT_CONFIG`                                           |
| 加密保存位置                                           | 无                                                | 存入节点 Vault 内部保留命名空间 `$config`，键为 RFC 6901 编码路径                                                                                                                 |
| 插件内 `this.config`、`onUpdate`、`this.configs.get()` | 校验后的冻结输出                                  | 注入已校验的解密值（外层 `v.optional` 未配置时为 `undefined`）                                                                                                                    |
| `HostConfigInputSnapshot` / Management DTO / 日志诊断  | `managedInput` / `effectiveInput` / `config` 原值 | **`managedInput`、`effectiveInput` 与远端 `config` 严格省略全部 `secret()` 路径**；已配置凭据通过独立 `secrets: readonly HostConfigSecret[]` 暴露，明文绝不离开宿主与所属插件边界 |
| `AutoForm` 表单渲染                                    | 常规控件                                          | 一等 `kind: 'secret'` 三态控件：留空不动、输入替换、点击清除，并结合 `secrets` 与全局 Vault 状态展示来源或只读                                                                    |

### 3. 极简脱敏投影与既有 Vault 全局状态的边界

Vault 的锁定、解锁与只读后端（`bindings` / `sealed` / `encrypted`）本来就是 **Host 级全局状态**，权威事实已由 `VaultAdminState`（`unlocked` / `writable` / `backend` / `reason: 'unlock_required'`）维护；被遮盖路径已由 `snapshot.shadowedPaths` 维护。因此 `secrets` 不重复建模 `locked`、`unset`、`shadowed` 或 `readonlyReason`，也不为了 `updatedAt` 改动现有 Vault 记录格式——而是与现有 `sources: readonly HostConfigSource[]` 保持完全同构，**只列出当前已存在的凭据**：

```ts
export type HostConfigSecret = Readonly<{
	path: readonly string[]
	source: 'env' | 'file' | 'sealed' | 'code' | 'saved'
	/** 例如来自 env 时的变量名或来自 file 时的路径（不含值） */
	name?: string
	readonly: boolean
}>
```

- **不在 `secrets` 中的 `secret()` 路径**即未配置；能否写入由节点 `snapshot.readonly`、`mode !== 'declared-only'` 与全局 `VaultAdminState`（`writable && unlocked`）共同决定。
- **Vault 未解锁时完全沿用现有 Vault 契约**：
  - 仅使用内存绑定（`fromEnv` / `fromFile` / `fromSecret`）的节点不受影响；
  - 任何需要读取或写入加密持久化 `$config` 的插件启动或修改操作，直接沿用现有 Vault 的 `unlock_required` 失败（插件能正常运行访问 `this.config` 时必然已解锁，不存在字段级 `locked` 状态）；
  - 管理面查询快照时若 Vault 未解锁，跳过读取加密盘（仅返回内存绑定项），Workbench 复用既有的全局 `vaultState.unlocked` 在页面顶部提示解锁并禁用持久化凭据编辑；解锁时 `HostConfigStore` 通过既有 `vaultAdmin.onUnlock()` 自动刷新受影响节点。

### 4. 层级优先级、三态写入、两阶段落盘与孤儿 GC

- **对称的 `configMode` 规则**：
  - Declared 层 = Host 节点 `config`（含文件层与对象层）中的 `fromEnv` / `fromFile` / `fromSecret`；
  - Saved 层 = Vault `$config` 加密记录；
  - 按节点的 `declared-first` / `saved-first` / `declared-only` 与普通字段走完全同一套优先级规则，被遮盖的凭据路径同样进入 `shadowedPaths`。
- **三态写入复用现有 `patch({ set?, remove? })`**：
  - 省略路径 → 保持当前 Vault `$config` 凭据不变；
  - 写入 `set` → 按内部 Schema 校验并写入 Vault `$config`；
  - 写入 `remove`（如 `remove: [['bots', 'sales', 'token']]`）→ 删除 Saved 层 Vault `$config` 记录（`saved-first` 模式下自动恢复继承 Declared 绑定）。
- **两阶段落盘与孤儿自动 GC**：
  1. 在统一 coordinator 队列内校验完整候选（核验 `expectedManagedRevision`、YAML 禁明文、Vault 可写与已解锁）。
  2. 仅改 `secret()` → 仅执行一次 Vault `$config` `batch()`，**不触碰 `pluxel.yaml`**；仅改普通字段且无删项 → 仅写 `pluxel.yaml`，**不触碰 Vault**。
  3. 同时变更两者，或删除了含 `secret()` 的 `record` 键 / 切换 `variant` 分支时：
     - 先将新增/更新的凭据写入 Vault `$config` → 再原子 flush `pluxel.yaml` → **`pluxel.yaml` 确认落盘后，再删除失效的 `$config` 孤儿键**（防止 `pluxel.yaml` 写入失败时误删既有凭据；若 `pluxel.yaml` flush 失败则尽力回滚本次新写的 Vault 键并返回 `persistence_failed`）。
  4. `managedRevisionFor(owner)` 同时受 `pluxel.yaml` 与 `$config` 变更推进，乐观锁统一覆盖两者。
  5. 任一 `secret()` 更新后，Host 通过同一协调队列重新合成有效 `config` 并经由 `configs.onUpdate` 投递给当前运行代——插件无需自行调用 `ctx.vault.kv().watch()` 追踪配置凭据。
- **离线预检（`agent-sdk` / `deployment-file`）**：
  - 离线编辑或预检 `pluxel.yaml` 时严格执行 `SECRET_IN_PLAINTEXT_CONFIG`；
  - 无解锁 Vault 时，对所有非敏感字段执行完整校验，并将缺失的必填 `secret()` 路径归入 `unverifiedSecrets` 报告，不阻断离线修改普通配置。

> 插件运行期动态产生的非配置凭据（如 OAuth refresh token、自动轮换签名密钥、TLS 证书）继续使用 `ctx.vault.kv()` / `ctx.vault.blob()`，职责边界清晰。

---

## 二、唯一统一的 Host Input Bindings

### 1. 三个品牌化值原语 + 唯一节点入口 `plugin(...)`

在 `@pluxel/host`（同步由 `@pluxel/host/bindings` 导出）仅保留三个不可与普通值混淆的 Symbol 品牌值原语和一个强类型节点声明函数：

```ts
export function fromEnv(
	name: string,
	options?: Readonly<{
		/** node.config 中省略时按 Schema 推断；node.vault 中省略默认 'text' */
		format?: 'text' | 'json'
		/** @defaultValue false（缺失抛出 InputBindingError('MISSING_INPUT')） */
		optional?: boolean
	}>,
): EnvValueRef

export function fromFile(
	path: string,
	options?: Readonly<{
		/** 顶层 config 文件层固定 'json'；node.config 叶子按 Schema 推断；node.vault 默认 'text' */
		format?: 'text' | 'json' | 'binary'
		/** 仅 'text' 模式生效，自动去除末尾单个 \r?\n（适配 Docker/K8s secret 文件）。@defaultValue true */
		trimTrailingNewline?: boolean
		/** @defaultValue false */
		optional?: boolean
	}>,
): FileValueRef

/** 显式标记代码/测试/自定义 KMS 的内存凭据值，与普通字面量硬隔离 */
export function fromSecret<T = unknown>(value: T): SecretValueRef<T>

/** 唯一规范的插件节点声明入口：按具体插件类 P 自动推导 config 与 forks[k].config 的完整输入类型 */
export function plugin<P extends PluginConstructor>(
	target: P,
	options?: HostPluginNodeOptionsFor<P>,
): HostPluginDeclaration<P>
```

### 2. 免导入 Schema 的真实 TS 推导（零伪魔法）

TypeScript 无法在普通异构数组 `[{ plugin: A, config: ... }, { plugin: B, config: ... }]` 中做逐元素泛型关联，也无法读取 `private readonly config = this.configs.use(...)`。本设计通过两处极轻契约让 TS 推导 100% 真实成立：

1. **插件侧可选一行编译期擦除的 Schema 标记**（零运行时开销，不污染 capability 抽象基类，也不暴露 `config` 实例属性；`pluxel lint` 校验其与 `this.configs.use(...)` 一致）：
   ```ts
   @Plugin({ displayName: 'Telegram' })
   export class TelegramPlugin extends BasePlugin {
   	declare static readonly [CONFIG_SCHEMA]: typeof TelegramConfig
   	private readonly config = this.configs.use(TelegramConfig)
   }
   ```
   - 官方插件统一携带该标记；未声明的临时/测试插件自动退化为通用 `HostConfigDeclaration` 对象，仍受 Rolldown 静态分析与 Host 运行时完整校验。
2. **Host 侧统一使用 `plugin(PluginClass, options?)`**：
   - `HostPluginNodeOptionsFor<P>` 从 `P[typeof CONFIG_SCHEMA]` 推导出 `config?: ConfigDeclarationInput<S>` 与 `forks[k].config?: ConfigDeclarationInput<S>`：
     - 普通叶子接受原始输入值、 `EnvValueRef` 或 `FileValueRef`；
     - **`secret()` 叶子仅接受 `EnvValueRef | FileValueRef | SecretValueRef<TInput>`**，在编译期直接标红裸字面量；
     - `v.record`、`v.variant` 均完整保留键提示与分支联合类型。
   - 按地址声明的动态节点继续使用 `pluginNodes: [{ definition, ... }]`（无静态类时走通用对象树，并在候选定义接纳时校验路径）。

### 3. Host 应用装配的新写法

```ts
import { defineHostApplication, fromEnv, fromFile, plugin } from '@pluxel/host'
import { TelegramPlugin } from '@pluxel/plugin-telegram'
import { S3Plugin } from '@pluxel/plugin-storage'
import { AuthPlugin } from '@pluxel/plugin-auth'
import { HealthPlugin } from '@pluxel/plugin-health'

export default defineHostApplication(() => ({
	plugins: [
		plugin(TelegramPlugin, {
			autoStart: true,
			config: {
				apiUrl: fromEnv('TELEGRAM_API_URL', { optional: true }),
				bots: {
					support: {
						enabled: true,
						// 落到 secret() 路径自动成为只读 Vault $config 绑定
						token: fromEnv('TELEGRAM_SUPPORT_TOKEN'),
					},
					ops: {
						enabled: true,
						// 直接读取 Docker/K8s 挂载的纯文本 secret 文件（自动去末尾换行）
						token: fromFile('/run/secrets/tg_ops_token'),
					},
				},
			},
			forks: {
				eu: {
					autoStart: true,
					config: {
						apiUrl: fromEnv('TELEGRAM_EU_API_URL', { optional: true }),
					},
				},
			},
		}),
		plugin(S3Plugin, {
			autoStart: true,
			// config 天然支持单对象、单文件（fromFile）或按顺序左到右深合并的叠层数组（无需额外 configFiles 字段）
			config: [
				fromFile('s3.json', { optional: true }),
				{
					buckets: {
						uploads: {
							backend: {
								type: 'remote',
								endpoint: fromEnv('S3_UPLOADS_ENDPOINT'),
								credentials: {
									type: 'accessKey',
									accessKeyId: fromEnv('S3_UPLOADS_ACCESS_KEY'),
									secretAccessKey: fromEnv('S3_UPLOADS_SECRET_KEY'),
								},
							},
						},
					},
				},
			],
		}),
		plugin(AuthPlugin, {
			autoStart: true,
			// 仅当插件存在脱离 configs.use() 的私有 ctx.vault.kv() 键时使用；默认按 'text' 读取，对象显式 { format: 'json' }
			vault: {
				sessionSigningKey: fromEnv('AUTH_SESSION_SIGNING_KEY'),
			},
		}),
		// 无额外选项时零样板
		plugin(HealthPlugin),
	],
}))
```

测试与 Cloudflare 等无环境变量/文件场景直接内联 `fromSecret(...)`，彻底取代旧顶层 `vaultBindings`：

```ts
await using host = await createHost({
	plugins: [
		plugin(TelegramPlugin, {
			autoStart: true,
			config: {
				bots: {
					support: { enabled: true, token: fromSecret('test-support-token') },
				},
			},
		}),
	],
})
```

### 4. 解析顺序、安全拦截与三端移植

1. **确定性合并顺序**：`config` 接受单个对象、单个 `fromFile(...)`，或由两者组成的数组并严格按**从左到右**深合并（后层覆写同路径叶子），再按节点 `configMode` 与持久化层（`pluxel.yaml` + Vault `$config`）组合。
2. **严格路径分流与字面量拦截**：
   - 落在普通路径的 `fromEnv` / `fromFile` → 经 `projectRawInput` 解码进入配置声明层，记录来源元数据 `{ kind: 'env' | 'file', name }`；
   - 落在 `secret()` 路径的 `fromEnv` / `fromFile` / `fromSecret` → 解码并校验后直接安装为 `$config` 只读 Vault binding，绝不进入明文配置记录；
   - 顶层 `fromFile(...)` 外部 JSON 文件层若包含落到 `secret()` 路径的值 → 自动路由为 `$config` 只读 `'file'` binding 并从明文层剔除，绝不进入 `pluxel.yaml` 或 `effectiveInput`；
   - `config` 对象中直接在 `secret()` 路径写入裸字面量（非 `fromEnv` / `fromFile` / `fromSecret`）→ **运行时与静态检查一律硬拒绝 `LITERAL_SECRET_IN_CONFIG`**；
   - 写在节点 `vault` 下的项 → 安装为节点私有 `ctx.vault.kv()` 只读 binding（无 Schema 时 `fromEnv`/`fromFile` 默认 `'text'`，对象/数值显式指定 `{ format: 'json' }`，二进制指定 `{ format: 'binary' }`）。
3. **错误脱敏**：所有 `InputBindingError`（`INVALID_BINDING` / `MISSING_INPUT` / `INVALID_INPUT` / `FILE_READ_FAILED` / `LITERAL_SECRET_IN_CONFIG`）仅报告变量名、路径或错误码，绝不泄漏原始密文值。
4. **Fork 隔离与生命周期边界**：
   - `plugin(Target, { forks: { [forkId]: ... } })` 完整保留 `deploy`、`autoStart`、`dependencyOverrides`、`config`、`configMode`、`policyMode`、`startTimeoutMs`、`vault`，且 `forks[forkId].config` 自动继承与默认节点相同的强类型推导；需要共享公共基线并局部覆盖时直接用 `config: [base, { ... }]`。
   - **默认继承规则**：fork 省略 `config` 时沿用默认节点的声明 `config`（写 `config: {}` 或自定义层则独立起算）；`vault` 永不跨 fork 隐式继承。
   - **Vault 作用域与 `forks.ensure` / `forks.remove`**：每个 fork 按自身 canonical `PluginForkNodeAddress` 拥有完全隔离的 `$config` Vault 作用域；`host.forks.ensure(fork, { config })` 走同一套 `pluxel.yaml` + `$config` 分流落盘；`host.forks.remove(fork)` 在清理 fork 配置时同步清理该 fork 的 `$config` 命名空间（防止同名 fork 重建时复活旧凭据），而 fork 私有业务 `ctx.vault` 仍保持现有独立管理员清理策略。
5. **三端移植、`createHost` 与静态构建**：
   - `fromEnv` 在 Node、Embedded、Cloudflare 均读显式传入的 `env`（`createHost` 新增可选 `env?: Readonly<Record<string, string | undefined>>`，默认空对象，永不暗中读 `process.env`）；
   - `fromFile` 仅在支持宿主机文件读取的 Node 入口可用；`@pluxel/host/embedded` 与 `@pluxel/host/cloudflare` 不再暴露 `fromFile`（也不再保留 `vaultBindings` / `WorkerHostOptions`），运行时遇到 `FileValueRef` 直接 fail-fast；
   - `fromSecret` 全端可用（同时服务单元测试、Embedded 与 Cloudflare 自定义 KMS 场景）；
   - `packages/rolldown` 的 `staticConfigEnvironment` 直接遍历 `plugin(...)` 下的 `config` / `vault` AST，自动跟随插件 `configs.use()` Schema 校验路径（含 `v.record` 与 `secret()`）并生成 `.env.example`。

---

## 三、存储无关的 Keyed Reconciler（隔离运行期故障）

为了根治多条目资源的启动连坐与热更新样板代码，且**不绑定任何特定存储**，在 `@pluxel/core` 提供纯内存轻量原语 `createKeyedReconciler`：

### 1. 核心 API

```ts
export type ReconciledItemStatus<TSummary = unknown> =
	| Readonly<{ state: 'starting'; updatedAt: number }>
	| Readonly<{ state: 'ready'; summary?: TSummary; updatedAt: number }>
	| Readonly<{
			state: 'degraded'
			code?: string
			message: string
			summary?: TSummary
			updatedAt: number
	  }>
	| Readonly<{ state: 'disabled'; summary?: TSummary; updatedAt: number }>
	| Readonly<{ state: 'error'; code?: string; message: string; updatedAt: number }>

export class KeyedItemUnavailableError extends Error {
	readonly code: 'not_found' | 'starting' | 'disabled' | 'error' | 'disposed'
	readonly reconciler: string
	readonly id: string
	readonly status?: ReconciledItemStatus
}

export type ReconcileReport = Readonly<{
	started: readonly string[]
	restarted: readonly string[]
	removed: readonly string[]
	unchanged: readonly string[]
	failed: readonly Readonly<{ id: string; code?: string; message: string }>[]
}>

export interface KeyedItemContext<TSummary> {
	readonly id: string
	readonly signal: AbortSignal
	readonly effects: EffectsScope
	readonly logger: Logger
	/**
	 * 运行中随时上报状态漂移，不触发配置重载：
	 * - 'ready' / 'degraded' 保留当前 handle；
	 * - 'error' 立即撤回 handle、abort signal 并排空本轮 effects。
	 */
	setStatus(
		next:
			| Readonly<{ state: 'ready'; summary?: TSummary }>
			| Readonly<{ state: 'degraded'; code?: string; message: string; summary?: TSummary }>
			| Readonly<{ state: 'error'; code?: string; message: string }>,
	): void
}

export interface KeyedReconcilerOptions<TSpec, THandle, TSummary = unknown> {
	readonly name: string
	/** 默认复用 Core configValueEqual；相同 spec 在 reconcile 时跳过重启 */
	readonly equals?: (prev: TSpec, next: TSpec) => boolean
	readonly run: (
		id: string,
		spec: TSpec,
		itemCtx: KeyedItemContext<TSummary>,
	) => Promise<
		| Readonly<{ state: 'ready'; handle: THandle; summary?: TSummary }>
		| Readonly<{ state: 'disabled'; summary?: TSummary }>
		| Readonly<{ state: 'error'; code?: string; message: string }>
	>
}

export interface KeyedReconciler<TSpec, THandle, TSummary = unknown> {
	/** 对齐期望集合：新增启动、变更重启、移除停机并排空 effects、未变条目保持不动；永不因单条失败抛异常 */
	reconcile(
		desired: Readonly<Record<string, TSpec>> | ReadonlyMap<string, TSpec>,
	): Promise<ReconcileReport>
	/** 仅重试指定条目（如 error 状态手动重连） */
	retry(id: string): Promise<ReconciledItemStatus<TSummary> | undefined>
	/** 同步热路径读取：ids() 返回当前期望集合的全部 ID（与 snapshot() 键集一致，保持声明顺序） */
	ids(): readonly string[]
	get(id: string): THandle | undefined
	/** 不可用时抛出带稳定 code 的 KeyedItemUnavailableError */
	require(id: string): THandle
	status(id: string): ReconciledItemStatus<TSummary> | undefined
	snapshot(): Readonly<Record<string, ReconciledItemStatus<TSummary>>>
	/** 返回退订函数，可直接接入 Workbench Content 的 subscribe */
	subscribe(listener: () => void): () => void
}
```

### 2. 端到端用法

```ts
@Plugin({ displayName: 'Telegram' })
export class TelegramPlugin extends BasePlugin {
	declare static readonly [CONFIG_SCHEMA]: typeof TelegramConfig
	private readonly config = this.configs.use(TelegramConfig)

	private readonly bots = createKeyedReconciler<BotSpec, BotClient, { username: string }>(
		this.ctx,
		{
			name: 'bots',
			run: async (id, spec, itemCtx) => {
				if (!spec.enabled) return { state: 'disabled' }
				if (!spec.token) {
					return {
						state: 'error',
						code: 'MISSING_CREDENTIAL',
						message: 'Bot token is not configured.',
					}
				}
				const client = await connectTelegramBot(this.config.apiUrl, spec.token, itemCtx.signal)
				itemCtx.effects.defer(() => client.close())
				client.onDisconnect((err) => itemCtx.setStatus({ state: 'degraded', message: err.message }))
				client.onRevoked((err) =>
					itemCtx.setStatus({ state: 'error', code: 'TOKEN_REVOKED', message: err.message }),
				)
				client.onReconnect(() =>
					itemCtx.setStatus({ state: 'ready', summary: { username: client.username } }),
				)
				return { state: 'ready', handle: client, summary: { username: client.username } }
			},
		},
	)

	protected override init() {
		void this.bots.reconcile(this.config.bots)

		// 无论改了普通字段还是轮换了 secret token，都统一经由 onUpdate 增量收敛
		this.configs.onUpdate(this.config, async ({ applied, desired }) => {
			if (applied.apiUrl !== desired.apiUrl) return { restartRequired: true }
			await this.bots.reconcile(desired.bots)
		})
	}
}
```

高频动态条目存入 `TinyBase` 时，只需将输入源替换为表监听即可共用同一套原语，且可直接一行接入 Workbench 实时推送（`subscribe: (changed) => this.bots.subscribe(changed)`）：

```ts
store.addTableListener('bots', () => {
	void this.bots.reconcile(readBotsFromTinyBase(store))
})
```

### 3. 并发与生命周期不变量

1. **单 `id` 严格串行，跨 `id` 并行，合并过期版本**：同一 `id` 在 `run()` 期间收到新 `reconcile` 或 `retry` 时，立即 abort 旧 `itemCtx.signal`，等待旧 `itemCtx.effects` 排空后再执行最新 `spec`，绝不出现同 `id` 双实例并存。
2. **异常不外泄、半途副作用必排空**：若 `run()` 抛出未捕获异常且并非被取消，先排空本次尝试已注册的 `itemCtx.effects`，再转入 `error` 并记入 `ReconcileReport.failed`，永不 reject `reconcile()`。
3. **严格的句柄存活矩阵**：
   - `ready` / `degraded`：保留 `handle`，`get(id)` / `require(id)` 可读；
   - `starting` / `disabled` / `error`：`get(id)` 返回 `undefined`，`require(id)` 抛 `KeyedItemUnavailableError`；
   - 运行中调 `itemCtx.setStatus({ state: 'error', ... })` 时自动撤回 `handle`、abort `itemCtx.signal` 并排空本轮 `effects`；旧 attempt 取消后的过期 `setStatus` 静默忽略。
4. **未变更的 `error` 条目不做重试风暴**：当其他条目配置变化触发 `reconcile()` 时，`spec` 未变的 `error` 条目保持原状，仅当其自身 `spec` 变化或显式调用 `retry(id)` 时重试。
5. **代际撤回与内存无泄漏**：每轮尝试的 `itemCtx.effects` 挂在所属 `this.ctx.effects` 下，条目移除或重启后立即摘除，插件停机或换代时统一 abort 并排空全部活跃条目。
6. **零外部依赖**：纯 `@pluxel/core` 内存原语，不依赖 Host、FS、Vault 或 Workbench。

---

## 四、`valibot-form`、Workbench 与 `PluginOwnConfigResult`

保持 `[配置]` 页与插件自定义 Workbench Tab 完全分离，补齐三处基础设施：

1. **`valibot-form` 一等 `SecretFieldNode`（`kind: 'secret'`）**：
   - 在 [fields.ts](../../packages/valibot-form/src/core/fields.ts) 新增 `SecretFieldNode`（含 `valueKind: 'string' | 'json' | 'binary'` 与 `minLength` / `maxLength` / `format` 等输入约束），从结构上杜绝对 `secret(v.object(...))` 做子字段局部编辑。
   - `valibot-form/web` 按 `snapshot.secrets` 与全局 `VaultAdminState` 渲染三态控件（留空不发 → 保持原值；输入新值 → `patch.set`；点击清除 → `patch.remove`；只读/遮盖或 Vault 只读/未解锁时禁用并展示来源或全局解锁提示）。
2. **`ConfigForm` 跳过纯隐藏分区**：
   - 在 [ConfigForm.tsx](../../packages/workbench/shell/src/app/plugins/config/ConfigForm.tsx) 过滤所有叶子均标为 `f.formMeta({ hidden: true })` 的空白分区；整节点全隐藏时提示切换「编辑 YAML」或插件专属管理页。
3. **`PluginOwnConfigResult` 补齐作用域裁剪元信息**：
   - 在 [PluginConfigs.ts](../../packages/core/src/plugins/composition/PluginConfigs.ts) 与 [config.ts](../../packages/host/src/config.ts) 为 `this.configs.get/patch/reset` 的成功结果补充按当前 scope 裁剪的 `mode`、`readonly`、`shadowedPaths` 与 `secrets`，让自建 Workbench Tab 的插件与系统 `[配置]` 页保持一致的只读、遮盖与凭据来源体验。

---

## 五、迁移范围与分阶段落地顺序

| 模块 / 插件                                      | 迁移改动                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/core`                                   | 新增 `secret()` Schema 标记与 `CONFIG_SCHEMA` 类型载体符号；Vault 保留 `$` 前缀命名空间（`$config`）与 RFC 6901 键编码；新增 `createKeyedReconciler` 与 `KeyedItemUnavailableError`；`PluginOwnConfigResult` 补齐 `mode` / `readonly` / `shadowedPaths` / `secrets`。                                                                               |
| `@pluxel/host`                                   | 删除 `envBinding` / `fileBinding` / `envBindings` / `fileBindings` / 顶层 `vaultBindings`；落地 `fromEnv` / `fromFile` / `fromSecret` + 唯一节点入口 `plugin(Target, options?)`；实现 `secret()` 的 YAML 禁明文校验、`$config` 分流、Vault 锁定/解锁联动、两阶段落盘 + 孤儿 GC 与完全脱敏快照；同步更新离线 `deployment-file` 与 `agent-sdk` 预检。 |
| `@pluxel/rolldown` & `pluxel lint`               | 替换 `staticConfigEnvironment` AST 分析以识别 `plugin(...)` 下的 `fromEnv` / `fromFile`（支持 `v.record` 与 `secret()`）；在 `pluxel lint` 中校验 `secret()` 放置禁令与 `[CONFIG_SCHEMA]` 一致性。                                                                                                                                                  |
| `valibot-form` & `@pluxel/workbench`             | 新增 `SecretFieldNode`（`kind: 'secret'`）与三态凭据控件；Management DTO 传输 `secrets` 并彻底剥离明文；`ConfigForm` 过滤纯隐藏分区。                                                                                                                                                                                                               |
| [S3Plugin](../../plugins/storage/src/s3.ts)      | `buckets` 改为 `v.record(S3BucketId, ...)`；凭据改为叶子 `v.optional(secret(...))`，删除 `S3VaultSchema`、`S3CredentialsError`、`vault.kv().watch()` 与独立轮换表单；改用 `KeyedReconciler` 支持单桶隔离、热更新与状态页手动重试。                                                                                                                  |
| [RedisPlugin](../../plugins/redis/src/client.ts) | `connections` 改为 `v.record(RedisConnectionId, ...)`；支持内联 `password: v.optional(secret(...))`；改用 `KeyedReconciler` 支持单连接隔离、断线降级与热更新。                                                                                                                                                                                      |
| 全仓测试、示例与文档                             | 全仓迁移为 `plugin(...)` + `fromEnv` / `fromFile` / `fromSecret`；[bot-config-vault.test.ts](../../packages/services/tests/management/bot-config-vault.test.ts) 迁移为 `secret()` + `fromEnv`/`fromSecret` + `KeyedReconciler` 端到端回归；同步更新 `docs/`、[CONFIG.md](../CONFIG.md) 与 [HOST.md](../HOST.md)。                                   |

### 分阶段落地顺序

1. **阶段 1 — Core 基础原语（`@pluxel/core`）**：落地 `secret()`、`CONFIG_SCHEMA`、Vault `$` 保留命名空间规则、`createKeyedReconciler` + 并发/撤回单测，以及 `PluginOwnConfigResult` 扩展类型。
2. **阶段 2 — Host 绑定、Vault 分流与工具链（`@pluxel/host` + `@pluxel/rolldown` + `@pluxel/agent-sdk`）**：彻底替换旧绑定为 `plugin(...)` + `fromEnv`/`fromFile`/`fromSecret`，落地 `$config` 分流、YAML 禁明文、Vault 锁/解锁联动、两阶段落盘 + 孤儿 GC、脱敏投影与 Rolldown 静态分析，同步全仓调用方迁移。
3. **阶段 3 — 表单与控制台（`valibot-form` + `@pluxel/services` + `@pluxel/workbench`）**：落地 `SecretFieldNode` 三态控件、Management DTO `secrets` 投影与 `ConfigForm` 纯隐藏分区过滤。
4. **阶段 4 — 官方插件与文档收口**：重构 `S3Plugin`、`RedisPlugin`、`bot-config-vault.test.ts` 与示例应用，同步更新 `docs/` 并合并正式契约到 [CONFIG.md](../CONFIG.md) 与 [HOST.md](../HOST.md)。
