# 工具链收敛：强制契约与统一插件入口

本提案收敛 Pluxel 的 lint 规则所有权、插件构建门禁与 Vite/Rolldown 插件表面。核心原则是**清晰、唯一、稳定优于零散拼装与无意义客制化**：Pluxel 的 14 条语义与日志规则全部是框架契约，不是可选代码风格；工具链对外只保留极少数确定、不可绕过的统一入口，内部编译插件全部收归私有。

## 现状问题

1. **同一套规则四处重复接线，且允许被绕过**
   - `packages/rolldown/src/workspace/oxlint/plugin.ts` 的 14 条规则（11 条 `correctness`、`buildCritical: true`；3 条 `logging`、`buildCritical: false`）同时接线在根仓 `oxlint.config.ts`、`oxlint.build.config.ts`、`packages/rolldown/plugin-lint.config.mjs`、以及 `packages/cli/templates/plugin/oxlint.config.ts` 和 `packages/create/template/oxlint.config.ts`。
   - 任何用户或模板都可以删改 `oxlint.config.ts`，或用 `// oxlint-disable-next-line pluxel/...` 静默跳过规则。
2. **`lintGuardPlugin` 通过子进程把 oxlint 硬塞进构建、开发与测试**
   - `plugin-build.ts`、`plugin-source.ts`、`packages/test/src/vitest.ts`、`packages/core/vitest.config.ts` 都默认挂载 `lintGuardPlugin`，每次启动用 `spawnSync(process.execPath, [vitePlusBin, 'lint', ...])` 扫目录。
   - `packages/host-vite/tests/*` 和 `packages/rolldown/tests/*` 为避免子进程开销四处传 `lintGuard: false`；外部项目缺少 `oxlint.build.config.ts` 时则会静默退化或拉起整仓通用 lint。
3. **底层编译插件到处导出，调用方手工拼装**
   - `@pluxel/rolldown` 当前暴露 25 个 `exports` 子路径。`pluxelTargetsPlugin` 同时从 `.`、`./plugins`、`./vite` 导出三次。
   - `projects/host-targets/vite.config.ts` 手写 `oxc.decorator.legacy` 并三次挂载 `pluxelTargetsPlugin`（还需手工包装 `applyToEnvironment`）；`plugins/permissions/vitest.config.ts` 手动传 `prePlugins: [pluxelParaglideVitePlugin()]`；`packages/test/src/vitest.ts`、`packages/core/vitest.config.ts`、`projects/docs/vite.config.ts`、`projects/plugin-market/dev/build-worker.ts` 都在重复手工拼装 `createPluginSemanticsPlugin`、`configSourcePlugin`、`databaseSourceVitePlugin` 等底层片段。

## 目标架构：唯一公开入口

收敛后，用户和模板面对的公开契约压缩为四个正交入口，互不重叠：

| 场景                       | 唯一公开入口                             | 拥有职责                                                                      |
| -------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------- |
| 插件包检查与修复           | `pluxel lint [--fix]`                    | 14 条 Pluxel 规则 + `package.json` 依赖/peer/exports/targets/i18n/config 契约 |
| 插件包构建                 | `pluxel build`                           | 构建前强制只读执行完整 `pluxel lint`，随后编译产包并审计产物 targets          |
| Node 应用打包（tsdown）    | `pluxel(...)`（`@pluxel/rolldown`）      | 静态/模块化 Node 应用打包、语义降级、i18n、Workbench 与 Node 产物构建         |
| 非 Node / 自定义 Vite 构建 | `pluxel(...)`（`@pluxel/rolldown/vite`） | 统一编译层：decorator、语义降级、config 源码、i18n、浏览器守卫、目标检查      |

现有高层宿主入口保持职责不变，内部消费统一编译管道而非零散插件：

- **Node 开发服务器**：`host(...)`（`@pluxel/host-vite`）负责 Node Host 运行时、HMR `driver` 与开发控制台，内部复用 `@pluxel/rolldown/internal/vite`。
- **插件测试**：`definePluxelVitestConfig(...)`（`@pluxel/test/vitest`）负责 Vitest 解析条件与统一编译层（含 i18n 与数据库源码支持），不再要求测试项目手工传 `prePlugins: [pluxelParaglideVitePlugin()]`。
- **通用代码检查**：用户自己的 `oxlint.config.ts` / `vp lint` 只管 JS/TS/React/a11y 等通用规则，不再出现任何 Pluxel 规则或 `@pluxel/rolldown/oxlint`。

## 核心设计

### 1. Pluxel 规则独占化与 `pluxel build` 强制门禁

1. **全部 14 条规则归 Pluxel 工具链独占执行**
   - 删除公开导出 `@pluxel/rolldown/oxlint`，删除根仓 `oxlint.build.config.ts`。
   - 从根仓 `oxlint.config.ts`、`packages/cli/templates/plugin/oxlint.config.ts`、`packages/create/template/oxlint.config.ts` 中移除 Pluxel jsPlugin 接线与 `pluxelRules` 引用。
   - 11 条 `correctness` 规则与 3 条 `logging` 规则（`log-no-rendered-error`、`log-canonical-error-prop`、`no-direct-logtape-get-logger`）在 `pluxel lint` 中全部强制作为 error 执行，不再维护 `pluxelCorrectnessRules` 与 `pluxelRules` 两份执行配置（`pluxelRulePolicy` 的 `category`、`buildCritical`、`remediation` 元数据继续服务 `pluxel lint --rules` 展示，以及 Phase 2 单文件 `transform` 的阻断集合选择）。
   - 清理框架内部 6 个非插件包文件里共 8 处 `// oxlint-disable-next-line pluxel/plugin-base-class-requires-plugin-registration` 注释（`packages/core/bench/{pluginCallerView,pluginForkCost}.bench.ts`、`packages/host/bench/config-persistence.mjs`、`packages/services/bench/vault.bench.mjs`、`packages/services/tests/installed/fs-browser.mjs`、`packages/test/tests/unsafe.test.ts`），满足根仓 `reportUnusedDisableDirectives: 'error'`。
2. **删除 `lintGuardPlugin` 与所有逃生舱开关**
   - 删除 `packages/rolldown/src/rolldown/plugins/lintGuardPlugin.ts` 及其测试 `packages/rolldown/tests/lint-guard.test.ts`。
   - 从 `PluginBuildPipelineOptions`、`PluxelApplicationBuildOptions`、`PluginSourceVitePluginsOptions` 中移除 `lint?: boolean` 与 `lintGuard?: false | LintGuardPluginOptions`；清理所有测试中的 `lintGuard: false`。
3. **`pluxel build` 前置强制只读 `pluxel lint` 并复用分析结果**
   - `pluxel build`（`packages/cli/src/commands/build.ts` / `runWithTsdown`）在启动打包前无条件执行只读 `lintPluginPackage(root, false, log)`，不提供 `--no-lint` 等跳过开关。
   - `lintPluginPackage` 返回结构化结果（至少包含已读取的 `manifest` 与 `targetAnalysis: PluginTargetAnalysis`），透传给 `pluginPackageTargets` 的 `buildStart` 阶段，消除单次 `pluxel build` 对源码依赖图重复执行两次 `analyzePluginTargets` 的浪费。
   - **`--watch` 行为**：首次启动执行完整只读 `lintPluginPackage`；后续增量 rebuild 不重复拉起整包 `lintPluginPackage` 子进程——Phase 1 由 `pluginPackageTargets` 监听 `package.json` 并在 `generateBundle` 审计产物 + `semantics`/`configSource` 变换守卫；Phase 2 迁至进程内 OXC 引擎后，变更文件在 `transform` 内毫秒级实时重检。
   - **工作区检查入口**：根仓与项目模板的 `check` 任务将 `vp lint`（通用规则）与 `pluxel lint --workspace`（或单包 `pluxel lint`）串联为统一门禁。

### 2. 统一 Vite 插件：`pluxel()`（`@pluxel/rolldown/vite`）

`@pluxel/rolldown/vite` 只导出一个面向应用的编译插件工厂 `pluxel(options?)`（及 `HostTarget` / `PluxelViteOptions` 类型），保持对 `@pluxel/host` 的零依赖，适用于 Browser Worker、Cloudflare Workers、Node SSR、Vitest 与文档站点。

```ts
export interface PluxelViteOptions {
	/** 校验可达插件包的运行平台（'node' | 'cloudflare' | 'embedded'）；省略时不做目标平台拦截。 */
	target?: HostTarget
	/** 仅在指定 Vite environment 生效（如 'cloudflare'）；省略时按当前构建/worker 上下文应用。 */
	environment?: string
	/** 源码根目录，默认取 Vite resolved root。 */
	root?: string
	/** 语义与配置源码变换的匹配范围。 */
	include?: string | readonly string[]
	exclude?: string | readonly string[]
	/** 启用数据库源码迁移加载（默认 false；Vitest 预设与需要 SQL 源码加载的宿主启用）。 */
	database?: boolean
}

export function pluxel(options?: PluxelViteOptions): PluginOption[]
```

统一插件默认编排以下能力，调用方不再手动组合：

1. 自动注入 `oxc: { decorator: { legacy: true, emitDecoratorMetadata: false } }` 与 `.pluxel/**` watcher 忽略；
2. 挂载 `PreprocessorDirectives` 与浏览器环境禁止 Node 内置模块导入守卫；
3. 挂载 `createPluginSemanticsPlugin` 与 `configSourcePlugin`（指定 `environment` 时自动按 `applyToEnvironment` 路由到对应环境）；
4. 自动启用 Paraglide i18n 编译集成（按确定约定探测 `project.inlang`，不存在时零开销跳过）；
5. 传入 `target` 时内置原 `pluxelTargetsPlugin({ target })` 逻辑，并在传入 `environment` 时自动附加 `applyToEnvironment: (env) => env.name === environment`；
6. 当 `database: true` 时挂载 `databaseSourceVitePlugin`；
7. Phase 2 起在 `transform` 中直接复用已解析 AST 执行 11 条 `buildCritical` 规则，覆盖所有应用内联插件。

**调用方收敛效果示例**（`projects/host-targets/vite.config.ts`）：

```ts
// 改造前：手动配置 oxc.decorator.legacy + 3 处导入 pluxelTargetsPlugin + 手工包 applyToEnvironment
// 改造后：统一入口，无需手写 decorator 配置与 environment 包装
worker: {
	format: 'es',
	plugins: () => [import('@pluxel/rolldown/vite').then(({ pluxel }) => pluxel({ target: 'embedded' }))],
},
plugins: lazyPlugins(async () => {
	const { pluxel } = await import('@pluxel/rolldown/vite')
	if (node) return [pluxel({ target: 'node' })]
	const { cloudflare } = await import('@cloudflare/vite-plugin')
	return [
		cloudflare({ viteEnvironment: { name: 'cloudflare' }, persistState: false }),
		pluxel({ target: 'cloudflare', environment: 'cloudflare' }),
		...(dev ? demoDevelopment(import.meta.dirname) : []),
	]
}),
```

同时，以下调用方一并消除底层拼装：

- `plugins/permissions/vitest.config.ts`：删除 `pluxelParaglideVitePlugin` 导入与 `prePlugins`（已由 `definePluxelVitestConfig` 内置）。
- `plugins/permissions/vitest.bench.config.ts`、`packages/core/vitest.config.ts`、`projects/docs/vite.config.ts`、`projects/plugin-market/dev/build-worker.ts`：统一改用 `@pluxel/rolldown/vite` 的 `pluxel(...)`，移除手写 `oxc.decorator.legacy` 与 `@pluxel/rolldown/plugins` 导入。
- `@pluxel/host-vite`：边界保持清晰——`host()` 面向 Node 开发与 HMR 运行时，继续从 `@pluxel/rolldown/internal/vite` 获取 `createPluginSourceVitePipeline`（因为需要直接持有 `semantics` collector 与 `paraglide` HMR 控制句柄），外部用户不感知该内部入口。

### 3. `@pluxel/rolldown` 导出表瘦身

按真实调用方审计，`packages/rolldown/package.json` 现有 25 个 `exports` 归类处理如下：

| 当前子路径                                                                                                                               | 处置             | 目标位置 / 说明                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.`                                                                                                                                      | **保留（瘦身）** | 仅导出 `pluxel` 与 `PluxelApplicationBuildOptions`；移除重复导出的 targets 函数与类型                                                                              |
| `./vite`                                                                                                                                 | **保留（重写）** | 仅导出统一插件 `pluxel`、`PluxelViteOptions`、`HostTarget`                                                                                                         |
| `./distribution/schema.json`、`./package.json`                                                                                           | **保留**         | 静态清单/Schema 资源                                                                                                                                               |
| `./oxlint`                                                                                                                               | **删除**         | 规则完全归 Pluxel 工具链内部独占                                                                                                                                   |
| `./plugins`                                                                                                                              | **删除**         | 删掉 `lintGuardPlugin`；仅存的内部复用工具（如 `host-vite` / `services` / 测试）收归 `./internal/*`                                                                |
| `./build`                                                                                                                                | **收归内部**     | 并入 `./internal/cli`（`packages/services/tsdown.config.ts` 改走内部入口或标准 `pluxel build`）                                                                    |
| `./vite/{declaration,environment,node-module,paraglide,source-graph,workbench-ui}`                                                       | **收归内部**     | 合并为 `./internal/vite`、`./internal/artifacts`、`./internal/paraglide`（供 `host-vite`/`services`/`workbench` 消费）                                             |
| `./internal/{agent,cli,control-inspection}`                                                                                              | **保留内部**     | 已有内部协作入口，继续服务 `cli` 与 `agent-sdk`                                                                                                                    |
| `./control`、`./database`、`./distribution`、`./resolver/oxc`、`./scripts`、`./workbench/artifact`、`./workspace/{fs,info,starter,vite}` | **待定归口**     | 仅由官方包（`cli`/`host-vite`/`services`/`agent-sdk`/`workbench`/`create`）消费；建议在 Phase 1 同步加 `./internal/` 前缀或于 Phase 1.5 统一归口（见下节待决问题） |

## 两阶段落地路线

### Phase 1：契约与入口收敛（先立架构、零规则语义重写风险）

1. **统一 Vite 入口与导出瘦身**：新增 `@pluxel/rolldown/vite` 统一 `pluxel(...)`，将内部工厂迁至 `./internal/*`，删除 `./oxlint` 与 `./plugins`，精简 `.` 导出。
2. **规则独占与前置门禁**：
   - 删掉 `lintGuardPlugin`、根仓 `oxlint.build.config.ts`、根仓及模板 `oxlint.config.ts` 中的 Pluxel 接线、8 处 `oxlint-disable-next-line pluxel/...` 注释、以及所有 `lintGuard` / `lint` 跳过选项。
   - `pluxel build` 前置强制执行只读 `lintPluginPackage`，并将 `targetAnalysis` 透传给 `pluginPackageTargets` 避免重复扫图。
   - 同步更新 `packages/test/src/vitest.ts`、`packages/host-vite`、`packages/services`、`packages/workbench`、`packages/cli`、`packages/core/vitest.config.ts`、`projects/host-targets`、`projects/docs`、`projects/plugin-market`、`plugins/permissions/vitest*.config.ts` 与两份项目模板。
   - 同步更新 `docs/development/plugin-package.md`、`docs/host/runtime-portability.md`、`docs/plugin-development/i18n.md`、`docs/plugin-development/testing.md` 与 `engineering/PLUGIN_SYSTEM.md` 等文档。
3. **本阶段 `pluxel lint` 执行方式**：暂保持内部调用 `plugin-lint.config.mjs`（仅在 `pluxel lint` 与 `pluxel build` 单次前置门禁运行，不再出现在任何 dev/test 路径）。

### Phase 2：进程内 OXC AST 规则引擎（彻底消除 oxlint 子进程）

1. **直接复用 `oxc-parser` 实现 14 条规则**：
   - 将 `packages/rolldown/src/workspace/oxlint/rules/{configs,imports,logging,plugins,plugin-parts}.ts` 的规则逻辑迁到共享的进程内 AST 检查器（复用 `parseStandaloneWithLang` 与统一诊断结构 `{ rule, file, line, column, message, fix? }`）。
   - 为 4 条可自动修复规则（`configs-use-no-redefault`、`plugin-base-class-requires-plugin-registration`、`plugin-optional-type-import`、`log-canonical-error-prop`）实现基于字节偏移的确定性文本修补与多轮收敛循环（复用现有 `lintSources` 的内容哈希收敛保护）。
2. **彻底移除 oxlint 子进程依赖**：
   - 删除 `packages/rolldown/plugin-lint.config.mjs`、`runOxlint` 与 `listLintSources` 中对 `vp lint --debug=files` 的依赖（文件遍历直接由 Node 结合 `.gitignore` 过滤完成）。
   - `pluxel lint` 源码检查耗时从秒级降至几十毫秒，且彻底消除 `// oxlint-disable` 绕过面。
3. **单文件 `transform` 实时门禁**：
   - 在 `createPluginSemanticsPlugin`（或紧邻的内部 `pluxel:source-contract` 插件）的 `transform` 阶段，复用已解析的 OXC AST 执行全部 11 条 `buildCritical` 规则。
   - 同步覆盖应用内联插件、`pluxel build --watch` 增量重建、Vite dev 与 Vitest，无需任何子进程或配置文件查找。

## 权衡、边界与待决问题

### 刻意权衡与边界

- **IDE 实时波浪线**：从用户 `oxlint.config.ts` 移除 Pluxel 插件后，VS Code 的 Oxlint 扩展不再实时标红这 14 条 Pluxel 规则，而是通过 `pluxel lint`、`vp run check`、`pluxel build`、以及 Vite dev / Vitest 报错呈现。这是为换取“唯一规则源、零模板维护成本、不可静默绕过”做出的明确取舍。
- **应用内联插件**：独立插件包受 `pluxel lint` 与 `pluxel build` 全量约束；应用（`standalone`/`modules`/Vite）中的内联 `BasePlugin` 在 Phase 1 继续受 `pluginSemanticsPlugin` 与 `configSourcePlugin` 的结构性编译错误保护，并在 Phase 2 通过 `transform` 内置 OXC 引擎补齐全部 11 条 `buildCritical` 规则（如 `plugin-no-process-exit`、`plugin-constructor-canonical-dependencies`）。
- **包边界不反转**：`@pluxel/rolldown/vite` 保持纯编译层，绝不引入 `@pluxel/host`；Node 运行时宿主能力继续归 `@pluxel/host-vite`。

### 实施前待确认

1. **`@pluxel/rolldown/vite` 统一插件命名**：推荐 `pluxel(...)`（与 `@pluxel/rolldown` 的 tsdown 插件 `pluxel(...)` 及 `@pluxel/host-vite` 的 `host(...)` 对称，避免 `pluxelVite` 在 `/vite` 子路径下重复词）；若预期单文件同时导入 tsdown 与 Vite 插件则可选 `pluxelVite(...)`。
2. **其余非编译类内部子路径的归口节奏**：`./control`、`./database`、`./distribution`、`./resolver/oxc`、`./scripts`、`./workbench/artifact`、`./workspace/*` 目前均仅由官方包消费。推荐在 Phase 1 同步统一归入 `./internal/*` 一次收净；若希望减小 Phase 1 diff 范围，也可先只收拢 `./oxlint`、`./plugins`、`./build`、`./vite/*`。

## 验收标准

### Phase 1 验收

- `packages/rolldown/package.json` 不再包含 `./oxlint`、`./plugins`、`./build` 及零散 `./vite/*` 公开导出；根仓不存在 `oxlint.build.config.ts`；全仓不存在 `lintGuardPlugin`、`lintGuard:`、`@pluxel/rolldown/oxlint` 或 `oxlint-disable.*pluxel`。
- `pluxel build` 在存在任一 14 条规则违规或 `package.json` 契约违规时，在打包前直接以只读 `pluxel lint` 失败并退出，且不修改磁盘文件；健康插件包单次 `pluxel build` 只执行一次 `analyzePluginTargets`。
- `projects/host-targets/vite.config.ts` 仅通过 `@pluxel/rolldown/vite` 的 `pluxel(...)` 完成 `embedded` / `node` / `cloudflare` 三目标构建，`@pluxel-example/host-targets#check-smoke` 通过。
- `plugins/permissions/vitest.config.ts` 不再手工引入 Paraglide Vite 插件且测试通过；`@pluxel/rolldown`、`@pluxel/cli`、`@pluxel/test`、`@pluxel/host-vite`、`@pluxel/services`、根仓 `vp lint` 与官方插件 `pluxel lint --workspace` 全部通过。

### Phase 2 验收

- `packages/rolldown` 不再存在 `plugin-lint.config.mjs` 与 `spawnSync(..., ['lint', ...])`；14 条规则的单元测试与 4 条 `--fix` 规则的幂等收敛测试全部通过。
- 在插件源码中写 `// oxlint-disable-next-line pluxel/plugin-no-process-exit` 后，`pluxel lint` 与 `pluxel build` 仍必然报错（不可绕过）。
- 应用内联 `BasePlugin` 违反任一 `buildCritical` 规则时，Vite dev / Vitest / `pluxel()` tsdown 构建均在单文件 `transform` 阶段直接报错。
