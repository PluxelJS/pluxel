# Coding agent 工作入口

应用/插件开发与在线排障使用 [pluxel-development skill](.agents/skills/pluxel-development/SKILL.md)；框架维护按下表选工程文档。官方插件源码由 [PluxelJS/plugins](https://github.com/PluxelJS/plugins) 维护，位于本仓的 `plugins/` submodule。在子仓提交源码，在本仓更新联调指针和 lockfile。已知文件直接定位，不为局部改动通读全部文档。

**首要目标：契约可读、行为可观测、修复可审查。** 权威输入必须明确；显式维护工具可以修复契约，运行时不得暗中改写错误输入以伪装成功，见[工程原则](engineering/DESIGN_PRINCIPLES.md#首要目标契约可读行为可观测修复可审查)。

## 分支与提交

已有任务沿用当前主题分支，独立任务从最新的 `main` 创建短期分支。所有 PR 都以 `main` 为目标。只在并行任务互相干扰时使用独立 worktree。详见[分支与合并](CONTRIBUTING.md#分支与合并)。

## 按任务读取

| 任务                                             | 必读入口                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作区工具、提交检查、开发服务                   | [工作区工具链](docs/development/workspace-toolchain.md)；检查涉及的 mise.toml、vite.config.ts、.vite-hooks、pitchfork.toml 与已有服务                                                                                                                                                                    |
| 跨仓库源码联调、下游 CI 安装                     | [源码工作区指南](docs/development/source-workspaces.md)按上游 Git SHA 或应用归档选择 setup                                                                                                                                                                                                               |
| 插件业务、配置、日志                             | [插件开发](docs/plugin-development/index.md)选择目标主题                                                                                                                                                                                                                                                 |
| 插件、包与源码定位、部署文件编辑                 | 查工作区包用 `vp run pluxel agent list-packages`，跳任意模块/符号用 `vp run pluxel agent resolve-import <specifier[#Symbol]>…`，查插件声明用 `vp run pluxel agent find-plugin-sources <包名或 ./目录>…`。批量查询或改写 YAML 写脚本调用 `@pluxel/agent-sdk`。 [Agent SDK](docs/development/agent-sdk.md) |
| 应用装配、部署、服务扩展                         | [内置插件](docs/host/fixed-plugins.md)、[装配](docs/host/configuration.md)、[移植](docs/host/runtime-portability.md)；扩展见 host/services                                                                                                                                                               |
| Workbench 导航、布局或视觉                       | [交互设计](engineering/WORKBENCH_DESIGN.md)、[Frontend](engineering/FRONTEND.md)                                                                                                                                                                                                                         |
| 文档编写与组织                                   | [文档职责](engineering/DOCUMENTATION.md)                                                                                                                                                                                                                                                                 |
| 框架、Context、生命周期、工具链或包边界          | [工程原则](engineering/DESIGN_PRINCIPLES.md)、[系统边界](engineering/PLUGIN_SYSTEM.md)，再从[工程索引](engineering/README.md)选领域                                                                                                                                                                      |
| 公共 API、配置、类型、错误、扩展点或资源生命周期 | [API 设计规则](.agents/rules/library-api-design.md)的执行方式、硬约束及对应规则；检查 exports 与真实调用方                                                                                                                                                                                               |
| 本地 Plugin 可恢复失败                           | [Better Result](docs/plugin-development/better-result.md)；保留原生 SDK、判定、回执和生命周期失败契约                                                                                                                                                                                                    |
| 在线操作                                         | [开发控制台](docs/development/dev-console.md)                                                                                                                                                                                                                                                            |
| 隔离回归                                         | [插件测试](docs/plugin-development/testing.md)；测试设施内部读[工程测试](engineering/TESTING.md)                                                                                                                                                                                                         |

链接按任务展开。明确修改点、契约、所有者、调用方和验证方式后开始实现。源码查询反映磁盘，线上采用状态由 Host 报告。

## 仓库约束

- `docs/` 维护公开用法，`engineering/` 维护架构与实现入口，`.agents/rules/` 提供设计方法。项目契约优先于通用默认；提案和历史记录不是当前 API 依据。文档冲突时核对 exports、实现、测试和调用方并修复。
- 当前服务本地工作区。修改契约时同步已知调用方，不为假设消费者保留兼容 alias、旧读取器或启动迁移；必要时一次性转换本地数据并删除转换代码。
- 保留原 API 名；只有命名冲突或来源歧义才加 alias，不为类型重复导入同一值，不添加无独立契约的 wrapper。
- 示例使用最短完整调用，包含必要的失败处理与资源释放。

## 服务与在线操作

- 依赖与任务使用 `vp`、`vp exec` 和 `vp run`。仓库与模板遵循[统一命令入口](docs/development/workspace-toolchain.md#统一命令入口)。修改模板时同步 README、AGENTS、安装行为与完成提示。
- 单包声明与 peer 用 `vp run pluxel lint --root ./plugins/<目录>` 检查，加 `--fix` 修复，随后审阅 diff。范围选择见[插件包指南](docs/development/plugin-package.md#检查与修复)。
- 修改服务前查配置与 Pitchfork 状态，优先用原生进程管理和有界日志（`pitchfork logs <service> --since 5min -n 100 --no-pager`）。已注册 URL 会唤起服务。并行 worktree 隔离 namespace 与数据目录。
- 在线配置、业务方法、Workbench RPC 与日志使用现有 Vite 控制台。先 `agent show-dev-status` 确认目标，脚本结果与取消使用原 receipt。见[开发控制台](docs/development/dev-console.md)、[脚本](docs/development/scripts.md)和[插件控制](docs/development/plugin-control.md)。
- 连续修改运行中源码前先 `agent control-hmr pause`。检查后在同一实例 apply 并验证报告与行为，失败保持暂停，成功且原模式为 auto 才 resume。详见[HMR 批次控制](docs/development/dev-console.md#hmr-批次控制)。

## 完成变更

- 日常改动按风险运行直接相关的检查。在所属包用 `vp test run tests/<file>.test.ts` 运行指定测试，必要时扩到包级或受影响的调用方。全仓 `vp run test` 和 `vp run verify` 用于明确的整仓验收。报告实际结果与未验证边界。见[局部验证](docs/development/workspace-toolchain.md#局部验证)。
- 类型、运行时、公开导出和示例应表达同一契约。
- 用户可见用法同步 `docs/`，内部边界同步所属工程文档；一处维护事实，其他入口链接。替换契约后搜索旧符号、入口和链接，包括生成项目的 AGENTS。
- 仅在[准备发布](engineering/RELEASING.md#稳定交付)时统一整理 `.tegami/*.md`。
- 不手改 package 版本或 `.tegami/publish-lock.yaml`；交给 Tegami。
