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

在公开入口具名导出继承 `BasePlugin` 的具体类，并写上 `@Plugin()`。必需的插件用值导入，放进构造函数。可选插件用 `import type`，在模块顶层用未导出的 `const` 声明 `definePluginRef<T>()`，在 `init(setup: PluginInit)` 顶层用 `const` 接住可选实例。

```ts no-twoslash
import { BasePlugin, definePluginRef, Plugin, type PluginInit } from '@pluxel/core'
import { TodoPlugin } from '@example/todo-plugin'
import type { AuditPlugin } from '@example/audit-plugin'

const Audit = definePluginRef<AuditPlugin>()

@Plugin()
export class SummaryPlugin extends BasePlugin {
	constructor(private readonly todos: TodoPlugin) {
		super()
	}

	protected override init(setup: PluginInit) {
		const audit = setup.optional(Audit)
		audit?.record(`Todo count: ${this.todos.snapshot().items.length}`)
	}
}
```

把 `@pluxel/core` 和外部插件放进 `peerDependencies`。仅可选的提供方加 `peerDependenciesMeta[包名].optional: true`。同包有必需注入时按必需 peer 声明。用 `pluxel lint --fix` 将源码推导的外部插件依赖角色写入 `pluxel.pluginPackages`。示例沿用应用模板的 `catalog:pluxel` 和私有插件的 `*`。独立插件保留脚手架生成的 Core 范围，发布时为外部插件填写实际支持的版本范围。

```json
{
	"peerDependencies": {
		"@pluxel/core": "catalog:pluxel",
		"@example/todo-plugin": "*",
		"@example/audit-plugin": "*"
	},
	"peerDependenciesMeta": { "@example/audit-plugin": { "optional": true } },
	"pluxel": {
		"pluginPackages": {
			"@example/audit-plugin": "optional",
			"@example/todo-plugin": "required"
		}
	}
}
```

编译和测试需要的副本可以同时列入 `devDependencies`。生成的 `./control` 复用同一个 Core peer。只有手写的公开入口使用 Host API 或类型时才为该入口声明 `@pluxel/host`。仅测试调用 `createHost()` 时，把 Host 放在 `devDependencies`。

<span id="依赖-metadata-如何生成"></span>

## 检查与修复

应用与插件脚手架用 `vp run check` 检查，`vp run fix` 修复，`vp run verify` 包含相同的只读检查。应用根用 `pluxel lint --workspace` 检查应用源码和公开导出含 `@pluxel/hmr` 的插件包，使用其他源码条件的插件可显式指定 `--root`。

`workspace setup` 保留已有项目的 scripts。升级后，旧插件模板的 `check` 可改为 `pluxel lint && vp check`，`fix` 可改为 `pluxel lint --fix && vp check --fix`。应用根在两条 `pluxel lint` 命令中加上 `--workspace`，保留项目已有的检查。

在插件包内运行以下命令。从工作区根目录调用时，加上 `--root ./plugins/orders` 选择包。

```sh
vp exec pluxel lint
vp exec pluxel lint --fix
```

`lint` 先执行源码规则，再按公开插件及其挂载的 Part 核对 `package.json`。检查失败会指出规则 ID、声明位置或依赖字段，并返回非零退出码。`--fix` 才写文件。[源码规则与分组设置](../reference/oxlint.md)

源码修复包括补充 `@Plugin()` 和 `static readonly forkable = true`、整理引用的类型导入、同步 `declare static readonly $spec`、移除冗余配置默认值和修正结构化日志错误字段。若绑定同时用于运行时代码（包括 JSX 标签），检查会保留值导入并指出需要拆开的引用。插件包还会沿多层挂载检查跨文件 Part 的配置类型，并修复可确定的外部插件 peer 字段。构建和 lint 都会报告作者已占用的 `./control` 导出。

已有 peer 范围优先。缺少 peer 时，工具复用现有运行依赖范围，只有开发依赖时也可从中取得范围。用于编译和测试的 dev 副本可以与 peer 共存。移动可选提供方时，原来安装的版本会保留为 dev 副本。如果缺少范围、候选运行范围冲突或只有本地 `link:`，请填写插件支持的 peer 范围，再运行修复。`pluxel lint` 通过源码检查后会汇总可判定的清单问题（peer、`pluxel.pluginPackages`、`pluxel.targets` 与 `#i18n` 映射）；`--fix` 先落盘源码修复，待本包全部清单问题均可确定修复时再一次性原子写入 `package.json`。查看 diff 后用 `vp install` 同步变动的依赖。[插件国际化](../plugin-development/i18n.md)

`vp pack`（配合 `pluginPackage()`）只读校验清单和依赖角色，并报告发布声明的差异。新增、删除依赖关系时，用 `pluxel lint --fix` 同步 `pluxel.pluginPackages`。构造注入、可选读取和接入的生命周期区别见[依赖与拓扑](../plugin-development/model.md)。

## 插件目标平台

可移植插件省略 `pluxel.targets`。依赖特定引擎或运行模型时，在 `package.json` 中声明支持的 Host 入口，例如 `"pluxel": { "targets": ["node"] }`。支持的值为 `node`、`embedded` 和 `cloudflare`。声明须为非空、无重复的包级白名单。即使列出当前全部目标，也只允许列出的入口。[跨平台宿主契约](../host/runtime-portability.md#选择宿主入口)

`pluxel lint` 在构建前沿所有公开运行时源码入口检查依赖，按各目标的条件导出解析实际引用的必需依赖（跳过 `optionalDependencies`、`peerDependencies`、独立 Node 制品与受管 `#i18n` 入口，不触发磁盘生成）。诊断包含从源码入口到平台依赖的完整引用链。`pluxel lint --fix` 可为尚未声明且检测到可行目标子集的包写入推断值；已有合法声明保持原值字节不变。原生模块、平台专用模块和缺失的条件入口可能造成硬冲突并直接报错；声明支持 Cloudflare 或嵌入引擎时，静态 Node builtin 触发警告，应在对应引擎验证实际使用的兼容能力。`vp pack` 复用同一源码校验，并在打包后复核最终产物的静态导入与 `require(...)`，绝不自动修改 `package.json`。消费应用侧的目标校验装配见[跨平台开发与交付](../host/runtime-portability.md#开发与交付)。

框架库将伴生 Plugin 放在 `./plugins`。当该入口是唯一具有 `@pluxel/hmr` 的导出，其他入口以 `@pluxel/source` 暴露框架源码时，包的作者与清单检查仍照常执行，目标审计沿 `./plugins` 的可达图和对应产物执行。

文件与状态持久性、Vault 和独立 Node Worker 制品由宿主装配提供。用相应 Pluxel API 申请能力，并处理宿主返回的失败。[跨平台持久能力](../host/runtime-portability.md#重开后还要保留什么)

<span id="构建期分支剪枝"></span>

### 构建期分支剪枝（`import.meta.pluxel`）

编写跨平台插件时统一遵循单一规范决策表，不自行发明 `serverless` 开关，也不为局部平台差异拆分多份条件文件：

| 场景                                                           | 标准做法                                                                                                                    |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 纯跨平台逻辑（Web API、`ctx.fetch`、`ctx.state`、`ctx.vault`） | 省略 `pluxel.targets`，同一产物直接运行在 `node`、`embedded` 与 `cloudflare`                                                |
| 同一插件在 Node 启用原生增强、在其他平台退化为 Web 实现        | 省略 `pluxel.targets`，在单文件内用 `(import.meta.pluxel?.target ?? 'node') === 'node'` 包裹动态 `await import('node:...')` |
| 重型可选渲染视图或纯只读契约（如服务端卡片模板、命令契约）     | 导出独立公开子路径（如 `./cards`、`./commands`），按需引入而不拆多余 npm 包                                                 |
| 本质绑定特定运行模型（原生 addon、本地子进程、本地文件系统）   | 在 `package.json` 声明 `"pluxel": { "targets": ["node"] }`（`pluxel lint --fix` 可自动写入推断值）                          |

```ts
export async function resolveHostAddresses(hostname: string) {
	if ((import.meta.pluxel?.target ?? 'node') === 'node') {
		const { lookup } = await import('node:dns/promises')
		return lookup(hostname, { all: true, verbatim: true })
	}
	return undefined
}
```

- **编译器规则强制与自动修复（`plugin-runtime-meta`）**：`import.meta.pluxel` 仅允许通过 `(import.meta.pluxel?.target ?? 'node')` 或 `(import.meta.pluxel?.catalog ?? 'open')` 直接读取属性（不要解构或赋给中间对象，否则打包器无法在模块解析前折叠）。漏写可选链、漏写默认回退或漏加 `??` 外层括号时，`pluxel lint --fix` 与编辑器快速修复会自动补齐规范写法，确保未打包原生 Node（`node start.mjs` / Vitest 中 `import.meta.pluxel` 为 `undefined`）与打包构建行为严格一致。
- **平台中立打包与下游零体积剪枝**：插件自身的 `vp pack`（`pluginPackage()`）保留该表达式并按各目标模拟常量折叠审计可达导入；下游应用构建（`pluxelVite`、`pluxelApplication`）及 `vite dev` 通过原生 OXC 在 `resolveId` 前彻底删除死分支与分支内的 `import('node:...')`（开放/固定目录专属代码如 HMR 清理同样可用 `(import.meta.pluxel?.catalog ?? 'open')` 剪枝）。注意顶层静态 `import ... from 'node:...'` 不会被分支剪枝消除，跨平台文件中的平台专属内置模块须使用分支内的动态 `import()`。

## 插件控制声明

`vp pack`（配合 `pluginPackage()`）使用 `pack.tsconfig` 选定的配置生成 `dist/control/`。独立插件模板已声明默认的制品目录、`./control` 导出和 `pluxel.control` 标记。已有包调整输出目录或发布能力后，按构建报告更新清单及 `publishConfig.exports`。构建环境须安装公开声明引用的类型包。例如使用 Elysia 时，作者可在 `devDependencies` 安装匹配的 `@types/bun`。消费者从 `./control` 导入描述符。消费生成入口和升级旧材料见[插件控制](./plugin-control.md)。

直接使用 `@pluxel/rolldown/control` 时，`tsconfig` 支持指定路径，省略时从 `root` 查找，显式 `false` 使用生成器的默认类型环境。使用 Paraglide 的包可在独立类型检查前运行 `pluxel i18n`。[插件国际化](../plugin-development/i18n.md)

<span id="构建与发布检查"></span>

## 构建与发布检查清单

插件包的构建配置统一写在包内 `vite.config.ts` 的原生 Vite+ `pack` 字段中，通过 `@pluxel/rolldown/config` 挂载原生懒加载的 `pluginPackage()`。配置必须显式声明 `entry`（与 `package.json` 的 `@pluxel/hmr` JS/TS 导出保持一致），对外发布 `.d.mts` 声明时显式设置 `dts: true`；`pluginPackage()` 默认关闭 `pack.exports` 自动改写，并在 `vp pack` 期间执行预检、目标审计、可选包级 AOT 预构建片段产出（`prebuild: [...]` → `<outDir>/prebuild/manifest.json`）、内容寻址 DTS 缓存和制品声明核对。需要精细控制自定义 Rolldown 插件的先后顺序时，可在 `pack.plugins` 数组中直接与 `pluginPackage()` 组合，并通过 `lazyPackPlugins(...)` 延迟加载重型构建插件。

如果自定义插件依赖另一个需要编译的工作区包，先把该包声明为开发依赖，并让 `compile` 任务依赖它的编译结果。在 `lazyPackPlugins` 回调内用 `import(import.meta.resolve('@acme/build-tools'))` 加载已构建入口。Vite+ 收集任务时会打包 `import('./helper')` 这类字面量相对路径，此时依赖包可能还没有产物。

```ts
import { pluginPackage, pluxelStandalonePluginTasks } from '@pluxel/rolldown/config'
import { defineConfig } from 'vite-plus'

export default defineConfig({
	pack: {
		tsconfig: './tsconfig.build.json',
		entry: { index: './src/index.ts' },
		dts: true,
		plugins: [pluginPackage()],
	},
	run: {
		tasks: pluxelStandalonePluginTasks(),
	},
})
```

插件可以自由定制 `tsconfig.json` / `tsconfig.build.json`（包括 `emitDecoratorMetadata: true`、`jsx`、`paths` 等，工具链仅固定 `legacy: true` 装饰器不变量并保留用户的 `inputOptions.transform` 覆盖）以及自定义 Rolldown 插件（附加自定义插件时自动旁路 DTS 缓存以保证正确性）。独立发布插件模板通过 `tsconfig.build.json`（排除测试与独立 `src/ui/` 目录）显式启用 `dts: true` 产出 `dist/index.d.mts`，并在 `package.json` 的 `exports["."]` 与 `publishConfig.exports["."]` 显式声明 `types`。若插件的 `tsconfig.build.json` 开启 `isolatedDeclarations: true`（`declare static readonly $spec`、`static readonly forkable = true` 与 `private readonly config = this.$use.config(...)` 原生兼容），构建自动切到进程内 Oxc 生成器；未开启时自动缓存 `.pluxel/plugin-artifacts/dts/`，仅修改 UI 或测试文件时直接复用缓存声明。同工作区私有插件默认 `dts: false`（`./control` 声明仍独立生成），如果 `package.json` 声明了非 `./control` 的已构建类型导出而未显式设置 `dts: true`，构建会在预检阶段报错提醒。

预检失败会保留旧输出。构建过程中的输出审计或写入后核对失败时，按报告的文件和阶段修复。watch 启动时执行完整预检，后续重算目标依赖并检查重新编译的模块。打包前用一次普通构建确认整个交付范围。

```sh
vp run verify
vp pm pack -- --dry-run
```

检查打包清单包含运行入口、类型和控制材料。确认 peer 范围与实际支持版本一致后，使用 `vp exec pluxel publish --webhook` 发布并通知市场。独立仓库也可使用[可复用的发布工作流](./plugin-market.md#github-actions)。

### 公开契约子路径

需要让其他插件[只导入命令或权限](../plugin-development/contracts.md#只导入插件契约)时，像公开其他模块一样使用上面的 `pluginPackage()`。以 `./commands` 为例，在 `pack.entry` 中加入 `commands: './src/commands.ts'`，在 `package.json` 的 `exports["./commands"]` 中让 `@pluxel/hmr` 指向源码，发布入口指向 `./dist/commands.mjs`。

构建会核对源码入口和包导出。要验证子路径能独立加载，添加[构建产物测试](../plugin-development/testing.md#验证构建后的契约入口)。路径名没有特殊含义。跨文件引用插件类或服务类时使用具名的 `import type`，`plugin-ref-contract` 规则会检查 `definePluginRef<T>()` 与 `defineServiceRef<T>()` 的导入与声明位置。
