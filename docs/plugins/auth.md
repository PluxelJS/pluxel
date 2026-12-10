---
title: Auth 身份认证插件
description: 为 Workbench 工作台与 Management 管理接口提供 OIDC 单点登录、本地密码与 TOTP 双因素认证。
---

`@pluxel/plugin-auth` 是官方提供的身份认证插件。它为 Workbench 和 Management 会话提供 OIDC、本地密码和密码加 TOTP 三种登录方式。

## 安装与快速配置

```sh
vp add @pluxel/plugin-auth
```

在应用入口中注册 `AuthPlugin` 并设置认证模式：

```ts no-twoslash
import { defineHostApplication, plugin } from '@pluxel/host'
import { servicesPreset } from '@pluxel/services/preset'
import { AuthPlugin } from '@pluxel/plugin-auth'

export default defineHostApplication(async (startup) => ({
	name: 'my-app',
	coreConfig: {
		vault: { backend: 'encrypted', deployIdentity: startup.env.PLUXEL_VAULT_DEPLOY_IDENTITY },
	},
	plugins: [
		plugin(AuthPlugin, {
			autoStart: true,
			config: { mode: { type: 'password' } },
		}),
	],
	services: await servicesPreset(startup),
}))
```

使用上例首次设置密码时，先为加密 Vault 配置部署密钥和持久挂载，再从应用所在机器通过物理回环地址打开 Workbench 的 `/auth/setup` 页面。已有部署凭据时，也可用插件导出的 `AuthVaultSchema` 绑定完整密码账号或 OIDC 客户端密钥。TOTP 每次验证成功都要写入防重放计数，因此其账号记录须可写。[Vault 配置](../host/configuration.md#部署凭据与-vault-绑定)

新密码凭据使用 WebCrypto PBKDF2-HMAC-SHA256。Node 仍可验证已有 scrypt 凭据。将账号迁往缺少原生 scrypt 的引擎前，请重新供应 PBKDF2 凭据，并在目标部署验证密码派生所需的 CPU 预算。

## 接入 OIDC 单点登录

如果企业已有通用的身份提供商（如 Keycloak、Auth0、Okta），可将认证模式配置为 `oidc`：

```ts no-twoslash
{
	mode: {
		type: 'oidc',
		issuer: 'https://auth.example.com',
		clientId: 'pluxel-admin',
		publicOrigin: 'https://my-app.example.com',
		clientKind: 'public', // 支持 'public' (PKCE) 或 'confidential'
	}
}
```

并在你的身份认证提供商后台中，将回调地址配置为：

```text
https://my-app.example.com/__pluxel/management-access/oidc/callback
```

登录完成后，认证插件会自动签发安全的 `HttpOnly` Cookie 保持会话，敏感的 Token 和密码不会暴露在前端存储中。
