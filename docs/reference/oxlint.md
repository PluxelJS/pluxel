---
title: Pluxel 作者规则
description: 检查 Pluxel 应用和插件源码，配置规则组并查看修复能力。
---

在独立插件包中运行以下命令。`--workspace` 从工作区根检查应用包和具有插件源码导出的成员。应用包检查源码，插件包还校验插件清单。

```sh
vp exec pluxel lint
vp exec pluxel lint --rules
```

包检查、构建、Host 的 Vite 源码加载和 Vitest 默认执行全部 15 条规则。编译阶段检查实际进入编译范围的源码。诊断包含规则 ID 和源码位置，解析入口先报告语法错误。

| 规则组        | 执行策略                   | 检查范围                                                                                                                                                                                                                                          |
| ------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `correctness` | 12 条，始终强制            | `@Plugin()` 与 `forkable` 声明、`this.$use.{config,part}` 与 Part 图、CallerView 成员约束、`process.exit`、`$spec` 同步、配置读取与默认值、构造 DI、`init(setup)` 静态契约、`definePluginRef`/`defineServiceRef`、`import.meta.pluxel` 与应用装配 |
| `logging`     | 3 条，默认开启，可按组关闭 | 渲染错误信息、结构化错误字段、LogTape 的 `getLogger` 来源                                                                                                                                                                                         |

| 规则 ID                    | 组            | 自动修复 | 说明                                                                                               |
| -------------------------- | ------------- | -------- | -------------------------------------------------------------------------------------------------- |
| `plugin-declaration`       | `correctness` | 是       | 校验 `@Plugin()` 单对象参数、`abstract` 边界与 `static readonly forkable = true`                   |
| `plugin-use-contract`      | `correctness` | —        | 校验 `this.$use.config()` 与 `this.$use.part()` 位置、字段形状、schema 规则与同模块 Part 环        |
| `plugin-caller-view`       | `correctness` | —        | 拒绝插件类上的 `#private` 实例成员、可调用实例字段与纯类型 `declare` 实例字段                      |
| `plugin-no-process-exit`   | `correctness` | —        | 禁止在 Plugin / `PluginPart` 内直接调用 `process.exit()`                                           |
| `plugin-spec-sync`         | `correctness` | 是       | 同步 `$spec` 中指向 Schema 与 Part 的 `typeof` 引用，包级检查覆盖跨文件挂载                        |
| `plugin-config-usage`      | `correctness` | 是       | 禁止构造期提前读取配置字段与冗余的 `??`/`\|\|` 默认值回退                                          |
| `plugin-di-contract`       | `correctness` | —        | 校验 Plugin / `PluginPart` 构造函数依赖的值导入、去重与合法目标形态                                |
| `plugin-init-contract`     | `correctness` | —        | 校验 `init(setup: PluginInit)` 中 `setup.optional()` / `setup.attachTo()` 的静态顶层用法与参数逃逸 |
| `plugin-ref-contract`      | `correctness` | 是       | 校验顶层未导出 `definePluginRef<T>()` 与 `defineServiceRef<T>()` 的类型导入与形态                  |
| `plugin-runtime-meta`      | `correctness` | 是       | 校验并修复 `(import.meta.pluxel?.target ?? 'node')` 与 `(import.meta.pluxel?.catalog ?? 'open')`   |
| `app-assembly-contract`    | `correctness` | —        | 校验默认节点、重复目标、静态 fork ID、同模块插件的 `forkable` 声明和 `deploy` 选项                 |
| `app-external-plugins`     | `correctness` | —        | 拦截 `externalPlugins` 中未在 `plugins` 注册的动态插件值导入                                       |
| `log-no-rendered-error`    | `logging`     | —        | 禁止在错误日志消息中渲染、插值或字符串化错误对象                                                   |
| `log-canonical-error-prop` | `logging`     | 是       | 要求结构化错误字段使用规范键 `error`/`err` 且传入原始错误对象                                      |
| `log-no-direct-get-logger` | `logging`     | —        | 禁止在日志基础设施外直接调用 `@logtape/logtape` 的 `getLogger()`                                   |

在包的 `package.json` 中使用 `"pluxel": { "lint": { "logging": false } }` 关闭整组。`pluxelApplication()`、`pluxelVite()`、`pluginPackage()` 和 `definePluxelVitestConfig({ pluxel: … })` 接受 `lint` 选项。显式指定的组覆盖清单的同名项。Vite 从显式 `packageJsonPath` 或所属源码根的最近包读取清单。清单和显式选项都会校验，传入 `correctness`、规则 ID、未知组名或非布尔值会报错。

`app-assembly-contract` 检查能静态识别的平铺装配。将 fork 单独写为 `Foo.fork('east')` 或 `plugin(Foo.fork('east'), options)`，并在同一个 `plugins` 数组中声明默认节点 `Foo`。默认节点不能设置 `deploy`，`plugin(...)` 选项不接受嵌套的 `forks`。动态 ID 和跨文件插件的 fork 能力由运行时校验。[应用装配](../host/configuration.md)

`lint --rules` 列出规则组、是否强制和修复能力。`vp exec pluxel lint --fix` 在进程内逐文件修复。插件包还会沿多层 Part 挂载关系补齐 `$spec`。修复结果无法解析、反复变化或写入前原文已变时，该次修改不会写入。已成功写入的修改会保留，剩余诊断需要手动处理。[插件包检查与修复](../development/plugin-package.md#检查与修复)

要在编辑器中显示单文件诊断和快速修复，可在 Vite+ 的 `lint` 配置中使用 `pluxelOxlintConfig({ pluxel: true })`。只启用强制组时使用 `pluxelOxlintConfig({ pluxel: { logging: false } })`。`pluxel lint` 和构建仍按各自的规则组配置执行，忽略 Oxlint 抑制注释。[插件日志用法](../plugin-development/logging.md)
