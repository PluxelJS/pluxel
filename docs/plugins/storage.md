---
title: S3 对象存储
description: 通过统一的 s3mini API 在本地存储、远端 S3 和平台实现之间切换。
---

> `@pluxel/plugin-storage` 目前主要供 Pluxel 工作区内使用。完整包状态见 [Package 矩阵](../reference/package-matrix.md)。

`@pluxel/plugin-storage` 为业务插件提供接近原生 bucket 的 `S3` 访问能力。插件通过 `S3.bucket(id).client` 调用 [s3mini](https://github.com/evanw/s3mini) 1.x API，应用宿主则通过 `S3Plugin` 配置一组本地或远端 bucket。

## Bucket 目录与生命周期

`buckets` 是以稳定 ID 为键的 1–64 项对象。各 bucket 独立启动，配置更新只重建变更项。`bucketIds()` 返回期望目录，`bucket(id)` 默认选择 `default`。未知 ID 抛出 `S3BucketNotFoundError`，正在启动或失败的项抛出 `KeyedItemUnavailableError`。

客户端归 provider 管理。provider 或 consumer 停止后，已借用的操作入口失效。切换配置后，下一次访问同一 bucket 的 `client` 取得当前运行项。Workbench 的 S3 buckets 页面显示逐项状态并提供重试。

## 写入与读取对象

业务插件注入 `S3` 实例后，直接按 bucket ID 获取客户端操作对象：

```ts twoslash
import { S3 } from '@pluxel/plugin-storage'
import { BasePlugin, Plugin } from '@pluxel/core'

@Plugin({ displayName: 'Assets' })
export class AssetsPlugin extends BasePlugin {
	constructor(private readonly s3: S3) {
		super()
	}

	putAvatar(userId: string, body: Blob) {
		return this.s3
			.bucket('assets')
			.client.putAnyObject(`avatars/${userId}.webp`, body, 'image/webp')
	}

	getAvatar(userId: string) {
		return this.s3.bucket('assets').client.getObjectResponse(`avatars/${userId}.webp`)
	}
}
```

## 本地和远端 Bucket

默认配置在 `.pluxel/s3` 下创建 `default` 本地 bucket。显式配置时用 ID 作为键，`backend.type` 选择 `local` 或 `remote`。远端公开资源可以选择 `credentials: { type: 'anonymous' }`。下面的应用同时使用本地和带凭据的远端 bucket。

```ts no-twoslash
import { defineHostApplication, fromEnv, fromFile, plugin } from '@pluxel/host'
import { S3Plugin } from '@pluxel/plugin-storage'

export default defineHostApplication(() => ({
	plugins: [
		plugin(S3Plugin, {
			autoStart: true,
			config: {
				buckets: {
					local: { backend: { type: 'local', rootDir: '/var/lib/my-app/s3' } },
					assets: {
						backend: {
							type: 'remote',
							endpoint: 'https://assets.s3.us-east-1.amazonaws.com',
							region: 'us-east-1',
							credentials: {
								type: 'accessKey',
								accessKeyId: fromEnv('S3_ACCESS_KEY_ID'),
								secretAccessKey: fromFile('/run/secrets/s3-access-key'),
							},
						},
					},
				},
			},
		}),
	],
}))
```

远端 endpoint 使用无凭据、查询参数或片段的 HTTP(S) URL。两个 access-key 字段分别使用 `secret()`，缺少任一字段时该 bucket 进入错误状态。可在 Workbench 配置页更新可写凭据，并从 S3 buckets 页重试。 [配置凭据](../plugin-development/configuration.md#配置凭据)

## 本地与远端能力对比

远端后端是真实的 s3mini 客户端，支持标准 S3 服务的完整能力。本地文件后端由于存储机制限制，对以下特性会显式抛出 `S3UnsupportedOperationError`（错误码 `S3_UNSUPPORTED_OPERATION`）：

- Presigned 预签名 URL；
- Bucket/Object 版本控制（Versioning）；
- 客户端加密（SSE-C）；
- 指定版本的复制与删除；
- 替换标签（Replacement Tagging）。

如果业务需要使用预签名 URL 或多版本特性，请配置真实的远端 S3 存储或兼容服务。

## 分片上传（Multipart Upload）

对于大文件，可以通过分片上传接口手动控制上传流程：

```ts no-twoslash
const client = this.s3.bucket('assets').client
const uploadId = await client.getMultipartUploadId(
	'exports/archive.bin',
	'application/octet-stream',
)

try {
	const first = await client.uploadPart('exports/archive.bin', uploadId, firstChunk, 1)
	const second = await client.uploadPart('exports/archive.bin', uploadId, secondChunk, 2)
	await client.completeMultipartUpload('exports/archive.bin', uploadId, [first, second])
} catch (error) {
	await client.abortMultipartUpload('exports/archive.bin', uploadId)
	throw error
}
```

## 将对象缺失转为业务 Result

`getObject()` 在对象不存在时返回 `null`。在业务层中，推荐将其封装为显式的 Result 类型以区分“业务数据不存在”与“系统网络异常”：

```ts twoslash
import { BasePlugin, Plugin } from '@pluxel/core'
import { Result, TaggedError } from '@pluxel/core/better-result'
import { S3 } from '@pluxel/plugin-storage'

export class DocumentNotFound extends TaggedError('DocumentNotFound')<{ id: string }> {}

@Plugin()
export class DocumentsPlugin extends BasePlugin {
	constructor(private readonly s3: S3) {
		super()
	}

	async read(id: string): Promise<Result<string, DocumentNotFound>> {
		const text = await this.s3.bucket().client.getObject(`documents/${id}.txt`)
		return text === null ? Result.err(new DocumentNotFound({ id })) : Result.ok(text)
	}
}
```

调用方匹配到 `DocumentNotFound` 时可提示重新上传，而真正的存储连接异常或权限错误则继续作为未捕获异常抛出，由系统容错机制统一处理。
