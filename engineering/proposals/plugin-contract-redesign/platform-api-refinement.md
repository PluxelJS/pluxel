# 全平台公开 API 统一与提纯提案

本提案是 [Plugin 作者面、引用契约与平台 API 重构](README.md) 的跨包平台层设计：以同一套设计准则（契约可读、阶段与访问权诚实、消除易对调位置参数与零语义别名、统一现代清理与取消协议、公开入口自洽最小化）审视全仓 10 个核心公开包，集中收口全平台各层的结构性 API 裂缝。

插件内部作者面见 [作者面与声明契约](authoring-surface.md)；外部目标引用、fork 与地址契约见 [目标引用与地址契约](target-and-address.md)。所有条目均标注所属落地波次（Wave 1 与核心 ABI 同步切换；Wave 2 在同一大版本发版前按包推进）。

---

## 1. `@pluxel/context` 与 `@pluxel/core` 内建设施

### 1.1 `ServiceAccess` 全链路编译期闭合（Wave 1）

- **现状缺陷**：
  - [kernel.ts](../../../packages/context/src/kernel.ts#L59-L75) 的 `Context.service(definition)` 对 `'root'` 与 `'owner'` 做了编译期守卫，但 `Context.service(ref: ServiceRef<T>)` 遗漏了 `ROOT_CONTEXT_TYPE` 守卫，且 [services/definition.ts](../../../packages/core/src/services/definition.ts#L34) 的 `defineServiceRef<T>()` 将 `access` 丢弃为宽类型 `ServiceAccess`——导致 `pluginCtx.service(defineServiceRef<WorkbenchHost>())` 与 `rootCtx.service(defineServiceRef<Workbench>())` 编译通过，拖到运行期才抛 `ContextServiceAccessError`。
  - [kernel.ts](../../../packages/context/src/kernel.ts#L221-L238) 的 `installRootService` 允许传入 `access: 'owner'`，`installScopeService` / `installOwnerViewService` 允许传入 `access: 'root'`，同样拖到运行期报错（第 247 行）。
- **最终设计**：
  - `defineServiceRef<T>()` 保留服务声明上的 `ServiceAccess`；`Context.service(ref)` 补齐与 `ServiceDefinition` 完全对称的 `'all'` / `'root'` / `'owner'` 三分支守卫；
  - `installRootService` 收紧 `ServiceDefinition<T, 'all' | 'root'>`；`installScopeService` 与 `installOwnerViewService` 收紧 `A extends 'all' | 'owner'`。

### 1.2 统一 TC39 资源清理与 `AbortSignal` 取消协议（Wave 1）

- **现状缺陷**：
  - 全仓虽锁定 Node `>=26`，却并存 4 套不互通的清理协议：[EffectsService.ts](../../../packages/core/src/services/effects/EffectsService.ts#L8) 的 `DisposableLike` 与 [BasePlugin.ts](../../../packages/core/src/plugins/composition/BasePlugin.ts#L91) 的 `PluginCleanup` 拒绝标准 TC39 `Disposable` / `AsyncDisposable`；[owner-invocations.ts](../../../packages/core/src/internal/owner-invocations.ts#L4-L7) 的 `OwnerInvocationLease` 与 [vault/types.ts](../../../packages/core/src/vault/types.ts#L131-L139) 的 `VaultSubscription` / `VaultPrefixSubscription` 缺少 `[Symbol.dispose]()`；[watch.ts](../../../packages/workbench/src/workbench/watch.ts#L9) 的 `createWorkbenchWatch` 拒绝 `() => void`；[local-entry.ts](../../../packages/workbench/src/local-entry.ts#L45) 的 `WorkbenchOpenedLocalEntry` 与 [fixtures.ts](../../../packages/test/src/fixtures.ts#L297) 的 `TestFixture` 又只有 Symbol 没有具名 `.dispose()`/`.close()`。
  - [keyed-reconciler.ts](../../../packages/core/src/plugins/keyed-reconciler.ts#L60-L65) 的 `reconcile()` / `retry()` 不接受 `AbortSignal`，迫使 [S3Plugin](../../../plugins/storage/src/s3.ts#L264-L273) 与 [RedisPlugin](../../../plugins/redis/src/client.ts#L192-L201) 复制粘贴完全相同的 12 行 `cancel` 监听样板。
- **最终设计**：
  - `DisposableLike` 扩展为兼容 `{ dispose(): void | Promise<void> } | Disposable | AsyncDisposable`（`Effects.own` 与 `init()` 返回清理同步生效）；
  - `OwnerInvocationLease`、`VaultSubscription`、`VaultPrefixSubscription` 补齐 `[Symbol.dispose]()`；
  - `KeyedReconciler.reconcile(desired, options?: { signal?: AbortSignal })` 与 `retry(id, options?: { signal?: AbortSignal })` 原生支持取消，插件启动缩减为单行 `await this.buckets.reconcile(this.config.buckets, { signal: init.signal })`。

### 1.3 `Vault`、`State`、`Logging` 与根导出提纯（Wave 2）

- **Vault**（[vault/types.ts](../../../packages/core/src/vault/types.ts#L131-L214)、[vault/archive.ts](../../../packages/core/src/vault/archive.ts#L121-L227)）：
  - `VaultBlobsHandle.list()` 返回 frozen `Promise<readonly string[]>`（对齐 `VaultKvHandle.keys()`）；
  - `VaultAdmin.generateVaultDeployKey` 简名为 `generateDeployKey`（去掉冗余 `Vault` 前缀）；
  - `sealVault` / `inspectVaultRelease` 补齐 `VaultOperationOptions`（`signal`）；
  - 导出 `VaultErrorCode`，并在 `VaultKvHandle.get<T>` 注释信任边界（推荐 `read(key, schema)`，并评估在 `VaultKvTransaction` 补 `tx.read`）。
- **State**（[state/types.ts](../../../packages/core/src/state/types.ts#L14-L38)、[state/service.ts](../../../packages/core/src/state/service.ts#L103-L105)）：
  - `StateService.open()` / `flush()` 补齐 `{ signal?: AbortSignal }`；
  - `OpenStateOptions.durable` 放宽为 `boolean`（对齐 `FsRequirement.durable` 与 `VaultConfig.durable`）；
  - `StateRuntime.assertOpen()` 改为抛 `StateError('closed', ...)`；导出 `StateErrorCode`。
- **Logging**（[logging/index.ts](../../../packages/core/src/logging/index.ts#L22-L52)、[logging/policy.ts](../../../packages/core/src/logging/policy.ts#L157-L162)）：
  - 补导被公开签名引用的 `PluginLogPolicyOverride` 与洁净的 `RuntimeLogSinkConfig`（剔除 `@internal registry`）；
  - `RuntimePluginLogPolicy.assertRevision` 抛出带稳定 `code` 的错误类。

---

## 2. `@pluxel/host` 与 `@pluxel/host-vite`

### 2.1 `PluginHost` 阶段诚实化、`host.deployment` 与 `host.policy` 收口（Wave 2）

1. **只读查询绝不静默启动 Host，预启动变更明确 fail-fast**：
   - [host.ts](../../../packages/host/src/host.ts#L386-L541) 当前在 `status()`、`policy.get()`、`config.get()`、`config.validate()`、`previewPendingDeployment()` 中隐式调用 `await startHost()`，违背 `createHost` 与 `prepare()` 的阶段边界；
   - 改为严格区分 `pre-start` 与 `started`：只读查询（`status` / `catalog` / `policy.get` / `config.get` / `config.validate` / `deployment.status` / `deployment.previewPendingDeployment`）读取已准备的初始状态，**绝不触发隐式启动**；在 `host.start()` 完成之前调用运行期变更或节点控制方法（`startNode` / `stopNode` / `restartNode` / `updateCatalog` / `config.patch|apply|reset` / `policy.patch|reset|set*` / `forks.*` / `deployment.reload`）明确 fail-fast 报错提示先执行 `host.start()`；`host.catalog()` 同步校验 `assertOpen()`。
2. **统一 `host.deployment` 对齐 `sdk.deployment`**：
   - 将操作整份 `pluxel.yaml`（含 config + policy 且抛错）的 `status`、`previewPendingDeployment`、`reload` 从 `host.config`（[config.ts](../../../packages/host/src/config.ts#L144-L150)）迁移至 **`host.deployment`**，与 [sdk-types.ts](../../../packages/host/src/agent/sdk-types.ts#L179-L187) 的 `sdk.deployment` 100% 对称；
   - 统一 `reload` 参数形状，并修复 [sdk.ts](../../../packages/host/src/agent/sdk.ts#L721) 与 `sdk-types.ts` 中 `status` 的签名漂移。
3. **收口 `PluginHost` 顶层双策略契约与 4 参对调陷阱**：
   - 移除 `PluginHost` 顶层抛出式 `setAutoStart`、`setProviderDefault`、`setDependencyOverride(consumer, requirement, provider, options)`（第 1 与第 3 参同型极易对调，且抛出的 `HostPolicyRevisionConflictError` / `HostPolicyReadOnlyError` 未从公开入口导出）；
   - 统一收归 **`host.policy`** 具名对象方法并返回同一 `HostPolicyResult` 契约：
     - `host.policy.setAutoStart({ node, autoStart }, options?)`
     - `host.policy.setProviderDefault({ token, provider }, options?)`
     - `host.policy.setDependencyOverride({ consumer, token, provider }, options?)`
4. **修补被静默忽略的选项与塌缩结果类型**：
   - [policy-management.ts](../../../packages/host/src/policy-management.ts#L52) 的 `HostPolicy.get` 与 [config.ts](../../../packages/host/src/config.ts#L165-L169) 的 `HostPluginConfig.apply` 收窄为 `Pick<HostOperationOptions, 'signal'>`（不再接受并静默忽略 `expectedManagedRevision`）；
   - [forks.ts](../../../packages/host/src/forks.ts#L47-L128) 将 3 种冲突拆分为 `policy_revision_conflict`（带 `managedRevision`）、`config_revision_conflict`（带 `managedRevision`）与 `fork_config_mismatch`，结果类型全部 `Readonly`；
   - `HostPolicyResult` 的 `ok: true` 收窄 `persistence` 排除 `'unknown'`；`HostPluginConfigResultOk` 按 `application: 'saved-not-applied'` 做 discriminated union；`HostPluginStatusOverview` 改为 `Readonly` 并补 `catalogRevision` / `policyRevision`；
   - `PluginHost` 异步生命周期方法（`start` / `status` / `updateCatalog` / `startNode` / `stopNode` / `restartNode`）统一补齐 `{ signal?: AbortSignal }`。

### 2.2 应用装配、绑定与多平台启动器统一（Wave 1 + Wave 2）

- **消灭零语义别名与命名倒挂**（Wave 2）：
  - 全平台统一导出 **`defineApplication`** 与 **`plugin`**（`@pluxel/host/application` / `/embedded` / `/cloudflare` 按平台导出禁止 `fromFile` 的重载，移除 `portablePlugin`、`defineHostApplication`、`definePortableApplication` 别名）；
  - 统一类型名：工厂函数为 `HostApplicationFactory` / `PortableApplicationFactory`，声明对象为 `HostApplication` / `PortableApplication`；
  - `defineApplication<TBindings>()` 补全 `TBindings` 泛型透传，并将 [HostStartupContext.env](../../../packages/host/src/node-application.ts#L39) 接通 `HostEnvironmentVariables` 扩充；
  - `document?: false | HostDocumentOptions` 改为自解释字面量 **`document?: 'session' | HostDocumentOptions`**；
  - `pluginNodes` 更名为 **`externalPlugins`**（Wave 1，与 `plugins` 形成本地固定 vs 外部动态清晰对称）；
  - Cloudflare 同步惰性入口 `createWorkerHost` 改名为 **`createWorkerApp`**（避免与 Node/Embedded 异步未启动的 `createHost` 语义倒挂）；`startHost` 允许 `{ env?, root?, mode?, bindings? }`；`runHostApplication` 改为对象入参 `{ entry, startup, sharedPackages?, signal? }` 对齐 `runViteApplication`；`WorkerHost.updateCatalog` 保护可选 `options` 并统一 `onGraphCommitted` 校验。
- **策略与绑定精进**（Wave 1 + Wave 2）：
  - **移除 fork 静默继承默认节点 `config`**（Wave 1，[node-declarations.ts](../../../packages/host/src/node-declarations.ts#L283)）：显式共享用 `config: [shared, override]`，消除凭据隐式泄漏；
  - **`HostPolicyOptions` 扁平化 `execution`**（Wave 2，[policy.ts](../../../packages/host/src/policy.ts#L50-L55)）：与 `policy.modes`、`HostPolicyPatch` 及 `reset` 目标结构一致；
  - **`fromEnv` / `fromFile` / `inlineSecret`**（Wave 2，[input-refs.ts](../../../packages/host/src/input-refs.ts#L26-L163)）：将 `'auto'` 移出公开格式选项、导出 `EnvOptions` / `FileOptions`、禁止带 `trimTrailingNewline` 的 `fromFile` 传入 JSON 层、细化 `checkSource` 字段诊断、将 `fromSecret(value)` 重命名为 **`inlineSecret(value)`** 消除与按名查找 `fromEnv`/`fromFile` 的假对称。

### 2.3 `ScriptSdk`、`@pluxel/host-vite` 与公开子路径收口（Wave 1 + Wave 2）

- **`ScriptSdk` & `ScriptControlClient`**：补齐 `sdk.logs.wait`、`sdk.plugin().{start,stop,restart}`、`ScriptControlClient.result(runId, { waitMs?, signal? })` 的 `signal` 与 `validate` 的 `HostOperationOptions`；移除 `ScriptTargetDescription` 开放索引签名。
- **`@pluxel/host-vite`**（[host-vite.ts](../../../packages/host-vite/src/host-vite.ts#L86-L192)）：
  - `HostViteOptions.controls?: boolean` 改为诚实枚举 **`'on-demand' | 'eager'`**（消除 `controls: false` 实际不关闭控制的假开关）；
  - 跟踪并在 `close()` 时 drain 异步 `onUpdateSettled` 回调；
  - `hostViteSingletons` 统一参数名 `sharedPackages` 并补齐未知键校验。
- **公开导出与子路径完备性**：
  - `readPluginSourceImpact` 拒绝混合只读/变更数组，去除公开类型对 `@pluxel/core/internal/control-manifest` 的引用；
  - 清理 `@pluxel/host` / `@pluxel/host-vite` 零调用内部导出（`inputRef`/`inputRefKind`、`PluginRecentUpdateRead`、`ConfigRevisionNotice`、`ConfigInputPatch`、`PluginControlMetadata`/`Material`、`resolveHostApplication`/`prepareHostApplication`、`closeHostViteSession`、`HostViteSemantics` 移入内部/适配器子路径；不再从公共入口转导出 `@pluxel/core/internal`）；
  - 补全 `@pluxel/host/embedded` 与 `@pluxel/host/cloudflare` 缺失的自身签名引用类型与错误类（`HostApplicationStartupError`、`HostServicePlanError`、`HostFork*`、`HostPolicy*`、`ScriptSdk`、`ScriptError` 等）。

---

## 3. `@pluxel/services`、`@pluxel/commands`、`@pluxel/workbench`

### 3.1 服务访问权诚实化与纯净外观（Wave 2）

- **修正虚标 `static readonly access`**：
  - [permissions/token.ts](../../../packages/services/src/permissions/token.ts#L12-L25) 的 `Perm` 与 [management/access.ts](../../../packages/services/src/management/access.ts#L7-L8) 的 `ManagementAccess` 全部改为 `static readonly access = 'owner' as const`（后者改用 `installScopeService` 移除死代码 root 视图）；
  - [node/token.ts](../../../packages/services/src/node/token.ts#L7-L8) 的 `NodeModules` 与 [workers/token.ts](../../../packages/services/src/workers/token.ts#L4-L5) 的 `Workers` 同样收紧为 `static readonly access = 'owner' as const`（root 管理保留内部 `NodeModuleHost`）。
- **移除内部 `.ctx` 泄漏与可 `new` 令牌**：
  - [commands/src/pluxel/service.ts](../../../packages/commands/src/pluxel/service.ts#L114-L126) 的 `Commands` 改为 `abstract class Commands`（显式 `static readonly access = 'all' as const`，禁止 `new Commands(...)`）；
  - 从 `NodeModules`、`Workers`、`ManagementAccess`、`Commands` 公开外观移除内部 `readonly ctx`；
  - 收窄 `WorkbenchHost` 与 `@pluxel/workbench/server` 公开面，隐藏 `WorkbenchBackend` 内部子服务（`artifacts` / `content` / `artifactCoordinator` / `producerStatus` / `registry`）；
  - 将 `PgDriver` 与 `SqliteDriver` 封装为不透明类型 token，不再泄漏未导出的内部 adapter/artifact 结构。
- **句柄清理协议与小型缺陷收口**：
  - `ManagementAccessRegistration`、`ManagementAccessAdmission`、`ManagementAuthenticationSession`、`WorkbenchServerSession` 统一实现 TC39 `Disposable`（`[Symbol.dispose]()`）；
  - `listenElysia`（[listener.ts](../../../packages/services/src/elysia/listener.ts#L108-L142)）新增 `signals?: boolean` 选项，不再无条件绑定全局 `SIGINT`/`SIGTERM`；
  - `ManagementEndpoint`（[endpoint.ts](../../../packages/services/src/management/endpoint.ts#L5-L12)）保留唯一工厂 `createManagementEndpoint` + `type ManagementEndpoint`；
  - `@pluxel/commands/pluxel` 重导出 `Result` 与 `AnyTaggedError`，`commands(options?)` 补齐 plain-object 与未知键校验。

### 3.2 三大静态契约家族（Commands / Permissions / Workbench）行为对齐（Wave 1 + Wave 2）

1. **统一 `init()` 阶段守卫与原子发布**（Wave 1）：
   - `Commands.register`、`Perm.register`、`PermissionEngine.provide`、`Workbench.publish` 全部强制要求 `isPluginInitializing(owner)`（禁止在 `constructor` 或启动后普通业务方法中注册）；
   - `WorkbenchRegistry` 接入 `CorePluginLifecycleHooks.publishCommit`（与 `ElysiaApp`、`Commands`、`Perm` 一致，防止启动失败泄漏部分 UI 发布）。
2. **`PluginPart` 组合与单归属一致**（Wave 2）：
   - `Perm.register` 改为同代 `init()` 内增量合并（允许 Plugin 与多个 `PluginPart` 注册不相交的 scopes/actions，重复定义报错，对齐 `Commands.register`）；
   - 移除 `Commands.register` 的无归属 `CommandSpecTree` 第 3 重载（[service.ts](../../../packages/commands/src/pluxel/service.ts#L186-L231)），多插件复用统一走 `defineCommandSpec` + `definePluginCommands(OwnerRef, { prefix: specs })`。
3. **消除双 string 位置对调与手拼节点字符串**（Wave 2）：
   - `defineNodeModule({ moduleUrl: import.meta.url, entry })` 与 `defineWorkerTask<I, O>({ moduleUrl: import.meta.url, entry })` 对象化，与 `workbench.define({ owner, moduleUrl: import.meta.url, entries })` 100% 统一 `moduleUrl` 字段名；
   - `defineRootPermissionScope({ key, type, label?, description? })` 对齐本地 scope 条目形状；`formatPermissionScopeId(address: Perm.ScopeAddress)` 与 `parsePermissionScopeId` 严格互逆；`ScopeCatalog.contextFromDto(subjectKey, { scopes?, signal? })` 对齐 `createPermContext`；
   - `d1([{ owner: FooPlugin, database: env.FOO_DB }])` 与 `migrateD1(binding, { owner: FooPlugin, migrationsFolder })` 接入 `PluginNodeTarget`。

### 3.3 Workbench 专项体验精进（Wave 2）

- **显式 View 模式，消灭 `<never, ViewState>` 与运行期 duck-type**：拆分 `workbench.view<Api>({ renderer, placement })`（纯 RPC）与 **`workbench.stateView<State, Api = never>({ renderer, placement })`**（响应式 Store + 可选 RPC），在 descriptor 携带显式 `hasState: boolean`，终止 [WorkbenchRegistry.ts](../../../packages/workbench/src/services/workbench/WorkbenchRegistry.ts#L409-L438) 运行期猜 `Object.hasOwn(value, 'store')`；
- **修复 `workbench.action` 拒绝自身默认值**：[definition.ts](../../../packages/workbench/src/workbench/definition.ts#L410-L450) 的类型与运行期同步允许 `form?: 'dialog' | 'embedded'`（`@defaultValue 'dialog'`）；
- **消除 3 行 DTO 便携校验样板（不破坏嵌套 `RpcTarget` 返回）**：由于 Cap’n Web `RpcTarget` 方法可合法返回 `void` 或嵌套 `RpcTarget` 句柄，不能在传输层无差别拦截全部返回值；将返回 `void` 的 `assertWorkbenchPortableValue(value)` 升级为返回原值的 **`validateWorkbenchPortableValue<T>(value: T, label?: string): T`**（原地校验不拷贝、保持对象身份），将全仓 30+ 处 3 行样板收简为单行 `return validateWorkbenchPortableValue(dto)`；
- **错误与小契约收齐**：导出 `WorkbenchOpenError`（带类型化 `code: WorkbenchOpenEntryFailureCode`）；`WorkbenchRendererError` 改为标准 `(code, message, options?: ErrorOptions)`；`WorkbenchShellFacade.management` 统一为 `WorkbenchManagementOperations | null`；`createWorkbenchWatch` 兼容 `Disposable | (() => void)`。

---

## 4. `@pluxel/test` 与 `@pluxel/kit`

### 4.1 `@pluxel/test` 诚实化与清理（Wave 2）

1. **`createTestHost({ workbench: true })` 开箱即用**：仅在安装了 `ElysiaRuntime` 时挂载 Management HTTP transport（[service-root.ts](../../../packages/services/src/testing/service-root.ts#L64-L72)），使纯内存 `host.workbench.open()` 不再被迫传 `services: [elysia()]`；同步修正 [test/src/index.ts](../../../packages/test/src/index.ts#L38)、[options.ts](../../../packages/services/src/testing/options.ts#L17) 与 `docs/plugin-development/testing.md` 的矛盾说明。
2. **`createTestHost({ plugins })` 不再静默丢弃意图**：显式拒绝 `autoStart: true`（并明确 `options.plugins` 仅提供输入绑定与策略）或将 `options.plugins` 自动写入初始测试目录；未安装 `elysia()` / `commands()` 时访问 `host.http` / `host.commands` 抛出清晰的 `[pluxel/test]` 诊断而非裸 `ContextServiceMissingError`。
3. **导出完备、双清理协议与 Vitest 预设收紧**：
   - `@pluxel/test` 补导 `WorkbenchOpenedLocalEntry` 与 `WorkbenchOpenableEntry`；用显式 `resolveCommittedTarget` 替代弃用返回值的 `isRunning()` 副作用调用；
   - `WorkbenchOpenedLocalEntry` 与 `TestFixture` 同时提供具名 `.dispose()` / `.close()` 与 `Symbol.dispose` / `Symbol.asyncDispose`；`CoreTestHost.dispose()` 对齐 `close()`；
   - `@pluxel/test/fixtures` 从公开 `TestFixture` 剥离内部 vendor `vfs` / `FsFixture` 类型泄漏，为 `fsp.readFile` / `fs.readFileSync` 补齐编码重载，将 `assertContractExports` 移至 `@pluxel/test` 根或独立子路径；
   - `@pluxel/test/vitest` 显式拒绝调用方传入冲突的 `resolve.conditions`（不再静默覆写），移除发布预设中的 monorepo 内部排除路径并修正 `include` JSDoc。

### 4.2 `@pluxel/kit`（Wave 2）

- **`@pluxel/kit/bytes`**（[bytes/index.ts](../../../packages/kit/src/bytes/index.ts#L1-L137)）：导出 `BodySource` / `ResponseBody`；`readBoundedStream` / `readBoundedBytes` / `readBoundedText` 统一采用 `{ signal?, expectedBytes? }` options 对象（对齐全包其余模块）；`ByteLimitError` 补齐 `readonly code = 'byte_limit_exceeded'`；
- **`@pluxel/kit/limit` & `/singleflight`**：`Limiter`、`KeyedLimiter`、`Singleflight` 补齐 `[Symbol.asyncDispose]()`（别名 `close()`），支持 `await using` 与 `ctx.effects.own()`；
- **`@pluxel/kit/resource`**（[resource/index.ts](../../../packages/kit/src/resource/index.ts#L28-L64)）：`ResourcePool.load` 与 `SharedRequest.join` 在 caller `signal` abort 或 `timeoutMs` 超时（未提供 `timeoutValue`）时按异常/取消 reject，不再将 abort、timeout、cancel 与缺席全部静默塌缩为 `undefined`。

---

## 5. 验收重点

1. **访问权与阶段边界测试**：`Context.service(defineServiceRef<RootOnly>())` 在插件侧、`Perm` / `ManagementAccess` / `NodeModules` / `Workers` 在 `RootContext` 上均触发 `@ts-expect-error`；`createHost()` 后直接调 `status()` / `config.get()` / `policy.get()` 不启动任何插件；`Perm.register` 在 constructor 中调用、以及 `Workbench.publish` 在 `init()` 返回后调用均被拒绝。
2. **清理与取消测试**：`Effects.own` 与 `init()` 返回 TC39 `Disposable` / `AsyncDisposable` 正常释放；`KeyedReconciler.reconcile(map, { signal })`、`StateService.open/flush`、`sdk.logs.wait` 与 `@pluxel/kit/resource` 正确响应 `AbortSignal`。
3. **测试宿主与 Workbench 测试**：`createTestHost({ workbench: true })`（不传 `elysia()`）成功打开并驱动 `host.workbench.open(...)`；`workbench.stateView` 与 `workbench.action({ input, form: 'dialog' })` 通过编译与运行验收；`validateWorkbenchPortableValue` 在非法非便携值上抛 `WorkbenchPortableValueError`、在合法 DTO 上原地返回同引用且不影响嵌套 `RpcTarget` 方法。
4. **公开导出完备性测试**：对 `@pluxel/core`、`@pluxel/host/embedded`、`@pluxel/host/cloudflare`、`@pluxel/core/logging`、`@pluxel/commands/pluxel`、`@pluxel/test`、`@pluxel/test/fixtures` 运行外部消费 typecheck，确认无内部/vendor 类型泄漏且所有错误类与签名类型均可直接从所属入口导入。
