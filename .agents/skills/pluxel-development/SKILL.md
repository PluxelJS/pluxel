---
name: pluxel-development
description: 开发、修改或排查 Pluxel 应用与插件；选择源码查询、隔离测试、开发服务日志和现有 Vite 控制台。框架维护另读仓库工程入口。
---

# Pluxel 开发

先读项目 `AGENTS.md`、目标包 scripts 与已安装版本。在自己的 Node 脚本里从 `@pluxel/agent-sdk` 导入普通函数。插件、Part、schema 和部署配置的定位优先用 SDK，按返回的文件和行列读源码。查已运行实例时由同一入口提交任务，Host 执行的函数从 `@pluxel/agent-sdk/host` 导入 `Script`。

## 入口与职责

- 在项目根调用 CLI：下游用 `vp exec pluxel …`，Pluxel 源码仓库用 `vp run pluxel …`。首次 checkout 或启动器报告 CLI 过期时，先运行 `vp run @pluxel/cli#compile`。
- Plugin/Part 拥有业务与声明；Host 拥有装配、配置输入和服务安装；Vite 拥有开发期执行与 HMR。Core 自带 `events/logger/effects`、`ctx.fs()`、`ctx.tinybase` 和 `ctx.vault`；应用通过 `coreConfig.zenfs` 选择数据后端，通过 `coreConfig.logtape` 选择日志输出，直接填写原生配置。应用在插件或 fork 条目上声明配置、绑定与启动意图。Host 在同一份 `pluxel.yaml` 中保存节点配置和部署策略；编辑后可从 Host 查询保存及采用结果。Vault 后端由 `coreConfig.vault` 配置，凭据操作按需初始化；Pg、Workbench 等服务由应用安装；托管 SQL 从 Services 子入口接入并使用原生 Drizzle，应用也可自管连接。
- 默认工作区用 `vp install` 安装依赖、`vp exec` 执行命令、`vp run` 执行 package scripts 与任务图；全局 CLI 按 `packageManager` 选择包管理器，项目本地 Vite+ 管构建工具与缓存，hk 管提交检查，Pitchfork 管托管进程；`mise.toml` 仅提供工具安装与版本固定。Pluxel 也支持前台命令和手动 Vite。

正文优先读项目 `docs/pluxel/`，源码仓库则读 `docs/`；下表路径相对该目录。`pluxel docs <path>` 输出当前来源正文。入口缺失或源码来源不明时读 `development/source-workspaces.md`，按 Git/npm 接入方式修复，不复制另一版本文档。

## 按任务选正文

| 任务                                    | 读取入口与使用边界                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 修改 Plugin/Part                        | `plugin-development/index.md` 选对应主题；公共契约、失败、并发或取消先读 `plugin-development/contracts.md`，可恢复失败再读 `plugin-development/better-result.md`   |
| 装配应用或服务                          | `host/configuration.md`；扩展服务读 `host/services.md`，不要混用生产应用、独立 Host 与 test host API                                                               |
| 插件状态、偏好或有界结构化记录          | `plugin-development/tinybase.md`；使用原生 Store，Host 托管恢复与保存；部署配置继续使用 `configs.use()`                                                            |
| 插件文件、后端或文档保存                | `plugin-development/fs.md`；Host 后端与 config/state 接线读 `host/configuration.md` 对应章节，保留原生 errno 和完整提交                                            |
| 定位声明、应用绑定或编辑部署文件        | `development/agent-sdk.md` 用 `pluxel agent find-plugin-sources` 或 `findPlugins` 查插件地址和部署节点的位置。查 schema、Part 或绑定看 `development/inspection.md` |
| 复用插件 UI 或向中心注册来源            | 见 `workbench/composition.md`。发现 Attachment 用 `inspectPlugin` 的 `workbench` section 查导入和声明，见 `development/inspection.md`。                            |
| 验证插件依赖、配置或生命周期            | `plugin-development/testing.md`；使用真实 lowering 的 `@pluxel/test`，显式安装所需服务并释放 test host；普通函数用普通测试                                         |
| 部署应用的自动化脚本                    | `development/scripts.md`；外部用 `runScript` 或 CLI 提交普通 `Script`、原 receipt 查询与取消；目标必须显式授权脚本执行                                             |
| 取得插件类型、配置源码与业务实例        | `development/plugin-control.md`；`./control`、材料同步、`sdk.plugin(Provider.nodeAddress())`、配置、实例及 JSDoc；外部类型依赖使用匹配版本                         |
| 为现有应用发现可调用的插件业务接口      | 在 `catalog.json` 按成员名找插件或服务，用 `@pluxel/agent-sdk` 查业务签名或配置，见 `development/plugin-control.md`                                                |
| 操作运行中的应用、分批接纳源码修改      | `development/dev-console.md`；使用现有 Vite 控制台与 HMR 批次控制，隔离 host 不能证明在线状态                                                                      |
| 安装工具、管理服务或修改任务缓存/hk/Pkl | `development/workspace-toolchain.md`；先看现有配置与服务                                                                                                           |
| 源码联调、安装、catalog 或开发文档接入  | `development/source-workspaces.md`；source doctor 不证明构建产物最新，按需 source build                                                                            |
| CLI、构建/HMR、包导出或发布             | `development/tooling.md`、`development/plugin-package.md`；跨包职责查 `reference/package-matrix.md`                                                                |

框架内部维护按仓库 `AGENTS.md` → `engineering/README.md` 选择领域。表格是路由，不是通读清单；已明确契约、所有者、调用方和验证方式后开始修改。

只需插件位置和地址时，运行 `pluxel agent find-plugin-sources <包名或 ./目录>…`。需要筛选、对照源码或批改配置时，直接写 Node 脚本，从 `@pluxel/agent-sdk` 调用 `findPlugins(targets, { root })` 一次取得条目。把条目传给 `inspectPlugin` 查 schema。修改默认节点用具体插件的 `nodeAddress`，修改已有 fork 用 `file.nodesFor(plugin.definition)` 返回的节点 `address`。只有 YAML 字段路径时，从 `file.nodes` 筛选 `node.locate(path)` 有结果的节点。在同一脚本里预览 `patchDeploymentConfig` 的 diff，校验候选文本后用 `writeDeploymentFile` 一次保存。仓库可运行 `node projects/plugin-host/dev/source.mjs`。

## 需要运行应用时

用 `pluxel agent show-dev-status` 查看选中的 profile、root 和实例。profile 按显式 `--profile`、`package.json` 的 `pluxel.dev.default`、唯一 profile 的顺序选择。跨目录时用 `--root` 指定配置查找起点。多个实例时，直接从 `value.instances` 或操作失败时的 `error.candidates` 选择 `instanceId`，在同一目标上带 `--instance ID` 继续。

确需启动时用项目 `vp run dev`：已有实例会再次显示实际地址。`command` 保持前台，Ctrl+C 停止；Pitchfork 启动就绪后返回，停止/完整重启用 `pitchfork stop/restart <service>`。`scripts: false` 是没有 Pluxel 控制台的托管服务，只查服务状态，不执行 console 操作。

使用 Pitchfork 时先读 `pitchfork.toml` 并核对完整服务 ID；实际 URL 从服务或 `dev` 输出取得。已注册服务可由访问 URL 唤起；HTTP 响应和进程 running 不代表应用 ready。`pitchfork wait` 等待停止，不能用来等待就绪。启动、编译和进程故障先读有界日志：

```sh
pitchfork logs <service> --since 5min -n 100 --no-pager
```

`--follow` 仅用于短时观察。源码更新使用 HMR，单个 Plugin 重启用 console/Workbench；进程环境变化才完整重启服务。并行 worktree 隔离 namespace 与数据目录，只停止本任务拥有的服务。新增进程监督、端口扫描或轮询前，查工作区指南与已安装 Pitchfork 的帮助。

## 分批修改运行中的源码

已有应用运行且要跨文件或连续编辑时，先读控制台指南的「HMR 批次控制」。用同一 profile/instance 的 `agent show-dev-status` 记录原模式，再 `agent control-hmr pause`，等待当前批次结算后编辑。完成相关静态检查，执行 `agent control-hmr apply`，核对 HMR 结果、应用报告和实际行为；执行期间新增的修改仍需下一批 apply。

失败后保持暂停，检查 `agent show-dev-status` 与有界日志，再修复和 apply。只有本次任务暂停了原本 auto 的实例、更新成功且待处理变化已清空时才 `agent control-hmr resume`；不要在 finally 中无条件恢复，不替其他任务恢复原本 paused 的实例。暂停按 Vite 实例共享，并行 agent 由一个协调者应用批次。控制命令无需加载应用脚本，源码损坏时仍可使用；不要重启服务模拟 apply，或让 `agent run-script` 代替应用待处理源码。普通 browser HMR 与 Vite 配置重启的范围以指南为准。

## 在线操作与交付

执行前读控制台指南，用同一 profile 核对 `application.state` 和 `latestUpdate`，在其 Vite root 内写普通 `(sdk, run) => … satisfies Script` TypeScript 函数，类型统一从 `@pluxel/agent-sdk/host` 导入。文件参数相对终端当前目录，`--root` 不改变文件基准。源码仓库已有只读入口：

```sh
vp run pluxel agent show-dev-status
vp run pluxel agent run-script projects/plugin-host/dev/inspect.ts
```

- 配置、Plugin 方法/生命周期、Workbench RPC 和业务日志都通过现有控制台；每次取得当前 handle，await 操作，释放自建资源，不重开应用数据库。
- SDK 控制操作成功直接返回值，失败抛出 `ScriptError`；普通 await 会中断后续步骤，只在任务需要恢复时 catch 并检查 `error.details.code`。通过 `const { instance } = await plugin.instance()` 借用业务实例，`sdk.ctx` 直接使用当前 run 的内建能力，`sdk.ctx.service(Service)` 借用应用安装的根服务。原插件业务方法保留自身签名与失败协议，完整用法见 `development/scripts.md`。
- 检查退出码、run state、领域结果、apply report 和相关日志。配置保存或 CLI 成功不等于运行实例已采用修改。
- 执行前通过 `--receipt-file FILE` 保存原 receipt；超时或 `outcome_unknown` 先用 `agent get-script-result --receipt-file FILE` 查询，取消用 `agent cancel-script --receipt-file FILE`。文件规则见 `development/scripts.md` 的「保存和恢复 receipt」。两者不附带目标参数，始终绑定原实例；不因重启而重投写操作，取消不回滚已提交变更。

按改动风险运行目标 scripts 和相应隔离/在线验证；不要为纯函数测试启动应用，也不通过关闭 lowering 或 lint 让检查通过。交付说明实际结果及未验证边界，用法变化同步所属文档。
