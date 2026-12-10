---
title: 在独立 Host 中接入 Workbench
description: 使用模块化服务，在自定义宿主中手动装配 Workbench 运行后端与 Web 资源分发。
---

虽然官方推荐使用包含完整开箱体验的 `servicesPreset()`，但在某些高度定制的工程中（例如将 Workbench 嵌入特定内部控制台或自定义 HTTP 网关），你可以通过 `@pluxel/workbench` 手动装配各个组件。

## 宿主端服务装配

安装 Workbench 的 Node/Vite 应用在应用入口所属包的 `dependencies.capnweb` 声明 Host 使用的精确版本，或指向该版本的 pnpm catalog。应用实际能解析的版本也须匹配。托管加载器按应用的物理入口检查，因此 Vite root 可以位于单独的浏览器包。直接调用 `startHost(application)` 或 `createHost(options)` 时，装配方在构建阶段核对该依赖。

在应用入口中挂载 `workbenchService()`：

```ts
// app.ts
import { defineHostApplication, plugin } from '@pluxel/host'
import { workbenchService } from '@pluxel/workbench/service'
import { ViewerPlugin } from './viewer'

export default defineHostApplication(() => ({
	plugins: [plugin(ViewerPlugin, { autoStart: true })],
	services: [workbenchService()],
}))
```

插件代码无需任何修改，继续使用标准的 `this.ctx.service(WorkbenchRef)?.publish()`。如果宿主没有挂载 `workbenchService()`，可选链 `?.` 会安全跳过，保证业务插件能独立在无头环境下运行。

## 配合 Vite 接入开发编译

在本地开发时，配合使用 `@pluxel/workbench/vite` 提供的编译器插件，支持 React 组件与 Markdown 的热重载：

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import { hostVite } from '@pluxel/host-vite'
import { serviceSingletons } from '@pluxel/services/vite'
import { workbenchArtifacts } from '@pluxel/workbench/vite'

export default defineConfig({
	plugins: [serviceSingletons(), hostVite({ entry: './app.ts' }), workbenchArtifacts()],
})
```

## 挂载 Web 静态资源（workbenchShellHttp）

通过 `workbenchShellHttp` 将 Workbench Shell 的静态前端资源挂载至自定义路径（如 `/admin`）：

```ts
import { elysia } from '@pluxel/services/elysia'
import { managementAccess } from '@pluxel/services/management/access'
import { management } from '@pluxel/services/management'
import { managementHttp } from '@pluxel/services/management/http'
import { workbenchService } from '@pluxel/workbench/service'
import { workbenchShellHttp } from '@pluxel/workbench/shell'

const services = [
	elysia(),
	managementAccess(),
	management({ workbench: true }),
	workbenchService(),
	managementHttp(),
	workbenchShellHttp({ uiBasePath: '/admin' }),
]
```

启动后，访问 `http://localhost:3000/admin` 即可进入工作台。
