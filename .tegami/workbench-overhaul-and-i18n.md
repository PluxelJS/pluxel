---
packages:
  '@pluxel/workbench': major
  '@pluxel/services': major
  '@pluxel/rolldown': minor
  valibot-form: minor
---

## Workbench shell UX overhaul, Paraglide i18n, Vault view migration, and Management refactoring

### Workbench shell UX & i18n

- **Vault administration migrated to plugin view**: Removed the built-in Vault section from `/security`; Vault management now runs as the `VaultAdminPlugin` Workbench view (`/vault`) over authenticated Management Vault operations (`scopes`, `metadata`, `provision`, `rotateDataKey`, `rotateHostKey`).
- **Paraglide i18n**: Full `en` / `zh-CN` localization across the Workbench Shell, localized `valibot-form` metadata (`LocalizedText`, `extractFormFields(schema, { locale })`) plus built-in `en` / `zh-CN` UI strings (`<AutoForm locale texts>`, `prepareEditableConfigFields(fields, saved, { locale })`, `resolveAutoFormTexts()`), and Paraglide Vite defaults in `@pluxel/rolldown` (`pluxel i18n`, `.pluxel/plugin-artifacts/i18n` cache, and dev hot-update tracking).
- **YAML config editor & operations**: Added a CodeMirror 6 YAML editor with schema completion, syntax/schema diagnostics, and YAML tag snippets; redesigned `/plugins` as an operations table with pinned filters and inline lifecycle/auto-start controls; separated `/apps` from plugin `DocumentTabs`; decoupled Content TOC scrolling; elevated plugin extension panels as clickable directional tags in the right inspector; added a collapsible bottom Console Logs drawer with active-plugin tracking; added pane-scoped hotkeys and expanded command palette actions.

### `@pluxel/workbench` & `@pluxel/services/management` contract consolidation

- `@pluxel/workbench`: removed `./dev` (moved `workbenchSourceShell` to `./vite`) and `./http` (renamed `workbenchHttp` → `workbenchShellHttp` on `./shell`); moved `assertWorkbenchPortableValue` (replacing `assertWorkbenchDto`) and `createWorkbenchWatch` to root; renamed `WorkbenchHostFacade` → `WorkbenchShellFacade`, `createWorkbenchViewHost` → `createWorkbenchViewShell`, `FederatedWorkbenchView` → `WorkbenchFederatedView` (with `.signal`), `openFederatedWorkbenchView` → `openWorkbenchFederatedView`, and `LocalWorkbenchEntryOptions` / `OpenedLocalWorkbenchEntry` → `WorkbenchLocalEntryOptions` / `WorkbenchOpenedLocalEntry`.
- `@pluxel/services/management`: split service installer (`management()`) on `./management` from endpoint creation (`createManagementEndpoint`) on `./management/endpoint` (removing `./management/service` and `./management/commands`); renamed `AdminAccess*` → `ManagementAccessAuthority` / `ManagementPrincipal` / `ManagementAccessOverview` and route prefix `/__pluxel/admin-access` → `/__pluxel/management-access`; moved `config.status()` → `deployment.status()`, added `config.follow()` / `config.apply()` / `deployment.reload()` and bounded streaming wire transfers (`ManagementPayloadLimitError`); renamed `ConfigPresentationPlanV3` → `ConfigPresentationPlan`.

### Migration

1. Update `@pluxel/workbench/dev` → `@pluxel/workbench/vite`, `@pluxel/workbench/http` (`workbenchHttp`) → `@pluxel/workbench/shell` (`workbenchShellHttp`), and `assertWorkbenchDto` → `assertWorkbenchPortableValue` from `@pluxel/workbench`.
2. Update `@pluxel/services/management/service` imports to `@pluxel/services/management` and `@pluxel/services/management/endpoint`, rename `AdminAccess*` to `ManagementAccess*` / `ManagementPrincipal`, update `/__pluxel/admin-access` paths to `/__pluxel/management-access`, and migrate `client.config.status()` to `client.deployment.status()`.
