# 插件包开发入口

安装、消费方式和包入口见 [README](./README.md)。用 `vp run check-tests tests/<file>.test.ts` 直接对源码运行单个测试（不触发构建）；`vp run check` 做静态与类型检查，`vp run verify` 做完整构建与验收。在线调试从安装本插件的消费应用选择实例。

独立 Git 仓库用 `vp run hooks:install` 启用提交检查，`vp hooks status` 查看状态。插件位于已有 monorepo 中时，沿用仓库根目录的提交检查。

构建会预检作者源码和 `package.json` 中的发布声明。在包内运行 `vp run fix` 可同步 `$spec`、源码依赖和 i18n 映射。调整输出目录时同步清单中的制品和控制入口。

可移植插件省略 `pluxel.targets`。新增平台依赖时，检查 `vp run check` 报告的引用链，审阅 `vp run fix` 推断的声明。[目标平台](./docs/pluxel/development/plugin-package.md#插件目标平台)
