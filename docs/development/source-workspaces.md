---
title: 跨仓库源码开发
description: 从 Pluxel checkout 接入应用，或在 CI 中验证应用已提交的依赖归档。
---

先看项目 README 和 CI workflow，确定这次要验证的输入。两种 CI 都能固定版本。

| 要验证什么                         | 检出什么                                   | 如何安装                                              |
| ---------------------------------- | ------------------------------------------ | ----------------------------------------------------- |
| 应用能否配合指定的上游源码工作     | 应用和 Pluxel，CI 将上游固定到完整 Git SHA | 从 Pluxel checkout 执行 [Git 源码接入](#git-源码接入) |
| 应用提交中那批已经构建的包能否工作 | 只检出应用，提交中含 `.ci/pluxel/`         | 在应用根目录执行[归档 CI](#归档-ci)                   |

只用 npm 发行包的项目按 README 运行 `vp install` 和 `vp exec pluxel workspace setup`。工具安装见[工作区工具链](./workspace-toolchain.md#统一命令入口)。

<span id="准备-checkout-和-cli"></span>

## Git 源码接入

在选定的 **Pluxel checkout** 执行。下面假定应用与框架并列，应用目录名为 `app`。

```sh
git submodule update --init --recursive
vp install --frozen-lockfile
vp run @pluxel/cli#compile
vp run pluxel source install --root ../app --frozen-lockfile
```

`source install` 安装应用依赖、构建所需上游包并接入文档与 skill。首次为项目创建开发锁或有意更新它时，省略最后一条的 `--frozen-lockfile`。接入后在 **应用根目录** 运行 `vp exec pluxel source doctor` 和项目的 `vp run verify`。

在 Git 仓库中，`source install` 会安装针对该项目的 `commit-msg` 归档检查。仅当项目位于仓库根目录且提供 `.vite-hooks/pre-commit` 时，才尝试启用 [Vite+ 提交检查](./workspace-toolchain.md#配置-git-hooksvite)。已停用 Vite+ 或默认钩子目录中已有自定义脚本时，保留原设置。

- **普通应用的 Git CI** 用两次 `actions/checkout` 将应用与指定 SHA 的 Pluxel 分别检出到 `app/` 和 `pluxel/`，再执行上面的步骤。Runner 需要能读取所选上游和子模块。[GitHub 跨仓检出示例](https://github.com/actions/checkout#checkout-multiple-repos-side-by-side)
- **按框架 `plugins/` 子模块布局开发的插件仓库** 可直接用官方 `plugin-build.yml`。用 `jobs.<id>.uses` 固定 workflow SHA，通过 `framework-ref` 指定框架 SHA。只做构建测试时传 `pack-artifact: false`。[可复用 workflow 示例](./plugin-market.md#多包插件仓库)

## 归档 CI

在**干净的应用 checkout** 中运行。将 `PLUXEL_SOURCE_MODE=archive` 设为整个 job 的环境变量，本地复现时用 `export`。

```sh
export PLUXEL_SOURCE_MODE=archive
vp install --frozen-lockfile
vp exec pluxel source doctor
vp exec pluxel workspace setup
vp run verify
```

`.ci/pluxel/` 随应用提交固定上游包的内容和 CI 锁。Runner 跳过上游源码检出与构建，工具链和第三方依赖仍由安装源或缓存提供。pnpm store 与 Vite+ 任务缓存可分别复用，应用任务的缓存输入应包含模式和 CI 锁。

**更新归档**时，在已绑定上游的开发工作区运行 `vp exec pluxel source commit --all -m "说明"`。命令在上游原目录复用 Vite+ 构建缓存，导出所需包、更新 CI 锁并创建应用提交。要保留部分改动，先 `git add -p` 再省略 `--all`。普通业务提交可沿用原归档。

<span id="何时重新安装或构建"></span>

## 维护本地工作区

应用另有源码仓库时，在 `pluxel.sources.jsonc` 的 `sources` 声明 Git URL，并在首次安装前用上游 CLI 执行 `vp run pluxel source register /path/to/checkout`。在 `singletons` 中列出需要共享同一物理实例的包。绑定保存在本机的 `.pluxel/`，用 `vp exec pluxel source` 查看。切换 Pluxel 时从目标 checkout 运行 `vp run pluxel source install --root ../app --checkout .`。

调整依赖后在应用运行 `vp exec pluxel source install`。只需重建某个包时运行 `vp exec pluxel source build --package @pluxel/core`。运行中应用的变更按[开发控制台](./dev-console.md#hmr-批次控制)接纳。

<span id="文档skill-与接入状态"></span>
<span id="统一外部依赖"></span>

接入后，`docs/pluxel/` 和 `.agents/skills/pluxel-development/` 指向所用版本的资源。跨包管理第三方依赖版本见[工作区 Catalog](./starter-monorepo.md#添加与管理依赖)。
