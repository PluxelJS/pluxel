# 插件源码准备与制品增量更新

Pluxel 插件在开发、构建与测试中跨越三个有序阶段：**清单契约（Manifest）→ 图前源码准备（Pre-Graph）→ 图后派生制品（Post-Graph）**。本提案明确三者的结构边界、数据流与接纳协议，解决纯 worker 包 i18n 冷构建失败、Node 制品 watcher 绕过 HMR `pause` 门禁以及 `#i18n` 映射漂移三个具体问题，同时避免为单一源码生成器引入过度泛化的 Provider 注册框架。

## 核心架构：三层有序流水线，而非通用 Provider 总线

```text
[层 0：清单契约]  package.json#imports（作者拥有；dev/build 只读校验，lint --fix 显式写回）
                         │
                         ▼
[层 1：图前准备]  project.inlang + 词条 JSON ──(ensureParaglideForImport)──▶ .pluxel/i18n/* + fingerprint
                         │                                                   （无运行时状态，目录 stage 原子替换）
                         ▼
[层 2：模块图]    TS/JS + #i18n* 解析 ──(Vite / Rolldown / OXC)────────────▶ PluginDefinition + plans / declarations
                         │
                         ▼
[层 3：图后制品]  Workbench / Node 编译器（消费 plans + i18n fingerprint）──▶ 内容寻址制品候选
                         │                                                   （开发期经 HostViteAttachment 接入）
                         ▼
[接纳边界]        Host candidate commit / rollback ◀───────────────────────── 同步原子切换可见状态
```

### 为什么不把 i18n、Workbench 和 Node 抽象为同一套 Provider 协议

| 维度           | 图前源码准备（i18n）                                                                              | 图后派生制品（Workbench / Node）                                                                                             |
| -------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **依赖方向**   | 必须在 OXC / TS / Vite / Rolldown 解析源码图**之前**完成，否则 `#i18n*` 无法解析                  | 必须在源码图解析和 semantic lowering **之后**执行，消费其产出的 `WorkbenchFederationProducerPlan` 或 `NodeModuleDeclaration` |
| **上下文依赖** | 仅依赖规范化 `packageRoot`、词条输入与 `package.json#imports`                                     | Workbench 依赖 `applicationRoot` 的 Shell peers 兼容签名；Node 依赖入口声明与原生依赖 owner chain                            |
| **落盘与回滚** | 写入包内可重建缓存 `.pluxel/i18n/*`；目录 stage + rename 失败即不覆盖旧文件，天然 last-known-good | 写入内容寻址缓存或 `dist/`；通过 `prepareCandidate → commit / rollback` 与运行中 catalog 原子切换                            |
| **离线触发**   | 可脱离应用独立运行（`pluxel i18n --root <包>`），供独立 `tsc` 检查或冷启动预热                    | 完整交付由 `pluxel build` 按真实声明选择；脱离应用的裸 `--root` 无法为 Workbench 预热有效开发缓存                            |

因此，**不引入通用 Provider 发现协议，也不新增通用 `pluxel prepare` 命令**。系统保留两处已有且职责正交的扩展点：图前的单原语 i18n 准备守卫，以及图后的 `HostViteAttachment`（开发）与 `pluginArtifactBuildPlugin`（构建）。

## 层 0 与层 1：i18n 清单所有权与统一解析前守卫

### 1. 统一解析前守卫 `ensureParaglideForImport`

当前 Vite dev（[vite.ts](../../packages/rolldown/src/i18n/vite.ts)）、Vite build（[vite-build.ts](../../packages/rolldown/src/i18n/vite-build.ts)）、Rolldown 包构建（[bundler.ts](../../packages/rolldown/src/i18n/bundler.ts)）和 Workbench 语义分析（[semantic-lowering.ts](../../packages/rolldown/src/workbench/semantic-lowering.ts)）各自重复组合 `paraglideImportPackageRoot → compilePluxelParaglide → requireParaglideSettingsForImport`，而 Node 编译器（[node-module.ts](../../packages/rolldown/src/plugin-artifact/node-module.ts)）遗漏了这条链路。

在 `@pluxel/rolldown` 收敛为单一图前守卫原语：

```ts
type ParaglidePreparationGuard = (
	specifier: string,
	importer: string | undefined,
	options?: { cache?: Map<string, Promise<CompiledPluxelParaglideProject | undefined>> },
) => Promise<CompiledPluxelParaglideProject | undefined>
```

职责与不变量：

- 非 `#i18n` / `#i18n/*` 或无本地 `importer` 时直接返回 `undefined`，零额外 I/O。
- 定位 `importer` 所属包根（`realpath` 规范化），校验 `package.json#imports` 是否具备所需入口，然后按包根 + 输入指纹单飞（single-flight）调用 `prepareParaglidePackage`。
- `fingerprint` 同时覆盖 `project.inlang/settings.json`、词条 JSON、编译器版本与 `package.json` 中 `#i18n*` 的 `imports` 切片，确保映射或词条任一变化都精确失效。
- 写盘沿用 [paraglide.ts](../../packages/rolldown/src/i18n/paraglide.ts) 的目录 stage + 原子替换，不引入多余的事务包装；编译失败不覆盖已有 `.pluxel/i18n`。
- `pluxel i18n` CLI 继续作为显式离线入口调用同一 `compilePluxelParaglide`，不承担修改 `package.json` 的职责。

### 2. 包内导入约定

| 包内导入         | 默认目标                     | 主要用途                                                         |
| ---------------- | ---------------------------- | ---------------------------------------------------------------- |
| `#i18n/messages` | `./.pluxel/i18n/messages.js` | `m` 与具名消息函数                                               |
| `#i18n`          | `./.pluxel/i18n/index.js`    | `resolveLocale`、`baseLocale`、`locales`、`isLocale` 与 `Locale` |

新代码统一从 `#i18n/messages` 导入 `m`。根入口 `#i18n` 暂保留 `m` 重导出，待 Workbench Shell、权限插件等已知调用方迁移完成后统一移除。TypeScript 继续经插件模板的 `moduleResolution: "bundler"` 解析 `package.json#imports`，不引入 `tsconfig.paths`。

### 3. `package.json#imports` 的读写边界（只读校验 + `lint --fix` 写回）

沿用仓库在[工程原则](../DESIGN_PRINCIPLES.md#首要目标契约可读行为可观测修复可审查)和 [plugin-deps.ts](../../packages/rolldown/src/cli/rules/plugin-deps.ts#L6-L13) 确立的所有权纪律：**`package.json#imports` 是作者拥有的源码声明，不是运行时或构建期隐式维护的副产物**。

- **只读路径（Vite dev、`resolveId`、`pluxel build`、`pluxel i18n`、`pluxel lint`）**：绝不写回 `package.json`。若包内存在 `project.inlang/settings.json` 或代码导入 `#i18n*`，但 `imports` 缺失对应键、指向失效的 `.pluxel/i18n` 路径或存在归属冲突，直接抛出带包路径与缺失键名的诊断错误，并指引运行 `pluxel lint --fix`。
- **显式写回路径（`pluxel lint --fix` 与脚手架模板）**：作为唯一自动修改入口，使用 [plugin-lint.ts](../../packages/rolldown/src/cli/plugin-lint.ts) 已有的 `jsonc-parser` 增量编辑 + `compare-and-rename` 原子写回：
  1. 仅作用于源码工作区内可证明归属当前包的 `package.json`，不触碰 `node_modules` 或发行包。
  2. 完整解析 `imports`（含精确键、条件对象、通配键与显式 `null` 屏蔽），仅补齐缺失默认键。
  3. 仅允许刷新已经指向 `./.pluxel/i18n/*` 的工具链受管目标；作者自定义转发、条件对象或通配映射保持原值不动。
  4. 对显式 `null` 屏蔽或冲突映射报错，不静默覆盖作者配置。

去掉 dev/build 自动写回后，天然消除了只读 CI 脏树、多包并行写冲突以及 watcher 自触发循环与并发合并复杂度。

## 层 3：补齐 Node 制品的冷构建与 i18n 指纹联动

Workbench（[PluginArtifactCompiler.ts](../../packages/workbench/src/development/PluginArtifactCompiler.ts)）已具备完整的 semantic plan 消费、i18n 指纹参与缓存键以及 `prepareCandidate` / `commitPrepared` 协议。Node 制品链路需按同等标准补齐三项：

1. **冷构建前调用统一守卫**：在 [node-module.ts](../../packages/rolldown/src/plugin-artifact/node-module.ts#L211-L227) 的 `analyzeNodeModuleSourceGraph` 循环内，调用 `resolveWithOxc` 之前先执行 `ensureParaglideForImport(item.specifier, file, paraglideCache)`，并记录参与的所有 `CompiledPluxelParaglideProject`。由此，仅在 worker 中使用词条的干净包可直接冷构建，并在 `NodeModuleSourceAnalysis` 中同步返回参与的 i18n 项目集合。
2. **i18n 指纹进入缓存键与观察集**：[NodeArtifactCompiler](../../packages/services/src/development/node-compiler.ts) 从源码图分析结果读取参与的 `CompiledPluxelParaglideProject`：
   - 将每个参与包的 `packageRoot + fingerprint` 按字典序写入 `computeNodeSourceHash`，使仅修改词条即可产出新的内容寻址 `.mjs`；
   - 跳过对 `.pluxel/i18n` 生成文件的直接监听，改为追踪权威的 `watchFiles` / `watchRoots`（`project.inlang/settings.json` 与词条 JSON）。
3. **两阶段候选与旧 worker 保持**：将 `NodeArtifactCompiler` 的单次编译拆分为“准备不可变 `.mjs` 产物候选（含校验）”与“同步切换 `activeUrl` 并触发订阅更新”。编译中或编译失败时运行中的 worker 继续使用旧 URL，词条或源码修复后由同一路径恢复。

## HMR 批次与 `HostViteAttachment` 统一接纳

### 1. 收编 Node 私有 watcher 到现有 `HostViteAttachment` 协议

当前 [node.ts](../../packages/services/src/development/node.ts#L36-L71) 的 `nodeArtifacts()` 已经接入了 [HostViteAttachment](../../packages/host-vite/src/attachments.ts#L25-L31)，但存在明显缺口：

- `prepareCandidate` 只处理了已打包制品（`readLoadedNodeArtifacts`），未覆盖源码编译的 Node 制品；
- 未实现 `tracks(file)`；
- `NodeArtifactCompiler` 仍在内部自建独立 `chokidar` watcher 并在回调中直接重建与调用 `onUpdate`，**完全绕过了 [driver.ts](../../packages/host-vite/src/driver.ts) 的 `pause` / `apply` 与 Agent 门禁**。

收敛方案（复用现有 `HostViteAttachment`，不造第二套协调层）：

- 当 `NodeArtifactCompiler` 由 `nodeArtifacts()` 挂载到 `host-vite` 时，以 `watch: false`（外部驱动模式）运行，关闭私有 `chokidar` 直通路径；独立非 Vite 宿主与隔离测试仍保留原有可选 `watch` 开关。
- `nodeArtifacts()` 向 `host-vite` 暴露 `tracks(file)`（覆盖已登记 Node 入口的可达源码图及其关联的 i18n `watchFiles`）与受控的批次刷新入口，将新增/变化的 Node 依赖路径注册到 `host-vite` 的统一文件观察器。
- [host-vite.ts](../../packages/host-vite/src/host-vite.ts#L129-L133) 的 `updateArtifacts` 从只传 `batch.changes[0]?.file` 升级为接收完整 `batch`（`changes` + `full`），确保 `pause` 期间积累的多文件变更在 `apply` 时一次完整处理（含 Workbench Content 与 Node 制品）。

### 2. 维持单阶段有限批次，不在 `pause` 期间后台预编译

[driver.ts](../../packages/host-vite/src/driver.ts) 保持单阶段有限批次状态机：

```text
watch 事件 ──▶ 合并有限批次（pending） ──▶ auto flush / 显式 apply
                                             ├─ 1. 图前准备：受影响包的 i18n（ensureParaglide）
                                             ├─ 2. 失效与求值：Vite module graph + semantic pass（仅当含 source 变更或 full）
                                             ├─ 3. 图后准备：HostViteAttachment.prepareCandidate / artifact 候选构建
                                             └─ 4. 原子接纳：同步 commit 或 rollback（失败保留上一已接纳态）
```

**不采用“`pause` 期间后台预编译语义图和制品”方案**，理由明确：

- `pause` 用于连续编辑多文件，中间保存态通常语法、类型或词条不完整，后台反复触发编译会制造无效报错日志、CPU 争用与缓存抖动；
- semantic lowering 运行在 Vite module runner 求值路径上，无法脱离 module graph 独立构造“私有语义候选”。

各控制动作与门禁语义：

| 动作 / 检查                                                                           | 确定行为                                                                                                                                                    |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `control-hmr pause`                                                                   | 关闭自动接纳，等待已在执行中的单个批次结束；随后仅低成本累计 `pending`（涵盖源码、词条与 Node 制品依赖），不触发编译或 worker 热更新                        |
| `control-hmr apply`                                                                   | 冻结当前 `pending` 快照，按 1→4 顺序完整执行并提交后保持 `paused`；执行期间新到来的保存进入下一批 `pending`                                                 |
| `control-hmr resume`                                                                  | 执行一次当前 `pending` 快照并恢复 `auto` 自动接纳                                                                                                           |
| 批次失败                                                                              | 保留上一个已接纳的 Host catalog、Workbench 制品与 worker URL；失败批次留回 `pending`，等待新编辑或显式 `apply`，不做无界定时重试                            |
| `close`                                                                               | 拒绝新操作、排空进行中的批次并释放所有附件                                                                                                                  |
| Agent 脚本执行（[attachment.ts](../../packages/host-vite/src/console/attachment.ts)） | `driver.assertApplied()` 同时覆盖源码、i18n 词条与 Node 制品变更；任何未接纳的 pending 或在途批次一律返回 `hmr_pending`，防止读取旧生成文件或旧 worker 制品 |

## 现有实现的收敛映射

| 模块                                                                                                                                                                                                       | 修改点                                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| [paraglide.ts](../../packages/rolldown/src/i18n/paraglide.ts) / [bundler.ts](../../packages/rolldown/src/i18n/bundler.ts)                                                                                  | 将 `package.json#imports` 切片纳入指纹；抽取共享只读守卫 `ensureParaglideForImport`                                                                  |
| [vite.ts](../../packages/rolldown/src/i18n/vite.ts) / [vite-build.ts](../../packages/rolldown/src/i18n/vite-build.ts) / [semantic-lowering.ts](../../packages/rolldown/src/workbench/semantic-lowering.ts) | 统一复用 `ensureParaglideForImport`，缺失 `imports` 映射时只读报错并指向 `pluxel lint --fix`                                                         |
| [plugin-lint.ts](../../packages/rolldown/src/cli/plugin-lint.ts)                                                                                                                                           | 新增 `#i18n` / `#i18n/messages` 映射校验规则，并在 `--fix` 中按 `jsonc-parser` + compare-and-rename 安全写回                                         |
| [node-module.ts](../../packages/rolldown/src/plugin-artifact/node-module.ts)                                                                                                                               | OXC 解析前调用 `ensureParaglideForImport`，并在分析结果中返回参与的 i18n 项目集合                                                                    |
| [node-compiler.ts](../../packages/services/src/development/node-compiler.ts) / [node.ts](../../packages/services/src/development/node.ts)                                                                  | 将 i18n 指纹与观察文件纳入 Node 缓存与追踪；`nodeArtifacts()` 实现 `tracks` 与外部驱动批次刷新，接入 `HostViteAttachment` 时关闭私有 `chokidar` 直通 |
| [host-vite.ts](../../packages/host-vite/src/host-vite.ts) / [driver.ts](../../packages/host-vite/src/driver.ts)                                                                                            | `updateArtifacts` 接受完整 `HostViteBatch`；统一调度 i18n 图前准备与附件图后刷新                                                                     |
| [attachment.ts](../../packages/host-vite/src/console/attachment.ts)                                                                                                                                        | 复用统一的 `driver.assertApplied()` 门禁，无需新增第二套准备修订状态                                                                                 |

## 验收

- Vite dev、Rolldown 包构建、Node 独立编译器和 `pluxel i18n` 对同一个包生成一致的 `.pluxel/i18n/*` 与 `fingerprint`，且在 dev 与 build 过程中均不修改 `package.json`。
- `pluxel lint` 在包存在 `project.inlang/settings.json` 或 `#i18n*` 导入但 `imports` 缺失或冲突时报错且不写盘；`pluxel lint --fix` 仅补齐缺失默认键、刷新指向 `./.pluxel/i18n/*` 的受管目标，保留自定义转发、条件映射、通配键与无关字段，对显式 `null` 屏蔽报错不覆盖。
- 仅在 renderer、仅在 worker 以及同时使用两者的干净插件包均可冷构建；Node 源码分析解析 `#i18n/messages` 前不会因生成文件缺失报错。
- 仅修改词条时，Node 制品计算新内容哈希并重建；重建中与编译失败时运行中 worker 保持旧 URL，词条修复后可在同一批次恢复。
- `control-hmr pause` 后连续修改普通源码、词条与 worker 文件均不触发后台编译或 worker 热替换；`apply` 前执行 Agent 脚本返回 `hmr_pending`；`apply` 一次完成图前 i18n 准备、模块求值与图后制品提交并保持暂停。
- `pluxel i18n`、`pluxel lint` 与 `pluxel build` 均不启动业务插件；Host 仅在接纳阶段发布并执行制品。
