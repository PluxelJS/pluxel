---
packages:
  '@pluxel/core': major
  '@pluxel/services': major
  '@pluxel/commands': major
  '@pluxel/rolldown': minor
  '@pluxel/cli': minor
---

## Host-owned permissions and consolidated Commands contracts

### Decoupled Permissions service (`@pluxel/services/permissions`)

Permissions are now a standalone Host service independent of `@pluxel/commands`. Install `permissions()` from `@pluxel/services/permissions` with `mode: 'provider' | 'allow-all' | 'default-effect'`, optional root scopes, and optional `superSubjects`.

- Declare plugin-owned scopes and actions once with `definePluginPermissions(owner, { scopes, actions })`, root scopes with `defineRootPermissionScope(key, type, options?)`, and typed subjects with `definePermissionSubject(prefix, type)`.
- Consume runtime decisions through `Perm` (`register`, `can`, `access` with synchronous `Perm.Access` views and batch helpers `canAll`, `canAny`, `checkMany`, `filterAllowed`), and implement pluggable engines through `PermissionEngine` (`catalog`, `provide(runtime)` with optional synchronous `cached` fast paths).
- Share trusted invocation state across business methods, permissions, and commands via `defineCallContext()` (`@pluxel/core`), `ForbiddenError` (`@pluxel/core/better-result`), and `permContext` (`@pluxel/services/permissions`).

### Consolidated Commands (`@pluxel/commands`)

`@pluxel/services/commands` is removed and absorbed into `@pluxel/commands/pluxel`.

- **Static declarations and caller-bound contexts**: Define contracts with `defineCommandSpec()`, `definePluginCommands(owner, tree)`, and `defineCommandApi(tree)`, enforcing required `CallContextKey` tuples at compile time and at runtime (`ContextRequiredError`). Fork command registration is removed; commands publish atomically per default plugin node.
- **`TaggedError` failures**: Replaced `CommandError` and `createCommandRegistry` with typed `TaggedError` failure classes (`InputValidationError`, `ForbiddenError`, `ContextRequiredError`, `CommandRejectedError`, `CommandNotFoundError`, `DependencyError`, `TimeoutError`, `AbortedError`, `PublicationGoneError`, `InternalCommandError`, `OutputEncodingError`, `ArgumentSyntaxError`, `CommandConfigError`).
- **Protocols & CLI**:
  - `@pluxel/commands/manifest`: schema v4 manifest creation, parsing, contract hashing, and diffing (`createCommandManifest`, `readCommandManifest`, `diffCommandManifests`).
  - `@pluxel/commands/capnweb`: replaced `toCapnweb()` with `createCommandEndpoint()`, typed `CapnwebCommandApi`, `X-Pluxel-Command-Digest` verification, and remote CLI discovery (`pluxel cmd`).
  - `@pluxel/commands/mcp`: replaced `toMcp()` with transport-agnostic `projectCommandTools(manifest)`.
  - `@pluxel/commands/argv`: removed `toCli()` and `tail()`; bind `Command` instances directly with `router.bind(command, overrides?)`.
  - `@pluxel/commands/typebox`: removed `obj` / `openObj` wrappers in favor of native `Type.Object`.
  - `@pluxel/rolldown`: `pluxelApplication({ commandSdk })` generates static `commands.d.mts` and `commands.json` assets.

### Migration

1. Replace `@pluxel/services/commands` imports with `@pluxel/commands/pluxel` and install `permissions()` from `@pluxel/services/permissions` where authorization is used.
2. Replace `CommandError` checks with `TaggedError` `.is()` / `_tag` narrowing and update renamed type aliases (`Infer` → `CommandInfer`, `Schema` → `CommandSchema`, `ObjectSchema` → `CommandObjectSchema`, `Wire` → `CommandWire`, `ValidationIssue` → `CommandValidationIssue`).
3. Migrate `toCli()` to `router.bind(command, overrides?)`, `toCapnweb()` to `defineCommandApi()` + `createCommandEndpoint()`, and `toMcp()` to `projectCommandTools(manifest)`.
