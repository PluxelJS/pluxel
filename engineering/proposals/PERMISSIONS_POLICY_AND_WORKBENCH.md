# 权限管理 API 与 Workbench 重构提案

本提案面向 `@pluxel/plugin-permissions` 与 `@pluxel/services/permissions` 的管理面、数据模型及 Workbench UI 重构，目标是让权限编排达到 LuckPerms Web 级别的简洁与高吞吐，同时保证裁决热路径 `ns/op` 性能零回退。

当前服务本地工作区，按约定不保留旧表兼容迁移，直接迭代干净的基线表结构并同步更新测试与调用方。

## 背景与痛点

现有运行时裁决内核（位图 `CompactMask`、`OwnerIndex`、多值 `SerializedScopeSelector`、`expectedRevision` 乐观锁与原子批次 `db.batch`）已经高度优化，但上层模型、管理 API 与 Workbench 存在四类结构性摩擦：

1. **缺少组继承（Role Inheritance）**：`permission_roles` 只有平面角色表。维护 `admin -> mod -> helper` 这类梯度权限时，要么重复录入多份规则，要么给每个用户绑满一串角色。
2. **原子批次未覆盖角色与原地编辑**：`createRole / updateRole / deleteRole / applyChanges` 彼此割裂，且不能在同一次原子提交里新建角色并直接赋权；现有规则无法原地修改 `selector` 或 `pattern`，改情境只能手动撤销再新建。
3. **缺少面向编辑器的聚合读模型**：管理面没有「列出已有策略的主体」「单次读取角色概览（含继承边与规则/成员计数）」「获取归属完整视图（直接规则 + 展开后的继承规则及来源）」接口，导致 UI 到处显示裸 `#roleId`，主体页只能对着空输入框盲搜。
4. **Workbench 5 个 Tab 割裂且重弹窗**：默认落在空表单「测试权限」，新增/修改每条规则都走单条 Modal 提交并整页刷新，无法一次给多个动作附带统一情境，也无法并排对比和批量编辑多个组。

## 核心设计取舍与缘由

### 1. 组继承采用「静态全局 DAG」，不做情境与有效期

- **已满足的需求**：`permission_memberships`（主体 → 角色）与 `permission_grants`（归属 → 动作）均已完整支持多维度多值 `selector` 和 `expiresAt`。99% 的真实场景（如「某人在群 7 临时当 3 天版主」「版主在群 7 拥有某权限」）已覆盖。
- **不给组继承加 scope / 过期的缘由**：给组间继承引入情境和到期时间不仅罕见，还会破坏静态展平能力，迫使热路径每次绑定做动态 BFS，并让排障复杂度上升一个量级。
- **实现策略**：新增极简表 `permission_role_parents(child_role_id, parent_role_id)`，写时做 DAG 无环校验。快照发布时一次性预计算每个角色的传递祖先数组 `roleAncestors`。

### 2. 保留单一 `rank: number | null`，不拆独立 `weight`

- **语义清晰**：
  - 非负整数 `rank`（如 `admin=100, mod=50, helper=10`）：同时表示规则覆盖优先级（高 `rank` 覆盖低 `rank`）和 `outranks` 职级比较，与 Discord 角色层级直觉一致。
  - `rank: null`：无职级功能组（如 `vip`、`beta`），不抬高 `outranks` 职级，在显式 rank-0 层参与规则归并。
  - 临时禁言等高优先级拒绝通过**主体直接规则**实现（主体直接层永远高于所有角色层），无需引入独立 `weight` 字段增加所有人的心智负担。
- **热路径零开销**：坚持纯标量 `rank` 分层（高 `rank` 胜出，同 `rank` 拒绝优先），不引入运行时 DAG 偏序判断。在 Workbench 中，当子组 `rank <= 父组 rank` 时提供直观行内提示与一键提升按钮。

### 3. 编译期静态展平继承，保证裁决热路径零回退

- 在 [`compileOwner`](../../plugins/permissions/src/compiler.ts) 构建主体的 `MembershipIndex` 时，直接把每条直接成员绑定 `{ roleId, selector, expiresAt }` 沿 `snapshot.roleAncestors` 展平为 `[roleId, ...ancestors]`，共享同一 `selector` 与 `expiresAt`，并复用现有的 `mergePermanentRoles` 和 `activeMemberships`（已内置同角色取最晚 `expiresAt` 去重）。
- **性能结果**：
  - `RoleMembership` 保持 `{ roleId, expiresAt }` 不变，V8 隐藏类与内存占用零膨胀；
  - `evaluateHot`、`canFromRoles`、`bindPolicy`、`resolveWord`、`AccessView` **热路径核心循环零改动**；
  - `referencedRoleIds` 自动包含祖先角色；当修改某角色的 `parentIds` 或删除角色时，仅按 `referencedRoleIds` 精准驱逐受影响的缓存主体，不影响无关主体和角色缓存。
- **冷路径解释与视图**：`explain()`、`subjectRoleSummary()` 与新增的 `getOwnerPolicy()` 均在低频管理/解释路径读取 `snapshot.roleParents` / `roleAncestors`，标注规则或激活角色的继承来源（`viaRoleId`）。

### 4. 单事务 `next_role_id` 分配，兼容 libSQL 与 Cloudflare D1

- Cloudflare D1 不支持交互式事务，所有写入通过单次 `db.batch([...])` 原子提交，且受 `writeFence(expected)` 保护。
- 在 `policy_state` 中增加 `next_role_id`（初始值 `2`），`permission_roles.role_id` 改为显式单调主键。
- 单次 `applyChanges` 中若包含 `create-role`（带批次内唯一 `ref`），写入前在串行队列内基于当前 `next_role_id` 分配确定性 ID，从而允许同一 `db.batch()` 内同时创建多个角色、建立它们之间的继承边、写入权限规则与成员绑定，并在末尾原子递增 `revision` 与 `next_role_id`。

## 架构设计细则

### 一、数据模型（`plugins/permissions/src/database.ts`）

直接刷新 `drizzle/0000_permissions.sql` 基线结构：

| 表                        | 变更                                                             | 关键约束与索引                                                                                                                                                                    |
| ------------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy_state`            | 新增 `next_role_id integer not null`（默认 `2`）                 | `CHECK(next_role_id >= 2)`，随 `create-role` 原子递增                                                                                                                             |
| `permission_roles`        | `role_id` 改为非 autoincrement 主键；新增可选 `description text` | `role_id = 1` 固定为 `@everyone` 且 `rank IS NULL`；`description` 为 `NULL` 或非空良构文本                                                                                        |
| `permission_role_parents` | **新增** `(child_role_id, parent_role_id)` 复合主键              | 外键 `ON DELETE CASCADE`；`CHECK(child_role_id > 1 AND parent_role_id > 1 AND child_role_id <> parent_role_id)`；索引 `idx_role_parents_by_parent(parent_role_id, child_role_id)` |
| `permission_grants`       | 保持不变                                                         | 保留全部现有索引（含 `idx_grants_by_owner_scope`、`idx_grants_by_primary_scope`、`idx_grants_by_expiry`）                                                                         |
| `permission_memberships`  | 保持不变                                                         | 保留全部现有索引（含 `idx_memberships_by_subject_scope`、`idx_memberships_by_role`）                                                                                              |

### 二、服务目录元数据（`packages/services/src/permissions`）

纯冷路径元数据扩展，不进入 `ActionSlot` / `ScopeTable` 裁决路径，确保 `descriptions === 0` 基准约束不变：

- `definePerm.scope(key, type, options?)`：支持可选 `{ label?: ActionDescription; description?: ActionDescription }`。
- `definePerm.actions({ ... })`：条目支持可选 `scopes?: readonly ScopeDefinition<any>[]`，声明动作常用作用域维度。
- `ScopeCatalog.list()` / `PermissionScope` 透传可选 `label`、`description`；`PermissionAction` 透传可选 `scopes?: readonly string[]`。缺省时省略对应字段，保持最小载荷。

### 三、统一管理 API 与 Workbench RPC（`plugins/permissions`）

#### 1. 统一原子变更集 `PolicyChange`

`applyChanges({ expectedRevision, changes })` 返回 `PermissionEditResult<PermissionApplyReceipt>`（含 `policyRevision` 与可选 `createdRoles?: Readonly<Record<string, number>>`），支持以下原子变更：

- 规则：`set-grant`（`owner` 支持 `{ kind: 'new-role', ref }`）、**`update-grant`**（按 `grantId` 原地更新 `pattern / selector / effect / expiresAt`）、`revoke-grant`、`revoke-grant-by-key`
- 成员：`assign-role`（支持 `roleId` 或 `roleRef`）、**`update-membership`**（按 `membershipId` 原地更新 `selector / expiresAt`）、`revoke-membership`、`revoke-membership-by-key`
- 角色与继承：**`create-role`**（`ref?`, `name`, `rank?`, `description?`, `parents?`）、**`update-role`**（`roleId`, `name?`, `rank?`, `description?`）、**`delete-role`**（`roleId`）、**`set-role-parents`**（`role: PolicyRoleRef`, `parents: readonly PolicyRoleRef[]`）

原有单步便捷方法（`setGrant`、`revokeGrant`、`assignRole`、`revokeMembership`、`createRole`、`updateRole`、`deleteRole`）保留并新增 `setRoleParents`，内部全部收敛到同一套原子写入与缓存失效管线。

#### 2. 面向编辑器的聚合只读 API

- `PermissionRole` 新增 `readonly description: string | null` 与 `readonly parentIds: readonly number[]`。
- `listPolicySubjects(input?)`：利用 `idx_grants_by_owner_scope` 与 `idx_memberships_by_subject_scope` 做索引 keyset 分页，返回数据库中已有规则或角色绑定的主体（附 `grantCount` 与 `roleIds`），支持 `query` 前缀/子串过滤与按 `roleId` 筛选。
- `getWorkspaceOverview({ locale? })`（Workbench `workspaceOverviewDto`）：单次读取返回 `status`、全部角色（附 `grantCount` / `memberCount`）、全部已注册 `scopes`（含本地化 `label / description`）。
- `getOwnerPolicy(input)`（Workbench `ownerPolicyDto`）：单次读取指定角色或主体的直接规则、展开后的继承规则（含 `fromRoleId` 与 `viaPath`）、直接成员或角色绑定、以及被哪些子角色继承（`childRoleIds`），同时对结果做有界分页保护。

### 四、Workbench UI 重构（`plugins/permissions/src/ui/*`）

彻底移除原有的 5 个孤立标签页（`测试权限`、`动作与作用域`、`角色`、`主体`、`范围管理`），重构为 **LuckPerms Web 式主从暂存编辑器**：

#### 1. 整体布局

- **顶部工具栏**：状态徽标（`v{policyRevision}`、生效/预演、只读提示）、主视图切换（`编辑器` | `多组矩阵`）、上下文工具按钮（`模拟测试` 抽屉、`范围与维护` 抽屉、`刷新`）、以及 **暂存草稿栏**（`N 项未保存更改` Diff 预览 Popover、`放弃`、`保存变更`）。
- **左侧实体导航（Sidebar）**：
  - 搜索过滤框；
  - **职级角色区**（按 `rank` 降序排列，支持**拖拽排序**与上下微调按钮直接批量重排多组 `rank`，并可一键切换「按 Rank / 继承树」视图）；
  - **功能角色区**（`rank: null` 组 + `@everyone` 基础组）与 `+ 新建角色`；
  - **主体区**：顶部融合 `PermissionCandidateSource` 候选搜索（任意用户/Bot 搜到即开编），下方默认列出 `listPolicySubjectsDto` 返回的已有策略主体及其角色徽章。
- **右侧主编辑区**：
  - **实体头部**：角色可内联改名、改 `rank`、改备注、用 Tag 选择器增删 `继承自 (Parents)`（自动过滤会导致环的选项；若 `child.rank <= parent.rank` 给出内联提示与一键拉升），并展示可点击跳转的 `被继承于 (Children)`；主体可内联管理 `角色绑定`（按角色名称选择，支持附带情境与有效期）、一键「临时禁言」与「清理主体策略」。
  - **筛选与批量工具条**：0 ms 本地筛选（动作名/插件/说明/效果/情境）、`显示继承权限` 开关、选中多行后的批量条（批量设允许/拒绝、批量追加情境、批量设有效期、批量复制到其他角色、批量撤销）。
  - **内联权限表格**：直接点击效果徽章翻转 `允许 ↔ 拒绝`；情境列用可点击 Chip 展示并支持行内 `+` Popover 编辑（优先推荐动作关联的 `scopes`）；有效期列行内快选；开启「显示继承权限」后灰显父组与 `@everyone` 规则并提供一键 `覆写允许 / 覆写拒绝`。未保存的新增/修改/撤销状态用清晰色条与一键还原标识。
  - **底部常驻快捷添加条（零 Modal 批量录入）**：基于本地缓存全量动作目录的**多选权限选择器**（按插件分组、支持说明模糊搜索与 `*` / `foo.*` 通配符）+ `允许/拒绝` 切换 + 快捷有效期 + 情境 Chip 与 **`锁定情境` 开关**（连续给同一频道/群/项目加多条权限时无需重复选择），点击添加直接进入表格暂存区。
- **多组矩阵视图（`多组矩阵`）**：
  - 顶部多选要对比的角色组 + 锁定目标情境（默认全局，可切到指定资源情境）+ 动作搜索；
  - 行为插件分组动作树、列为角色、单元格点击直切 `允许 / 拒绝 / 清除`（同时灰显继承生效态），所有改动共用同一套暂存草稿与一键原子保存。
- **上下文抽屉**：
  - **模拟测试（Explain）抽屉**：滑出不打断当前编辑，自动带入当前选中主体，动作从目录搜索选择，结果支持一键跳转到命中规则所属角色/主体。
  - **范围与维护抽屉**：保留按精确范围查看/清理以及全域过期清理能力，全部以角色名展示而非裸 ID。

## 性能基准与验证红线

重构前在当前工作区采集的基线（`vp run @pluxel/plugin-permissions#bench`）：

| 基准项                                                    | 基线 Mean (ns/op) | 基线 p50 (ns/op) |
| --------------------------------------------------------- | ----------------: | ---------------: |
| `reused view.can, one action`                             |              13.1 |             12.1 |
| `consumer/bound can`                                      |              28.3 |             25.7 |
| `evaluate one compiled action, direct grant with 3 roles` |              42.9 |             39.1 |
| `evaluate one compiled action, base role`                 |              89.1 |             75.4 |
| `bind one view, base role`                                |             136.0 |            116.6 |
| `consumer/bound checkMany(16)`                            |             265.0 |            236.0 |
| `evaluate one compiled action, 3 global roles`            |             426.5 |            398.7 |
| `consumer/can`                                            |             572.5 |            469.0 |
| `evaluate one compiled action, 3 scoped roles`            |             772.7 |            710.9 |
| `bind one view, 3 global roles`                           |            1138.9 |            983.6 |
| `consumer/access + checkMany(16)`                         |            1190.9 |            984.0 |
| `bind one view, 3 scoped roles`                           |            1339.2 |           1152.6 |

验收要求：

1. `packages/services` 与 `plugins/permissions` 全量单测、类型检查与构建通过（新增组继承 Oracle 对照、DAG 环检测、原子批次 `create-role + set-role-parents + set-grant + update-grant`、D1 批处理、聚合查询、Workbench RPC 与新 UI 渲染/暂存状态单测）。
2. 重跑 `vp run @pluxel/plugin-permissions#bench`，核心热路径指标无实质性回退，且 `descriptions === 0` 断言继续成立。
3. 同步更新 [plugins/permissions/DESIGN.md](../../plugins/permissions/DESIGN.md) 与 [docs/plugins/permissions.md](../../docs/plugins/permissions.md)。
