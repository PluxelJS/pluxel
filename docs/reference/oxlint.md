---
title: Pluxel 作者规则
description: 检查插件源码、查看规则覆盖范围与修复能力。
---

在独立插件包中运行以下命令。加上 `--workspace` 可从应用根检查具有插件源码导出的工作区成员。

```sh
vp exec pluxel lint
vp exec pluxel lint --rules
```

包检查包含全部作者规则。构建、Vite 源码加载和 Vitest 对进入各自编译范围的文件检查 correctness 规则。错误包含规则 ID 和源码位置。语法错误先由解析入口报告。编译后由依赖和产物检查覆盖公开入口、peer、配置来源及目标平台。

| 规则组 | 判断的行为                                                                        |
| ------ | --------------------------------------------------------------------------------- |
| 配置   | `configs.use` 的类与字段位置、私有字段、注入前读取、重复默认值、单一对象 schema   |
| Plugin | 具体 `BasePlugin` 的注册、可选引用类型导入、构造依赖导入、插件内的 `process.exit` |
| Part   | `parts.use` 的静态字段和参数、Part 类本身的声明                                   |
| 日志   | 渲染错误信息、结构化错误字段、LogTape 的 `getLogger` 来源                         |

`lint --rules` 列出当前版本的规则、执行范围和修复能力。显式运行 `vp exec pluxel lint --fix` 才修改文件。遇到同名绑定、混合值引用或修复冲突，请按剩余诊断手动完成编辑。Oxlint 的抑制注释只作用于 Oxlint 执行，源码编译和只读包检查仍校验作者契约。[插件包检查与修复](../development/plugin-package.md#检查与修复)

脚手架的 `vp run check` 分别执行包检查与项目的常规 Vite+ 检查。升级使用过 Pluxel jsPlugin 的项目时，从 `oxlint.config.ts` 或 Vite 的 `lint` 块移除它的 jsPlugin 接线和 `pluxel/*` 规则配置，保留包脚本里的 `pluxel lint`。[插件日志用法](../plugin-development/logging.md)
