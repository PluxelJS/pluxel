# Commands 归包、去 Fork 化与 Permissions/Commands API 精炼

2026-12-09 归档。当前契约见 [Commands](../COMMANDS.md) 和 [权限指南](../../docs/plugins/permissions.md)。

本文是在静态命令 SDK、跨进程 `CommandDomainError` 与 `ScopeKey` 收敛落地之后的第二轮定稿提案。目标是将 Commands 与 Permissions 的公开面压缩到**最小正交集合**：消除包分裂、高相似符号、双轨句柄、非标准包装与插件 fork 复杂度，用可组合的 `commandSpec` + 嵌套子命令树支持 Plugin 与 `PluginPart` 多次增量补实现，同时保持契约显式可读、零暗中回退。

---

## 一、包架构：Commands 归回 `@pluxel/commands`，移除 `@pluxel/services/commands`

### 决策依据

- **不放入 `@pluxel/core`**：[`packages/core/package.json`](../../packages/core/package.json) 迄今保持零具体 Schema 库依赖（仅依赖 `@standard-schema/spec` 纯类型协议，`valibot` 也在 `devDependencies`）。把 `@pluxel/commands` 塞进 Core 会首次硬绑 `@sinclair/typebox`，并把高频演进的 RPC/CLI/MCP 协议耦合到 Core 版本号上。
- **不保留 `@pluxel/services/commands`**：对齐仓内已有先例 [`@pluxel/workbench`](../../packages/workbench/tsdown.config.ts)（独立重领域包自带宿主接入入口与 `./control`，`@pluxel/services/preset` 仅做装配引用），将 Pluxel 集成归回 `@pluxel/commands` 可在一个包内闭环，并消灭全部跨包胶水。
- **不需要 peer `@pluxel/host`**：[`packages/host/src/services.ts`](../../packages/host/src/services.ts#L29-L95) 中 `HostService` 是无 brand 的纯结构接口，且 `planHostServices` 会自动执行 `defineHostService`；`commands()` 仅使用 `@pluxel/core` / `@pluxel/core/host` 的 `RootContext`、`installOwnerViewService` 与 `CorePluginLifecycleHooks`，返回冻结结构对象即可兼容 `createHost` 与纯 Core 嵌入者。

### 目标包依赖拓扑（严格无环）

```text
@pluxel/core          （零 TypeBox、零 Commands；新增 ~70 行零依赖 defineCallContext）
   ↓
@pluxel/host          （不依赖 commands）
   ↓
@pluxel/rolldown      （不依赖 commands）
   ↓
@pluxel/commands      （optional peer 仅 @pluxel/core、capnweb；零 @pluxel/host 依赖）
   ├── .              独立无宿主命令内核（defineCommand, Result, 错误类）—— 零 Core 依赖
   ├── ./argv         独立 CLI 路由 —— 零 Core 依赖
   ├── ./typebox      JSON-safe TypeBox Type 及类型 —— 零 Core 依赖
   ├── ./capnweb      Cap’n Web 端点、客户端错误解码、远程 CLI —— 零 Core 依赖
   ├── ./mcp          MCP 工具投影 —— 零 Core 依赖
   ├── ./sdk          manifest 校验与 diff —— 零 Core 依赖
   ├── ./pluxel       Pluxel 插件、静态 API 与 Host 服务的唯一入口（仅依赖 optional peer @pluxel/core）
   └── ./control      Commands 服务控制材料（createServiceBuildPlugin 生成）
   ↓
@pluxel/services      （移除 ./commands、移除 internal/call-context、移除 tsdown treeshake hack）
   ├── ./permissions  使用 @pluxel/core 的 defineCallContext 构造 permContext（天然零 commands 依赖）
   └── ./preset       从 @pluxel/commands/pluxel 导入 commands()（与 @pluxel/workbench/service 对称）
```

### 同步消灭的跨包胶水

1. **删除 `@pluxel/commands/internal` 公开子入口**：全仓仅原 `packages/services/src/commands/*` 引用它；合并进 `@pluxel/commands` 后，[`static-api.ts`](../../packages/commands/src/static-api.ts) 的跨包 `Symbol.for('@pluxel/commands/...')` 握手降为包内私有模块。
2. **删除 [`packages/services/tsdown.config.ts`](../../packages/services/tsdown.config.ts) 两处 hack**：移除 `delete exports['./internal/call-context']` 与防 `.d.ts` 污染 Permissions 的 `treeshake.moduleSideEffects`。
3. **`defineCallContext` 归位 `@pluxel/core` 根入口并回归单括号**：原 `call-context.ts` 仅 70 行、零运行时外部依赖，从 `@pluxel/core` 导出单括号 `defineCallContext<T, const Name extends string = string>(name: Name, options?)`（消灭反直觉的 `()()` 双括号；内部 `isCallContextKey` / `readCallContextEntry` 放 `@pluxel/core/internal`），`@pluxel/commands/pluxel` 同步重导出。`CallContextKey<T, Name>` 对 `T` 保持不变性（invariant），防止子类型键误匹配父类型键；常规调用直接写 `defineCallContext<Perm.Context>('permissions.context', ...)`，仅需在编译期区分两个同为裸 `string` 类型的上下文键时才补写第二个类型参数 `<string, 'request.id'>`。

---

## 二、Commands 彻底去 Fork 化

插件级 fork（`forkable: true`）在 Commands 链路里引入了与实际收益不成比例的复杂度，且与 [Plugin fork 的取舍](../proposals/REMOVE_PLUGIN_FORKS.md) 的收缩方向冲突。多区域、多连接、多账号等场景直接放在业务 `input` 中表达（参考 Redis/S3 目录模式），不把 fork 路由渗入命令协议。

本轮从 Commands 全链路移除所有 fork 概念，并将目录地址统一收敛到 `PluginDefinitionAddress`（与 `Permissions` 一致，不再暴露 `PluginNodeAddress`）：

- **静态声明与目录**：移除 `CommandDef.on(nodeAddress)` 与 `selectedNode`；`CommandTarget`、`HostCommandDescriptor`、`CommandInvocationEvent` 均使用 `definition: PluginDefinitionAddress`；每个插件定义拥有唯一的命令名空间（Core 尚未全局移除 fork 前，Commands 目录在 `register()` 时拒绝非默认 fork 节点，并按 `pluginDefinitionIndexKey(definition)` 索引）。
- **静态 API**：移除 `commandForkGroup`；`defineCommandApi` 不存在函数型 fork 分组。
- **Cap’n Web 端点与类型**：移除 `CommandApiGroup` 的 `fork` 布尔分支、`CapnwebApi` 的 `(forkId: string) => ...` 分支、`CommandEndpointMember.forkId`、`Root.prototype` 的方法/getter 双分支。
- **清单、CLI、MCP 与 SDK**：移除 `commands.json` 中的 `fork` 字段、移除 `pluxel cmd --fork` 与 `remote-cli` 的 `forkId` 选项、移除 `mcp.ts` 的 `{ forkId, input }` 包装层、移除 `sdk-types.ts` 中的 fork 函数推导分支。

---

## 三、TypeBox 表面精炼与显式契约原则

1. **删除自定义 `obj` / `openObj` 包装**：[`packages/commands/src/schema.ts`](../../packages/commands/src/schema.ts#L140-L148) 的 `compileSchema` 本身已将省略 `additionalProperties` 的 `Type.Object(...)` 规范化为 `additionalProperties: false`。统一回归原生 TypeBox 写法 `Type.Object(...)`（需要开放字段写 `Type.Object(..., { additionalProperties: true })`），零自定义缩写。
2. **保留并补全 JSON-safe `Type` 词汇表**：`@pluxel/commands/typebox` 继续导出受限的 `JsonTypeBuilder` `Type`（编译期拦住 `Date`、`BigInt`、`Function`、`RegExp`、`Symbol` 等非 JSON 类型），并补齐其漏掉的常用合法 JSON 构造器，与 [`wire-schema.ts`](../../packages/commands/src/wire-schema.ts) 1:1 对齐：
   - 直接补齐：`Type.Composite`、`Type.KeyOf`、`Type.Exclude`、`Type.Extract`；
   - 支持 **`Type.Record(Type.String(), valueSchema)`**：在 `schema.ts` 规范化阶段将 TypeBox 为 `Type.String()` 键生成的 `patternProperties['^(.*)$']` 归一为标准 `additionalProperties: valueSchema`，使字典 schema 在校验、manifest 与 Cap’n Web TS 推导中端到端工作。
3. **保持 `input` 与 `output` 显式必填，不做隐式省略或自动回退**：无参命令显式写 `input: Type.Object({})`，无返回值命令显式写 `output: Type.Null()` 并返回 `Result.ok(null)`。契约一眼可读，进程内 `Result`、wire JSON 与 Cap’n Web 返回类型完全一致，零暗中转换。

---

## 四、`commandSpec` 可组合契约、嵌套子命令树与 `PluginPart` 多次补实现

Permissions 属于纯静态元数据声明，一次性 `definePerm.plugin` + 一次性 `perm.register` 是最优解；而 Commands 本质上还要补实现，且大插件的业务能力天然按模块与 `PluginPart` 拆分。

### 1. 用 `commandSpec(...)` 定义纯规格叶子，普通对象任意组合嵌套

区分两个清晰概念：

- **`commandSpec({ description, input, output, context?, errors?, cli?, annotations? })`** → `CommandSpec`：尚未归属插件、尚未绑定实现的**纯命令规格叶子**。创建期立即校验非空 `description`、合法 `context` 映射不与保留字段冲突、合法 `errors` 类且不占用内置保留 `_tag`（如 `InputValidationError`、`ForbiddenError`、`CommandDomainError` 等）。
- **`definePluginCommands(Owner, tree)`** → `CommandGroup` / `CommandDef`：将任意嵌套的 `CommandSpec` 树归属到具体 `Plugin` 类并生成规范路径 ID（以 `.` 拼接，如 `status`、`users.list`、`users.ban`）。树属性名禁止包含 `.` 与空白（层级一律用真实嵌套对象表达，保证规范 ID 与嵌套路径 1:1 唯一对应，杜绝 `{ 'users.ban': ... }` 与 `{ users: { ban: ... } }` 冲突）。

这一拆分的直接收益：

- **零 `as const satisfies` 自觉魔法**：写 `commandSpec(...)` 当下即获完整补全、`cli` 键名检查与精准报错，普通对象 `{ users: userCommandSpecs, roles: roleCommandSpecs }` 直接嵌套组合；
- **叶子与分组 100% 无歧义**：依靠 `CommandSpec` 内部 brand 区分叶子与子分组，哪怕子命令本身命名为 `input`、`output`、`description` 或 `dispose` 也完全合法；
- **零循环引用 & 可跨插件复用**：子文件 / `PluginPart` 文件写 `commandSpec(...)` 完全不依赖宿主 `Plugin` 类；同一份 `healthCommandSpecs` 可同时挂到多个插件下，各自获得独立插件归属。

### 2. Plugin 与 `PluginPart` 多次增量注册实现

同一插件可按模块多次调用 `definePluginCommands(Owner, ...)`，也可在 `Plugin.init()` 和各个 `PluginPart.init()` 中分批多次调用 `this.ctx.service(Commands).register(...)`（节点内重复命令 ID 在注册期 fail-fast）：

- **专属 `PluginPart` 或宿主 `Plugin`（最常用）**：直接绑定已归属的整棵树、子树或单条 `CommandDef`：
  - `commands.register(adminCommands, { status, users: { list, ban }, roles: { create } })`
  - `UsersPart.init()`：`commands.register(adminCommands.users, { list, ban })`（仅在 `init()` 运行期读取 `adminCommands`，ESM 顶层零 TDZ）
  - 条件注册：`if (cfg.allowBan) commands.register(adminCommands.users.ban, ...)`
- **跨插件可复用的通用 `PluginPart`（完全不依赖宿主 Plugin 类）**：可直接在自身 `init()` 中绑定自己的纯 `CommandSpec` 树并显式声明分组前缀：
  - `HealthPart.init()`：`this.ctx.service(Commands).register(healthCommandSpecs, { ping: () => Result.ok('pong') }, { prefix: 'health' })`
  - 宿主插件在 `definePluginCommands(AdminPlugin, { health: healthCommandSpecs })` 中引用同一份 `healthCommandSpecs`；`CommandDirectory` 按 `(definition, name)` 查找并核对底层 `CommandSpec` 实例身份——外部通过 `adminCommands.health.ping` 或 Cap’n Web 即可无缝命中，HMR 换代修改 spec 后旧引用自动返回 `PublicationGoneError`。
- **`register(...)` 统一返回纯净的 `Disposable`**：
  - 不再把命令句柄与 `dispose()` 混在同一个对象上，彻底解除 `'dispose'` 保留字限制；
  - 消灭 `handle.execute` 与 `commands.execute(def)` 的双调用入口（进程内命令调度统一走 `commands.execute(def, input, call?)`，插件内部协作直接调实例方法）；
  - 常规随插件同生死的注册在插件停止时自动随代际撤回，无需强制在 `init()` 中 `return`；仅需运行期提前撤回时持有该 `Disposable`。

### 3. 嵌套子命令树与统一 `path` 贯通 `defineCommandApi`、Cap’n Web、CLI 与 MCP

- **`defineCommandApi` 支持任意嵌套树（含根级叶子）**：不再锁死两层 `group.method`，可直接写 `defineCommandApi({ ping: appCommands.ping, admin: adminCommands })` 或挑出子树重组 `{ users: adminCommands.users }`；
- **Cap’n Web**：每层分组都是轻量 `RpcTarget`，直接 `await api.admin.users.ban({ id })`（支持 `using users = api.admin.users` 与 pipelining），`CommandEndpointMember` 统一为 `{ readonly path: readonly string[] }`；
- **清单与远程 CLI / MCP**：`commands.json`（沿用尚未发布的 `schemaVersion: 4`）条目、`CommandShortcut` 与 `CommandExportChange` 全部以非空 `path: readonly string[]` 取代 `group` + `method`（`contractHash` 涵盖 `path`、wire schema 与 `requiredContexts`）；远程 CLI 规范路径即 `path`（`pluxel cmd admin users ban --id 42`），离线首词保留 `path[0]`；MCP 工具名归一为 `path.join('_')` 形态；`sdk-types.ts` 递归渲染嵌套 `AppCommands` 与 `AppCommandErrors`。

---

## 五、消除高相似符号与 Permissions 最后一道双轨

### 1. Commands 表面收口

- **只保留 `Commands`**：移除冗余公开类型别名 `CommandsService`，全仓统一以 `Commands` 同时作为服务 Token 与实例类型（与 `Perm`、`Workbench` 一致）。
- **插件侧彻底隔绝独立包根入口 `@pluxel/commands`**：插件所需命令错误类与 `defineCallContext` 全部从 `@pluxel/commands/pluxel` 导出，`Result` 与 `TaggedError` 统一从 `@pluxel/core/better-result` 导入；独立无宿主 `defineCommand` 与 `createArgvRouter` 彻底撤出 `docs/plugin-development/commands.md`，归位 `packages/commands/README.md`。
- **改善静态缺键 TS 诊断**：`context.ts` 中漏传必需上下文（或复用上下文数组未加 `as const`）时，不再产出无意义的 `not assignable to never`，改为具名诊断提示类型（直接标出缺失上下文键名及 `as const` 提示）。

### 2. Permissions 移除 `Perm.Handle`

上一轮已移除 `ScopeKey`，本轮同步移除 `Perm.Handle`，彻底消除本插件（`this.actions.*`）与跨插件/管理台（`reportPerms.actions.*`）的最后一道双轨：

- `perm.register(declaration): void`——仅将静态声明登记到当前代际，不再返回句柄映射；
- 删掉 `Perm.Handle`、`ActionHandles`、`ActionHandle`、`handleBrand` 与 `directory.ts` 中的 `#canOwnHandle` 平行分支；
- `Perm.can`、`Perm.Access`、跨插件检查、管理台与策略编排**全部统一只接受静态 `ActionDef`**（`reportPerms.actions.xxx`）与静态 `ScopeDef`（`reportPerms.scopes.xxx`）；
- 本插件停止时 `this.perm` 因 `owner.lifetime.closed` 立即返回 `false`；目标插件停止时其动作从 committed catalog 撤回并返回 `false`，重启后静态 `ActionDef` 自动对接新代际（与 `Commands.execute(def)` 行为一致）。

---

## 六、最终代码形态与入口总表

### 多 Part 插件示例（纯 `commandSpec` 拆分 + `PluginPart` 自补实现 + 零双轨）

```ts
// users-part.ts（纯 commandSpec + PluginPart 自身补实现，不依赖 AdminPlugin 顶层求值）
import { PluginPart } from '@pluxel/core'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { Commands, commandSpec } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'
import { ForbiddenError, Perm, permContext } from '@pluxel/services/permissions'
import { adminPerms } from './admin'

export class UserNotFound extends TaggedError('UserNotFound')<{
	readonly id: string
	readonly message: string
}> {}

export const userCommandSpecs = {
	list: commandSpec({
		description: '列出用户',
		input: Type.Object({}),
		output: Type.Array(Type.String()),
	}),
	ban: commandSpec({
		description: '封禁用户',
		input: Type.Object({ id: Type.String() }),
		output: Type.Null(),
		context: { caller: permContext },
		errors: [UserNotFound],
	}),
}

export class UsersPart extends PluginPart {
	private readonly perm = this.ctx.service(Perm)

	protected override init() {
		this.ctx.service(Commands).register(
			userCommandSpecs,
			{
				list: () => Result.ok(['alice', 'bob']),
				ban: ({ id }, ctx) => this.banUser(id, ctx.caller),
			},
			{ prefix: 'users' },
		)
	}

	async banUser(id: string, caller: Perm.Context) {
		const allowed = await this.perm.can(adminPerms.actions.banUser, caller)
		if (!allowed) return Result.err(new ForbiddenError({ message: '无权封禁用户' }))
		if (id === 'missing') return Result.err(new UserNotFound({ id, message: '用户不存在' }))
		return Result.ok(null)
	}
}
```

```ts
// admin.ts（宿主插件组合 Part 与嵌套命令树）
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result } from '@pluxel/core/better-result'
import { Commands, commandSpec, definePluginCommands } from '@pluxel/commands/pluxel'
import { Type } from '@pluxel/commands/typebox'
import { definePerm, Perm } from '@pluxel/services/permissions'
import { userCommandSpecs, UsersPart } from './users-part'

@Plugin()
export class AdminPlugin extends BasePlugin {
	readonly users = this.parts.use(UsersPart)
	private readonly perm = this.ctx.service(Perm)

	protected override init() {
		this.perm.register(adminPerms)
		this.ctx.service(Commands).register(adminCommands.status, () => Result.ok({ ready: true }))
	}
}

export const adminPerms = definePerm.plugin(AdminPlugin, {
	actions: {
		banUser: {
			label: '封禁用户',
			description: '封禁指定用户',
			defaultEffect: 'deny',
		},
	},
})

export const adminCommands = definePluginCommands(AdminPlugin, {
	status: commandSpec({
		description: '查看管理服务状态',
		input: Type.Object({}),
		output: Type.Object({ ready: Type.Boolean() }),
	}),
	users: userCommandSpecs,
})
```

### 应用静态 API、Host 装配与 Cap’n Web 端点

```ts
// app-api.ts（支持嵌套树，零 fork 包装）
import { defineCommandApi } from '@pluxel/commands/pluxel'
import { adminCommands } from './admin'

export const appApi = defineCommandApi({
	admin: adminCommands,
})

// 客户端：await api.admin.users.ban({ id: 'alice' })
// CLI：pluxel cmd admin users ban --id alice
```

### 唯一入口全景表

| 场景                    | 唯一入口                                     | 核心 API                                                                                                                                                  |
| ----------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core 基础与可信上下文   | `@pluxel/core`、`@pluxel/core/better-result` | `BasePlugin`、`Plugin`、`Result`、`TaggedError`、`defineCallContext`                                                                                      |
| Permissions             | `@pluxel/services/permissions`               | `definePerm`（`.plugin` / `.rootScope` / `.subject`）、`Perm`（`register/can/access`）、`permissions()`、`createContext`、`permContext`、`ForbiddenError` |
| Pluxel 插件与 Host 命令 | `@pluxel/commands/pluxel`                    | `commandSpec`、`definePluginCommands`、`Commands`（token+类型）、`commands()`、`defineCommandApi`、命令错误类、`defineCallContext`                        |
| Schema                  | `@pluxel/commands/typebox`                   | JSON-safe `Type`（含 `Object`、`Record`、`Composite`、`KeyOf`、`Exclude`、`Extract` 等）                                                                  |
| Cap’n Web RPC / 客户端  | `@pluxel/commands/capnweb`                   | `createCommandEndpoint`、`CapnwebApi`、`CapnwebCommandErrors`、`readCommandFailure`、`createRemoteCommandCli`                                             |
| Agent 控制脚本          | `@pluxel/commands/control`                   | `Commands`（与 `@pluxel/workbench/control` 对称）                                                                                                         |
| 独立无宿主 CLI / Chimel | `@pluxel/commands` + `/argv`                 | `defineCommand`、`createArgvRouter`（仅留在 `packages/commands/README.md`，移出插件开发指南）                                                             |

---

## 七、随本轮修复的 4 处实现细节

1. **`ForbiddenError.is` / `DependencyError.is` 对显式 `retryable: undefined` 失配**：[`packages/services/src/permissions/errors.ts`](../../packages/services/src/permissions/errors.ts#L23) 与 [`packages/commands/src/failures.ts`](../../packages/commands/src/failures.ts#L71) 统一改为 `value.retryable === undefined || typeof value.retryable === 'boolean'`。
2. **`sdk-types.ts` 渲染 `boolean`**：[`packages/rolldown/src/commands/sdk-types.ts`](../../packages/rolldown/src/commands/sdk-types.ts#L357) 在 `type.isUnionType()` 前先判断 `Boolean(type.flags & TypeFlags.Boolean)` 输出 `'boolean'`，避免生成 `(false | true)`。
3. **`sdk.ts` 子进程求值超时**：[`packages/rolldown/src/commands/sdk.ts`](../../packages/rolldown/src/commands/sdk.ts#L166) 为 `exec` 增加 15s 超时并在超时时诊断“契约入口存在未退出副作用或挂起句柄”。
4. **`capnweb.ts` `#visibleDigest` 失败清缓存**：[`packages/commands/src/adapters/capnweb.ts`](../../packages/commands/src/adapters/capnweb.ts#L151) 计算失败时重置 `this.#visibleDigest = undefined`，避免长连接会话永久缓存 rejected Promise。

---

## 八、移除清单与验收矩阵

### 明确移除

- `packages/services/src/commands.ts`、`packages/services/src/commands/`、`packages/services/src/internal/call-context.ts` 及 `services/tsdown.config.ts` 中对应的 exports 删除与 treeshake hack
- `@pluxel/commands/internal` 公开子入口与 `Symbol.for('@pluxel/commands/...')` 跨包协议
- `@pluxel/commands/typebox` 中的 `obj` 与 `openObj`
- `defineCommands`（单方法壳）、`CommandsService`（冗余类型别名）、`HostCommandRegistration.execute`（注册返回值回归纯 `Disposable`）
- `commandForkGroup`、`CommandDef.on()`、manifest `fork` 字段、`CommandEndpointMember.forkId`、`pluxel cmd --fork`、`remote-cli` `forkId` 选项与 MCP `{ forkId, input }` 包装
- `Perm.Handle`、`ActionHandles`、`ActionHandle`、`handleBrand` 与 `#canOwnHandle` 平行分支
- `docs/plugin-development/commands.md` 中的独立 `defineCommand` 章节（独立用法归位 `packages/commands/README.md`）

### 验收矩阵

| 验收维度                           | 具体验证动作                                                                                                                                                                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 独立包隔离                         | `packages/commands/tests/protocol-entries.test.ts` 验证 `.` / `/argv` / `/capnweb` / `/mcp` / `/sdk` / `/typebox` 零 `@pluxel/core` 加载                                                                                                                                                                 |
| 零 `@pluxel/host` peer             | `packages/commands/package.json` 不含 `@pluxel/host` peer；`commands()` 可同时传入 `createHost` 与纯 Core `createCoreContextHost`                                                                                                                                                                        |
| Permissions 独立性                 | [`published-permissions.test.ts`](../../packages/rolldown/tests/published-permissions.test.ts) 通过，零 `@pluxel/commands` 依赖与构建 hack                                                                                                                                                               |
| TypeBox 与显式契约                 | 删除 `obj`/`openObj` 后原生 `Type.Object(...)` 默认严格；`Type.Record(Type.String(), V)` 与 `Type.Composite` 贯通校验、manifest 与 SDK；缺少 `input` 或 `output` 静态及运行时拒绝                                                                                                                        |
| `commandSpec` 与 `PluginPart` 组合 | `commandSpec` 早检保留错误 `_tag` 与配置非法项；专属 Part 绑定 `adminCommands.users` 与可复用 Part 绑定 `register(userCommandSpecs, handlers, { prefix: 'users' })` 均被 `execute(adminCommands.users.ban, ...)` 正确命中且换代返回 `PublicationGoneError`；`dispose`/`input`/`description` 作命令名合法 |
| 嵌套子树端到端                     | Cap’n Web 多层分组调用、CLI 多级子命令、MCP 投影与构建 SDK 端到端全绿                                                                                                                                                                                                                                    |
| 去 Fork 化                         | 全链路无 fork 分支；非默认 fork 节点注册命令明确拒绝                                                                                                                                                                                                                                                     |
| Control 材料                       | `@pluxel/commands/control` 由 `createServiceBuildPlugin` 产出，Agent Script 可借用 `Commands` 并通过摘要校验                                                                                                                                                                                             |
| 类型诊断与细节修复                 | `defineCallContext` 单括号工作；静态缺上下文与未加 `as const` 给出具名 TS 诊断；`ForbiddenError.is` 接受 `retryable: undefined`；`Type.Boolean()` 生成 `boolean`；求值超时与 `#visibleDigest` 重试有单测覆盖                                                                                             |
| 无 `Perm.Handle` 回归              | `perm.register(decl)` 返回 `void`；停止返回 `false`、重启自动接新代际；全部权限服务与 `plugins/permissions` 测试通过                                                                                                                                                                                     |
| 旧符号清零                         | 全仓（除 `records/`、`proposals/`）零 `@pluxel/services/commands`、`@pluxel/commands/internal`、`defineCommands.plugin`、`commandForkGroup`、`CommandsService`、`Perm.Handle`、`obj`/`openObj` 残留                                                                                                      |
