# Commands 与 Permissions 解耦及静态命令契约设计记录

2026-12-08 归档原提案。现行契约见[Commands 集成边界](../COMMANDS.md)和[权限指南](../../docs/plugins/permissions.md)。

本文定义将命令系统与权限系统彻底解耦、移除 `perm.protect` 与 `fromInput`、引入通用可信上下文和静态命令定义，并将命令失败协议统一到 `better-result` `TaggedError` 的目标设计。当前实现基线见 [Commands 集成边界](../COMMANDS.md) 与[权限指南](../../docs/plugins/permissions.md)。

## 动机与待移除的冗余

当前跨 `@pluxel/commands`、`@pluxel/services/commands` 与 `@pluxel/services/permissions` 存在四类耦合与冗余：

1. **权限与命令深度互绑**：`Perm.protect({ action, scopes: [{ key, fromInput }], execute })` 只能表达“单动作 + 顶层必填标量入参”，无法覆盖先查库再鉴权、嵌套/可选字段、多动作组合和批量过滤；为此在底层 `@pluxel/commands` 引入了 `access.kind === 'permission'`、`command-access.ts` JSON Schema 拆解校验与 `contractHash` 污染，在 `@pluxel/services` 引入了 `CommandOperation`、4 个内部 Symbol 握手、`executeAs` / `operation` / `mapResult` 三路互斥注册以及游离在 permissions 入口的 `bindCommandCaller`。
2. **`executeAs` 破坏统一的 `execute(input, ctx)` 模型**：`@pluxel/commands` 与 `@chimel/commands` 均采用两参数 `execute(input, ctx)`，Host 命令目录单独引入三参数 `executeAs(subjectKey, input, run)` 且丢弃了 `Perm.Context` 携带的入口维度。
3. **`rejectionDetails` 无真实消费者**：全仓真实插件零使用，客户端 SDK 未为其生成类型；强迫先声明 Schema 才能返回 `details`，反而诱使业务把失败塞进 `output` 形成 `Result.ok({ ok: false })` 反模式。
4. **命令失败风格与仓库 `better-result` 实践割裂**：仓库其余插件普遍使用 `TaggedError`，唯独 `@pluxel/commands` 使用裸 `{ code: '...' }` 对象，无法使用 `.is()`、`_tag` 判别或跨方法直接透传领域错误。

## 目标职责与依赖方向

| 模块                           | 职责                                                                                                                           | 明确不依赖 / 不承担                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/commands`             | 独立命令定义、Schema 编解码、argv 路由、manifest、SDK 生成、Cap'n Web 与 MCP 适配、内置 `TaggedError` 失败类                   | 不感知权限、`Perm.Context`、`fromInput` 或 `access` 枚举；不依赖 `@pluxel/services`                                         |
| `@pluxel/services/permissions` | `definePerm`、`Perm`（`register` / `can` / `access`）、`createContext`、`Perm.Context`、引擎插槽与开箱即用的 `permContext` Key | **零依赖 `@pluxel/commands` 与 `@pluxel/services/commands`**；不提供 `protect` / `ProtectedOperation` / `bindCommandCaller` |
| `@pluxel/services/commands`    | `defineCommandContext`、`defineCommands.plugin`、Host 命令目录、`execute(input, ctx)` 调度与导出选择                           | 不硬编码 `caller`、`subjectKey`、`Perm.Context` 或 `PermissionEngineError`                                                  |

> `CommandContextKey` 的最小协议对象放在 `packages/services/src/internal/call-context.ts`（零外部依赖），供 `@pluxel/services/commands` 导出 `defineCommandContext`，并供 `@pluxel/services/permissions` 构造 `permContext`，从而保证 `@pluxel/services/permissions` 在未安装 `@pluxel/commands` 时依然可独立导入与打包（维持 `packages/rolldown/tests/published-permissions.test.ts` 不变量）。

## 核心 API 设计

### 1. 通用可信上下文（`@pluxel/services/commands`）

命令的入参天然分为两类：`input` 为来自外部的不可信 wire JSON（经 TypeBox 校验），`context` 为来自服务端可信入口的进程内上下文（经 `CommandContextKey` 校验，远程 JSON 无法伪造）。

```ts
export interface CommandContextEntry {
	readonly [contextEntryBrand]: true
}

export interface CommandContextKey<T> {
	readonly name: string
	of(value: T): CommandContextEntry
}

export function defineCommandContext<T>(
	name: string,
	options?: {
		/** 构造 entry 或校验外部传入时执行，非法值抛 TypeError。 */
		readonly validate?: (value: unknown) => void
		/** 进入命令 execute 前按本次运行信号适配上下文（如同步最终 AbortSignal）。 */
		readonly bind?: (value: T, run: { readonly signal: AbortSignal }) => T
		/** 将该上下文关联的已知依赖故障（如引擎未就绪）映射为标准命令 TaggedError。 */
		readonly mapError?: (error: unknown) => CommandFailure | undefined
	},
): CommandContextKey<T>
```

`@pluxel/services/permissions` 提供开箱即用的权限上下文 Key：

```ts
export const permContext: CommandContextKey<Perm.Context> = defineCommandContext(
	'permissions.context',
	{
		validate: assertPermissionContext,
		bind: (value, { signal }) => replaceContextSignal(value, signal),
		mapError: (error) =>
			error instanceof PermissionEngineError
				? new DependencyError({ message: 'Permission check unavailable', cause: error })
				: undefined,
	},
)
```

执行期约束与效率要求：

- `HostCommandContext` 固定字段仅 5 个：`signal`、`deadlineMs`、`cli`、`get<T>(key: CommandContextKey<T>): T | undefined`（移除无类型的 `HostCommandCall.meta`）。
- 注册期若 `context` 映射中的属性名与上述保留字段冲突，静态类型拒绝且运行时抛 `CommandError('COMMAND_CONFIG', ...)`。
- `register` 时将 `context` 映射预编译为定长条目数组；调用热路径直接线性扫描 1~2 个 entry（不分配 `Map`），且入口可在整个会话内复用同一份 `readonly CommandContextEntry[]` 数组。
- 声明的 `context` 缺失时，在进入 `execute` 前直接返回 `Result.err(new ContextRequiredError({ missing, message }))`。
- `CommandInvocationEvent` 移除硬编码 `subjectKey`，改为提供 `get<T>(key: CommandContextKey<T>): T | undefined`，`outcome` 为 `'ok' | string`（对应失败的 `_tag`）。

### 2. 静态命令定义与运行期绑定（`@pluxel/services/commands`）

与 `definePerm.plugin`、`defineWorkbench` 保持同一套“静态声明 + 运行时绑定”架构：

```ts
export const reportCommands = defineCommands.plugin(Reports, {
	'report.export': {
		description: '导出项目明细',
		input: obj({ project: Type.String() }),
		output: Type.Array(Type.String()),
		context: { caller: permContext },
		errors: [ProjectNotFound],
	},
})
```

契约要点：

- 对象键（如 `'report.export'`）即节点内稳定命令 ID，不再手写重复 `name:` 字段；底层投影到 `CommandDescriptor.name` 以无缝兼容 `argv`、`manifest`、Cap'n Web 与 MCP。
- 每条静态定义 `CommandDef<I, O, C, E>` 携带归属插件定义地址、稳定 ID、input/output Schema、可选 `cli` / `annotations` / `context` / `errors`，并提供 `.on(nodeAddress)` 定向到同一插件定义的 fork 节点。
- **注册支持两种粒度，不并存内联平行入口**（均消费同一静态定义，适配整组插件、按配置条件注册与 `PluginPart` 分摊注册）：
  - 单条：`commands.register(reportCommands['report.export'], execute)` → 返回单条 `HostCommandRegistration` 句柄；
  - 整组：`commands.register(reportCommands, { 'report.export': execute, ... })` → 返回整组句柄（按命令 ID 索引各条强类型句柄，同时提供整体 `dispose()` 与 `[Symbol.dispose]()`，任一条失败时原子回滚本批次）；
  - 不保留无静态声明的内联 `register({ name, input, output, execute })` 重载，保持唯一默认写法。
- **推荐代码组织**：
  - 默认将 `defineCommands.plugin(Plugin, ...)` 与插件类放在同一文件（一次读取同时看到契约与实现），`init()` 中只做薄绑定，具体逻辑留在插件方法或 `PluginPart` 中；
  - 不将 `execute` 抽离到类外顶层函数，以避免 ESM 循环引用、外部导入契约时拉入服务端依赖，以及被迫暴露插件 `private` 依赖。
- **所有命令统一两参数签名 `execute(input, ctx)`**，句柄直调遵循同一上下文约束：
  - 未声明 `context`：`handle.execute(input, call?)` 第二参数可选；
  - 声明了 `context`：`handle.execute(input, call)` 第二参数必填且要求提供 `context`，运行时同样强制校验。
- **目录执行 `commands.execute` 同时支持强类型静态定义与动态目标**：
  - `commands.execute(def, input, call?)`：入参、必填 `context` 与返回值 `Result<ReadonlyWire<Wire<O>>, E | CommandFailure>` 全链路静态推导；
  - `commands.execute({ node, name }, input, call?)`：面向 RPC、CLI 与动态脚本的运行时路由。
- **`selectCommandExports` 同步支持静态引用与动态快照**：
  - 导出规则既可直接引用静态 `CommandDef` / `defineCommands.plugin` 组（零魔法字符串，支持无 Host 离线生成 `AppCommands` 包与 `commands.json`），也保留基于 `CommandCatalogSnapshot` 的运行态选择能力。

### 3. 基于 `better-result` `TaggedError` 的失败协议（`@pluxel/commands`）

所有命令预期失败统一为 `TaggedError` 子类（导出自 `@pluxel/commands`，底层共享 `better-result`）：

| `TaggedError` 类       | `_tag`                   | 核心字段                                                  |
| ---------------------- | ------------------------ | --------------------------------------------------------- |
| `InputValidationError` | `'InputValidationError'` | `issues`, `message`                                       |
| `ForbiddenError`       | `'ForbiddenError'`       | `message`, `retryable?`                                   |
| `ContextRequiredError` | `'ContextRequiredError'` | `missing: readonly string[]`, `message`                   |
| `CommandRejectedError` | `'CommandRejectedError'` | `reason: string`, `message`, `details?: CommandJsonValue` |
| `CommandNotFoundError` | `'CommandNotFoundError'` | `message`                                                 |
| `DependencyError`      | `'DependencyError'`      | `message`, `retryable?`, `cause?`                         |
| `TimeoutError`         | `'TimeoutError'`         | `message`, `retryable?`                                   |
| `AbortedError`         | `'AbortedError'`         | `message`                                                 |
| `PublicationGoneError` | `'PublicationGoneError'` | `message`, `expectedDigest?`                              |
| `InternalCommandError` | `'InternalCommandError'` | `message`, `cause?`                                       |
| `OutputEncodingError`  | `'OutputEncodingError'`  | `message`, `cause?`                                       |

领域错误与传输边界规则：

- 命令在 `errors: [ProjectNotFound, ...]` 中声明的领域 `TaggedError`：
  - **进程内**：handler 可直接返回业务方法的 `Result<Output, ForbiddenError | ProjectNotFound>`，零 `.mapError` 翻译；调用方收到原实例，可用 `ProjectNotFound.is(err)` / `err._tag` 分支。
  - **跨进程（Cap'n Web / CLI）**：在 wire 边界自动投影为 `CommandRejectedError` 的公开 JSON 形态（`reason = error._tag`、`message = error.message`，`details` 为剥离 `_tag` / `name` / `message` / `cause` / `stack` 后剩余可枚举字段，经严格安全 JSON 检查）；`InternalCommandError` 与 `DependencyError` 剥离内部诊断与 `cause`。
- 不声明 `errors` 的简单拒绝直接返回 `Result.err(new CommandRejectedError({ reason, message, details? }))`，边界仅做安全 JSON 检查，彻底移除 `rejectionDetails` Schema 管线。
- **默认编码风格**：文档与示例一律使用平铺 `async/await` + `if (res.isErr())` early return，不将 `Result.gen` 或 `.match()` 作为默认推荐写法（保留为 `better-result` 原生可选能力）。

### 4. 清单契约（`@pluxel/commands`）

- `PublishedCommandDescriptor` 移除 `access` 与 `rejectionDetailsSchema`，新增中性字段 `readonly requiredContexts?: readonly string[]`（排序去重后的 `CommandContextKey.name` 列表，无依赖时省略）。
- `contractHash` / `digest` 与 `diffCommandExports` 纳入 `requiredContexts`（新增必需上下文按破坏性变更处理）；`sdk.ts` 对带 `requiredContexts` 的方法生成中性注释 `/** Requires context: ... */`。

### 5. `Perm` 精简（`@pluxel/services/permissions`）

- `Perm` 只保留 `register`、`can`、`access` 三个正交原语。
- 业务代码统一通过 `caller.with(scope, value)` / `caller.with(s1.of(v1), s2.of(v2))` 显式组合资源维度，再调用 `perm.can` 或 `perm.access` 裁决。
- 直接调用与命令入口共用同一个接收 `caller: Perm.Context` 的业务方法：

```ts
export class ProjectNotFound extends TaggedError('ProjectNotFound')<{
	readonly project: string
	readonly message: string
}> {}

export const reportCommands = defineCommands.plugin(Reports, {
	'report.export': {
		description: '导出项目明细',
		input: obj({ project: Type.String() }),
		output: Type.Array(Type.String()),
		context: { caller: permContext },
		errors: [ProjectNotFound],
	},
})

// 插件业务方法：普通 async + early return
async exportDetails(project: string, caller: Perm.Context) {
	const allowed = await this.perm.can(
		this.perms.actions['report.export-details'],
		caller.with(this.perms.scopes.project, project),
	)
	if (!allowed) return Result.err(new ForbiddenError({ message: 'Permission denied' }))

	const details = await this.store.readDetails(project)
	if (!details) return Result.err(new ProjectNotFound({ project, message: '项目不存在' }))

	return Result.ok(details)
}

// init() 绑定命令（直接复用业务方法，零翻译）
this.ctx.service(Commands).register(reportCommands['report.export'], ({ project }, ctx) =>
	this.exportDetails(project, ctx.caller),
)

// 调用方：单次或会话级复用同一份 context 数组
const context = [permContext.of(caller)] as const
const res = await commands.execute(reportCommands['report.export'], { project: 'A' }, { context })
if (res.isErr()) {
	if (ProjectNotFound.is(res.error)) return `缺少项目 ${res.error.project}`
	return res.error.message
}
console.log(res.value)
```

## 明确移除清单（不保留兼容 alias 或旧读取器）

- `packages/services/src/permissions/operation.ts`（`ProtectedOperation`、`OperationConfig`、`OperationBody`、`fromInput`）与 `Perm.protect`
- `packages/services/src/permissions/command-caller.ts`（`bindCommandCaller`）
- `packages/services/src/commands/operation.ts` 中的 `CommandOperation`、`bindCaller`、`callerAuthority`、`operationIssuer`、`runOperation`、`OperationFailure`、`PermissionRequirement`
- `CommandsService.register` 的旧内联配置重载（`{ name, ... }`、`executeAs`、`operation`、`mapResult`）与 `RegistrationReceipt` 分裂返回类型
- `HostCommandCall.meta`、`CommandInvocationEvent.subjectKey`
- `packages/commands/src/internal/command-access.ts`（由对 `requiredContexts` 的简单校验替代）
- `PublishedCommandDescriptor['access']`、`rejectionDetails` / `rejectionDetailsSchema`
- 裸对象 `CommandFailure`（统一替换为 `TaggedError` 实例；Cap'n Web wire DTO 与 `readCommandFailure` 同步对齐 `_tag`）

## 实施顺序与验证矩阵

按依赖拓扑分 5 步推进，每步完成后执行对应包级测试与类型检查：

1. **`@pluxel/commands`**：落地内置 `TaggedError` 集合、移除 `access` 与 `rejectionDetails`、引入 `requiredContexts`、更新 `define.ts` / `manifest.ts` / `export.ts` / `capnweb.ts` / `sdk.ts` / `remote-cli.ts` / `mcp.ts` 与本包测试。
2. **`@pluxel/services`（共享协议 + `permissions` + `commands`）**：新增零依赖内部 `call-context.ts`；精简 `permissions` 并导出 `permContext`；在 `commands` 落地 `defineCommandContext`、`defineCommands.plugin`、`CommandsService`、`selectCommandExports` 与 `testing/driver-scope.ts`；同步更新本包单测、type-probes 与 `installed/*.smoke.mjs`。
3. **官方插件与下游工具**：同步更新 `plugins/package-manager`、`plugins/permissions/tests/fixtures/permission-host`、`packages/cli` 与 `packages/rolldown/tests/published-permissions.test.ts`（确认 `Perm` 实例键集合为 `['access', 'can', 'register']` 且无 `@pluxel/commands` 依赖）。同步核查并记录 `local-projects/` 中受影响的调用点。
4. **文档同步**：更新 `docs/plugins/permissions.md`、`docs/plugin-development/commands.md`、`docs/plugin-development/testing.md`、`docs/plugin-development/better-result.md`、`engineering/COMMANDS.md`、`packages/services/README.md`、`packages/commands/README.md`，并在落地完成后将本提案迁入归档或并入领域页。
5. **整仓验证**：依次验证受影响包单测、类型探针、独立打包 smoke 测试与 `vp run verify`。
