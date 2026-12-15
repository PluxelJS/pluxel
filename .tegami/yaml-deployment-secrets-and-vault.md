---
packages:
  '@pluxel/core': major
  '@pluxel/host': major
  '@pluxel/services': major
  valibot-form: major
  '@pluxel/cli': major
---

## Unified YAML deployment configuration, secret config bindings, Vault rebuild, and keyed reconciler

### Unified `pluxel.yaml` deployment document

Host configuration and execution policy are unified into a single `pluxel.yaml` deployment document (`version: 1`, `pluginNodes`, `policy`), replacing separate `config.json` and `host-state.json` files and removing `superjson`.

- `@pluxel/host/config-yaml` exports `parseConfigYaml()` and async `stringifyConfigYaml()` supporting canonical YAML tags (`!bigint`, `!undefined`, `!blob`, `!file`, `!!omap`, `!!set`, `!!binary`, `!!timestamp`).
- Source-range preserving editing (`deployment-edit`) retains comments and formatting during targeted config saves.
- Move document storage configuration to the top-level `document?: false | HostDocumentOptions` option. Use `host.config.apply()`, `host.config.previewPendingDeployment()`, and `host.config.reload()` for explicit adoption and external reload workflows.
- Plugins gain self-config CRUD via `this.configs.get()`, `patch()`, and `reset()`, and `onUpdate()` listeners can return `{ restartRequired: true }`.

### Declarative `plugin()`, inline bindings, and `secret()` config fields

- Wrap every `plugins` entry in `plugin(PluginClass, options?)` (Node) or `portablePlugin(PluginClass, options?)` (embedded / Cloudflare); plain `{ plugin, ... }` objects are rejected.
- Replaced `envBinding()`, `fileBinding()`, node `envBindings`/`fileBindings`, and top-level `vaultBindings` with schema-typed inline value refs `fromEnv()`, `fromFile()`, and `fromSecret()` inside layered `config` declarations and per-node `vault` declarations.
- Mark sensitive schema fields with `secret(schema)` (`@pluxel/core`) and `declare static readonly [CONFIG_SCHEMA]` (`@pluxel/core/toolchain`). Host stores saved secret values in Vault, redacts them from config snapshots while exposing `HostConfigSecret` metadata, rejects literal secrets in code (`literal_secret_in_config`) and plaintext secret keys in YAML (`secret_in_plaintext_config`), and integrates with `<AutoForm secretFields={...}>` in `valibot-form`.
- Added `createKeyedReconciler()` and `KeyedItemUnavailableError` in `@pluxel/core` for per-key serialized, cross-key parallel runtime resource reconciliation.

### Rebuilt Vault storage & `pluxel vault`

- Added the `sealed` Vault backend (`sealVault`, `inspectVaultRelease`, `generateVaultDeployKey` from `@pluxel/core/vault`), durable fsync encrypted storage, Standard Schema validation on `kv.read(key, schema)`, `vaultInventory` host publication (`vault-inventory.json`), and `pluxel vault` CLI commands for offline keygen, sealing, verification, compaction, key rotation, and KV/blob operations.
- Removed `ctx.vault.namespace()`, `ctx.vault.flush()`, and `VaultBlobHandle.describe()`; renamed `VaultBlobHandle.remove()` → `delete()`, `VaultAdmin.generateDeployKey()` → `generateVaultDeployKey()`, and `VaultServiceConfig` / `VaultStorageApi` / `VaultAdminApi` → `VaultConfig` / `VaultStorage` / `VaultAdmin`.

### Migration

1. Wrap `plugins` entries in `plugin(...)` or `portablePlugin(...)`; replace `envBinding()` / `fileBinding()` / `vaultBindings` with `fromEnv()` / `fromFile()` / `fromSecret()` inside `config` and `vault`.
2. Migrate persisted `config.json` + `host-state.json` to `pluxel.yaml` and move `config.document` / `policy.document` to top-level `document`.
3. Update `ctx.vault.namespace(ns)` calls to `ctx.vault.kv({ namespace: ns })` / `ctx.vault.blobs({ namespace: ns })`, `blob.remove()` to `blob.delete()`, and `generateDeployKey()` to `generateVaultDeployKey()`.
