# @pluxel/rolldown

Pluxel 的构建、Vite 源码转换与离线查询工具。应用和插件包共享声明语义；不执行 runtime 服务安装。

| 入口                                        | 用途与指南                                                                                                                       |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `@pluxel/rolldown` 的 `pluxelApplication()` | Vite+ pack 应用构建，选择 standalone/modules 交付；[工具链](../../docs/development/tooling.md)                                   |
| `@pluxel/rolldown` 的 `pluginPackage()`     | 在 tsdown 的 `plugins` 中注册自定义插件包构建；普通项目使用 `pluxel build`，见[插件包](../../docs/development/plugin-package.md) |
| `/scripts`                                  | `compileScript()` 检查 TypeScript 并编译可上传工厂；[自动化脚本](../../docs/development/scripts.md)                              |
| `@pluxel/agent-sdk`                         | 普通函数查询 Plugin、Part、依赖、配置与应用输入；[源码查询](../../docs/development/inspection.md)                                |
| `/vite` 的 `pluxelVite()`                   | Vite 应用及 Worker 的源码检查与降阶；[源码边界](../../docs/development/tooling.md#source-build-boundary)                         |
| `/distribution`                             | static artifact finalizer、签名和离线验证；[交付](../../docs/development/distribution.md)                                        |

应用入口采用 `defineHostApplication(factory)`。构建静态分析 Plugin 和部署输入声明，不执行工厂或读取环境、秘密文件；运行时才应用输入。

Semantic pass、candidate generation、watcher 与制品发布的内部不变量见 [TOOLCHAIN.md](../../engineering/TOOLCHAIN.md)，发行物约束见 [DISTRIBUTION.md](../../engineering/DISTRIBUTION.md)。
