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

## 声明插件与依赖

在公开入口具名导出继承 `BasePlugin` 的具体类，并写上 `@Plugin()`。必需的插件用值导入，放进构造函数。可选插件用 `import type`，在模块顶层用未导出的 `const` 声明 `definePluginRef<T>()`，在 `init()` 顶层用 `const` 接住可选实例。

```ts no-twoslash
import { BasePlugin, definePluginRef, Plugin } from '@pluxel/core'
import { TodoPlugin } from '@example/todo-plugin'
import type { AuditPlugin } from '@example/audit-plugin'

const Audit = definePluginRef<AuditPlugin>()

@Plugin()
export class SummaryPlugin extends BasePlugin {
	constructor(private readonly todos: TodoPlugin) {
		super()
	}

	protected override init() {
		const audit = this.plugins.optional(Audit)
		audit?.record(`Todo count: ${this.todos.snapshot().items.length}`)
	}
}
```

把 `@pluxel/core` 和外部插件放进 `peerDependencies`。仅可选的提供方加 `peerDependenciesMeta[包名].optional: true`。同包有必需注入时按必需 peer 声明。示例沿用应用模板的 `catalog:pluxel` 和私有插件的 `*`。独立插件保留脚手架生成的 Core 范围，发布时为外部插件填写实际支持的版本范围。

```json
{
	"peerDependencies": {
		"@pluxel/core": "catalog:pluxel",
		"@example/todo-plugin": "*",
		"@example/audit-plugin": "*"
	},
	"peerDependenciesMeta": { "@example/audit-plugin": { "optional": true } }
}
```

编译和测试需要的副本可以同时列入 `devDependencies`。生成的 `./control` 复用同一个 Core peer。只有手写的公开入口使用 Host API 或类型时才为该入口声明 `@pluxel/host`。仅测试调用 `createHost()` 时，把 Host 放在 `devDependencies`。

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

修复覆盖缺失的装饰器、只用于可选引用的类型导入和外部插件的 peer 字段。若同一绑定还参与运行时代码，诊断会指出需要拆开的引用。构建和 lint 都会报告作者已占用的 `./control` 导出。

已有 peer 范围优先。缺少 peer 时，工具复用现有运行依赖范围，只有开发依赖时也可从中取得范围。用于编译和测试的 dev 副本可以与 peer 共存。移动可选提供方时，原来安装的版本会保留为 dev 副本。如果缺少范围、候选运行范围冲突或只有本地 `link:`，请填写插件支持的 peer 范围，再运行修复。源码修复先落盘，清单在本包所有依赖修复都可确定时一次写入。查看 diff 后用 `vp install` 同步变动的 lockfile。

`pluxel build` 再次验证依赖角色，生成发布用的 `pluxel.pluginPackages`。新增、删除依赖关系时以源码为准。构造注入、可选读取和接入的生命周期区别见[依赖与拓扑](../plugin-development/model.md)。

## 插件控制声明

`pluxel build` 使用 tsdown 选定的 `tsconfig` 生成 `dist/control/`、`./control` 导出和 `pluxel.control` 标记。构建环境须安装公开声明引用的类型包。例如使用 Elysia 时，作者可在 `devDependencies` 安装匹配的 `@types/bun`。消费者从 `./control` 导入描述符。消费生成入口和升级旧材料见[插件控制](./plugin-control.md)。

直接使用 `@pluxel/rolldown/control` 时，`tsconfig` 支持指定路径，省略时从 `root` 查找，显式 `false` 使用生成器的默认类型环境。使用 Paraglide 的包可在独立类型检查前运行 `pluxel i18n`。[插件国际化](../plugin-development/i18n.md)

<span id="构建与发布检查"></span>

## 构建与发布检查清单

```sh
vp run verify
vp pm pack -- --dry-run
```

检查打包清单包含运行入口、类型和控制材料。确认 peer 范围与实际支持版本一致后，使用 `vp exec pluxel publish --webhook` 发布并通知市场。独立仓库也可使用[可复用的发布工作流](./plugin-market.md#github-actions)。
