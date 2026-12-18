---
title: Pluxel 作者规则
description: 检查 Pluxel 应用和插件源码，配置规则组并查看修复能力。
---

在独立插件包中运行以下命令。`--workspace` 从工作区根检查应用包和具有插件源码导出的成员。应用包检查源码，插件包还校验插件清单。

```sh
vp exec pluxel lint
vp exec pluxel lint --rules
```

包检查、构建、Host 的 Vite 源码加载和 Vitest 默认执行全部 16 条规则。编译阶段检查实际进入编译范围的源码。诊断包含规则 ID 和源码位置，解析入口先报告语法错误。

| 规则组        | 执行策略                   | 检查范围                                                                                                                                                                                            |
| ------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `correctness` | 13 条，始终强制            | `$use.config` 的位置、字段、注入时序、默认值和 schema，`declare static readonly $spec` 同步（`plugin-spec-sync`），Plugin 注册、依赖引用、`externalPlugins` 值导入守卫、`process.exit` 与 Part 声明 |
| `logging`     | 3 条，默认开启，可按组关闭 | 渲染错误信息、结构化错误字段、LogTape 的 `getLogger` 来源                                                                                                                                           |

在包的 `package.json` 中使用 `"pluxel": { "lint": { "logging": false } }` 关闭整组。`pluxelApplication()`、`pluxelVite()`、`pluginPackage()` 和 `definePluxelVitestConfig({ pluxel: … })` 接受 `lint` 选项。显式指定的组覆盖清单的同名项。Vite 从显式 `packageJsonPath` 或所属源码根的最近包读取清单。清单和显式选项都会校验，传入 `correctness`、规则 ID、未知组名或非布尔值会报错。

`lint --rules` 列出规则组、是否强制和修复能力。`vp exec pluxel lint --fix` 应用有确定依据的修复。遇到同名绑定、混合值引用或修复冲突时，按剩余诊断完成编辑。Pluxel 按启用的规则组执行检查，Oxlint 抑制注释不影响结果。[插件包检查与修复](../development/plugin-package.md#检查与修复) · [插件日志用法](../plugin-development/logging.md)
