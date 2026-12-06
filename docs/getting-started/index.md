---
title: 快速开始
description: 使用 @pluxel/create 创建并运行包含 Todo 插件、HTTP 接口和 Workbench 的应用。
---

准备 Node.js 24+、全局 Vite+ CLI 和 Pitchfork。[工具安装](../development/workspace-toolchain.md#准备-checkout)

## 创建项目

```sh
vp create @pluxel my-app --no-install
cd my-app
vp install
vp run setup
vp run dev
```

## 访问与体验应用

打开终端打印的 Application 地址，添加一条待办事项并标记完成。刷新页面后，Todo 插件从 TinyBase 恢复数据。打开同一地址的 `/__pluxel/workbench` 查看正在运行的插件、依赖和配置。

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
