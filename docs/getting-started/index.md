---
title: 快速开始
description: 使用 @pluxel/create 创建并运行包含 Todo 插件、HTTP 接口和 Workbench 的应用。
---

准备 Node.js 26+、全局 Vite+ CLI 与 Pitchfork（前台直跑 `vp run dev:local` 无需 Pitchfork）。[工具安装](../development/workspace-toolchain.md#准备本地开发环境)

## 创建项目

```sh
vp create @pluxel my-app --no-install
cd my-app
vp install
vp run setup
vp run dev
```

## 访问与体验应用

`vp run dev` 会通过 Pitchfork 启动后台开发服务；运行 `vp run dev:status` 或 `vp run dev:logs` 查看 Application 与 Workbench 地址（前台运行 `vp run dev:local` 则直接输出在终端）。打开 Application 地址，添加一条待办事项并标记完成。刷新页面后，Todo 列表仍显示当前保存的状态。打开同一地址的 `/__pluxel/workbench` 查看正在运行的插件、依赖和配置。

## 进行第一次代码修改

在 `host/web/src/client/main.tsx` 中把 `<h1>Todo route lab</h1>` 改成自己的标题。保存后在浏览器确认标题已更新。修改业务插件、HTTP 路由或应用装配时，按[示例源码入口](../development/starter-monorepo.md#代码目录与功能映射)定位。

## 构建与生产部署

```sh
vp run verify
vp run @example/host#start
```

`verify` 包含静态检查、测试和生产构建。Node 启动器加载 `host/dist/app.mjs`，部署时保留运行依赖。[生产部署](../development/starter-monorepo.md#开发与生产部署)

## 下一步

- [编写第一个插件](./first-plugin.md)
- [插件依赖与拓扑](../plugin-development/model.md)
- [宿主配置](../host/configuration.md)
