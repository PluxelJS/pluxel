# Plugin 作者面、引用契约与平台 API 重构提案

> [!IMPORTANT]
> 本目录中的初版方案已于 `25f293ab1` 落地；针对初版暴露的运行时 `[PLUXEL_SPEC]` 双写税、`fork` 声明形态分裂、`app.ts` 样板冗余、命名不一致与 `--isolatedDeclarations` 阻碍点，**二轮提纯方案 [契约二轮提纯与重构前审计](contract-simplification.md) 也已全仓落地**（优先于下方三份初版文档中的冲突项；现行公开契约以 `docs/` 与 `engineering/` 权威页为准）。

本目录汇总面向下一轮 breaking release 的全系统公开 API 重构设计，按三个正交层面拆分为三份子提案，统一围绕「**契约可读、单一事实来源、对人及 Coding Agent 零黑魔法**」收口：

| 层面                       | 负责范围                                                                                                                                                                                                                                                                                                                                                                                               | 设计入口                                          | 当前状态       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- | -------------- |
| **插件内部作者面**         | `@Plugin({ provides, ... })` 单对象装饰器、`static readonly [PLUXEL_SPEC]` 唯一静态契约槽（`forkable` / `config` / `parts`，配 `pluxel lint --fix` 自动补全）、`constructor`（纯必需 DI）+ `this.$use`（`config` / `part`）+ `init(init)`（一次性窗口）、`workbench.define({ owner, moduleUrl, entries })`、`pluginMethodDecorator` DI 合规化、`ctx.events.bus`、`ctx.signal`、`caller: PluginContext` | [作者面与声明契约](authoring-surface.md)          | 最终设计已定稿 |
| **插件外部引用与地址契约** | 默认传 Plugin / 控制描述符本体、全系两条铁律（`*Address()` 均返回纯数据、`.fork(id)` 均返回带证据 Target）、`PluginRef.forkNodeAddress(id)`、`PluginSourceForkTarget<P>` 保留构造器类型打通全系强类型配置、`token` 全仓统一、`externalPlugins`、Vite HMR 白名单剥离与 `/control` 漂移校验                                                                                                              | [目标引用与地址契约](target-and-address.md)       | 最终设计已定稿 |
| **全平台 API 提纯**        | `@pluxel/context` `ServiceAccess` 编译期闭合、`KeyedReconciler`/`State`/`Vault`/`ScriptSdk` 补齐 `AbortSignal`、全仓统一 TC39 `Disposable` 清理协议、`PluginHost` 预启动诚实化与 `host.deployment` / `host.policy` 收口、三大静态契约家族（Commands/Permissions/Workbench）阶段与参数对齐、`@pluxel/test` 与 `@pluxel/kit` 提纯                                                                        | [平台 API 统一与提纯](platform-api-refinement.md) | 最终设计已定稿 |

相关现行架构与规则见 [工程不变量](../../DESIGN_PRINCIPLES.md)、[Plugin 系统](../../PLUGIN_SYSTEM.md)、[Plugin Identity](../../PLUGIN_IDENTITY.md)、[Plugin 控制](../../PLUGIN_CONTROL.md)、[Core](../../CORE.md)、[Config](../../CONFIG.md) 与 [Testing](../../TESTING.md)。是否保留 fork 的前置背景见 [Plugin fork 的取舍](../REMOVE_PLUGIN_FORKS.md)（本组提案以**保留 fork** 为前提）。

---

## 贯穿全系统的 6 条设计铁律

1. **最小 `$` 隔离，静态面零噪声**：类体中仅在实例字段组合入口使用 `this.$use`（规避与 `Rates.use(...)` 等业务方法冲突）；类级静态契约统一收口到单一 Symbol 槽 `static readonly [PLUXEL_SPEC]`，静态面点补全零噪声、零 `$` 扩散。
2. **阶段、访问权与所有权双诚实**：`constructor` → `this.$use`（构造完闭闸）→ `init(init)`（一次性启动装配窗口）→ `this.ctx`（运行期能力）；`ServiceAccess`、`Commands`/`Perm`/`Workbench` 注册窗口与 `PluginHost` 预启动只读阶段在编译期和运行期 100% 一致。
3. **Target 与纯 Address 严格分界**：凡 `*Address()`（`.definitionAddress()` / `.nodeAddress()` / `.forkNodeAddress(id)`）均返回 100% 纯可序列化 canonical Address；凡 `.fork(id)` 均返回带执行证据且经编译期 `forkable: true` 校验的不可变 Target。
4. **同构契约一套风格，拒绝易对调位置参数与同义别名**：多参或同型参数统一具名对象；依赖键统一叫 `token`；相对路径声明统一用 `{ moduleUrl: import.meta.url, ... }`；消除 `portablePlugin` / `definePortableApplication` / `defineHostApplication` 等零语义别名，统一为 `plugin` 与 `defineApplication`。
5. **统一现代清理与取消协议（Node 26+）**：拥有资源的句柄同时拥抱 TC39 `Symbol.dispose` / `Symbol.asyncDispose` 与具名 `.dispose()`/`.close()`；长耗时异步操作一律接受 `{ signal?: AbortSignal }`。
6. **纯源码即权威事实，公开入口自洽最小化**：不引入磁盘 `.d.ts` codegen 前置周期（靠 `pluxel lint --fix` 确定性维护源码中的 `[PLUXEL_SPEC]`）；每个公开子路径完整导出其签名引用的全部类型与错误类，清除内部类型泄漏。

---

## 三份提案的协同与两阶段落地节奏

为避免连续多轮破坏性升级，建议在同一 breaking release 中分两波落地并统一发版：

### Wave 1 — 核心契约、Lowering ABI 与 Control Manifest（强耦合，须一次性同步切换）

1. **`@pluxel/core` & `@pluxel/context`**：`@Plugin({ provides, ... })` 单对象装饰器与 `Newable` 约束；`static readonly [PLUXEL_SPEC]`（`forkable` / `config` / `parts`）与 `PluginConstructor` 擦除态区分；`this.$use` + `init(init: PluginInit)` 四层收口与 `captureCallerSurface` 屏蔽；全系 `.definitionAddress()` / `.nodeAddress()` / `.fork()` / `PluginRef.forkNodeAddress()` 与 `PluginSourceForkTarget<P>`；`resolvePluginDefinitionAddress` / `resolvePluginNodeAddress`；`ctx.events.bus`、`PluginContext.caller?: PluginContext`、`PluginContext.signal`、`pluginMethodDecorator` DI 合规化、`KeyedReconciler` `signal`、`Disposable` 互操作与 `ServiceAccess` 闭合。
2. **`@pluxel/rolldown`**：升级 Lowering ABI 与 Control Manifest（descriptor format 3 / manifest format 5）；`semantics.ts` / `config-schema.ts` / `lint/` 支持 `this.$use`、`init(param)` 词法追踪、`[PLUXEL_SPEC]` 解析渲染及 `pluxel lint --fix` 自动补全；`vite/application.ts` 白名单恢复局部 HMR 剥离；`deploy-env/analyze.ts` 适配 `externalPlugins`。
3. **`@pluxel/host` & `@pluxel/test`**：全入口接入统一 Target 归一化与 `token` 命名；`plugin(P, options)` 启用 `forkable` 与 `$config` 编译期守卫、移除 fork 静默继承默认节点 `config`；`ScriptSdk.plugin(target)` 源码类/fork 同步获得强类型 `config`；`assertPluginControlContract` 校验 `forkable` 漂移；`@pluxel/test` 切换为 `PluginTestTarget` + 强类型 `initialConfig` / `seed` / `patch`。
4. **`@pluxel/workbench` / `@pluxel/commands` / `@pluxel/services`**：`workbench.define({ owner, moduleUrl, entries })` 与 `WorkbenchAttachment` `Owner` 泛型；全仓 `PluginRef.definitionAddress()` 适配；`Commands.register` / `Perm.register` / `PermissionEngine.provide` / `Workbench.publish` 统一 `init()` 窗口守卫。

### Wave 2 — 全平台 API 深度提纯（同一大版本发版前按包推进、独立验收）

1. **`@pluxel/host` & `@pluxel/host-vite`**：`PluginHost` 预启动诚实化（只读查询不静默 boot）、`host.deployment` 对齐 `sdk.deployment`、策略写入收口至 `host.policy`、结果/冲突类型细分、应用工厂统一为 `defineApplication` + `externalPlugins` + `inlineSecret` + `document: 'session'` + `createWorkerApp`、子路径导出补全与内部泄漏清理、`hostVite({ controls: 'on-demand' | 'eager' })`。
2. **`@pluxel/services` / `@pluxel/commands` / `@pluxel/workbench`**：服务 `ServiceAccess` 诚实化与 `.ctx` 清理、`defineNodeModule`/`defineWorkerTask`/`defineRootPermissionScope`/`d1` 对象化、`Perm.register` 增量合并、`Commands.register` 移除无归属重载、`workbench.stateView` + `action` 默认值修复 + RPC 边界自动校验便携值、`listenElysia` 信号可配置与句柄 `Disposable` 统一。
3. **`@pluxel/test` & `@pluxel/kit`**：`createTestHost({ workbench: true })` 脱离 `elysia()` 独立运行、`createTestHost({ plugins })` 诚实处理 `autoStart`、`fixtures`/`vitest` 清理 vendor 泄漏与条件覆写、`@pluxel/kit/bytes` / `limit` / `singleflight` / `resource` 对齐取消与清理契约。
