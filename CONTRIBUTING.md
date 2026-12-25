# 参与贡献

报告缺陷时请提供最小复现步骤、环境版本和相关日志。较大的 API 变动可以先开 Issue 讨论使用场景。安全问题请按[安全策略](SECURITY.md)私下报告。

提交代码前请阅读[贡献者许可协议](CLA.md)，提交 PR 时由贡献者本人勾选协议确认框。

## 分支与合并

**所有 PR 都以 `main` 为目标。** Pluxel 和[官方插件仓](https://github.com/PluxelJS/plugins)各自以 `main` 为唯一长期分支。日常开发、紧急修复和版本更新都走同一条评审流程。框架的已发布版本以 Git 标签和 GitHub Releases 为准。

每个独立任务从最新的 `main` 创建短期分支。已有任务沿用当前主题分支，把实现、调用方迁移、旧路径清理、测试和文档放在同一个可独立审查和回退的 PR 中。

维护者完成[合并审查](engineering/CONTRIBUTION_REVIEW.md)后使用 **Squash and merge**，用标题概括最终结果，正文保留重要决策和迁移影响。合并后可删除主题分支。

## 开始工作

首次参与时，按[工作区工具链](docs/development/workspace-toolchain.md)准备工具、依赖和提交检查。

```sh
git clone --recurse-submodules https://github.com/PluxelJS/pluxel.git
cd pluxel
```

从最新主线创建主题分支。示例中的 `origin` 指向官方仓库，使用 fork 时换成对应的上游远端名。

```sh
git fetch origin
git switch --no-track -c refactor/plugin-graph origin/main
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
