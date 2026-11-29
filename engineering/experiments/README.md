# 工程实验

各实验固定工具版本、输入和观察边界，正式实现从[工程索引](../README.md)定位。

| 实验                                                 | 问题                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| [tsgo Plugin inputs](tsgo-plugin-inputs/README.md)   | protected DSL、生成配置输入类型和 LSP 提示能否正确关联              |
| [tsgo Content Mapper](tsgo-content-mapper/README.md) | 非标准源码输入在语言服务中的映射与诊断边界                          |
| [Elysia declarations](elysia-declarations/README.md) | 独立安装下的泛型声明兼容性与最小复现                                |
| [Command 的 Cap’n Web 调用链](command-pipeline.mjs)  | 能否一次 POST 串起三个命令，以及在同一 WebSocket 上按结果决定下一步 |

Command 实验的运行方法见[外部 agent 连续调用三条命令](../proposals/COMMAND_PUBLICATION.md#外部-agent-连续调用三条命令)。其他实验的运行方法和观察见各自 README。上游能力探测另见 [spikes](../spikes/README.md)。
