# 项目开发入口

- 安装与启动见 [README](./README.md)。`host/src/app.ts` 是开发与生产共用的应用工厂，拥有服务、catalog 与部署配置。`host/web/` 包含浏览器界面和控制台脚本。
- 工作区作为 Git 仓库根目录时，用 `vp run hooks:install` 启用提交检查，`vp hooks status` 检查安装状态。维护 `.vite-hooks/pre-commit` 和根 `vite.config.ts` 的 `staged`，本地生成的 `.vite-hooks/_/` 不入库。
- `packages/` 放共享逻辑，`plugins/` 放示例插件。`vp exec node dev/inspect.mjs` 演示查询配置和应用绑定，使用的应用入口为 `{ root: 'host', entry: 'src/app.ts' }`。
- Todo 使用 `ctx.state.open(initial)` 管理节点状态。Store 和派生读模型从 `@pluxel/core/store` 导入。
- `vp run check` 和 `vp run fix` 委托给根 `vite.config.ts`（`pluxelWorkspaceTasks`），校验工作区治理、应用和插件源码及插件清单。变更插件依赖或配置后用 `vp run fix` 同步 `declare static readonly $spec`、peer 与 `pluxel.pluginPackages`，审阅差异，依赖有变化时再运行 `vp install`。规则组见[作者规则](./docs/pluxel/reference/oxlint.md)。
- 新插件沿用 Todo 的包脚本与 `vite.config.ts`（`pluginPackage()` + `pluxelMemberTasks()`）。`vp run test` 自动收集工作区成员的 `test` 脚本；`check-tests` 直接对源码运行（不触发本包构建），Todo 定向测试用 `vp run @example/todo-plugin#check-tests tests/plugin.test.ts`。
- `vp run dev` 通过 Pitchfork 启动 `app` 后台服务（可用 `pitchfork logs app --since 5min -n 100 --no-pager` 查看历史日志，`vp run dev:status` 查看实例与地址），`vp run dev:local` 直接在前台运行 Vite 开发服务器。两者默认共用数据目录，并行运行时分别设置 `PLUXEL_DATA_ROOT`。
