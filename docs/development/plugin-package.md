---
title: 开发和发布插件包
description: 创建独立插件包，检查和修复源码与依赖声明，验证发布产物。
---

## 创建插件包工程

```sh
vp dlx @pluxel/cli@1 new --template plugin --name @acme/orders
cd orders
vp run setup
```

模板生成 `@acme/pluxel-plugin-orders`。消费者从公开入口导入具名类 `OrdersPlugin`。包入口与导出名共同确定插件身份，`@pluxel/hmr` 指向开发源码，`default` 指向编译产物。服务附带的插件也可有独立的公开子路径，例如 `@pluxel/services/plugins`。

<span id="依赖-metadata-如何生成"></span>

## 检查与修复

应用与插件脚手架用 `vp run check` 检查，`vp run fix` 修复，`vp run verify` 包含相同的只读检查。应用根用 `pluxel lint --workspace` 检查公开导出含 `@pluxel/hmr` 的成员，使用其他源码条件的插件可显式指定 `--root`。

`workspace setup` 保留已有项目的 scripts。升级后，旧插件模板的 `check` 可改为 `pluxel lint && vp check`，`fix` 可改为 `pluxel lint --fix && vp check --fix`。应用根在两条 `pluxel lint` 命令中加上 `--workspace`，保留项目已有的检查。

在插件包内运行以下命令。从工作区根目录调用时，加上 `--root ./plugins/orders` 选择包。

```sh
vp exec pluxel lint
vp exec pluxel lint --fix
```

`lint` 先检查源码，再按公开插件及其挂载的 Part 核对 `package.json`。检查失败会指出声明位置或依赖字段，并返回非零退出码。`--fix` 才写文件。

| 工具能从源码确定的事实                              | 修复结果                                                                                                                                                                            |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 直接继承 `BasePlugin` 的具体类缺少标记              | 补上 `@Plugin()` 及其值导入                                                                                                                                                         |
| `definePluginRef<T>()` 只需要导入的类型             | 改为 `import type`，混合导入中保留其他值。同一绑定也用于构造注入或运行时代码时，诊断会要求为可选引用单独命名                                                                        |
| 外部插件出现在构造注入、`optional` 或 `attachTo` 中 | 补 `peerDependencies`，移除同包的 `dependencies` 或 `optionalDependencies` 条目。全部使用均可选时设 `peerDependenciesMeta[包名].optional` 为 `true`，任一必需使用即按必需 peer 处理 |

生成的 `./control` 需要 `@pluxel/host` peer。lint 也会检查作者占用的控制导出（含 `publishConfig.exports`）。Host 是否可选取决于其他公开入口的运行要求，由作者声明。

已有 peer 范围优先。缺少 peer 时，工具复用现有运行依赖范围，只有开发依赖时也可从中取得范围。用于编译和测试的 dev 副本可以与 peer 共存。移动可选提供方时，原来安装的版本会保留为 dev 副本。如果缺少范围、候选运行范围冲突或只有本地 `link:`，请填写插件支持的 peer 范围，再运行修复。源码修复先落盘，清单在本包所有依赖修复都可确定时一次写入。查看 diff 后用 `vp install` 同步变动的 lockfile。

`pluxel build` 再次验证依赖角色，生成发布用的 `pluxel.pluginPackages`。新增、删除依赖关系时以源码为准。构造注入、可选读取和接入的生命周期区别见[依赖与拓扑](../plugin-development/model.md)。

## 插件控制声明

`pluxel build` 使用 tsdown 选定的 `tsconfig` 生成 `dist/control/`、`./control` 导出和 `pluxel.control` 标记。构建环境须安装公开声明引用的类型包。例如使用 Elysia 时，作者可在 `devDependencies` 安装匹配的 `@types/bun`。消费者从 `./control` 导入描述符。Host peer 和类型材料的用法见[插件控制](./plugin-control.md)。

直接使用 `@pluxel/rolldown/control` 时，`tsconfig` 支持指定路径，省略时从 `root` 查找，显式 `false` 使用生成器的默认类型环境。使用 Paraglide 的包可在独立类型检查前运行 `pluxel i18n`。[插件国际化](../plugin-development/i18n.md)

<span id="构建与发布检查"></span>

## 构建与发布检查清单

```sh
vp run verify
vp pm pack -- --dry-run
```

检查打包清单包含运行入口、类型和控制材料。确认 peer 范围与实际支持版本一致后，使用 `vp exec pluxel publish --webhook` 发布并通知市场。独立仓库也可使用[可复用的发布工作流](./plugin-market.md#github-actions)。
