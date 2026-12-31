---
title: 查询插件与源码
description: 通过 @pluxel/agent-sdk 列出工作区包、跨包解析任意 import 与导出符号，或发现插件声明、Workbench 入口、Part、Schema、依赖和应用输入。
---

`vp exec pluxel agent find-plugin-sources @example/todo-plugin` 会列出已安装源码中的插件、声明文件和地址。Node 脚本从 `@pluxel/agent-sdk` 导入等价的 `findPluginSources`，将发现的条目传给 `inspectPlugin` 查源码，或用条目的 `definition` 找到对应部署节点。安装依赖后即可离线执行。 [从包名或目录找到插件](./agent-sdk.md#从包名或目录找到插件)

## 直接定位声明

在项目根将以下内容保存为 `inspect.mjs`。执行 `node inspect.mjs @example/todo-plugin` 可查看包中每项插件声明。参数也可以是一个或多个包或目录，如 `node inspect.mjs ./plugins/todo/src`。

```js
import { findPluginSources } from '@pluxel/agent-sdk'

const targets = process.argv.slice(2)
if (!targets.length) throw new Error('Usage: inspect.mjs TARGET...')
for (const plugin of await findPluginSources(targets)) {
	console.log(plugin.exportName, plugin.declaration, plugin.definition, plugin.nodeAddress)
}
```

`findPluginSources` 一次返回所有匹配项。同一插件同时命中包名和目录时只列一次。一份文件可以声明多个插件，各自有独立的 `definition` 和源码位置。具体插件的 `nodeAddress` 可以直接用于编辑默认节点，抽象插件的 `nodeAddress` 为 `null`。运行中的节点清单由 Host 提供，已写入 YAML 的 fork 从 `file.nodesFor(plugin.definition)` 选择。 [多包定位与批量编辑](./agent-sdk.md#按包名定位插件和已保存的配置)

`inspectPlugin(plugin)` 从条目的实际声明文件继续查询。`context.root` 是本次观察的绝对根目录。发现时选择了应用，条目还会返回 `context.application`，包括实际根目录、入口和额外的 source-space 映射。保留整个条目即可从 CLI 的 `--json` 输出或另一工作目录接续，磁盘上同名包的不同 checkout 也能定位到原声明。直接传 `definition` 或 `reference` 时，`inspectPlugin` 从当前目录或显式的查询选项解析来源。

声明位置包含绝对 `file` 和 `start/end: { line, column }`。行列从 1 开始，column 按 UTF-16 计数，end 不包含在范围内。编辑器或 agent 可直接打开该位置。

要查看生成项目里 Todo 插件的配置声明和应用绑定，在发现阶段指定应用入口即可。

```js
import { findPluginSources, inspectPlugin } from '@pluxel/agent-sdk'

const root = process.cwd()
const application = { root: 'host', entry: 'src/app.ts' }
const plugins = await findPluginSources(['@example/todo-plugin'], { root, application })
const todo = plugins.find((plugin) => plugin.exportName === 'TodoPlugin')
if (!todo) throw new Error('TodoPlugin was not found in @example/todo-plugin')
const report = await inspectPlugin(todo, { include: ['config', 'inputs'] })
console.log(report.data)
```

`application.root` 相对观察工作区，`entry` 相对应用源码根。包名查询默认从工作区解析包，选了应用时从该入口解析依赖。应用内的 `source:` 地址由源码根和映射决定，直接查目录也会找到尚未被入口导入的声明。定位 `inputs` 需要应用入口。有额外映射时，在脚本中传入与构建一致的 `application.sourceSpaces`。

从工作区查仓库里 `ReportStudioPlugin` 的声明，可以直接选定应用源码根。

```sh
vp run pluxel agent find-plugin-sources --root projects/plugin-host ./src/showcase
```

此时内建的 `app` 空间对应 `projects/plugin-host`，文本结果的 `app-root` 显示其绝对路径。若从外层工作区发现嵌套包内的应用插件，查询会给出声明位置和候选根目录。按实际应用选择 `--root` 后重试。应用源码确实跨越包边界时，显式指定 `--root <应用源码根> --app-entry <应用入口>`，或在脚本中传 `application`。运行中的安装情况由 Host 报告。

仓库已有可运行示例：`node projects/plugin-host/dev/source.mjs`。生成项目使用 `node dev/inspect.mjs`。

## 跨包跳转与包清单

在多包工作区里，除了定位 `@Plugin()` 声明，更常需要直接从一条 `import` 语句跳到共享库、子路径导出、`#imports` 或上游 `@pluxel/*` 的作者源码。

```sh
# 列出工作区全部包名、目录与 package.json 导出子路径
vp exec pluxel agent list-packages
vp exec pluxel agent list-packages --filter protocol --json

# 解析任意包/子路径到源码文件，或用 #Symbol 沿静态 re-export 链直达符号定义
vp exec pluxel agent resolve-import @example/protocol/cards @example/cards#resolveCardReply
vp exec pluxel agent resolve-import --from host/src/app.ts ./local-helper @pluxel/core#BasePlugin
vp exec pluxel agent resolve-import --exports @example/protocol/cards
```

- 默认使用 Pluxel 作者源码条件（`@pluxel/hmr`、`@pluxel/source`、`development`、`types`、`import`、`module`、`default`）并配合原生 OXC 解析器，不会执行模块代码。
- 指定 `--from <file>` 时，严格从该文件所在目录解析相对路径、`#imports`、`tsconfig` 与 `node_modules`；省略 `--from` 时从 `--root` 解析，并在包名命中 `pnpm-workspace.yaml` 成员时直接解析该工作区包的公开 `exports`。
- 传入 `<specifier>#<Symbol>`（或单目标 `--symbol <Symbol>`）时，使用 `oxc-parser` 静态追踪本地声明、`export { a as b }`、`import …; export { … }`、`export { … } from`、`export * as ns from` 与带环保护的 `export * from` 链，返回精确的 `file:line:column`、`kind` 与经过的中间文件 `via`。未静态命中时明确返回 `status: 'not-found'` 与 `gaps`，不伪造位置。
- 传入 `--exports` 可列出目标模块的静态导出清单（自动展开有界 `export *`）。

等价的 Node SDK 入口为 `@pluxel/agent-sdk` 的 `resolveImports` 与 `listWorkspacePackages`：

```js
import { listWorkspacePackages, resolveImports } from '@pluxel/agent-sdk'

const packages = await listWorkspacePackages({ root: process.cwd(), pluginsOnly: true })
const [resolved] = await resolveImports(
	[{ specifier: '@example/cards', symbol: 'resolveCardReply' }],
	{ root: process.cwd(), includeExports: true },
)
if (resolved?.status === 'resolved' && resolved.symbol?.status === 'found') {
	console.log(resolved.symbol.declaration, resolved.symbol.via)
}
```

## 发现与文件反查

| 函数                                  | 用途                                               |
| ------------------------------------- | -------------------------------------------------- |
| `resolveImports(requests, options)`   | 解析任意模块与导出符号到作者源码位置，可选枚举导出 |
| `listWorkspacePackages(options)`      | 列出工作区包、相对目录、插件标识与导出子路径       |
| `findPluginSources(targets, options)` | 一次取得指定包和目录中的插件地址与声明位置         |
| `inspectPlugin(target, options)`      | 定位声明，按需取得结构和应用绑定                   |
| `listPlugins(options)`                | 分页发现插件，返回可直接继续查询的条目             |
| `inspectFile(path, options)`          | 反查文件所属的 Plugin、Part 和 Schema              |
| `inspectProject(options)`             | 列出工作区 package 及根 package 的 scripts         |

`listPlugins`、`inspectFile` 和 `inspectProject` 要求显式指定 `root`，默认每页 50，最多 200。把非空 `nextCursor` 交给相同查询的 `cursor` 参数。查询输入或观察到的源码变化后返回 `cursor_stale`，从第一页重新查询。

```js
import { listPlugins, inspectPlugin } from '@pluxel/agent-sdk'

const options = {
	root: process.cwd(),
	application: { root: 'host', entry: 'src/app.ts' },
}
const found = await listPlugins({ ...options, limit: 50 })
if (found.data.status === 'unavailable') throw new Error(found.data.reason.message)
for (const item of found.data.value.items) {
	const report = await inspectPlugin(item)
	console.log(report.data.summary.declaration)
}
```

`listPlugins` 和 `inspectFile` 的发现范围由输入决定。

- 省略 application 时，查询工作区 package 的公开插件入口。用 `packages: ['@scope/a', '@scope/b']` 一次限定要查询的工作区包或已安装包。显式传入空数组会得到空范围。
- 提供 application 时，沿 entry 的静态 import/re-export 和字面量动态 import，查找显式 source-spaces 内的 TypeScript 声明。应用无需 package exports。结果描述源码图；运行时安装的节点由 Host 发现。
- 同时提供 application 与 `packages` 时，从该应用解析指定包的公开入口。

未知动态 import 和无法读取的源码保留 `partial.gaps`。`inspectFile` 使用同样的范围，返回 `scope`、定义及 declaration/part/config-schema 关系；它不分析任意 import 的修改影响。

## 结构与依赖

`inspectPlugin` 默认只返回 `summary`，通过 `include` 选择其他 section：

- `parts`：occurrence 路径、Part 声明与挂载位置。
- `config`：Plugin/Part 配置字段、Schema 使用与定义位置。
- `dependencies` 包含 `requires`、`optional`、独立接入目标 `attachments` 和 provider 关系。`origins` 保留声明的 Part 路径，每项接入还带有源码位置。
- `workbench`：插件发布的 Workbench 定义、可证实的导入路径、条目与源码位置。见[查询 Workbench 入口](#查询-workbench-入口)。
- `inputs`：目标插件默认节点的 `config` 表达式、各节点的 env/file 绑定和 `forkId` 源码位置。查询仅定位声明，部署值由 Host 读取。
- `checks`：所属 package 声明的 scripts；查询不会执行命令。

```js
const report = await inspectPlugin(definition, {
	root: process.cwd(),
	application,
	include: ['dependencies'],
})
const dependencies = report.data.sections.dependencies
if (dependencies.status === 'unavailable') throw new Error(dependencies.reason.message)
for (const required of dependencies.value.requires) {
	console.log(await inspectPlugin(required, { root: process.cwd(), application }))
}
```

抽象 token 与具体 Plugin 使用同样的 definition 查询。`partPath: ['delivery', 'retry']` 缩小 parts、config 和 dependency origins；依赖全集与 inputs 仍描述整个 Plugin。

Section 的 `complete` 表示请求范围内分析完整；`partial` 保留可用值和 `gaps`；`unavailable` 保留 `reason`。未知表达式不会被解释成空列表。

<span id="workbench-entries"></span>

## 查询 Workbench 入口

给插件添加字体标签前，可以在能解析 Fonts 作者源码的项目里查询它的 Attachment。

```js
import { findPluginSources, inspectPlugin } from '@pluxel/agent-sdk'

const plugins = await findPluginSources(['@pluxel/plugin-fonts'])
const fonts = plugins.find((plugin) => plugin.exportName === 'FontsPlugin')
if (!fonts) throw new Error('FontsPlugin was not found in @pluxel/plugin-fonts')
const report = await inspectPlugin(fonts, { include: ['workbench'] })
const section = report.data.sections.workbench
if (section.status === 'unavailable') throw new Error(section.reason.message)
if (section.status === 'partial') console.warn(section.gaps)
const publication = section.value.publication
if (publication) {
	console.log(publication.imports)
	for (const entry of publication.entries) {
		if (entry.kind === 'attachment') console.log(entry.key, entry.consumerApi, entry.declaration)
	}
}
```

消费插件按 `imports` 中的 `module` 和 `exportName` 导入定义。包入口用 `export { Tools as EditorUI }` 公开定义时，消费方就用 `EditorUI` 调用 `.place()`，`declaration` 仍指向原始声明。

Fonts 的公开导入是 `{ FontsWorkbench }`，来自 `@pluxel/plugin-fonts/workbench`。`selection` 的 `consumerApi` 为 `'none'`，放置时只绑定 `provider`。值为 `'required'` 的 Attachment 还要求消费方提供 RPC 工厂。遇到 `'unknown'` 时，根据 `gaps` 和声明位置核对类型。要判断一次写入影响哪个插件或对象，请读该条目的接口说明和实际方法。[跨插件组合](../workbench/composition.md)

View、Content 和已放置的 Attachment 返回解析后的 `placement`。例如来源插件的路由为 `{ kind: 'route', path: '/discord/bots/:bot', … }`，对应 `publication.link('editor', { bot: id })`。传递链接的中心只需读取来源业务 API 的结果。 [向中心插件注册来源](../workbench/composition.md#向中心插件注册来源)

完整结果中的 `publication: null` 表示没有发现该插件的 Workbench 发布。应用内部的定义也可通过源码地址查询，公开导入列表可以为空，此时用 `declaration` 定位源码。运行中的 provider 节点由消费方的依赖绑定决定。

## 结果与失败

`findPluginSources` 返回只读数组，目标无法完整查询时抛出 `InspectionError`。`listPlugins`、`inspectPlugin`、`inspectFile` 和 `inspectProject` 返回 `Inspection<T>`，包含 `root`、`revision`、`data` 和 `source`。`source.content: 'current-disk'`、`environment: 'query-process'` 表示位置属于执行查询的进程；`runtimeMatch: 'unverified'` 表示未核对运行版本。HMR 暂停、应用损坏或未启动时仍可查询磁盘。

作者源码通过正式 package source conditions 或 canonical source-space 解析。包仅提供构建文件时，源码查询会报告缺少作者源码。已生成或同步的 control 材料可用 `openControl` 浏览业务接口和配置类型。[插件控制](./plugin-control.md#按需浏览业务接口)

解析使用原生 resolver 与正式源码条件，自定义 Vite alias/hook 应显式对应到查询输入。

查询级失败 reject `InspectionError`，调用方可按 `code` 分支。源码在查询期间变化返回 `source_changed`；传入 `signal` 可取消，返回 `aborted`。每次调用自行完成并释放文件 IO，结果是冻结的普通数据，不要求创建会话或执行 dispose。
