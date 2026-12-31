---
title: 把示例项目改成自己的应用
description: 定位 Todo 示例的修改入口、管理消费包依赖并验证生产构建。
---

[快速开始](../getting-started/index.md)会启动 Todo 应用。浏览器把请求发到 `/api/example/todos`，`HttpPlugin` 调用必需的 `TodoPlugin`。`TodoPlugin` 持久化数据，并在 `AuditPlugin` 运行时记录变更。

<span id="工程目录结构"></span>

## 代码目录与功能映射

| 修改内容                               | 示例项目中的入口                                          |
| -------------------------------------- | --------------------------------------------------------- |
| 页面和浏览器交互                       | `host/web/src/client/main.tsx`                            |
| HTTP 路由、输入校验、响应状态码        | `plugins/http/src/index.ts`                               |
| Todo 状态、配置与可选审计              | `plugins/todo/src/index.ts`、`plugins/audit/src/index.ts` |
| 框架无关的领域逻辑                     | `packages/domain/src/index.ts`                            |
| 插件装配、自启策略、配置初值和动态来源 | `host/src/app.ts`                                         |
| 开发服务、浏览器构建和生产打包         | `host/vite.config.ts`                                     |

在项目根运行 `vp exec node dev/inspect.mjs` 可查看 Todo 的配置、Part 和应用绑定。添加独立插件包用 `vp exec pluxel new --name @your-scope/your-plugin plugins`，再把它装配到应用工厂。[编写第一个插件](../getting-started/first-plugin.md)

<span id="添加依赖"></span>

## 添加与管理依赖

在实际使用依赖的成员目录运行 `vp exec pluxel pncat add <包名>`。例如浏览器组件在 `host/web/` 添加，HTTP 路由的校验库在 `plugins/http/` 添加。`pncat.config.ts` 决定 catalog 分组，`pnpm-workspace.yaml` 保存版本范围，消费包的 `package.json` 引用该分组。

`vp run check` 也会校验工作区目录和共享库的边界。项目另有必需的成员模式时，先写入 `pnpm-workspace.yaml`，再在 `scripts/check-workspace-governance.mjs` 中传给 `checkPluxelWorkspace(root, { additionalPatterns: ['packages/message/*'] })`。

在工作区根按任务选择维护命令。

| 要做的变更                                       | 命令                                    |
| ------------------------------------------------ | --------------------------------------- |
| 把已有的第三方版本声明迁入 catalog               | `vp exec pluxel pncat migrate`          |
| 检查现有 catalog 版本是否符合当前 CLI 的依赖策略 | `vp exec pluxel workspace sync --check` |
| 对齐已有 catalog 版本                            | `vp exec pluxel workspace sync`         |
| 移除未使用的 catalog 条目                        | `vp exec pluxel pncat clean`            |

声明变更后审阅 diff，运行 `vp install` 同步锁文件，再运行 `vp run check` 校验 catalog、共享库边界和插件清单。插件 peer 版本或可选性有误时，`vp run fix` 会修复有充分依据的字段。[插件包检查与修复](./plugin-package.md#检查与修复)

## 测试分层

领域函数直接用 Vitest，Todo 与 HTTP 插件测试直接针对源码（`@pluxel/hmr` / `development` 条件）运行，不触发本包构建。Todo 插件测试用 `createTestHost()` 验证状态持久化和审计缺席时的行为。HTTP 插件的 `tests/plugin.test.ts` 通过 `createElysiaHandler(host)` 请求真实路由，同时验证启动和停止后的响应。[插件测试](../plugin-development/testing.md)

```sh
vp run @example/todo-plugin#check-tests tests/plugin.test.ts
vp run @example/http-plugin#check-tests tests/plugin.test.ts
```

## 开发与生产部署

`vp run dev` 通过 Pitchfork 启动后台服务（用 `vp run dev:status` 或 `vp run dev:logs` 查看访问地址与历史日志；前台调试用 `vp run dev:local`）。`vp run build` 打包前端到 `host/dist/public`，并从同一个应用工厂构建 `host/dist/app.mjs`。在安装了运行依赖的工作区中用 `vp run @example/host#start` 启动 Node 生产进程。完整验收用 `vp run verify`，其中包含构建。[分发与部署](./distribution.md)
