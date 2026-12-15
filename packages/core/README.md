# @pluxel/core

Pluxel 的 Plugin 内核，拥有依赖图、Plugin/Part 组成、配置事实、generation 生命周期、effects，以及固定 FS、托管状态、Vault、受管出站 HTTP 和所选日志运行时。入站 HTTP 由 Services 组合，来源发现和宿主退出策略由 Host 管理，Vite 管开发执行与 HMR。

## 按任务进入

| 任务                    | 入口                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| 编写 Plugin、依赖与清理 | [插件模型](../../docs/plugin-development/model.md)                                                           |
| 组合 Part 与配置        | [PluginPart](../../docs/plugin-development/parts.md)、[配置](../../docs/plugin-development/configuration.md) |
| 修改内核                | [Core 约束](../../engineering/CORE.md)、[实现索引](IMPLEMENTATION_INDEX.md)                                  |
| 验证行为                | [插件测试](../../docs/plugin-development/testing.md)、[框架测试边界](../../engineering/TESTING.md)           |

## 入口边界

- `@pluxel/core/invocation` 提供 `enterOwnerInvocation(owner, signal?)` 与 `OwnerInvocationLease`。为插件注册的回调开始一次调用时取得租约，向下传递 `lease.signal` 并在 `finally` 里调用 `lease.dispose()`。入口只依赖调用门控，Worker 可独立导入。

- `@pluxel/core` 提供 Plugin 作者 API、Context、地址、生命周期、`secret()`、`createKeyedReconciler()`、`defineCallContext()` 和 `CoreFacilitiesConfig`、`CoreHostConfig`、`CoreExecutionConfig` 类型。
- `/host`：独立 Core 宿主、文档存储契约（`HostDocumentProvider` / `HostDocumentStorage`）与服务安装器；配置日志后须先等待 `prepareCoreContext(root)`，生产 Host 自动执行此准备。
- `/services`：effects 类型、错误与 guard、config helpers 和具名通道的 `EventChannel<T>` 类型；内建能力直接通过 `ctx` 使用。
- `/store`：原生 `@tanstack/store`（`Store`、`batch`、`createStore`），配合 `ctx.state` 实现可持久化状态管理。
- `/better-result`：Better Result 组合原语与跨包共享的 `ForbiddenError`。
- `/plugin-targets`：`HOST_TARGETS`、`parsePluginTargets()` 与 `isCompatibleWithHostTarget()` 目标平台契约。
- `/logging` 提供 `LogTapeConfig`、日志运行时类型、浏览器安全 DTO/filter、policy、store 与查询。已配置的运行时通过 `root.logging` 读取。`/logging/internal` 供框架集成。
- `/logging/pretty`：按需使用的 console sink，保留插件身份与 Context 展示；文件输出直接使用 `@logtape/file`。
- `/fs`、`/fs/browser`：原生文件后端、借用类型与浏览器 IndexedDB 后端。
- `/vault` 提供内建凭据存储的配置、记录、管理状态类型、`VaultError` 以及 `sealVault`、`inspectVaultRelease`、`generateVaultDeployKey`。插件直接使用 `ctx.vault`，应用通过 `coreConfig.vault` 配置后端。
- 插件直接使用原生 `ctx.wretch` 和受管的 `ctx.fetch`。应用通过 `coreConfig.http` 配置策略和传输。 [出站 HTTP](../../engineering/OUTBOUND_HTTP.md)
- `/internal/test`：Core 白盒测试；普通 Plugin 测试使用 `@pluxel/test`。

完整导出以 [package.json](package.json) 为准。Plugin facts 必须经过 Pluxel Vite/Rolldown semantic pass；不能用普通 TypeScript runner 或 constructor/class name 猜测依赖图。

Core 构建内联 `@pluxel/context` 的 JavaScript 和 declarations，消费者无需额外安装该 kernel。直接创建 standalone Context host 时才使用 [@pluxel/context](../context/README.md)；源码与发行依赖约束见 [Governance](../../engineering/GOVERNANCE.md)。
