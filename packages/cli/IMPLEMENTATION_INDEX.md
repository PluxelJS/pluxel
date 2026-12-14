# @pluxel/cli — Implementation Index

## Public surface

- `packages/cli/bin/pluxel.mjs`：唯一命令入口。
- `packages/cli/package.json`：导出 `./pncat` 配置入口与 `./package.json`。

需要 library API 时直接使用领域包：

- 部署预检从 `@pluxel/agent-sdk` 调用 `validateDeploymentFile` 或 `readDeploymentConfigSchema`。配置命令解析环境参数、渲染报告并设置退出码。
- 运行脚本使用 `@pluxel/agent-sdk` 的 `runScript({ target, file })`。本地目标选择运行中的 Vite 实例，远端目标提供 Management 端点和凭据。
- 调用已导出的业务命令使用生成包的 Cap’n Web 声明。需要动态解析 argv 时，使用 `@pluxel/commands/capnweb` 的 `createRemoteCommandCli()`。
- lint、i18n 与构建配置：`@pluxel/rolldown/internal/cli`（官方 CLI 协作）、`@pluxel/rolldown/config`（原生 Vite+ `pack`/任务/治理入口）、`@pluxel/rolldown/vite`；

## Command loading

- `src/cli.ts`：root wiring，只静态加载命令 manifest。
- `src/command-manifest.ts`：CLI 自有领域的帮助、参数与 lazy command 映射，挂载 SDK 的 dev children。
- `src/commands/cmd.ts` 处理 `pluxel cmd` 入口。从调用方指定的契约文件或包导出读取清单，按公开路径和快捷路由生成帮助，向业务端点调用相应方法。
- `src/vault-manifest.ts` 和 `src/commands/vault.ts` 提供 `pluxel vault` 离线运维入口。命令借用 Core Vault 的发布包编解码和挂载维护操作。 [离线 Vault 运维](../../docs/host/configuration.md#离线-vault-运维)
- `src/commands/`、`src/scaffold/` 按命令加载实现。
- `@pluxel/agent-sdk/internal/cli`：agent 命令及其终端适配，所有权与内部导出见 [Agent Workflow](../../engineering/AGENT_WORKFLOW.md#终端适配与命令挂载)。服务启动位于 `pluxel dev`，实例状态查询由 `pluxel agent show-dev-status` 复用 SDK。
- `src/source/`：source checkout 扫描、package/repository DAG、开发机 pnpm 接线、构建与 Git 提交。归档锁与安装后诊断由 `src/source/archive.ts` 负责；安装前的 Node 入口为 `bin/source-pnpmfile.cjs`。

Scaffold 内部边界：

- `src/scaffold/source.ts`：区分并取得 bundled/local template root；
- `src/scaffold/contract.ts`：严格解析 `pluxel-template.jsonc`；
- `src/scaffold/prompts.ts`：收集并验证答案，不写文件；
- `src/scaffold/render.ts`：纯 `.tpl` interpolation；
- `src/scaffold/plan.ts`：编译包含最终字节和 destination preflight 的 immutable plan；
- `src/scaffold/materialize.ts`：只写 plan 已授权的 outputs；
- `src/scaffold/index.ts`：Gunshi/Clack command、安装和用户诊断。

这些模块没有 package export，也不是第三方 generator API。

CLI scaffold 只有 Plugin package identity 和 bundled `plugin` template。完整 example workspace 与固定 starter
归 `@pluxel/create`；上游文档由 `docs` 命令读取；`src/workspace/setup.ts` 统一管理消费方文档、skill 与接入状态。发行资源由 `scripts/copy-development-resources.mjs` 从唯一正文生成。

可选能力：

- `lint`、`i18n`、`workspace` → `@pluxel/rolldown`（插件与宿主构建统一通过 `vp pack` 与 `@pluxel/rolldown/config` 执行）；

`publish` 直接提交市场 HTTP 通知并输出持久回执，不加载可选 market 包；npm 拥有发布与 provenance，市场拥有收录结果。

缺少可选能力只影响对应命令；`--help` 和 `new` 保持可用。

## Ownership

- CLI：唯一 executable、命令挂载、自有领域的交互与输出、服务进程管理；
- Rolldown：构建 overlay、import tracking 和 workspace build helpers；
- Host-vite：Vite 开发/生产模块求值、更新与开发控制台；Services 的开发入口组合官方服务附件。
