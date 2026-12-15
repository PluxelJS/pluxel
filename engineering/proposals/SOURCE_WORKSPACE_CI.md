# 源码工作区归档的跨平台验收

按上游 Git SHA 构建或按应用归档验收的选择与安装命令见[源码工作区指南](../../docs/development/source-workspaces.md)。绑定、选包、Vite+ 缓存与暂存区核验的实现入口见 [CLI 工程文档](../CLI_WORKSPACES.md#提交与归档安装)。首个消费应用为 [Chimel](https://github.com/PluxelJS/chimel)。

## 待验证的边界

- **含原生产物的归档。** Chimel 的验收覆盖 Linux 应用依赖。引入随包编译的原生扩展（如 Typst 的 `compiler.node`）时，需要在与目标 runner 相同的 OS、架构、ABI 上打包并加载实际入口。出现不同目标需要同一应用提交时，再设计按目标选择归档的契约。当前清单每个包名只对应一个归档。
- **独立 runner。** 使用 Forgejo 或自行安装依赖的 Docker 构建阶段时，在作业中显式选择归档模式，从干净的应用 checkout 运行冻结安装、doctor 和应用构建。在 runner 复用上一份 Vite 缓存时，验证同版本上游 A、B 切换后的实际输出，分别记录命中和重建的任务。保持 pnpm store 与工程任务缓存独立。
