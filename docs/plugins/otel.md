---
title: OpenTelemetry
description: 为每个 Plugin 提供原生 Meter、Tracer 与 Logger，由宿主统一管理输出。
---

> `@pluxel/plugin-otel` 目前主要供 Pluxel 工作区内使用。完整包状态见 [Package 矩阵](../reference/package-matrix.md)。

`@pluxel/plugin-otel` 向业务插件提供标准 OpenTelemetry 的 `Meter`、`Tracer` 和 `Logger` 抽象。宿主可以通过预设的 `OtelPlugin` 快速配置 OTLP 或 Prometheus 导出，也可以直接装配原生 SDK Provider。

OpenTelemetry 包声明 `pluxel.targets: ["node"]`。内置 SDK 装配使用 Node `AsyncLocalStorage` 上下文管理器和 OTLP gRPC/HTTP 导出器。[插件目标平台](../development/plugin-package.md#插件目标平台)

## 快速配置导出目标

在 `OtelPlugin` 的节点配置上声明遥测来源。

```ts no-twoslash
import { fromEnv, plugin } from '@pluxel/host'
import { OtelPlugin } from '@pluxel/plugin-otel'

plugin(OtelPlugin, {
	config: {
		otlp: fromEnv('TELEMETRY_SIGNALS', { optional: true }),
		prometheus: fromEnv('TELEMETRY_PROMETHEUS', { optional: true }),
	},
})
```

默认配置启用三种 OTLP 信号。节点的 `config` 可以选择信号并打开 Prometheus。

```ts no-twoslash
import { defineHostApplication, plugin } from '@pluxel/host'
import { OtelPlugin } from '@pluxel/plugin-otel'
import { elysia } from '@pluxel/services/elysia'

export default defineHostApplication(() => ({
	services: [elysia()],
	plugins: [
		plugin(OtelPlugin, {
			autoStart: true,
			config: { otlp: ['traces', 'logs'], prometheus: { path: '/metrics' } },
		}),
	],
}))
```

- 启用 Prometheus 时，插件在宿主 Elysia 实例上注册抓取路由，默认是 `GET /metrics`。使用 `servicesPreset()` 的应用已装配 Elysia，自选服务的应用按上例加入 `elysia()`。只使用 OTLP 时可省略它。对外监听由宿主负责。[应用入口与 HTTP 监听](../host/configuration.md#应用入口)
- 未启用的信号不会初始化对应的 Exporter，如果在业务插件中访问未启用的 Getter（如未开启 traces 时访问 `otel.tracer`），将抛出明确的异常。

## 记录 Metrics、Trace 与 Log

在业务插件中注入 `Otel` 抽象类：

```ts twoslash
import { SeverityNumber, type Counter } from '@opentelemetry/api'
import { Otel } from '@pluxel/plugin-otel'
import { BasePlugin, Plugin } from '@pluxel/core'

@Plugin({ displayName: 'Catalog' })
export class CatalogPlugin extends BasePlugin {
	private refreshed!: Counter

	constructor(private readonly otel: Otel) {
		super()
	}

	protected override init(): void {
		this.refreshed = this.otel.meter.createCounter('catalog.refreshes')
	}

	async refresh(): Promise<void> {
		await this.otel.tracer.startActiveSpan('catalog.refresh', async (span) => {
			try {
				this.refreshed.add(1, { result: 'ok' })
				this.otel.logger.emit({
					severityNumber: SeverityNumber.INFO,
					body: 'catalog refreshed',
					attributes: { result: 'ok' },
				})
			} finally {
				span.end()
			}
		})
	}
}
```

- `otel.meter`、`otel.tracer` 和 `otel.logger` 分别返回 `@opentelemetry/api` 原生实例。
- Scope 名称会自动绑定为当前插件名称。
- 在活跃的 Span 内发送日志时，日志会自动关联对应的 Trace ID 与 Span ID。

## 装配原生 Provider

若需要配置自定义 Sampler、Metric Views 或复合 Processor，可通过 `@Plugin({ provides: Otel })` 继承 `Otel` 并重写 `createProviders()` 来直接注入原生 SDK Provider：

```ts no-twoslash
import { Plugin } from '@pluxel/core'
import { Otel, type OtelProviders } from '@pluxel/plugin-otel'
import {
	TracerProvider,
	ConsoleSpanExporter,
	SimpleSpanProcessor,
	TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace'

@Plugin({ provides: Otel })
export class ApplicationOtel extends Otel {
	protected override async createProviders(): Promise<OtelProviders> {
		const processor = new SimpleSpanProcessor({ exporter: new ConsoleSpanExporter() })
		try {
			return {
				tracerProvider: new TracerProvider({
					sampler: new TraceIdRatioBasedSampler(0.25),
					spanProcessors: [processor],
				}),
			}
		} catch (error) {
			await processor.shutdown().catch(() => {})
			throw error
		}
	}
}
```

业务插件依然声明注入 `Otel`，由宿主清单装配具体的 `ApplicationOtel` 实现。

## 配置 OTLP 环境变量

默认的 `OtelPlugin` 支持读取 OpenTelemetry 官方标准环境变量：

```text
OTEL_SERVICE_NAME=catalog
OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example/otel
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20secret
OTEL_EXPORTER_OTLP_COMPRESSION=gzip
OTEL_EXPORTER_OTLP_TIMEOUT=10000
```

- 协议支持 `grpc`、`http/protobuf`（默认）以及 `http/json`。
- 默认端点为 `http://localhost:4318`（HTTP）或 `http://localhost:4317`（gRPC）。
- 支持各类标准的细粒度信号变量，如 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`、`OTEL_TRACES_SAMPLER` 等。

## Workbench 运维支持

在启用 Workbench 控制台的应用中，`OtelPlugin` 会注册只读的遥测状态面板，并支持触发手动 Flush 操作，便于在控制台即时查看 Exporter 状态与导出数据。

## 上下文与生命周期

- 当启用 Traces 或 Logs 时，插件系统会自动配置基于 `AsyncLocalStorageContextManager` 的上下文传播及 W3C Trace Context 协议。
- 插件系统关闭或重载时，会依次触发所有 Provider 的 Flush 与 Shutdown，确保内存中未发送的 Span 和 Log 正常投递。
- 若只需收集宿主系统的控制台输出与日志，可在宿主层配置 [LogTape 原生 OTel Sink](../host/configuration.md#远程输出原生-logtape-sink)。
