---
title: 工作区工具链
description: 使用 Vite+ 安装、验证与管理 Git hooks，使用 Pitchfork 管理后台开发服务与日志。
---

<span id="准备-checkout"></span>

## 准备本地开发环境

在 Pluxel 源码仓库根目录运行以下命令。工具版本由 `mise.toml` 固定。

```sh
mise trust
mise install
vp install --frozen-lockfile
vp run hooks:install
```

已有 Node.js 的环境也可使用[全局 Vite+](https://viteplus.dev/guide/global-cli)，运行 `vp env on pm` 按项目的 `packageManager` 安装 pnpm。生成器会进入新目录安装依赖，全局 `vp` 需在项目外也能执行。

<span id="每个工具维护什么"></span>
<span id="工具与配置分工"></span>

## 统一命令入口

| 操作               | 命令                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| 创建应用或独立插件 | `vp create @pluxel my-app` 或 `vp dlx @pluxel/cli@1 new --name @acme/orders`                               |
| 安装依赖           | `vp install`，CI 用 `vp install --frozen-lockfile`                                                         |
| 管理依赖           | `vp add`、`vp remove`、`vp update`。catalog 项目用 `vp exec pluxel pncat add <package>`，然后 `vp install` |
| 查看或运行项目任务 | `vp run`、`vp run <task>`                                                                                  |
| 调用 Pluxel CLI    | 应用内用 `vp exec pluxel <command>`，源码仓库根用 `vp run pluxel <command>`                                |

包脚本可直接调用已安装的工具。pnpm 工作区成员和 catalog 在 `pnpm-workspace.yaml` 声明，安装结果记录在 `pnpm-lock.yaml`。

<span id="构建检查与任务图"></span>
<span id="下游迁移到-vite-task"></span>
<span id="声明-vite-task-任务"></span>

## 构建、检查与任务图

`vp run check` 检查源码与插件清单，`vp run fix` 应用修复后审阅 diff。单包检查、可修复项与依赖写法见[插件包指南](./plugin-package.md#检查与修复)。

`package.json` 提供 `build`、`test`、`typecheck` 入口；各包均使用原生 `vite-plus` 的 `defineConfig(...)`，并从轻量纯 Node 入口 `@pluxel/rolldown/config` 组合任务与构建插件：根 `vite.config.ts` 使用 `pluxelWorkspaceTasks(...)`，Host 使用 `pluxelHostTasks(...)` + `pluxelApplication(...)`，工作区插件与共享库使用 `pluxelMemberTasks(...)`（插件在 `pack.plugins` 挂载 `pluginPackage()`），独立发布插件仓库使用 `pluxelStandalonePluginTasks(...)`。生成的应用按工作区成员的 `test` 脚本收集测试，需要自定义前置校验任务或 i18n 准备任务时，可在 `pluxelMemberTasks({ i18n: true, testPrerequisites: ['api:check'] })` 中显式声明，并与原生 `run.tasks` 对象合并。目录与测试分工见[应用脚手架](./starter-monorepo.md)。

## 局部验证

在所属包运行受影响的测试文件。需要按用例名筛选时加 `-t <pattern>`。

```sh
cd packages/core
vp test run tests/plugins/PluginIdentity.test.ts
```

需要先构建依赖时，从仓库根运行 `vp run @pluxel/core#check-tests tests/plugins/PluginIdentity.test.ts`。类型或公开入口变化时，加跑该包的 `check-types` 和直接调用方的测试。文档改动检查格式、示例和链接。

全仓测试用 `vp run test`，完整验收用 `vp run verify`。`workspace:verify` / `workspace:ci` 以 `vp lint --type-aware --type-check` 作为全仓类型检查权威，CI 将其拆分为 `ci:fmt` 与 3 个按域缓存的任务（`ci:lint:packages`、`ci:lint:plugins`、`ci:lint:projects`），仅对 `oxlint.config.ts` 忽略范围（`vendor/**`、`*.typecheck.*`、`scripts/tsconfig.json`）补充 `tsc --noEmit`；插件包已在 `compile` 预检通过，验收阶段只对非插件应用包追加缓存的 `lint:applications`。测试分层上，`packages/host` 拆为 `check-tests-node`（`unit` + `integration`）与 `check-tests-browser`，`packages/workbench` 统一为 4 个 Vitest project（`package`、`shell-node`、`shell-ui-unit`、`shell-ui-integration`），`packages/rolldown`、`packages/services`、`packages/host-vite` 按 `unit` / `integration` 分层运行并独立缓存（其中 `rolldown` 将依赖真实 Workbench Shell 产物的集成测拆入 `integration-workbench`）。资源受限时直接运行 `vp run --concurrency-limit=1 workspace:verify`，或用 `PLUXEL_TEST_MAX_WORKERS` 调整测试 worker 数。

### 编辑器测试发现

VS Code 的 Vitest 扩展按 `.vscode/settings.json` 排除构建产物、临时 fixture 和生成器模板。修改发现范围后，在 Testing 视图执行 **Refresh Tests**。

<span id="github-actions"></span>

## GitHub Actions CI 配置

主 CI（`.github/workflows/ci.yml`）对 PR 按差异选择检查范围，始终运行 `Repo Checks` 并由 `Verify` 汇总。`development` 和 `main` 的推送及手动运行都启用全量检查。只有当前 `main` 提交的推送检查成功后，Tegami 才能执行发布流程。

- `Core, CLI & Workbench`（`ci:core`）：无需安装浏览器；运行工具配置校验、治理检查、非 vendor 补充类型检查以及核心包/CLI/Workbench 测试（`@pluxel/host` 运行 `check-tests-node`）。
- `Browser & Worker Storage`（`ci:browser`）：按 `playwright-core` 版本缓存 `~/.cache/ms-playwright`，运行 `@pluxel/host#check-tests-browser`。
- `Vendor Packages`（`ci:vendor`）：构建、类型检查并测试 `vendor/*` 成员。
- `Rolldown`（`ci:rolldown`）：编译前置并以受控并发运行 `@pluxel/rolldown` 单元、核心集成与 Workbench 集成测试。
- `Services & Host Vite`（`ci:services-vite`）：运行 `@pluxel/services` 与 `@pluxel/host-vite` 分层测试。
- `Plugins`（`ci:plugins`）：启动 Redis，运行非原生插件测试与 Typst WASM 短测（`ci:smoke`）。
- `Repo Checks`（`ci:repo-checks`）：始终执行；运行 `ci:fmt`、按域缓存的 `ci:lint:packages` / `ci:lint:plugins` / `ci:lint:projects`、`lint:applications`、源码声明与产物声明校验，并在缺失时保存 pnpm store 缓存。
- `Example Apps & Market`（`ci:apps`）：构建与测试示例应用及 Plugin Market。
- `Docs Site`（`ci:docs`）：构建与类型检查 `pluxel-docs`。

各作业使用独立的 Vite+ 任务缓存分区（`vp-task-v3-<scope>-*`）并各自上传 `ci-task-report-<scope>` 任务耗时与缓存报告；当本作业全部任务均为缓存命中（`0 cache misses`）时跳过重复保存 `vp-task` 缓存。本地仍可用 `vp run workspace:ci` 执行完整等价集合；原生 Typst 及依赖它的应用由本地 `vp run verify` 验收。

- **发布包与脚手架冒烟**（`.github/workflows/release-smoke.yml`）：在 `development` 合入 `main` 的 PR 上自动运行。其他 PR 可用 `release-smoke` 标签或打包契约文件变更触发。也支持 `main` 推送、每日定时和手动运行。先由 `pack-tarballs` 一次性打包 `.release-tarballs` 产物，再由 `smoke-packages`、`smoke-delivery`、`smoke-templates` 三个作业并行消费 `PLUXEL_RELEASE_TARBALL_DIR` 验证已安装发行包、交付产物与脚手架模板。
- **Core 与 Host 基准**（`.github/workflows/core-bench.yml`）在 `main` 推送触及 Core/Context/Host 运行时或基准脚本时自动运行，也支持 `workflow_dispatch`。为 PR 添加 `bench` 标签会立即运行，保留标签时每次推送都会复测并更新同仓 PR 的基准评论。

文档站通过 `prepare:docs` 准备示例的类型依赖。Vercel 的 Vite+ 安装版本与 `mise.toml`、catalog 保持一致。

<span id="管理开发服务"></span>
<span id="端口与公开地址"></span>
<span id="端口与公开反向代理"></span>
<span id="agent-的日志与排障顺序"></span>
<span id="日志与问题排查顺序"></span>

## 管理后台开发服务与历史日志（Pitchfork）

先用 `pitchfork daemons --json` 查看当前工作区的服务名。源码仓库的插件宿主名为 `plugin-host`：

```sh
pitchfork start plugin-host
pitchfork status plugin-host
pitchfork logs plugin-host --since 5min -n 100 --no-pager
```

`pitchfork.toml` 直接声明启动命令（如 `vp run @pluxel/plugins-host#dev:server`）、端口与就绪条件，Pluxel CLI 不包装或耦合进程启动。反向代理监听 `8088`，开发进程使用分配的 `PORT`。公开地址优先采用 `PLUXEL_PUBLIC_ORIGIN`，其次为 `PITCHFORK_URL`。需要不经 Pitchfork 的前台调试时运行 `vp run dev:local`。查询应用就绪、HMR 和插件业务日志见[开发控制台](./dev-console.md)。

## 配置 Git Hooks（Vite+）

在仓库根目录运行 `vp run hooks:install` 启用提交检查，`vp hooks status` 查看状态。安装会改变 Git 查找钩子的目录。如果 `.git/hooks` 下已有自定义脚本，先确认如何保留它们。仓库内的子项目沿用根目录的提交检查。

`.vite-hooks/pre-commit` 运行 `vp staged`，检查规则在根 `vite.config.ts` 的 `staged` 中维护。`.vite-hooks/_/` 由 Vite+ 在本机生成。用 `vp hooks disable` 停用，或设 `VP_GIT_HOOKS=0` 临时跳过 Vite+ 钩子。

<span id="修改-hk-与-pkl-配置"></span>

### 更新后提交仍然调用 hk

Git 可以同时运行配置中注册的钩子和 `core.hooksPath` 下的脚本。旧 checkout 即使显示 Vite+ 已启用，也可能仍有独立的旧注册。先在仓库根目录查看来源。

```sh
git config --show-origin --get-regexp '^hook\.hk-pre-commit\.|^core\.hookspath$'
```

仅当本仓 `.git/config` 中的 `hook.hk-pre-commit` 段只注册了旧的 `hk run pre-commit --from-hook` 时，执行以下命令。保留其他自定义钩子和 `commit-msg` 检查。

```sh
git config --local --remove-section hook.hk-pre-commit
vp run hooks:install
git hook run pre-commit
```
