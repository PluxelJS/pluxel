---
title: 插件控制类型与实例调用
description: 使用构建生成的插件描述符、配置源码声明和实例类型，编写可检查的 Host 脚本。
---

插件构建会生成独立的 `control` 入口。入口里的值是冻结的 `PluginDescriptor` 目标，提供纯数据地址方法 `.definitionAddress()` 和 0 参 `.nodeAddress()`，以及（当 `forkable: true` 时）返回带控制证据 fork 目标的 `.fork(forkId)`。它们携带构建绑定的类型、可分叉标记与校验信息，类型文件保留原 class 的方法、属性、继承、重载与泛型。脚本直接将描述符传给 `sdk.plugin(Descriptor)` 或 `sdk.plugin(Descriptor.fork('east'))`，再使用同一个引用读取配置、启停节点或调用业务实例。

同一 Vite 项目内，优先从源码查看成员和类型。项目脚本直接导入插件类，用 `sdk.plugin(PluginClass)` 或 `sdk.plugin(PluginClass.fork('east'))` 选择当前实现，既保留实例签名又基于 `static readonly [PLUXEL_SPEC]` 提供等价的强类型 `config`，服务用 `sdk.ctx.service(ServiceClass)`。脚本与 Host 分开安装、需要独立控制目录或访问没有源码的部署时，使用控制入口。Vite 对源码材料的按需生成与暂停规则见[开发控制台](./dev-console.md#hmr-批次控制)。

## 核对配置采用

Host 脚本用 `plugin.config.get()` 读取保存输入、覆盖来源、有效输出和修订，`plugin.config.patch(change, { expectedManagedRevision })` 条件提交。若回执为 `saved-not-applied`，排除业务故障后调用 `plugin.config.apply(snapshot.desiredRevision)` 重试当前目标；相同运行代已经采用该修订时直接返回。SDK 业务逻辑可读取原生的 Date、Map、Set 或附件。脚本执行回执遵守其独立的 JSON 结果契约，向外返回所需字段、修订与采用结果。 [脚本回执](./scripts.md) · [插件配置更新](../plugin-development/configuration.md#让运行中的-plugin-接收配置更新)

## 按需浏览业务接口

在作者侧用 Node 打开含 `manifest.json` 的目录。查询一次构建交付的插件和服务时，传 `dist/control`。查询目标 Host 已接纳的材料时，调用 `syncControl`，把返回的 `snapshotRoot` 直接传给 `openControl`。按包或 definition 筛选的快照包含当次选中的定义。终端命令 `pluxel agent sync-control` 返回同一目录。

新构建会在 control 根目录生成 `catalog.json`。打开目录后，`control.plugins` 和 `control.services` 的条目包含 `reference`、实际导出名、公开成员名和已有的类说明。插件条目标出 `hasConfig`，服务条目标出访问范围 `access`。知道方法名时可直接筛选，再把选中条目的 `reference` 传给接口查询。

```js
import { openControl } from '@pluxel/agent-sdk'

using control = await openControl('dist/control')
const matches = control.plugins.filter((p) => p.members?.includes('generate'))
console.log(matches.map((p) => p.reference))

const studio = matches.find((plugin) => plugin.exportName === 'ReportStudioPlugin')
if (!studio) throw new Error('ReportStudioPlugin.generate was not found in this catalog')
const method = await control.inspectPlugin(studio.reference, { member: 'generate' })
console.log(method.importStatement, method.members, method.types)

const config = await control.inspectConfig(studio.reference)
if (config) console.log(config.input, config.output)
```

`inspectPlugin(studio.reference)` 返回这个插件的公开业务成员及签名，带 `member` 时展开该成员的参数、返回类型和已有文档。`ReportStudioPlugin.generate` 的结果包含请求必填字段 `title`、`engine`，六种引擎取值和返回的 `ShowcaseArtifact`。返回的 class 或超出展开范围的类型在 `omittedTypes` 给出声明文件与行号。材料内路径相对 `control.root`，外部声明使用绝对路径。把 `importStatement` 复制到 Host 脚本，即可通过 `sdk.plugin(ReportStudioPlugin).instance()` 借用实例。

`inspectConfig(studio.reference)` 返回验证前的 `input` 类型和验证后的 `output` 类型。要看默认值、校验和转换，可以按 `sources` 的 Part 路径选择 schema，并用其中的 `dependencies` 下标读取结果里对应的原始声明。多个配置引用同一声明时只存一份。无托管配置的插件返回 `null`。有配置的构建将详细的 `ConfigDeclaration` 放在 `config.d.mts`，继续通过原入口导出。

服务目录可用同样的方式筛选。在包含 Commands 服务的材料上，可以查询 `snapshot()` 的签名、关联类型、导入语句和服务访问范围。

```js
const commands = control.services.find((service) => service.exportName === 'Commands')
if (commands) {
	const api = await control.inspectService(commands.reference, { member: 'snapshot' })
	console.log(api.access, api.importStatement, api.members, api.types)
}
```

复制该导入到 Host 脚本后，使用 `sdk.ctx.service(Commands).snapshot()`。访问范围为 `owner` 的服务需要从插件的 Context 借用，见[借用已安装的服务](./scripts.md#借用已安装的服务)。

查询插件和服务时，如果 TypeScript 无法打印某个复杂泛型方法的实例签名，`signatures` 保留原声明的全部重载，`declaredIn` 给出各重载所属类型、文件和行号。查询依赖包接口需要安装对应的公开类型依赖，例如完整查询 `ElysiaApp` 用到 Elysia 的 Bun 类型 `@types/bun`。

源码仓库里的演示不带参数会列出应用构建的条目。要查询其中一项，可把输出中的 `reference` 用作第二个参数。

```sh
node projects/plugin-host/dev/control.mjs
node projects/plugin-host/dev/control.mjs projects/plugin-host/dist/control \
  'source:app/src/showcase/ReportStudio.ts::ReportStudioPlugin' generate
node projects/plugin-host/dev/control.mjs projects/plugin-host/dist/control \
  'source:app/src/showcase/ReportStudio.ts::ReportStudioPlugin' --config
node projects/plugin-host/dev/control.mjs packages/services/dist/control \
  'package:@pluxel/commands/pluxel::Commands' snapshot --service
```

打开目录只读取清单与其中登记的 `catalog.json`。未提供目录时由清单列出插件与服务。提供目录时，每行须有 `kind`，且每个插件和服务都须恰好出现一次。材料不完整时请重新构建并同步。目录行缺少 `members` 表示这份材料没有成员索引，空数组表示已知没有公开业务成员。首次查详细接口时校验材料并启动 TypeScript，后续查询复用同一会话，`using` 负责关闭。查询读取材料声明与已安装的公开类型依赖。在有成员索引的快照上，如果请求的成员只出现在索引或本地解析的声明一侧，会抛出带 `code: 'control_declaration_mismatch'` 的错误。可根据错误里的 `snapshot`、`kind`、`reference` 和 `member` 核对材料及依赖版本。查询完整接口时也会校对成员集合。查询两边均无的成员会抛出 `RangeError`。

## 取得控制入口

从插件包的 `./control` 导入具名描述符即可使用目标与纯地址，运行和类型检查都使用插件的 `@pluxel/core` peer。执行实例调用的应用或脚本另外安装自己的 Host / SDK。[插件声明与依赖](./plugin-package.md#声明插件与依赖)

当前控制清单使用格式 5、描述符使用格式 3（记录 `forkable: boolean` 并在运行期由 `assertPluginControlContract` 校验漂移，服务控制描述符通过 `[SERVICE_ACCESS]` 保留访问权）。重新生成控制材料运行 `vp run build`，更新已下载的控制快照运行 `vp exec pluxel agent sync-control`。

独立插件包经 `vp pack`（配合 `pluginPackage()`）构建后，从它的 `./control` 导出导入描述符：

```ts
import { Counter } from '@acme/pluxel-plugin-counter/control'
import type {
	CounterConfigInput,
	CounterConfigOutput,
	CounterConfigDeclaration,
	CounterInstance,
} from '@acme/pluxel-plugin-counter/control'
```

插件包模式的实例类型引用原包的公开 class 声明，作者安装该包及原 API 使用的公开类型依赖。应用和 Vite 默认携带本地应用声明闭包，作者取得材料后无需应用源码，仍需安装声明引用的公开外部类型包；同步命令不安装依赖。公开类型引用 JSON 时，作者项目需要启用 `resolveJsonModule`。闭包内部保留原 class 的私有名义关系，它与另行安装的实现包声明属于各自的模块身份。生成失败会使构建失败，并指出无法处理的声明。

原插件包和公开类型依赖的版本应与材料生成环境匹配。同步不安装、锁定或核验这些外部依赖版本；材料完整性与配对声明检查只验证交付材料，本地不同版本的外部声明仍可能推导出不同的成员类型。此要求同样适用于应用声明闭包保留的外部类型引用。

声明生成要求相关模块的公开类型可被 TypeScript 命名。若插件与应用工厂在同一文件，工厂返回具体服务类导致 `TS2883` / `TS4094`，为回调声明 `: HostApplication` 或 `: Promise<HostApplication>` 返回类型。这样应用保持明确的公开返回类型，插件成员继续保留自身的完整声明。

要在一个 Node 脚本里同步开发实例并检查当次结果，可以打开返回的快照。对同一 `out` 再做一次不同的筛选后，仍能打开之前的 `snapshotRoot`。该目录上的 `inspectPlugin`、`inspectService` 给出的导入语句固定到对应快照。[从 Node 连接现有 Host](./agent-sdk.md#从-node-连接现有-host)

```js
import { openControl, syncControl } from '@pluxel/agent-sdk'

const { snapshotRoot } = await syncControl({ target: { root: '.' }, out: '.pluxel/control' })
using control = await openControl(snapshotRoot)
console.log(control.plugins.map((plugin) => plugin.reference))
```

终端可以使用相同的目标和筛选条件。

```sh
# 使用 agent show-dev-status 已选择的 profile；有多个匹配实例时再加 --instance。
vp exec pluxel agent sync-control --profile app --package-name @acme/pluxel-plugin-counter

# 部署应用沿用 Management 管理认证，读取无需开启 scripts。
vp exec pluxel agent sync-control --endpoint https://app.example.com \
  --credentials-file ./admin.json --out .pluxel/control \
  --definition 'package:@acme/pluxel-plugin-counter::Counter'
```

`--package-name` 选择一个包，`--definition` 接受完整的标准定义引用，两者互斥，省略则同步全部。程序调用传 `packageName` 或标准 `definition` 地址。筛选先于文件下载；每份选中材料仍完整验证声明闭包。无匹配定义抛出 `control_definition_not_found`，不切换 `current`。

`agent sync-control` 的本地目标默认写入所选 Vite root 的 `.pluxel/control`，显式 `--endpoint` 的远端目标默认写入当前目录的 `.pluxel/control`。命令在 `{ ok: true, value }` 的 `value` 中返回管理目录 `out`、本次快照目录 `snapshotRoot`、快照摘要 `snapshot`、`catalogRevision`、`unavailableCount`、`definitions` 和 `services`。这两张列表的 `module`、`importStatement` 都经过 `current`，适合随同步更新的复用脚本。每项也带有完整地址和实际 `exportName`。按权威入口生成的模块路径能区分不同包的同名插件，同一入口的插件共享模块。可复制 `importStatement`，或按脚本位置将其中的绝对模块路径改为相对路径。

```ts
// 使用 sync 实际返回的 module；下面的目录摘要仅展示路径形式。
import { Counter } from '../.pluxel/control/current/entries/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/index.mjs'
```

同步先验证完整索引和选中材料的每个文件，再原子切换 `current`。筛选后的 `current` 只暴露本次选中的 Plugin 与已安装 Service 定义；已有脚本需要其他定义时，同步全部或使用独立输出目录。已有快照继续保留，当前导入不会看到半份材料。输出目录由工具管理；目录内已有作者文件或快照被修改时会报冲突。使用新目录或显式清理已经确认废弃的生成目录后再同步。

输出的完整路径须可被 TypeScript/Rolldown 导入：包含 `?`，或 POSIX 文件名中包含反斜线时，在下载前报 `invalid_input`；空格、引号与 `#` 可正常转义。

同步模块只导出当前 catalog 已接纳的 Plugin 与目标 Host 已安装的 Service 中被选中的定义；底层声明闭包按已验证的原材料保留。`unavailableCount` 是整个 catalog 中无法提供材料的 Plugin 数量与已安装 Service 中无法提供材料的声明数量之和，不随筛选缩小。没有公开可加载控制材料的内部服务也会计入此数，不能据此推断有多少插件失败。

插件的分析失败或源码失配原因显示在 `status()` 和 `plugins.list()` 的 `issues` 中，配置与生命周期操作仍可通过动态地址进行。服务没有插件节点，其材料缺失不出现在插件状态中；需核对该服务的公开导出与应用装载的控制材料。

服务控制入口同样随材料提供，导出必需服务描述符与 `FooInstance` 类型；服务没有节点地址与 fork。服务访问、可选引用和声明匹配见[借用已安装的服务](./scripts.md#借用已安装的服务)。

## 选择插件与复用引用

`sdk.plugin(target)` 同步创建本次运行的插件引用，直接接收插件源码类、可分叉类的 `.fork(id)`、`/control` 描述符、可分叉描述符的 `.fork(id)`，或纯 `PluginNodeAddress`。它不查询 Host，也不启动插件。控制方法用闭包保存目标，可以直接提取工厂、配置对象或单个方法：

```ts
const plugin = sdk.plugin
const counter = plugin(Counter)
const { config } = counter
const { get, patch } = config
```

引用提供纯 canonical `address`、`status()`、`start()`、`stop()` 和 `restart()`。把 `counter.address.definition` 交给 `@pluxel/agent-sdk` 的 `inspectPlugin` [定位作者源码](./inspection.md)。选择可分叉插件的 fork 使用 `Counter.fork('east')`，同样直接交给 `sdk.plugin()`。

`counter.address` 是 100% 纯可序列化的 canonical `PluginNodeAddress`（不携带执行证据），可直接返回 JSON 或用于日志过滤；将 `counter.address` 再传回 `sdk.plugin(counter.address)` 会按纯发现地址处理（仅保留动态配置与生命周期管理，不提供 `instance()`）。需要在不同 run 中复用强类型配置与实例调用时，直接保留并传递原 `Counter` / `Counter.fork('east')` 或源码类目标。

| 传入目标                                          | 使用位置                     | 类型与运行时能力                                            |
| ------------------------------------------------- | ---------------------------- | ----------------------------------------------------------- |
| `/control` 描述符 `Counter` / `Counter.fork(id)`  | 上传脚本和 Vite 项目脚本     | 强类型 `instance()`、强类型 `config` 与源码声明描述         |
| 源码类 `CounterPlugin` / `CounterPlugin.fork(id)` | 同一 Vite 模块图中的项目脚本 | 强类型 `instance()`、基于 `[PLUXEL_SPEC]` 的强类型 `config` |
| 擦除 `PluginConstructor` 或纯 `PluginNodeAddress` | 上传脚本和 Vite 项目脚本     | 动态配置与生命周期（纯地址无 `instance()`）                 |

直接 import class 时，脚本和 Host 必须使用同一个已加载的 constructor。包管理器的独立安装目录可能与项目 `node_modules` 中的副本不同。HMR 后旧 class 目标抛出 `stale_target`，重新导入当前实现再选择。class 的使用条件由目标 Vite 模块图决定，见[项目脚本](./dev-console.md)。

执行证据仅绑定在原始不可变目标对象上（具体类、`.fork(id)` 或 `/control` 描述符）。展开复制（`{ ...target }`）或来自其他 Core 副本的目标会 fail-closed 抛出 `DetachedPluginTargetError`。`*Address()`（`.definitionAddress()`、`.nodeAddress()`、`Ref.forkNodeAddress(id)`）始终返回纯 canonical 地址，TypeScript 断言无法伪造实例能力。

脚本直接返回 `counter.address` 或将其放入普通对象/Result 时，值本身即纯 JSON 地址。目标对象可以跨 run 持有；SDK 引用与实例视图仍属于各自的 run。

异步控制操作成功直接返回值，失败抛出 `ScriptError`；多步调用使用普通 async/await。配置、日志和策略保留原领域字段，去掉重复的 `ok` 标记。完整用法和需要恢复时的失败处理见[自动化脚本](./scripts.md)。

引用的使用期限由本次 run 管理。每次操作读取当前 Host 状态，重启后可以用同一引用重新取得业务实例；旧实例视图会失效。run 关闭后，缓存的 SDK 选择工厂同步抛错，异步控制方法抛出 `scope_closed`。原插件业务方法仍遵守自身的返回类型和 JavaScript `this` 约定。

## 地址、契约摘要与升级

描述符通过规范地址定位插件。独立包的 definition 由包名、公开入口和具名导出组成；本地应用的入口由逻辑 source space 与源码路径表示，同样按具名导出区分 definition。node 地址再区分 default 或具体 `forkId`。构建产物保留这些地址，安装目录、npm 版本和本次构建摘要不进入插件身份。跨应用的同名地址由目标连接与执行实例区分。

配置和实例摘要用于检查脚本声明与当前实现的兼容性，材料 `snapshot` 标识一组文件。升级可保持地址；摘要失配的类型化配置或实例操作抛出 `control_contract_mismatch`，重新同步并检查脚本后再操作。选择具体二进制版本由包管理器的安装选择负责。

## 动态安装后的发现与操作

[包管理器](../plugins/package-manager.md)将安装结果发布到配置的目录来源。Vite 接纳相应 HMR 批次后，新 definition 进入当前 catalog；Native 运行时按其 `next-start` 规则在下次启动加载。安装回执、Host 接纳和插件启动分别核对。

使用 `sdk.plugins.list({ packageName })` 定向发现包中的节点，已知完整 definition 时使用 `{ definition }`；已有节点地址则直接 `sdk.plugin(address)`。成功值为 `{ nodes, catalogRevision, policyRevision, nextCursor }`。列表包括已接纳但尚未启动的 default 节点、已配置的 forks，以及仍被配置引用的不可用节点。以下脚本返回指定包的一页可用插件：

```ts
import type { Script } from '@pluxel/agent-sdk/host'

export default (async (sdk) => {
	const page = await sdk.plugins.list({ packageName: '@acme/pluxel-plugin-counter' })
	return {
		...page,
		nodes: page.nodes.filter(({ availability }) => availability === 'available'),
	}
}) satisfies Script
```

每页默认 50 项，`limit` 最大 200；未指定筛选的 `list()` 同样只返回一页。将非空 `nextCursor` 原样交给相同查询的下一次 `list({ ..., cursor })`，直到返回 null。cursor 可以在同一 Host 的后续 run 中继续，不保留资源；Host 被替换、查询、catalog/runtime revision 或节点身份序列变化时抛出 `cursor_stale`，从第一页重查。每页重新读取当前运行状态，跨页不是一个 Host 事务，不缓存先前页的状态。两个 revision 保持各自领域含义；跨调用关联同步材料时核对 catalog revision，变化后重新读取。

一个包可以提供多个同名导出入口，每个 definition 也可以有多个节点；按完整 `definition` 和 `variant` / `forkId` 选择，不能只按展示名判断。对选定节点调用 `sdk.plugin(node.address)` 即可查询声明、读配置或启停；运行状态为 stopped 时也可发现它。业务实例需要先启动节点。

要查看安装清单，读取 PackageManagerPlugin 原生 `snapshot()` 的 `packages`。Host 列表以插件节点为单位，安装包可以包含零个或多个插件；`execution.kind === 'vite'` 且 `execution.origin === 'source'` 表示 Vite 动态来源，也包含其他目录来源。

首次安装且作者尚无类型时，分两次编写脚本：先安装并确认 Host 接纳，然后执行 `agent sync-control`，按包或 definition 筛选并复制返回的 `importStatement`，再调用 `sdk.plugin(Descriptor).instance()`。TypeScript 在执行前检查，首次发现的未知类型通过这次同步提供。作者已有匹配版本的包控制入口时，可以直接使用它的描述符。同步读取当前 catalog，Vite 的后续动态来源同样参与。

包缺少合法控制材料时，同步结果会报告 `unavailableCount`；此时仍可按地址进行动态配置与生命周期管理。生成材料中的公开外部类型依赖仍需在作者环境提供匹配版本。

## 声明中的注释

控制材料的声明生成始终保留公共 JSDoc，独立于作者用于其他构建产物的 `removeComments` 设置。类说明的首段会进入目录，可用业务词搜索。方法文档适合记录签名无法表达的写入、副作用、重试条件和资源释放要求。`ReportStudioPlugin.generate` 的注释就说明了缓存命中也会创建新制品，并给出可用的引擎示例。成员、继承声明和关联类型中的 `@param`、`@returns`、`@throws`、`@example`、`@deprecated` 等注释随原声明交付。生成入口的描述符和实例类型也附上原 class 文档，配置类型说明输入、验证后的输出以及对应源码描述。

只修改本地声明的说明文字会更新材料快照，同时保持配置和实例类型摘要。作者的 `stripInternal` 设置继续生效。插件包模式保留原公开 class 身份，其成员的类型提示使用原包发布的声明文档；控制材料同时携带可阅读的本地声明。生成器保留原有说明，不推测缺失的业务语义。

## 配置输入、输出与源码表达式

假设插件使用以下 Schema：

```ts
const CounterConfig = v.object({
	count: v.optional(v.pipe(v.number(), v.minValue(0)), 2),
})
```

生成的 `CounterConfigInput` 允许省略 `count`，`CounterConfigOutput` 则包含已经补齐的数值字段。`CounterConfigDeclaration` 是只读的源码描述类型，记录每个配置节点的 `path`、`source`、`className`、`expression` 和引用的 `dependencies`。声明旁的注释也保留 Schema 表达式、本地常量、helper 声明和直接引用的 JSON 数据，所以编辑器和 agent 能看到默认值、校验器、转换以及 Part 的配置位置。

这些源码描述不会作为 JavaScript 执行，也不会读取运行环境里的值。真正的校验、来源合成、保存和运行采用继续由目标 Host 的原 Schema 完成。

描述符让 SDK 自动关联输入和输出类型：

```ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Counter } from '@acme/pluxel-plugin-counter/control'

export default (async ({ plugin }) => {
	const { get, patch } = plugin(Counter).config
	const before = await get()
	await patch(
		{ set: { count: before.config.count * 2 } },
		{ expectedManagedRevision: before.managedRevision },
	)
	return get()
}) satisfies Script
```

`get` 返回 Schema 输出，`patch` 与 `validate` 接受 Schema 输入的递归 patch，数组整体替换。`managedInput` 和 `effectiveInput` 继续表达观察到的原始数据。`validate` 只预览候选输出；返回的 application 字段仍描述当前运行状态。保存与采用、版本冲突的处理见[自动化脚本](./scripts.md#读取计算条件修改与核对采用)。

已知无配置的描述符和未在 `[PLUXEL_SPEC]` 声明配置的源码类不开放 `config`。配置不同的目标联合只提供 `config.get()`；写入前先缩小目标类型，再创建引用。擦除态 `PluginConstructor` 或运行时发现的纯 `PluginNodeAddress` 提供动态配置方法，配置字段为未知数据，调用方自行验证。

## 调用原插件实例

假设 Counter 的公开业务 API 包含 `increment(by: number)` 和可读属性 `calls`：

```ts
import type { Script } from '@pluxel/agent-sdk/host'
import { Counter } from '@acme/pluxel-plugin-counter/control'

export default (async ({ plugin }) => {
	const { instance } = await plugin(Counter).instance()
	const changed = await instance.increment(3)
	return { changed, calls: instance.calls }
}) satisfies Script
```

`counter.instance()` 要求节点已经运行，获取时不会启动它。异步借用返回 `{ instance }`，防止 Promise 探测插件自己的业务 `then` 成员；解构后直接调用原 API。未运行、目标失效和控制摘要不匹配时抛出 `ScriptError`，通过 `error.details.code` 区分。实例保留原 class 的公共成员类型和可写性，私有与 protected 成员沿用 TypeScript 的可见性。通过纯 `PluginNodeAddress` 选择的引用只有管理操作（运行时不挂载 `instance`）；业务实例访问需要传入生成描述符或（在 Vite 项目中）源码类目标，见[项目脚本](./dev-console.md#编写可交互的开发脚本)。

实例视图限定在本次运行内，对象身份不同于原 provider；同一次运行内重复获取会复用视图。成员访问检查当前 scope 和 provider 的接纳状态，方法在原 provider 上执行，同步返回保持同步；标准 Promise 返回保持原对象并参与运行和 generation 的排空。重启后重新获取实例，缓存的旧成员调用会失败。

先 `await` 业务异步方法，再调用配置、策略、实例获取或插件启停等 Host 操作。这些操作与 provider 调用可能互相等待，SDK 会用 `borrowed_generation_conflict` 拒绝产生这种并发的调用。日志读取可以在业务等待期间进行。

方法返回的流、迭代器、自定义 thenable 和其他子资源遵循原业务 API 的释放协议。脚本用 `using`、`await using` 或 `try/finally` 释放它们；视图不会递归包装返回值。脚本返回 JSON 或共享的顶层 Result，其 payload 仍需是 JSON；实例和资源句柄留在执行进程内。

## 默认节点、fork 与更新

直接传 `Counter` 选择默认节点；对声明了 `forkable: true` 的插件，传 `Counter.fork('tenant-a')` 选择带证据的 fork 目标（未声明 `forkable: true` 的描述符或类在编译期即拒绝 `.fork()`）。选择目标不会物化节点，fork 需要先由应用声明，再通过引用的 `start()` 启动。以下片段用于应用已经声明的 fork：

```ts
const counter = sdk.plugin(Counter)
const tenant = sdk.plugin(Counter.fork('tenant-a'))
```

`forkId` 沿用 Core 的非空标识规则。动态发现继续使用列表中的纯 `PluginNodeAddress`。日志使用原生过滤字段，例如 `{ filter: { plugin: tenant.address } }`。

typed 配置调用检查配置摘要，实例获取检查实例摘要，控制契约同时校验 `descriptor.forkable` 与宿主声明一致。材料过期或 `forkable` 漂移抛出 `control_contract_mismatch`，在调用前重新同步并检查脚本。缺失材料抛出 `control_material_unavailable`。执行前可从 `describe.capabilities` 确认 `plugin.instance` 能力；当前 Node、Vite 后端提供同进程实例访问。材料读取权限与脚本执行权限分别判断。

Vite 在原更新批次接纳候选后提供对应材料。修改源码时按[HMR 批次控制](./dev-console.md#hmr-批次控制)执行，成功 apply 后重新同步；未接纳源码不会成为在线描述符。上传与项目脚本都检查真实输入，拒绝声明与执行内容不一致的组合。提交、查询和取消仍使用原 [receipt](./scripts.md#向-node-应用提交)。
