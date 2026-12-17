---
title: Vault：私密凭据与密钥管理
description: 在插件中安全存储 API Key、Token 与私密凭证，支持带版本控制的乐观写入与加密文件持久化。
---

每个运行中的插件都可以从 `this.ctx.vault` 读取自己节点的凭据。部署方通过绑定注入的记录是只读的，三个 Host 入口都支持。需要由插件轮换或保存令牌时，Node 和浏览器可选用加密文件后端。后端的存储介质决定数据能保留多久。 [宿主配置](../host/configuration.md#配置凭据与-vault)

`kv().get(key)` 返回包含 `exists`、`value`、`writable` 和 `revision` 的快照。只读取部署凭据的插件检查 `exists` 后使用 `value`。向绑定记录写入会得到 `read_only`。

## 存取私密记录

下面的插件在可写后端保存令牌。更新时带上上次读取的版本，避免覆盖同一根上的并发修改。

```ts
import { BasePlugin, Plugin } from '@pluxel/core'

@Plugin()
export class AuthServicePlugin extends BasePlugin {
	async updateToken(newToken: string): Promise<void> {
		const kv = this.ctx.vault.kv()

		const current = await kv.get<{ token: string }>('primary-token')

		await kv.set('primary-token', { token: newToken }, { expectedRevision: current.revision })
	}

	async getToken(): Promise<string | undefined> {
		const kv = this.ctx.vault.kv()
		const record = await kv.get<{ token: string }>('primary-token')
		return record.exists ? record.value.token : undefined
	}
}
```

### 乐观并发控制（Revision）

`expectedRevision` 只检查此 Host 当前已加载的记录版本。同一个根上先提交的更新会使过期写入得到 `revision_conflict`。多个 Host 共用文件时需要由应用协调写入，外部快照替换还可能使版本号重复或回退。

## 批量原子提交（Batch）

支持在同一个插件命名空间内原子性更新多条凭据：

```ts
const kv = this.ctx.vault.kv()

await kv.batch((tx) => {
	const current = tx.get('account')
	tx.set('account', { token: nextToken }, { expectedRevision: current.revision })
	tx.set('active-id', 'account_123')
})
```

批次等待异步回调时，普通读取仍可取得最近确认的值。使用 `get(key, { verify: true })` 可以强制核对当前磁盘密文。回调内部通过 `tx` 操作本批次，重复从外层句柄写入会得到 `invalid_config`。Node 保留独立调用方的排队行为。在缺少异步上下文能力的运行时，同一作用域回调期间到达的写入会立即返回 `invalid_config`。其他命名空间可以独立写入。回调执行一次，全部通过校验后批次才提交。

`keys({ prefix, after, limit })` 按名称排序列出存在的键，默认 100 条，最多 1000 条。`after` 使用上一页的最后一个键。删除不存在的记录返回当前修订。

### 校验与取消

`kv.read(key, schema)`（以及批次内的 `tx.read(key, schema)`）在记录存在时通过 Standard Schema 校验并返回推导后的输出，推荐优先使用而非未校验的 `get<T>(key)`。凭据不符合 schema 时收到 `validation_failed`，由插件决定如何提示轮换。使用 `kv({ namespace: 'accounts' })` 或 `blobs({ namespace: 'accounts' })` 选择节点内的命名空间。

异步操作接受 `signal`。提交开始前取消会拒绝操作。已经开始的持久化提交返回实际结果。取消订阅的信号可结束对应监听。插件换代后，已缓存的句柄随旧代失效。

## 监听凭据变动（Watch）

`watch` 订阅当前根中该键的变化。加密后端也会通知已接纳的外部快照变化。部署绑定在根创建时固定，轮换它需要由宿主提供新的部署输入。

```ts
const kv = this.ctx.vault.kv()

await kv.watch('primary-token', (snapshot) => {
	this.ctx.logger.info('Credential updated', { revision: snapshot.revision })
})
```

`watchPrefix(prefix, listener)` 的 `snapshots` 提供最多 1000 条原子的初始记录。慢监听器处理中，同一个键的待发变化会合并成最新快照。删除存在的记录会发出一次变化。订阅随插件作用域释放，同时实现 `Disposable`（支持 `using sub = await kv.watch(...)` 与具名 `sub.dispose()`）。

## 小型加密二进制存储（Blobs）

使用加密后端时，可以通过 `blobs()` 存取证书或其他小型二进制文件。只读部署绑定仅提供键值记录。

```ts
const blob = this.ctx.vault.blobs().open('client-certificate')
await blob.writeBytes(certBytes)

const savedBytes = await blob.readBytes()
```

`exists()` 查询是否存储，`readText()` 校验 UTF-8，`writeText()` 写入 UTF-8，`delete()` 删除。`blobs().list({ prefix, after, limit })` 返回冻结的 `readonly string[]`，使用与 KV 相同的分页规则。默认 KV 单值、每个命名空间的 KV 快照和单个 Blob 分别上限 16 MiB。可用 `coreConfig.vault.limits` 为加密后端设置更低的预算。

## Host 后端与部署输入

默认 Host 从应用声明的 env/file 绑定读取只读 KV。选择 `sealed` 可以发布带小型 blob 的完整加密制品；选择 `encrypted` 允许应用在配置的文件后端持久写入。三个入口的绑定都整条覆盖同名 KV，即使绑定值缺失也保持只读。精确 get 或 watch 命中绑定时直接读取根的部署快照。 [声明配置与凭据](../host/configuration.md#声明配置与凭据)

### 发布一个加密文件

在受信打包环境用插件目标（或纯节点地址）、凭据和部署公钥调用 `sealVault(records, recipients, options?)`（支持 `{ signal }`）。独立函数 `generateVaultDeployKey()`（以及管理接口 `VaultAdmin.generateDeployKey()`）可生成原生 age 密钥对。制品可内联到服务端入口，`inspectVaultRelease(ciphertext, identity, options?)` 仅投影节点、作用域、键名、类别和修订。每条 `kv` 携带值和正整数修订，使用 `kind: 'kv-delete'` 记录删除修订。相同 owner、命名空间和类别内键名唯一。

```ts
import { sealVault } from '@pluxel/core/vault'
import { AuthServicePlugin } from './auth'

export async function sealCredentials(token: string, certificate: Uint8Array, publicKey: string) {
	return sealVault(
		[
			{ owner: AuthServicePlugin, kind: 'kv', key: 'primary-token', revision: 1, value: { token } },
			{ owner: AuthServicePlugin, kind: 'blob', key: 'client-certificate', bytes: certificate },
		],
		[publicKey],
	)
}
```

下面的 `ciphertext` 是构建时提供的密文字节。Node 或 Worker 的部署环境提供匹配的私钥。浏览器端使用用户自己的凭据及身份，服务端密钥与 token 留在服务端。

```ts
import { defineApplication } from '@pluxel/host/application'
import { ciphertext } from './sealed-credentials'

export default defineApplication((startup) => ({
	coreConfig: {
		vault: {
			backend: 'sealed',
			ciphertext,
			deployIdentity: startup.env.PLUXEL_VAULT_DEPLOY_IDENTITY,
		},
	},
}))
```

首次实际访问包内数据时整份解密和校验，之后按作用域和键查内存索引。包内明文 JSON 的上限为 16 MiB。写入返回 `read_only`。发布新密文并以新根启动即可轮换。离线清单列出上次成功盘点时的键名，在线是否可用需按作用域查询 Vault。

### 在运行中持久轮换

Node 和浏览器可选择 `{ backend: 'encrypted', durable: true }`，在 `zenfs.durableMounts` 声明覆盖 `services/vault/` 的持久挂载。新挂载可显式传入 `seed: ciphertext` 和对应 `deployIdentity`，首次打开在暂存目录写入并回读校验整份种子，再发布挂载。已有库直接使用挂载中的状态。初始化遇到未识别的旧文件会报错并保留原目录，部署方可选择新的空挂载。每个节点、命名空间各有自己的 KV 快照，单个 blob 独立保存。备份或恢复时停写并复制整个 Vault 目录。 [文件后端](../host/configuration.md#选择文件后端)

默认把本地身份写在 `identity.agekey`。需要目录只含密文时，在新建加密后端配置 `hostIdentity: false`，用 `deployIdentity` 或管理端解锁提供匹配的外部 age 私钥。首次初始化从该身份计算接收者。更新接收者时至少保留一条部署公钥。转换已有 Vault 时，先确认备份和外部身份都可用，再停写、移走 `identity.agekey` 并启用 `hostIdentity: false`。使用 `deployIdentityEnv` 可在管理端显示应用采用的环境变量名称。

`rekey` 重新封装现有数据密钥。`rotateDataKey` 在独占挂载内验证并重加密全部密文。数据密钥轮换和压缩要求整棵 Vault 位于同一文件系统挂载。丢失本地私钥时，用已配置的外部身份解锁，再执行 `rotateHostKey` 生成并绑定新的本地身份。离线维护时先停止当前写者，复制完整 Vault 目录后再进行操作。Fork 移除会保留其凭据，管理员可显式按原 canonical node address 清理。 [离线 Vault 运维](../host/configuration.md#离线-vault-运维)

调用方需要恢复时捕获 `VaultError` 并检查 `code`（`@pluxel/core/vault` 同时导出 `VaultErrorCode` 类型）。密文包缺身份为 `missing_identity`，现有挂载锁定为 `access_denied`，认证失败为 `decrypt_failed`，内容非法为 `invalid_format`，条件写入冲突为 `revision_conflict`。
