# @pluxel/cli

Pluxel 命令入口。项目内固定版本后使用 `vp exec pluxel`；参数见 `pluxel <command> --help`。

```sh
vp add -D @pluxel/cli
vp exec pluxel docs development/index.md
```

| 任务                   | 命令与指南                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 创建 Plugin package    | `pluxel new`；[模板与安装](../../docs/development/tooling.md)                                                                                                |
| 列出工作区包与跳转源码 | `pluxel agent list-packages`、`pluxel agent resolve-import <specifier[#Symbol]>…`；[跨包跳转与包清单](../../docs/development/inspection.md#跨包跳转与包清单) |
| 列出插件文件与地址     | `pluxel agent find-plugin-sources <包名或 ./目录>…`；[脚本中的等价查询](../../docs/development/agent-sdk.md#从包名或目录找到插件)                            |
| 检查与发布 Plugin      | `pluxel lint [--workspace] [--fix]`、`pluxel publish`（构建统一使用 `vp pack`）。[插件包](../../docs/development/plugin-package.md)                          |
| 操作已有 Vite 应用     | `pluxel agent show-dev-status`、`pluxel agent control-hmr`。 [开发控制台](../../docs/development/dev-console.md)                                             |
| 本地与远端 Host 自动化 | `pluxel agent run-script`，查询或取消使用原 receipt。 [目标与回执](../../docs/development/scripts.md)                                                        |
| 跨仓库源码联调         | `pluxel source` / `workspace`；[源码工作区](../../docs/development/source-workspaces.md)                                                                     |
| 验证发行物             | `pluxel distribution`；[应用交付](../../docs/development/distribution.md)                                                                                    |

`vp exec pluxel agent --help` 列出 SDK 的终端操作。 [命令与 SDK 对照](../../docs/development/agent-sdk.md#终端命令)

完整应用由 `vp create @pluxel` 创建。查询插件源码和批量编辑部署 YAML 时，可以从 `@pluxel/agent-sdk` 导入普通 Node 函数。

命令按需加载能力，从调用项目解析可选包；`--help`、`--version`、`new` 不加载构建工具或 market SDK。发行版 launcher 委托项目 CLI；Git CLI 固定自身 checkout。`source install` 接入源码依赖及 docs/skill；npm 安装后用 `workspace setup` 物化发行资源。详细安装契约见工具链指南。

CLI 保留命令入口、挂载与服务进程管理；Agent SDK 拥有 agent 命令终端适配，普通 Node 调用直接使用 SDK 函数，见 [Agent SDK](../../docs/development/agent-sdk.md#终端命令)。实现入口见 [IMPLEMENTATION_INDEX.md](./IMPLEMENTATION_INDEX.md)。模板发布验证使用 `vp exec node packages/cli/scripts/smoke-plugin.ts`，覆盖仓库外 tarball 安装、生成、检查和构建。
