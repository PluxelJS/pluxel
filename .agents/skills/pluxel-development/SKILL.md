---
name: pluxel-development
description: 开发、修改或排查 Pluxel 应用与插件；选择源码查询、隔离测试、开发服务日志和现有 Vite 控制台。框架维护另读仓库工程入口。
---

# Pluxel 开发

从项目 `AGENTS.md` 和目标包 scripts 确认入口。在消费项目根目录用 `vp exec pluxel …`，在 Pluxel 源码仓库用 `vp run pluxel …`。源码启动器报告 CLI 过期时运行 `vp run @pluxel/cli#compile`。用 `pluxel docs <path>` 读取当前安装版本的指南，路径相对项目 `docs/pluxel/` 或源码仓库的 `docs/`。

## 修改插件与应用

- 在插件包运行 `pluxel lint`，从工作区运行时用 `--root <包目录>`。加 `--fix` 修复能从源码确定的声明与 peer，审阅 diff。需要选择兼容范围时查 `development/plugin-package.md`。
- Plugin、Part、依赖与配置从 `plugin-development/index.md` 选择主题。拆分插件包、选择依赖方向（`attachTo`、桥接或中心注册表）前先读 `plugin-development/architecture.md`。公共契约和可恢复失败见 `plugin-development/contracts.md` 与 `plugin-development/better-result.md`。插件文件和持久化记录分别见 `plugin-development/fs.md`、`plugin-development/state.md`。
- 应用装配、服务安装与 Workbench 组合分别见 `host/configuration.md`、`host/services.md` 和 `workbench/composition.md`。查已安装插件的控制接口和类型材料用 `development/plugin-control.md`。
- 验证插件依赖、配置与生命周期用真实 lowering 的 `@pluxel/test`，显式安装所需服务并释放 test host。见 `plugin-development/testing.md`。普通函数可直接测试。
- 工具与服务见 `development/workspace-toolchain.md`，源码联调与归档 CI 见 `development/source-workspaces.md`。修改框架实现时按仓库 `AGENTS.md` 选择工程文档。

## 查包、跳转源码与部署配置

- **列出工作区包与子路径导出**：`pluxel agent list-packages [--filter <关键词>] [--plugins] [--json]`（SDK：`listWorkspacePackages`）。
- **跨包跳转任意 import 与导出符号**：`pluxel agent resolve-import [--from <文件>] [--exports] <specifier[#Symbol]>…`（SDK：`resolveImports`）。按 `@pluxel/hmr` / `@pluxel/source` / `development` 条件直接落位到作者源码（覆盖共享库、插件、子路径导出、`#imports` 与上游 `@pluxel/*` 源码），并可沿 `export *` / `export { a as b } from` 链直达符号定义位置。
- **定位插件声明与元信息**：单次定位用 `pluxel agent find-plugin-sources <包名或 ./目录>…`。筛选、对照或批改时，在 Node 脚本中从 `@pluxel/agent-sdk` 调用 `findPluginSources(targets, { root })`，把选中的条目直接传给 `inspectPlugin` 查 schema、Part、绑定或 Workbench 声明。见 `development/agent-sdk.md` 和 `development/inspection.md`。

编辑默认节点用插件的 `nodeAddress`，已有 fork 从 `file.nodesFor(plugin.definition)` 取 `node.address`。反查 YAML 字段时在 `file.nodes` 上调用 `node.locate(path)`。把地址交给 `patchDeploymentConfig`，预览 diff、校验后用 `writeDeploymentFile` 一次保存。

## 操作运行中的应用

1. 用 `pluxel agent show-dev-status` 确认 profile、Vite root、实例与 `application.state`，后续操作沿用该目标。多个匹配实例才加 `--instance ID`。确需启动时用项目的 `vp run dev`（或 `pitchfork start`）。进程故障先查 `pitchfork logs <service> --since 5min -n 100 --no-pager`。已注册 URL 可唤起服务，应用 ready 由 Host 报告。
2. 连续或跨文件修改运行中源码前，在同一实例用 `agent control-hmr pause` 等当前批次结算。检查完成后 `apply`，核对 HMR、应用报告与实际行为。失败保持暂停，修复后再 apply。只有本次暂停前为 auto、更新成功且没有待处理的变化才 `resume`。见 `development/dev-console.md` 的「HMR 批次控制」。
3. 查询实际采用的配置、Plugin 方法、Workbench RPC 或业务日志，用现有控制台的 `agent run-script`。在目标 Vite root 内写普通 TypeScript 导出函数并使用 `satisfies Script`，从 `@pluxel/agent-sdk/host` 导入类型。用 `sdk.plugin(Plugin.nodeAddress())` 取得 handle，`await plugin.instance()` 借用业务实例。内建能力在 `sdk.ctx`，已安装的根服务用 `sdk.ctx.service(Service)`。检查领域回执和日志。
4. 提交时用 `--receipt-file FILE` 保存原 receipt。超时后用 `agent get-script-result --receipt-file FILE` 查询，取消用 `agent cancel-script --receipt-file FILE`，始终绑定原实例。控制操作失败抛出保留领域信息的 `ScriptError`，业务方法遵循各自的失败协议。见 `development/scripts.md`。
