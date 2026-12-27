---
title: 跨平台宿主契约
description: 为已有应用选择 Host 入口，接入目标平台的存储、网络和原生能力。
---

同一份已编译的插件可以交给不同宿主运行，前提是由目标宿主打包器完成 `import.meta.pluxel` 死分支剪枝、宿主与插件共享同一份 `@pluxel/core` 单例，并遵循目标平台的能力边界（例如 Cloudflare Workers 不提供 `ctx.fs()`）。插件清单、启停和配置沿用同一套应用声明。给插件加开关和保存配置见[内置插件教程](./fixed-plugins.md)。下文的 `projects/` 路径均相对于与文档版本一致的框架源码仓库。[Pluxel 源码仓库](https://github.com/PluxelJS/pluxel)

## 选择宿主入口

| 应用运行在哪里                                    | 从哪里启动                                                                | 谁持有 Host                                                                                                   |
| ------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Node、Electron 主进程                             | `startHost`，从 `@pluxel/host` 导入                                       | 进程持有 Host。Electron 在 `app.whenReady()` 后创建，窗口使用期间一直保留                                     |
| 浏览器页面或 Dedicated Worker、LLRT、React Native | `startEmbeddedHost`，从 `@pluxel/host/embedded` 导入                      | 页面、Worker 或嵌入引擎持有 Host。停止接收调用后等待 `host.close()`，再释放 Worker 或引擎                     |
| Cloudflare Workers                                | 从 `@pluxel/host/cloudflare` 导入 `startWorkerHost` 或 `createWorkerHost` | 固定内存应用可在模块顶层启动。启动需要 I/O 或动态部署变量时，驱动在事件中建根。每次事件通过 `worker.run` 借用 |

`startHost(application, { env })`（直接兼容 Node `defineHostApplication` 与跨平台 `defineApplication`）和 `startEmbeddedHost(application, { env })` 在启动验收通过后返回 Host。Node 可配置代理，嵌入式使用宿主 Fetch。一次业务调用需要取消时，把 signal 传给该调用的 SDK 作用域。Cloudflare 的出站 I/O 须在事件内执行。响应流还要调用插件时传入 `responseBody: 'scope'`，使作用域保留到流结束。[独立轻量 Host](./configuration.md#独立轻量-host) · [Cloudflare 请求与流](./configuration.md#cloudflare-worker-host)

### 运行时事实与多环境适配

插件与宿主服务不自行发明 `serverless` / `serverful` 开关，也不为几行平台差异拆出多套条件文件，而是统一消费 Pluxel 的两套互补跨环境契约：

1. **构建期分支剪枝（`import.meta.pluxel`）与运行期自省（`ctx.runtime`）**：两者同构提供 `{ target: 'node' | 'embedded' | 'cloudflare', catalog: 'fixed' | 'open' }`。`startWorkerHost` / `createWorkerHost` 为 `{ target: 'cloudflare', catalog: 'fixed' }`，`startEmbeddedHost` 为 `{ target: 'embedded', catalog: 'fixed' }`，Node `standalone` 发行版为 `{ target: 'node', catalog: 'fixed' }`，Node `startHost` / `modules` / `host-vite` 为 `{ target: 'node', catalog: 'open' }`。`fixed` 仍允许对内置插件启停（`stop` / `start`）与更新配置，但目录不会接纳构建期未知的新插件定义。
   - **构建期裁剪（`import.meta.pluxel?.target` / `import.meta.pluxel?.catalog`）**：`vp pack` 保留原表达式产出平台中立产物，原生未打包 Node（`start.mjs` / Vitest）下 `import.meta.pluxel` 为 `undefined`（配合 `?? 'node'` / `?? 'open'` 安全回退）；下游应用构建（`pluxelVite` / `pluxelApplication`）与 `vite dev` 通过原生 Rust OXC 常量折叠在模块解析前彻底删除死分支及分支内的动态 `await import('node:...')`。[构建期分支剪枝](../development/plugin-package.md#构建期分支剪枝)
   - **运行期自省（`ctx.runtime`）**：任意 `Context` 同步暴露冻结对象，供宿主服务、测试 Host 与无需删除代码路径的动态分支读取。
2. **构建期两阶段跨包 AOT 预构建契约（`definePrebuild` / `ctx.prebuild`）**：无法靠单模块剪枝消除的重型跨包计算（如中文词典分词、规则表编译、静态路由或 Schema 预编译）在 `@pluxel/core` 用 `definePrebuild<T>({ id, parse })` 声明强类型键。支持包级与应用级两阶段协同：插件包可在 `pluginPackage({ prebuild: [...] })` 中产出带 sha256 校验的 `<outDir>/prebuild/manifest.json` 平台/分词器中立 JSON 片段；下游应用在 `pluxelVite({ target, prebuild: [...] })`（按 Vite 环境独立隔离）或 `pluxelApplication({ delivery, prebuild: [...] })` 中合并包级片段并对剩余本地声明在隔离 Node Worker 中求值后，以按键惰性 `JSON.parse` 绑定到应用工厂。运行期通过 `ctx.prebuild(key)` 读取经 `parse` 校验的值，并按 `(ctx.runtime.catalog, ctx.prebuild(key))` 三态消费：
   - `catalog: 'fixed'` + 有预构建产物：封闭世界直接水合，零重型构建器运行时依赖；运行期定义或语言超出预构建集合时立即报错（fail-closed）。
   - `catalog: 'open'` + 有预构建产物：未改动的内置声明直接命中预构建产物，动态来源或 HMR 热更定义自动回退到运行期动态构建。
   - 无预构建产物（如 `vite dev` 开发期）：全部走运行期动态路径。

### 重开后还要保留什么

Node 和嵌入式 Host 直接启动时默认使用内存文件系统。要恢复插件的启停选择和配置，可给顶层 `document` 接入平台持久存储，或将 Host 的文档目录挂载到持久介质。Cloudflare 默认只在当前根内保留文档，可以接入持久文档适配器。[保存配置和运行策略](./configuration.md#保存配置和运行策略)

插件保存自己的文件、状态或凭据时，可在首次使用时声明持久性要求。

- 文件用 `await ctx.fs({ durable: true, writable: true })`。缺少持久挂载时得到 `ENOTSUP`，只读挂载得到 `EROFS`。Cloudflare 的 `ctx.fs()` 也会以 `ENOTSUP` 拒绝。[文件系统](../plugin-development/fs.md)
- 结构化状态用 `await ctx.state.open(initial, { durable: true })`。会话后端得到 `durability_unavailable`。用 `ctx.state.flush()` 等待后端确认。[插件状态](../plugin-development/state.md)
- 部署凭据可选择只读 bindings，修改绑定记录得到 `read_only`。Node 或嵌入式插件需要保留自己写入的加密凭据时，给 Vault 数据目录挂载持久后端，在 `zenfs.durableMounts` 声明该挂载，并设置 `coreConfig.vault.durable: true`。[Vault 后端](../plugin-development/vault.md#host-后端与部署输入)

## Cloudflare 持久文档

通过 `createWorkerHost(application, { documents })` 接入 `HostDocumentProvider`。适配器用 `open(namespace, maxBytes?)` 打开命名空间，提供 `getText(key)`、`put(key, body)`、`stat(key)`。只有文档缺失时返回 `undefined`，写入结束时确认整份文本。跨重开保留的命名空间由 `retention(namespace)` 返回 `'declared-durable'`。`WorkerHost.run()` 的 `env` 仍是部署字符串，原生绑定在适配器实际执行 I/O 时读取。以下示例沿用已声明的 `application` 和 Worker 类型中声明的绑定。[Cloudflare 全局绑定](https://developers.cloudflare.com/workers/runtime-apis/bindings/#importing-env-as-a-global)

### Workers KV

```ts
import { env } from 'cloudflare:workers'
import { createWorkerHost } from '@pluxel/host/cloudflare'

const worker = createWorkerHost(application, {
	documents: {
		retention: () => 'declared-durable',
		open(namespace) {
			const keyFor = (key: string) => `my-app/${namespace}/${key}`
			const getText = async (key: string) => (await env.KV.get(keyFor(key))) ?? undefined
			return {
				getText,
				put: (key, body) => env.KV.put(keyFor(key), body),
				async stat(key) {
					return (await getText(key)) === undefined ? undefined : {}
				},
			}
		},
	},
})
```

KV 适合低频更新的偏好，跨地点读取是最终一致的。同一个 key 每秒最多写入一次，含首次保存和后台写入。需要更频繁写入同一文档时可选 D1 或 Durable Object Storage。[Workers KV 写入限制](https://developers.cloudflare.com/kv/api/write-key-value-pairs/#limits-to-kv-writes-to-the-same-key)

### 共享 D1 表

部署时创建一张应用系统表，按目录和 key 保存完整快照。以适合所选后端的字节数设置 `coreConfig.state.maxSnapshotBytes`。

```sql
CREATE TABLE pluxel_documents (
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);
```

```ts
import { env } from 'cloudflare:workers'
import { createWorkerHost } from '@pluxel/host/cloudflare'

const worker = createWorkerHost(application, {
	documents: {
		retention: () => 'declared-durable',
		open(directory) {
			const namespace = 'my-app/' + directory
			const getText = async (key: string) =>
				(await env.DB.prepare('SELECT body FROM pluxel_documents WHERE namespace = ? AND key = ?')
					.bind(namespace, key)
					.first<string>('body')) ?? undefined
			return {
				getText,
				async put(key, body) {
					await env.DB.prepare(
						'INSERT INTO pluxel_documents(namespace, key, body) VALUES (?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET body = excluded.body',
					)
						.bind(namespace, key, body)
						.run()
				},
				async stat(key) {
					return (await getText(key)) === undefined ? undefined : {}
				},
			}
		},
	},
})
```

普通请求释放事件作用域后等待活跃 writer 排空。流式响应保持作用域至流完成、出错或取消，`waitUntil()` 保留收尾 I/O。需要在发回业务成功前确认写入时，应在命令内等待 `ctx.state.flush()`。多个 isolate 的内存快照各自独立，完整文档以最后成功的提交为准。需要跨 isolate 协调更新时，使用数据库事务或由单个 Durable Object 拥有写入。[D1 Workers Binding](https://developers.cloudflare.com/d1/worker-api/) · [D1 限额](https://developers.cloudflare.com/d1/platform/limits/)

## 开发与交付

固定插件随应用发布。替换浏览器或扩展中的插件代码时，发布新的应用版本。Cloudflare 部署新的 Worker 版本。开发时可让 Node 的 Vite Host 用 `sources` 联调插件源码，Worker 用对应 Vite environment 的 `@pluxel/hmr` 解析条件、`@pluxel/rolldown/vite` 的 `pluxelVite()` 和接受更新的入口。发布时通过包的公开入口加载编译后的插件，整个依赖树都须能在目标引擎执行。Worker 和 workerd 的 Vite 配置见 `projects/host-targets/vite.dev.ts`。[插件包开发与交付](../development/plugin-package.md)

应用发布后仍要安装插件时，由宿主决定何时加载新文件。

- Node 的 modules 加载器可在下次启动扫描已安装的模块。托管 Node 服务可显式接入 Vite 在线消费来源。[动态来源](./configuration.md#动态来源)
- Rust/LLRT 示例把可信的本地插件文件装入应用目录，关闭 Host 并排空 VM，再在同一 Rust 进程创建新 VM 读取插件。构建和安装步骤见 `projects/host-llrt/README.md`。
- Expo 的 Android 示例通过系统文件选择器安装可信的独立制品，由 Hermes 在 JS 运行时重载后读取。应用私有目录保存安装包，插件的会话文件和托管状态快照仍使用示例的内存后端。构建和安装步骤见 `projects/host-expo/README.md`。

Node 的 `standalone` 和 `modules` 应用构建会检查可达包的 `pluxel.targets`。使用 Vite 构建其他宿主时，从 `@pluxel/rolldown/vite` 导入 `pluxelVite`。Dedicated Worker 的插件工厂使用 `worker.plugins: () => [pluxelVite({ target: 'embedded' })]`。多环境可按环境分别注册 `pluxelVite()`，例如 `pluxelVite({ environments: ['client'] })` 和 `pluxelVite({ environments: ['cloudflare'], target: 'cloudflare' })`。使用配置中的实际环境名，让每项注册覆盖各自的环境。目标检查沿构建器提供的导入边审计直接和传递依赖，冲突会带上从应用入口出发的引用链。Vite 把模块交给原生 SSR 加载时，交付前用 `standalone` 或 `modules` 配置检查完整 Node 依赖图。[插件目标平台](../development/plugin-package.md#插件目标平台)

## 发布前确定哪些输入

| 数据                             | 随应用发布                                                                                                     | 部署或运行时                                                                                             |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 公开规则、模板、字典             | 直接导入 TS、JSON 或静态资源                                                                                   | 随版本更新，查询无需打开文件或 Store                                                                     |
| 普通部署配置                     | 插件用 `declare static readonly $spec` 与 `this.$use.config()` 声明 schema，应用在节点或 fork 上映射环境变量名 | Host 在创建根时解码，再按节点的配置优先级采用                                                            |
| 部署凭据                         | 应用用 `fromEnv()` 声明配置路径、私有 Vault 键和变量名                                                         | 部署方提供实际值，Host 校验后注入只读记录                                                                |
| 可修改的初值，如默认主题         | 插件将默认 JSON 值传给 `ctx.state.open(initial)`                                                               | 首次无快照时采用初值。已有快照时恢复完整内容，包括用户保存的空 Store                                     |
| 运行中产生的偏好、游标、业务记录 | 确定数据需要保留多久                                                                                           | 可重建的数据可放在会话存储中。需跨重启恢复时使用持久后端，多个实例协调写入时使用具有相应一致性保证的服务 |

Pluxel 的 standalone 和 modules 应用构建会从源码读取节点、fork 及绑定映射，校验记录键、环境名与 schema 路径，并将部署变量的名称和说明写入发行目录的 `.env.example`。插件清单和映射须能静态解析，无法解析时构建报错。构建机无需持有实际凭据。使用 Vite 构建浏览器或 Cloudflare Worker 时，由应用显式传入部署值。发给浏览器的值对终端用户可见，服务端 token 应留在服务端。 [部署绑定](./configuration.md#声明配置与凭据) · [插件状态初值与恢复](../plugin-development/state.md#打开并使用原生-store)

## 移植到新的 JS 引擎

Host 与插件须使用同一份框架运行时。按目标引擎打包宿主，先加载必要的 polyfill，再导入应用模块。Electron 主进程等宿主可通过服务提供原生能力。桌面示例只向插件开放 `app` 的名称和版本。主进程入口位于 `projects/host-electron/index.js`。[宿主服务](./services.md)

| 用到的功能                  | 引擎或平台要提供什么                                                                                                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 加载框架                    | 制品使用的 ECMAScript 特性，包括 Proxy、Reflect、Promise、AggregateError、稳定的 `Symbol.dispose` 和 `Symbol.asyncDispose`。还需 UTF-8 编解码、安全的 `crypto.randomUUID()` 和 console 日志方法                                                       |
| 直接启动 Node 或嵌入式 Host | ZenFS 在模块加载时用到 `performance.now()`、`TextDecoder` 和支持 `en-US` 的 `Intl.NumberFormat`。创建默认目录还需要 `URL`、`structuredClone`                                                                                                          |
| 调用与停止插件              | 定时器、`AbortController`、`AbortSignal.any()`。嵌入式宿主须驱动 Promise 任务队列，在释放引擎前等待已接纳的调用和 Host 关闭。Cloudflare 接纳事件需要 `Promise.withResolvers()`                                                                        |
| `ctx.fetch`、`ctx.wretch`   | URL、Headers、Request、Response、DOMException、`signal.throwIfAborted()` 和可取消的 Fetch。Wretch 的 GET 也需要全局 FormData。并发排队用到 `Promise.withResolvers()`，计时用到 `performance.now()`。限制 origin 时，传输必须遵守 `redirect: 'manual'` |
| `ctx.logger`                | 配置 LogTape 的 sink 和级别，在真实输出端检查插件日志。同一份 LogTape 运行时同时只允许一个根托管其配置                                                                                                                                                |
| 文件与托管状态快照          | 提供所需 ZenFS 后端或文档存储。快照使用 UTF-8 和 `queueMicrotask`。验收持久介质时，写入后关闭并重开 Host，读回原值                                                                                                                                    |
| 加密 Vault                  | 可写文件、UTF-8、`crypto.getRandomValues()`、WebCrypto AES-GCM 的 `importKey`、`encrypt`、`decrypt` 及 age 的运行依赖。内嵌加密包使用 age 与部署身份，无需文件能力。绑定点查直接走内存                                                                |

LLRT 示例在加载应用前补齐英文 Intl。该示例使用的 LLRT v0.9.0-beta 在取消从现有 signal 创建的 Request 时，监听器可能已触发而 `request.signal.aborted` 仍为 `false`。可直接调用 `ctx.fetch(url, { signal })`。Expo 示例补齐安全随机数、UUID 和资源释放 Symbol，设备上的 HTTP 验收另需覆盖取消、响应流和跨 origin 重定向。移动端示例使用 Android release 和注入的测试传输。分别见 `projects/host-llrt/src/bootstrap.ts` 和 `projects/host-expo/src/run.ts`。

## 如何验收一个宿主

通过目标应用的真实入口运行插件。对固定集合，停用一项功能、修改配置后再启用，观察业务输出，并在重开应用后核对保存结果。接入新的 Fetch 传输时，取消一项在途请求。限制 origin 时发送跨 origin 的 302，确认第二个端点没有收到请求。[出站 HTTP](../plugin-development/outbound-http.md)

框架维护者可从源码仓库根目录运行以下检查。第一项在 Node、Chromium Dedicated Worker 和本地 workerd 加载同一个已发布格式的插件包。第二项在真实 Chromium 重开 IndexedDB 后端并读回已提交的字节。

```sh
vp run @pluxel-example/host-targets#check-smoke
vp run @pluxel/core#check-zenfs-browser
```

如需验收独立插件安装，保留同一份可执行文件或 APK，另外构建插件，经应用正常入口安装，离线重开后调用它，最后卸载并核对内建插件仍可用。Rust 示例可运行 `vp run @pluxel-example/host-llrt#check-smoke`。Android 的构建和设备操作见 `projects/host-expo/README.md` 的「Android 设备验收」。
