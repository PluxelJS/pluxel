# 参与贡献

报告缺陷时请提供最小复现步骤、环境版本和相关日志。较大的 API 变动可以先开 Issue 讨论使用场景。安全问题请按[安全策略](SECURITY.md)私下报告。

提交代码前请阅读[贡献者许可协议](CLA.md)，提交 PR 时由贡献者本人勾选协议确认框。

## 分支与合并

Pluxel 和[官方插件仓](https://github.com/PluxelJS/plugins)用 `development` 集成日常工作，`main` 保留稳定版本。GitHub 默认分支为 `main`，日常 PR 请选择 `development`。

**已有任务就沿用当前分支。** 实现、调用方迁移、旧路径清理、测试和文档一起交付。独立的规则调整、文档修订和局部小修，维护者完成相应检查后可直接提交到 `development`。相关小改动整理为一条可回退的提交。

| 需要 PR 的工作                                   | 来源                                    | 目标          | 合并方式              |
| ------------------------------------------------ | --------------------------------------- | ------------- | --------------------- |
| 独立功能、架构重构、需要单独评审的变更或外部贡献 | 从 `development` 分出的主题分支         | `development` | Squash and merge      |
| 稳定批次                                         | `development`                           | `main`        | Create a merge commit |
| 紧急修复                                         | 从 `main` 分出的 `hotfix/*`             | `main`        | Squash and merge      |
| 主仓版本更新                                     | Tegami 生成的 `tegami/version-packages` | `main`        | Squash and merge      |
| 同步紧急修复或版本更新                           | `main`                                  | `development` | Create a merge commit |

一个主题 PR 对应一个能独立审查和回退的变化。合并时用标题概括最终结果，正文保留重要决策和迁移影响。合并后可删除主题分支。

两条长期分支之间保留合并关系，让 Git 能识别上轮已经合入的提交。维护者的验收与同步步骤见[合并审查](engineering/CONTRIBUTION_REVIEW.md)。

```sh
git fetch origin
# 查看稳定批次、紧急修复和版本更新
git log --first-parent --oneline origin/main
# 查看下一批独立变更，略过同步提交
git log --first-parent --no-merges --oneline origin/main..origin/development
# 核对实际交付范围，包含合并时解决的冲突
git diff --stat origin/main...origin/development
```

## 开始工作

首次参与时，检出集成分支并按[工作区工具链](docs/development/workspace-toolchain.md)准备工具、依赖和提交检查。

```sh
git clone --branch development --recurse-submodules https://github.com/PluxelJS/pluxel.git
cd pluxel
```

需要独立评审时，从最新的集成分支开始。以下示例中 `origin` 指向官方仓库，使用 fork 时换成对应的上游远端名。

```sh
git fetch origin
git switch --no-track -c refactor/plugin-graph origin/development
git submodule update --init --recursive
vp install --frozen-lockfile
```

并行任务会互相干扰时，可用 `git worktree` 隔离。当前目录有未提交的改动时，只暂存本次任务涉及的文件或片段。

官方插件源码在 `plugins/` 子仓提交。按[插件维护说明](https://github.com/PluxelJS/plugins#开发与发布)完成验证后，主仓记录对应的子模块提交。依赖变化时一并更新主仓 lockfile。

## 提交 Pull Request

- 从[工程索引](engineering/README.md)定位所属契约。公共 API 遵循 [API 设计准则](.agents/rules/library-api-design.md)，跨包调用使用目标包公开的 `exports`。
- 说明要解决的问题、行为变化、验证结果和未覆盖的风险。交互变更附截图或录屏，跨仓变更互链 PR。
- 按[局部验证](docs/development/workspace-toolchain.md#局部验证)运行受影响的测试和类型检查。完整验收使用 `vp run verify`。公开用法同步 `docs/`，内部设计同步 `engineering/`。
- 日常 PR 在描述中记录用户可见变化和迁移要求。维护者准备发布时按[发布流程](engineering/RELEASING.md)统一整理 `.tegami/*.md`。
