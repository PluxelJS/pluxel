# 插件源码准备与统一增量构建

前一版把 i18n 当成一个 CLI 命令，把 Workbench 和 Node 当成另外两条构建线，边界不够清楚。这里收敛为一条源码准备流水线。它同时服务 Vite dev、Rolldown 包构建、Host HMR、Agent 脚本和离线执行。

`pluxelI18n` 是 `@pluxel/rolldown` 中的源码准备提供者。当前实现由 `pluxelParaglideVitePlugin`、`paraglideBuildPlugin` 和包级编译函数分担，后续应由同一个准备协议连接它们。CLI 只负责选择包根和调用通用入口，不拥有导入修复或生成物规则。

## 统一的准备协议

准备工作分为四个阶段。

1. 从源码包、声明和实际导入发现准备输入
2. 按输入指纹生成一个可丢弃的源码和制品候选
3. 在 Host 或构建提交点原子接纳候选，失败时回滚
4. 暴露候选的源码输入、生成文件、制品摘要和失效范围

提供者按包根和输入指纹去重。新候选取代尚未接纳的旧候选，已接纳的运行时状态继续由各自的 last-known-good 事实持有。准备可以并行，接纳和提交仍沿用现有的有界批次与 owner 顺序。

每个提供者都应能被 Vite、Rolldown 和离线 runner 调用。提供者不启动业务插件，不求值 Host 生命周期，也不把生成文件的存在当成运行时状态。Host 只负责接纳候选、发布 Workbench 修订、加载 Node 模块和调度 worker。

## 各适配器的职责

| 入口            | 调用准备的时点                            | 负责的结果                               |
| --------------- | ----------------------------------------- | ---------------------------------------- |
| Vite dev        | `buildStart`、首次解析导入和 HMR 批次准备 | 生成源码、更新依赖 watcher、准备私有候选 |
| Rolldown 包构建 | 解析源码图之前                            | 生成源码、语义图、Workbench 和 Node 制品 |
| 通用离线 runner | 明确给定包根时                            | 执行所有能从包根发现的准备提供者         |
| Host            | 候选接纳点                                | 同步提交或回滚已经准备好的候选           |

CLI 不为 Workbench、Node 和 `imports` 各增加一个命令。需要离线预热时提供一个通用的 `pluxel prepare --root <包>`，它不接受功能专用开关，而是运行包能发现的提供者。现有 `pluxel i18n` 可以保留为易用入口，但它也必须调用同一个 runner，普通生成行为就包含导入修复，不再另设 `--fix`。完整的交付仍由 `pluxel build` 负责。

## `pluxelI18n` 的完整职责

`pluxelI18n` 同时拥有词条编译、生成入口、导入修复、输入观察和指纹计算。导入修复是它的准备结果，不是 CLI 的后处理步骤。

### 生成和导入入口

包内默认入口保持一份 `m` 实现。

| 包内导入         | 默认目标                     | 主要用途                                                         |
| ---------------- | ---------------------------- | ---------------------------------------------------------------- |
| `#i18n/messages` | `./.pluxel/i18n/messages.js` | `m` 和具名消息函数                                               |
| `#i18n`          | `./.pluxel/i18n/index.js`    | `resolveLocale`、`baseLocale`、`locales`、`isLocale` 和 `Locale` |

代码约定从 `#i18n/messages` 导入 `m`。现有根入口仍可重导出它，移除重导出前先迁移 Workbench Shell、权限插件等已知调用方。

### 导入修复的范围

提供者只修改源码工作区中能够证明属于当前包的 `package.json`。它不写入 `node_modules` 或已安装发行包，也不把每个包都预先塞入两个键。

准备时按以下顺序处理。

1. 从实际 importer、包声明和生成器输出收集需要的内部入口
2. 读取完整的 `imports` 对象，包括精确键、条件对象、通配键和显式屏蔽值
3. 只为缺失的生成入口补默认目标
4. 对已经指向 `.pluxel/i18n` 的工具链生成目标允许刷新，对自定义转发和条件保持原值
5. 对无法证明归属的目标、显式屏蔽或冲突映射报告诊断，不静默覆盖作者配置
6. 以比较并原子替换的方式写回，保留其他字段、换行和并发写入

导入映射和生成文件属于同一准备输入。新增、删除或改变其中任一项都会进入同一 watch 集合和缓存指纹。这样首个 `#i18n` 导入、独立 TypeScript 检查、Node 冷构建和 Vite 虚拟消息模块使用同一份输入。TypeScript 继续通过插件模板已有的 `moduleResolution: "bundler"` 读取包内映射，不增加 `paths`。

缺失默认映射的写回是可审查、幂等的工具链维护动作。它在比较后原子更新 `package.json`，不因为后续 Host 候选失败而伪造回滚。准备协调器会把这类由自身产生的 manifest 事件标记为已处理，避免 watcher 自己触发循环，同时重新读取并合并并发作者修改。

## Workbench 和 Node 的准备

Workbench 和 Node 不需要为制品增加 `package.json#imports`。它们使用声明位置和可达源码图定位入口，但仍属于同一个准备协议。

Workbench 提供者从 `workbench.define` 的 definition、entry key 和 renderer 或 Content 源码图生成 producer 或 Content 候选。Node 提供者从 `defineNodeModule` 或 `defineWorkerTask` 的声明、入口和可达依赖生成独立 ESM 候选。两者都把实际参与的 i18n 指纹放进修订和缓存键。

独立 Node builder 必须在 OXC 或其他源码图解析器解析 `#i18n/messages` 之前准备 importer 所属包。只由 worker 使用词条的干净包也必须能够冷构建。只改变词条时，Node watcher 应重新准备并生成新制品，保持正在运行的 worker 使用旧 URL，直到新候选接纳。

`pluxel build` 继续使用真实的 Workbench 和 Node 声明选择制品。通用 `prepare` 只预热提供者要求的源码和候选，不替代完整交付构建。

## HMR 与 Agent 的两阶段处理

当前 HMR driver 的 `pause` 会关闭自动接纳、等待已经排队的当前操作，然后继续收集 pending。它不会等待未来所有保存。缺口在于 pending 期间没有独立的源码准备阶段，生成词条和依赖制品可能仍停留在旧版本。

目标流水线如下。

```text
watch → 合并有限批次 → prepare 候选 → admit/commit
                         ↑ pause 期间继续
```

- `pause` 只暂停运行时接纳。它允许 i18n、语义图、Workbench 和 Node 在私有候选中准备最新有限批次
- `apply` 等待当前候选完成，只提交这一份快照并继续保持暂停。准备期间新来的修改进入下一批
- `resume` 提交一份当前候选后恢复自动接纳
- 新候选准备失败时保留上一个已接纳状态，失败批次等待修复或显式重试，不做无界定时重试
- `close` 取消未接纳的准备任务，排空已经开始的工作

Agent 脚本在执行前检查已接纳修订、源码摘要和准备状态。准备尚未完成或候选尚未提交时返回 `hmr_pending`，不会读取旧的生成文件继续执行。这样 Agent 修改词条、依赖或插件源码后，先由同一准备流水线生成最新输入，再由 `apply` 接纳插件代码。

准备阶段可以写入物理 `.pluxel/i18n`，也可以写入内容寻址的 Workbench 和 Node 缓存。它不能改变当前 Host catalog、运行中的 producer 或 worker。提交仍由 Host candidate 的 `commit` 和 `rollback` 管理。

## 现有实现的收敛方向

| 现有部分                                           | 收敛方向                                                                    |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| `createParaglideViteIntegration.prepare`           | 作为 i18n 提供者的准备实现，供 Host 批次和离线 runner 复用                  |
| `PluginArtifactCompiler.prepareWorkbenchArtifacts` | 作为 Workbench 候选准备实现，保留现有提交和回滚语义                         |
| `NodeArtifactCompiler`                             | 增加可复用的私有准备结果，让源码图、i18n 指纹和 artifact cache 一起进入候选 |
| `createHostViteDriver`                             | 将观察、准备和接纳分开，暂停时继续准备并暴露 prepared revision              |
| `attachProjectScripts`                             | 以已接纳 revision 作为执行门槛，继续保留现有 source hash 检查               |
| `plugin-metadata`                                  | 继续在包构建成功后回写交付清单，不承担源码解析前的导入修复                  |

相关实现见 [Paraglide 编译器](../../packages/rolldown/src/i18n/paraglide.ts)、[Vite i18n 集成](../../packages/rolldown/src/i18n/vite.ts)、[Workbench 编译器](../../packages/workbench/src/development/PluginArtifactCompiler.ts)、[Node 编译器](../../packages/services/src/development/node-compiler.ts)、[HMR driver](../../packages/host-vite/src/driver.ts) 和 [Agent 脚本门禁](../../packages/host-vite/src/console/attachment.ts)。

## 验收

- Vite dev、Rolldown 包构建和通用离线 runner 对同一个包生成相同的 i18n 文件、声明和 `imports` 映射
- 已有自定义转发、条件、通配映射和无关清单字段保持不变，重复执行、并发执行和写入冲突都可恢复
- 只在 renderer、只在 worker 以及同时使用两者的插件都能冷准备。Node 解析词条前不会遇到缺失生成文件
- `pause` 后连续修改词条和插件源码仍会准备最新候选。`apply` 只接纳有限快照，Agent 不会执行旧生成代码
- Workbench producer、Content 和 Node worker 在候选失败时保留上一个已接纳制品，词条修复后可由同一批次恢复
- 离线准备和完整 `pluxel build` 都不启动业务插件。Host 只在接纳阶段发布和执行制品
