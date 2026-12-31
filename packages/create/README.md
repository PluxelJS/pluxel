# @pluxel/create

创建固定的 Pluxel 示例工作区，要求 Node.js 26+。

```sh
vp create @pluxel my-workspace
vp create @pluxel my-workspace --no-install
```

目标目录必须不存在或为空。初始化器验证模板只含普通文件、不含符号链接，在相邻临时目录完成复制后 rename 到目标；将模板中的 `gitignore` 映射为 `.gitignore`，其余已发布资产按原内容复制。

## 生成的工作区

模板是 `@example/*` monorepo：独立 `host/web` 包、一份宿主 Vite 配置、一份支持可选动态来源的应用声明、同源 Todo API、测试与构建治理。Vite+ 统一安装、执行、任务缓存与提交钩子（`.vite-hooks/pre-commit` + `staged`），package scripts 提供操作入口，`pitchfork.toml` 管理后台开发服务、历史日志、端口分配与反代，`mise.toml` 固定工具版本。应用与 Workbench 共用一个 Vite listener。

准备好全局 Vite+、Node.js 26+ 与 Pitchfork 后运行（不经过 Pitchfork 前台运行用 `vp run dev:local`），安装方式见[工作区工具链](../../docs/development/workspace-toolchain.md)：

```sh
cd my-workspace
vp install
vp run setup
vp run check
vp run dev
```

`vp install` 安装依赖，`setup` 接入 Pluxel 开发资源；已有 Git 仓库再运行 `vp run hooks:install` 启用 Vite+ 提交钩子。项目自带固定 `8088` 端口的 HTTP 反代配置，`pitchfork.toml` 直接运行 `vp run @example/host#dev:server`，无需用户级配置、证书或系统网络设置，CLI 也不包装进程启动。Pluxel 自动采用 `PITCHFORK_URL` 展示公开入口。`vp run dev` 启动后台托管服务（用 `vp run dev:status` / `vp run dev:logs` 查看地址与历史日志）；前台直跑用 `vp run dev:local`。工具职责与配置参考见[工作区工具链](../../docs/development/workspace-toolchain.md)。

生成项目链接上游权威文档，不复制易过期的文档快照。根目录通过 `pncat` 维护 catalog 版本策略；各包仍声明自己的直接 runtime、peer 和 dev dependencies。治理检查拒绝裸第三方版本，本地包之间保留各包拥有的 workspace / peer 契约。

## 包与构建边界

本包无 runtime dependencies，也不加载 `@pluxel/cli`。后者只是生成工作区的开发依赖，为用户提供 `pluxel new` 与构建命令。

`vite.config.ts#pack` 生成带 shebang 的 `create-pluxel` Node 26 ESM 单文件入口，并复制固定 `template/` 到 `dist/template/`。构建完成时根据当前可发布包 manifest 更新发布模板的 Pluxel catalog；源码模板不是发布版本的另一套权威。文件位置见[实现索引](IMPLEMENTATION_INDEX.md)。

## 验证

```sh
vp run @pluxel/create#test
vp run @pluxel/create#test:starter
```

第一项验证创建行为、工作区治理与文档链接。第二项打包后在仓库外安装生成项目，执行 `vp run verify`，启动生产发行物，并验证统一 Vite 应用集成。
