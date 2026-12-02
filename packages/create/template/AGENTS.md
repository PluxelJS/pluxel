# Coding agent 工作入口

开发 Pluxel 应用或插件前先使用 [pluxel-development skill](.agents/skills/pluxel-development/SKILL.md)，由 skill 指导工具选择、开发服务、日志和在线操作；只按当前任务展开其引用文档。

入口缺失时：Git 用户从上游 checkout 的 CLI 执行 `source install --root <本项目>`；npm 用户安装依赖后执行 `vp exec pluxel workspace setup`。`vp exec pluxel docs` 可直接读取当前来源的正文。CLI 管理生成链接，不复制或提交上游正文。 Git 工程在本项目用 `vp exec pluxel source` 核对绑定，用 `vp exec pluxel source commit -m "说明"` 一并提交暂存的业务改动与 CI 归档。要暂存整个项目，加 `--all`。

日常修改运行所属包的相关测试，例如 `vp run @example/todo-plugin#check-tests tests/plugin.test.ts`。按风险补充类型检查或受影响调用方的回归。`vp run verify` 用于整仓验收。报告实际结果与未验证边界。在线效果使用现有 dev console 验证。

## 本项目位置与检查

- `host/src/app.ts` 是开发与生产共用的应用声明。standalone 和 modules 构建要求显式插件清单可静态解析，工厂可根据 `startup.env` 设置 `autoStart` 和选择服务。Node 入口另提供部署路径与启动 bindings。可选 `sources` 扩展固定 catalog。默认 modules 构建与原生 `start.mjs` 只在启动接纳预编译来源；开发 Vite 持续更新。生产 Vite 使用独立 `vite.runtime.config.ts` 与 `start-vite.mjs`，加载同一 compiled factory。
- 生产 listener 与 `publicDir` 由应用 `launch` 显式选择；启动意图通过判定后才执行，关闭统一使用 Host。Vite 自己持有 listener，不执行应用 `acceptStartup` 或 `launch`。
- 浏览器 React/Vite 代码位于 `host/web/`；Node catalog、配置和路由策略位于 `host/`；共享中立逻辑位于 `packages/`。
- Workbench 使用的精确 `capnweb` 版本由 `host/package.json` 的直接依赖和 backend catalog 声明。
- 运行 `vp exec pluxel agent find-plugin-sources ./plugins/todo` 可查看示例插件的声明文件和地址。Node 脚本从 `@pluxel/agent-sdk` 调用 `findPlugins` 查询包或目录。运行 `vp exec node dev/inspect.mjs` 可查看如何用发现的插件条目定位 schema 和应用绑定。本应用的 `application` 为 `{ root: 'host', entry: 'src/app.ts' }`。批改默认节点配置用 `nodeAddress`，反查 YAML 字段用 `file.nodes` 和 `node.locate(path)`，已保存节点可直接传 `node.address`。见 `vp exec pluxel docs development/agent-sdk.md`。Host 内脚本使用 `@pluxel/agent-sdk/host`。
- 内置插件的启停与配置见 `vp exec pluxel docs host/fixed-plugins.md`。应用装配见 `vp exec pluxel docs host/configuration.md`，移植宿主见 `vp exec pluxel docs host/runtime-portability.md`。修改插件、公共契约或检查规则前按开发指南核对。

插件范式按需读 `docs/pluxel/plugin-development/` 的对应章节。

## 工作区工具与服务

先读 `docs/pluxel/development/workspace-toolchain.md`（或 `vp exec pluxel docs development/workspace-toolchain.md`）。Vite+ 统一依赖安装、命令执行与任务图，package scripts 提供项目操作入口，`hk.pkl` 定义检查，`pitchfork.toml` 声明 `app` 服务；`mise.toml` 仅提供可选的工具安装与版本固定。命令约定与应用、插件及团队模板共同遵循工作区工具链指南。准备好工具后运行 `vp install`、`vp run setup`；已有 Git 仓库再运行 `vp run hooks:install`。

修改服务前先读现有配置、运行 `pitchfork list` 和 `pitchfork status app`，按需查询 `pitchfork <command> --help` 与官方文档。用 `vp run dev` 启动或复用并显示当前应用与 Workbench 地址（项目 CLI 的 `dev`；`package.json` 中 `pluxel.dev.default` 选择 `app`，`pluxel.dev.app` 声明 `root: host/web` 与 `pitchfork: app`）；用原生 stop、restart、logs 管理，不手写后台进程、端口探测、轮询或 supervisor。命名空间默认由目录决定，保留 Git worktree 隔离。Vite 已拥有 HMR，不重复配置进程级源码 watch。

`vp run dev:local` 使用内置 `local` profile 在相同 `host/web` root 前台启动，Ctrl+C 停止；控制台操作也加 `--profile local`，不使用默认 app 的归属。模板没有文档站，不声明无实际服务的 docs profile。

服务与日志操作遵循工作区指南的“按访问启动与服务复用”和“Agent 的日志与排障顺序”：

- 复用现有服务；已注册项目可访问真实代理 URL 唤起，首次 checkout 仍需准备依赖并注册或启动。访问 URL 会启动服务和依赖；不要猜域名或把启动页当作应用 ready。
- 启动失败、Vite 编译错误、进程退出和 stdout/stderr 使用 `pitchfork logs app --since 5min -n 100 --no-pager`。跨目录先发现完整服务 ID；仅为具体观察短暂使用 `--follow`，不另起进程收集日志。
- 应用状态、HMR 接纳、Plugin 业务日志、配置、方法和 Workbench RPC 使用 `docs/pluxel/development/dev-console.md` 指导的控制台。用 `vp exec pluxel agent show-dev-status` 确认 `host/web` 的实例与应用状态，再用 `agent run-script host/web/dev/<script>.ts` 操作。控制台不调用 Pitchfork；显式 `--profile` 优先于 default，再选择唯一 profile，匹配实例仍有多个时显式 `--instance`，跨目录用 `--root` 选择配置发现起点；保存 receipt 用于 `agent get-script-result` 或 `agent cancel-script`，旧操作不转投重启后的实例。不能用进程 running 代替业务结果。
- 在运行中的应用上跨文件或连续修改前，按控制台指南的「HMR 批次控制」先 `agent control-hmr pause`；检查通过后 `agent control-hmr apply` 并验证报告与实际行为。失败保持暂停，成功且原本 auto 才 `agent control-hmr resume`，不在 finally 中无条件恢复或重启服务模拟 apply。
- 按需启动不等于自动空闲停止。只清理本任务启动的临时服务，保留原有共享实例。冷启动和日志保留策略按工作区指南及已安装 CLI 帮助配置。

`hk check` 检查改动文件，`hk fix` 显式修复；完整验收用 `vp run verify`。修改 Pkl 后运行 `hk validate`，修改服务配置后运行 `pitchfork daemons --json` 并验证实际服务。运行中 Pluxel 操作通过现有 dev console；`--root` 不绕过已发现配置，`--instance` 不绕过 profile 归属。

`vp run build` 通过 Vite Task 调度各包的标准 `build` 入口（委托 `compile` task）；`vp run verify` 组合治理、`vp check`、测试和构建。根 `package.json` scripts 保留 IDE 可发现的开发、构建、测试和检查入口；聚合 scripts 委托给 `workspace:*` 原生任务，入口不缓存，底层任务按各自规则缓存。`oxlint.config.ts` 与 `oxfmt.config.ts` 分别维护规则，根 `vite.config.ts` 引用为 `lint` / `fmt` 并启用类型检查；包配置拥有任务、依赖和缓存。CI 直接运行 `vp run --concurrency-limit=2 workspace:verify`，让并发限制覆盖实际任务图。原生 `tsdown.config.ts` 通过 `pack` 引用，Plugin 构建继续使用 `pluxel build` 的编译语义。依赖操作使用 `vp exec pluxel pncat`，版本对齐使用 `vp exec pluxel workspace sync`；不要添加重复的 catalog 脚本。

由 Host 执行的 Vite 项目脚本和 Node 上传脚本使用 `satisfies Script`（`@pluxel/agent-sdk/host`），通过 `sdk.ctx` 使用内建能力，通过 `sdk.ctx.service(Service)` 借用应用安装的服务。控制操作直接 `await` 成功值，失败抛 `ScriptError`；业务实例用 `const { instance } = await plugin.instance()` 借用。调用、失败恢复和资源释放见 `vp exec pluxel docs development/scripts.md`，项目模块与 HMR 操作见 `vp exec pluxel docs development/dev-console.md`。配置修改后核对保存结果与实际采用。

为现有应用写控制脚本时，在已同步的 `current/catalog.json` 里按成员名找插件或服务。用 `@pluxel/agent-sdk` 的 `openControl` 打开材料，再用 `catalog.inspectPlugin`、`catalog.inspectService` 查签名，或用 `catalog.inspectConfig` 查插件配置。插件地址、同步、配置类型和业务实例调用见 `vp exec pluxel docs development/plugin-control.md`。

## 持久状态与原生依赖

Host 在 `host/src/app.ts` 的应用工厂中声明 `coreConfig`，通过 `config.mode` 和 `policy.mode` 分别指定配置和策略的优先级。插件业务配置使用 `configs.use()`。配置之外的有界状态通过固定的 `ctx.tinybase.open()` 取得每个 Plugin node 唯一的托管 Store，原生 API 和类型直接从 `tinybase` 与上游子路径导入。持久位置、恢复和保存归 Host。密钥通过固定的 `ctx.vault` 访问，后端由 Host 的 `coreConfig.vault` 配置。`host/src/app.ts` 显式把 `startup.env.PLUXEL_VAULT_DEPLOY_IDENTITY` 注入该配置。大文件通过固定的 `ctx.fs()` 保存，后端通过 `coreConfig.zenfs` 选择，日志输出通过 `coreConfig.logtape` 选择。

`pluxel agent validate-config --application <预编译入口>` 调用工厂时传入 `startup.validateOnly: true`。保留配置、策略和输入绑定的声明。创建数据目录和准备服务的操作应跳过。

共享托管 Store 的包使用 catalog 所选的精确 `tinybase` peer 与同版 dev dependency；Core 内建精确 TinyBase runtime；应用仅在直接使用原生 TinyBase 时声明自己的 dependency。`pluxel build` 生成 `pluxel.tinybase` 接纳事实，不手写标记或使用全局 override。仅使用配置的包不需要新增 TinyBase import。独立私有 Store 保留普通依赖与自身解析；开始交换宿主托管 Store 后再进入共享契约。完整用法见 `vp exec pluxel docs development/plugin-package.md`。

终端命令与普通 Node 调用的选择见 `vp exec pluxel docs development/agent-sdk.md` 的「终端命令」；项目脚本继续使用原有 SDK 类型。
