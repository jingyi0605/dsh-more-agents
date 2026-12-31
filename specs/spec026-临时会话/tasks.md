# 任务清单 - 临时会话（人话版）

状态：Draft

关联文档：[Spec 概览](./README.md) | [需求文档](./requirements.md) | [技术设计](./design.md) | [补充文档](./docs/README.md)

## 这份文档是干什么的

这份任务清单用来明确开发 Codingns4DSH 临时会话功能的先后顺序、每一步改哪些文件、边界在哪里，以及做完之后怎么验。

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：

- 只有 `状态：DONE` 的任务才能勾选成 `[x]`
- `BLOCKED` 必须写清楚卡在哪里
- `CANCELLED` 必须写清楚为什么不做
- 每做完一个任务，必须立刻更新这里

---

## 阶段 1：共享契约、Host 持久层与 DSH 能力边界

- [x] 1.1 定义临时会话共享契约与标题/引用纯函数
  - 状态：DONE
  - 这一步到底做什么：新建共享类型文件，把临时会话的数据结构、RPC 请求/返回类型、错误码，以及“从划选文本生成短标题（≤ 24 字）”和“构造引用摘要/Markdown 回退文本”的纯函数写清楚。
  - 做完你能看到什么：Host 和 Client 有同一套强类型契约，不会各写一套字段名或标题截断逻辑。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 1、需求 3、需求 5
    - `design.md` §3.2「数据结构」、§3.3「接口契约」、§5.1「错误类型」
  - 主要改哪里：
    - `src/shared/contracts/temporary-session.ts`（新建）
  - 这一步先不做什么：不写磁盘读写、不写 RPC 注册、不写任何 DOM 或 React 组件。
  - 怎么算完成：
    1. 导出 `TemporarySessionRecord`、`TemporarySessionStoreFile`、5 个 RPC（`list`/`create`/`update`/`promote`/`delete`）的输入输出类型及 `TemporarySessionError`
    2. 提供纯函数 `deriveTemporarySessionTitle(selectedText, fallback)` 与 `formatFallbackQuote(selectedText)`
  - 怎么验证：
    - `pnpm run typecheck`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.3、需求 3 / 验收 3.2
  - 对应设计：`design.md` §3.2.1、§3.3、§5.1

- [x] 1.2 实现 Host 侧 `temporary-sessions.json` 原子存储与单测
  - 状态：DONE
  - 这一步到底做什么：实现 `FileTemporarySessionStore`，把临时会话索引存到 `resolveStateDirectory()/temporary-sessions.json`，支持串行写入队列、临时文件原子替换、`clientId` 幂等查找、`deletingAt` 围栏、损坏文件备份恢复和失效条目清理。
  - 做完你能看到什么：Host 重启或并发操作后临时会话列表不丢不坏，重复提交同一次 `clientId` 不会出现重复记录。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 6 / 验收 6.4、非功能需求 2
    - `design.md` §2.2「模块职责」、§3.2.1、§5.3「处理策略」
    - `src/host/state-directory.ts`、`src/host/session-deletion/store.ts`（参考现有文件原子写风格）
  - 主要改哪里：
    - `src/host/temporary-sessions/store.ts`（新建）
    - `tests/temporary-session-store.spec.ts`（新建）
  - 这一步先不做什么：不调用 DSH `sessionController`，不接入删除服务，不注册 RPC。
  - 怎么算完成：
    1. 增删改查、幂等去重、`deletingAt` 过滤和损坏文件备份恢复全部通过单测
    2. 所有写入经过原子替换且不会丢失并发更新
  - 怎么验证：
    - `pnpm test -- tests/temporary-session-store.spec.ts`
  - 对应需求：`requirements.md` 需求 6 / 验收 6.4、非功能需求 2
  - 对应设计：`design.md` §2.2、§3.2.1、§5.3

- [x] 1.3 新增 DSH 客户端能力边界适配器并更新能力矩阵
  - 状态：DONE
  - 这一步到底做什么：在 `src/dsh-capabilities/` 新增 3 个稳定能力（`conversation.input.quote`、`conversation.input.dock`、`sidebar.right.session-pane`），实现草稿引用插入适配器（优先 `insertQuote`，降级 `insertText` Markdown 引用块）与右侧栏会话面板挂载适配器（支持 `sidebarRightTabs` + `SessionProvider`，缺失时降级 `uiWorkspace.openSession`），并同步更新 `types.ts`、`matrix.ts`、`routes.ts` 与能力报告。
  - 做完你能看到什么：业务代码不需要碰 DSH 内部实现或版本号判断，就能安全插入引用和打开右侧栏临时会话，且 `capability:check` 绿灯通过。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 3、需求 4、需求 6 / 验收 6.1–6.2
    - `design.md` §2.2、§3.2.2
    - `src/dsh-capabilities/client/terminal-sharing-adapter.ts`、`src/dsh-capabilities/matrix.ts`、`src/dsh-capabilities/routes.ts`
    - 根目录 `AGENTS.md`「Adding a capability or interface」
  - 主要改哪里：
    - `src/dsh-capabilities/types.ts`
    - `src/dsh-capabilities/matrix.ts`
    - `src/dsh-capabilities/routes.ts`
    - `src/dsh-capabilities/client/temporary-session-draft-adapter.ts`（新建）
    - `src/dsh-capabilities/client/sidebar-right-session-pane-adapter.ts`（新建）
    - `docs/生成报告/`（通过 `pnpm run capability:report` 自动生成，勿手改）
    - `tests/temporary-session-draft-adapter.spec.ts`（新建）
    - `tests/temporary-session-capabilities.spec.ts`（新建）
  - 这一步先不做什么：不写业务侧悬浮按钮或切换胶囊 UI，不改 Host 逻辑。
  - 怎么算完成：
    1. 草稿适配器在 `insertQuote` 可用、仅 `insertText` 可用、父会话已归档/提交中 3 种场景下行为全部正确
    2. 新增能力覆盖能力矩阵与诊断测试，`pnpm run capability:check` 通过
  - 怎么验证：
    - `pnpm run capability:report && pnpm run capability:check && pnpm test -- tests/temporary-session-draft-adapter.spec.ts tests/temporary-session-capabilities.spec.ts`
  - 对应需求：`requirements.md` 需求 3、需求 4、需求 6
  - 对应设计：`design.md` §2.2、§3.2.2、§7.1、§7.2

### 阶段检查

- [x] 1.4 阶段 1 检查点
  - 状态：DONE
  - 这一步到底做什么：确认共享契约、磁盘存储与 DSH 能力边界已经站稳，再开始写 Host 服务和前端界面。
  - 做完你能看到什么：类型、能力校验和基础单测全部通过，没有留下未决契约分歧。
  - 先依赖什么：1.1、1.2、1.3
  - 开始前先看：
    - `requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：仅修复本阶段检查发现的问题
  - 这一步先不做什么：不提前写前端交互组件。
  - 怎么算完成：
    1. 1.1–1.3 均已标为 `DONE`
    2. 类型检查、能力检查与本阶段单测全过
  - 怎么验证：
    - `pnpm run typecheck && pnpm run capability:check && pnpm test -- tests/temporary-session-store.spec.ts tests/temporary-session-draft-adapter.spec.ts tests/temporary-session-capabilities.spec.ts`
  - 对应需求：`requirements.md` 需求 6
  - 对应设计：`design.md` §2.2、§3.2

---

## 阶段 2：Host 业务服务、外部 Agent 继承与安全删除联动

- [x] 2.1 实现 `TemporarySessionService` 的创建、外部 Agent 继承、状态更新与转为正式会话
  - 状态：DONE
  - 这一步到底做什么：实现 Host 侧核心服务：按 `parentSessionId` 解析父会话真实 `cwd`、拦截临时会话嵌套与远端虚拟会话、调用 `sessionController.create({ cwd })` 创建真实 DSH 会话、读取父会话的外部 Agent/模型/角色配置并写入新会话（若外部适配器已被禁用则静默回退 DSH 原生），以及列表、重命名、关闭/重开，并实现**转为正式会话**（解析父会话所属工作区并通过 `workspaceRegistry` 的 `attachSession` 挂载、尽力同步标题、移出临时索引且失败不丢数据）。
  - 做完你能看到什么：调用 `create` 可得到继承父会话 Agent 与模型的独立临时会话；调用 `promote` 可零迁移把临时会话收编为目标工作区的正式会话。
  - 先依赖什么：1.4
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2、需求 5 / 验收 5.3–5.4
    - `design.md` §2.3.1、§2.3.3「转为正式会话」、§3.3.1–§3.3.4
    - `src/host/native-session-bridge.ts`、`src/host/cli-adapters/feature.ts`（`session/get`、`session/set`）、`src/dsh-capabilities/host/session-deletion-adapter.ts`（`readWorkspaceCleanupAdapter`）
  - 主要改哪里：
    - `src/host/temporary-sessions/service.ts`（新建）
    - `tests/temporary-session-service.spec.ts`（新建，覆盖创建、继承、更新与转正用例）
  - 这一步先不做什么：暂不在此步骤里实现删除与父会话删除级联（放到 2.2 单独验证）。
  - 怎么算完成：
    1. 继承父会话已启用的外部 Agent（如 Claude Code / Codex）和模型配置；禁用适配器回退 DSH 原生
    2. 禁止对临时会话嵌套创建、拒绝远端虚拟会话、创建失败不留脏索引
    3. `promote` 正确调用 `attachSession` 并移出临时索引，失败时保持原临时会话不变
  - 怎么验证：
    - `pnpm test -- tests/temporary-session-service.spec.ts`
  - 对应需求：`requirements.md` 需求 1、需求 2、需求 5 / 验收 5.3–5.4
  - 对应设计：`design.md` §2.3.1、§2.3.3、§3.3.1–§3.3.4

- [x] 2.2 接入 `spec021`/`spec025` 两阶段永久删除与父会话删除级联
  - 状态：DONE
  - 这一步到底做什么：在 `TemporarySessionService` 中补齐显式永久删除逻辑：先写入 `deletingAt` 围栏并尽力中止活跃轮次，再复用 `spec021` `SessionDeletionService` 与 `spec025` 外部 CLI 清理器清理 DSH 数据、零引用附件与外部 Agent 原生会话（忙时自动委托 `spec021` 入重启删除队列）；并在 `session-deletion` 与 `session-cleanup` 的 `onSessionRemoved` 回调中级联清理该父会话名下的全部临时会话。
  - 做完你能看到什么：删除临时会话能连同外部 CLI 原生会话一起删干净；删除父会话时不会在磁盘留下孤儿临时会话。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 5 / 验收 5.3–5.5
    - `design.md` §2.3.3「关闭与两阶段安全删除流程」、§3.3.4、§4.2
    - `src/host/features/session-deletion.ts`、`src/host/features/session-cleanup.ts`、`src/host/session-cleanup/external/`
  - 主要改哪里：
    - `src/host/temporary-sessions/service.ts`
    - `src/host/features/session-deletion.ts`
    - `src/host/features/session-cleanup.ts`
    - `tests/temporary-session-service.spec.ts`（补充立即删除、忙时重启队列与父会话级联删除单测）
  - 这一步先不做什么：不修改 `spec021` 或 `spec025` 原有的普通会话删除 UI 和回收站交互。
  - 怎么算完成：
    1. 空闲临时会话立即彻底删除并移除索引，外部 CLI 清理结果如实返回
    2. 忙时临时会话立刻从列表隐藏并进入 `spec021` 重启删除队列
    3. 父会话永久删除后其子临时会话同步清理或排队删除
  - 怎么验证：
    - `pnpm test -- tests/temporary-session-service.spec.ts`
  - 对应需求：`requirements.md` 需求 5 / 验收 5.3–5.5
  - 对应设计：`design.md` §2.3.3、§3.3.4、§4.2

- [x] 2.3 注册 Host 功能模块与 `temporarySessions/*` RPC 命名空间
  - 状态：DONE
  - 这一步到底做什么：新建 `src/host/features/temporary-sessions.ts` 并在 `src/host/features/index.ts` 登记模块，挂载 `temporarySessions/list`、`create`、`update`、`promote`、`delete` 五个 RPC，并在 `delete` 入口复用本地 Host Owner 权限校验（`isCodingNsOwnerPeer` + `localRequest === true`）。
  - 做完你能看到什么：客户端已可通过标准 RPC 与 Host 通信完成临时会话全生命周期操作，停用模块时资源干净释放。
  - 先依赖什么：2.2
  - 开始前先看：
    - `requirements.md` 需求 6
    - `design.md` §3.3、§5.2
    - `src/host/features/index.ts`、`src/host/features/session-deletion.ts`
  - 主要改哪里：
    - `src/host/features/temporary-sessions.ts`（新建）
    - `src/host/features/index.ts`
    - `tests/temporary-session-service.spec.ts`（补充 RPC 权限与模块启停释放测试）
  - 这一步先不做什么：不改动 `src/host/rpc.ts` 主分发器。
  - 怎么算完成：
    1. `temporarySessions` 已注册到 `HOST_FEATURES`
    2. 非 Owner 或非本地请求的 `delete` 被拒绝并返回稳定错误码
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/temporary-session-service.spec.ts`
  - 对应需求：`requirements.md` 需求 6
  - 对应设计：`design.md` §2.2、§3.3

### 阶段检查

- [x] 2.4 阶段 2 检查点
  - 状态：DONE
  - 这一步到底做什么：确认 Host 侧创建、外部 Agent 继承、列表、更新、删除与父会话级联清理全部打通且不影响既有测试。
  - 做完你能看到什么：Host 侧逻辑完整可测，随时可供 Client 联调。
  - 先依赖什么：2.1、2.2、2.3
  - 开始前先看：
    - `requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：仅修复本阶段检查发现的问题
  - 这一步先不做什么：不开始写未规划的跨 Host（Phase 2）路由。
  - 怎么算完成：
    1. 2.1–2.3 全部 `DONE`
    2. Host 相关测试及已有 `session-deletion` / `session-cleanup` 测试无回归
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/temporary-session-store.spec.ts tests/temporary-session-service.spec.ts`
  - 对应需求：`requirements.md` 需求 1、需求 2、需求 5、需求 6
  - 对应设计：`design.md` §2.3、§3.3、§4.2

---

## 阶段 3：客户端侧栏隐藏、划词入口、右侧栏分栏与切换胶囊

- [x] 3.1 实现独立于 `peerHost` 的可组合侧栏隐藏过滤与客户端 Store
  - 状态：DONE
  - 这一步到底做什么：在 `src/client/native-workspace-store.ts` 增加可组合的 `registerHiddenWorkspaceSessionPredicate`，并新建 `src/client/temporary-sessions/store.ts` 管理本机临时会话快照、父子映射与隐藏 `sessionId` 集合，保证无论 `peerHost` 启用还是禁用，临时会话都不会出现在左侧工作区树中。
  - 做完你能看到什么：临时会话被稳定排除在左侧工作区列表之外，且 `peerHost` 与 `temporarySessions` 按任意顺序启停都不会互相破坏快照代理。
  - 先依赖什么：2.4
  - 开始前先看：
    - `requirements.md` 需求 5 / 验收 5.1
    - `design.md` §3.1「核心组件」、§6.4
    - `src/client/native-workspace-store.ts`、`src/client/peer-host-native-store-projection.ts`
  - 主要改哪里：
    - `src/client/native-workspace-store.ts`
    - `src/client/temporary-sessions/store.ts`（新建）
    - `tests/temporary-session-sidebar-filter.spec.ts`（新建）
  - 这一步先不做什么：不改动 `peerHost` 原有的虚拟工作区排序和跨 Host 绑定逻辑。
  - 怎么算完成：
    1. `peerHost` 关闭与开启两种状态下，临时会话均从 `workspaces.list` 快照过滤掉
    2. 停用模块后原始 `getSnapshot`/`subscribe` 完整还原
  - 怎么验证：
    - `pnpm test -- tests/temporary-session-sidebar-filter.spec.ts`
  - 对应需求：`requirements.md` 需求 5 / 验收 5.1
  - 对应设计：`design.md` §3.1、§6.4

- [x] 3.2 实现消息划词悬浮操作条（主会话“新建临时会话” & 临时会话“带回主会话”）
  - 状态：DONE
  - 这一步到底做什么：新建 `src/client/temporary-sessions/selection-popover.ts`，监听对话消息正文（同时支持助手消息与用户消息）的文本选择；在主会话弹出唯一创建按钮“新建临时会话”，在临时会话弹出“带回主会话”，点击后分别走创建+引用插入和父会话草稿无损插入流程；严格排除输入框、侧栏、空白选区与远端虚拟会话。
  - 做完你能看到什么：拖选主会话任意消息文本松手即弹出“新建临时会话”，点击立刻带着引用开临时会话；拖选临时会话消息文本松手即弹出“带回主会话”，点击无损插进主会话草稿且不自动发送。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 1、需求 3
    - `design.md` §2.3.1、§2.3.2、§3.1
    - `src/client/terminal/selection-actions.ts`（复用防溢出定位与交互细节）
  - 主要改哪里：
    - `src/client/temporary-sessions/selection-popover.ts`（新建）
    - `tests/temporary-session-selection-popover.spec.ts`（新建）
  - 这一步先不做什么：不在侧栏右键菜单或会话顶栏增加任何其他新建入口。
  - 怎么算完成：
    1. 助手消息和用户消息内选中非空文本都能弹出对应按钮；输入框/侧栏/空白选区/远端虚拟会话不弹出
    2. 点击外部、滚动、切换会话或按 `Esc` 立即收起
    3. “带回主会话”绝不自动发送、绝不覆盖父会话已有草稿
  - 怎么验证：
    - `pnpm test -- tests/temporary-session-selection-popover.spec.ts`
  - 对应需求：`requirements.md` 需求 1、需求 3
  - 对应设计：`design.md` §2.3.1、§2.3.2、§3.1

- [x] 3.3 实现右侧栏临时会话页签与窄屏回退展示
  - 状态：DONE
  - 这一步到底做什么：新建 `src/client/temporary-sessions/rightbar-pane.ts`，注册 DSH 右侧栏临时会话标签页类型，在页签内挂载目标临时会话的 `<SessionProvider>` + `conversation.session`（确保 `cli-slots.ts` 的外部 Agent 选择器独立生效），并在顶部渲染标题、归属提示、重命名、**转为正式会话**、关闭与删除操作；窄屏或缺少右栏能力时回退到 `uiWorkspace.openSession` 并展示“返回主会话”顶栏条。
  - 做完你能看到什么：桌面端宽屏下主会话与临时会话左右并排显示，两边可各自独立选外部 Agent 并行对话，互不丢草稿；点击“转为正式会话”立刻切到主视图并出现在左侧工作区列表；窄屏下也可顺畅切回主会话。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 2 / 验收 2.2–2.3、需求 4 / 验收 4.1–4.2、需求 5 / 验收 5.2–5.3
    - `design.md` §3.1、§8.1
    - `src/client/terminal/ui.ts`、`src/client/subagent-collapsed-lineage.ts`、`src/client/cli-slots.ts`
  - 主要改哪里：
    - `src/client/temporary-sessions/rightbar-pane.ts`（新建）
  - 这一步先不做什么：不在右侧栏做自定义拖拽宽度逻辑（直接复用 DSH 原生与 `workspace-session-rightbar-dom.ts`）。
  - 怎么算完成：
    1. 宽屏右侧栏可同时打开/关闭临时会话页签，重命名、关闭、删除确认框均工作正常
    2. 临时会话输入框可正常切换当前启用的全部外部 Agent 适配器
    3. 窄屏或降级宿主下有清晰的“返回主会话”入口
  - 怎么验证：
    - `pnpm run typecheck` + 阶段 4 Stage0 宽屏/窄屏实测
  - 对应需求：`requirements.md` 需求 2、需求 4、需求 5
  - 对应设计：`design.md` §3.1、§8.1

- [x] 3.4 实现父会话输入框上方切换胶囊与中英文词典
  - 状态：DONE
  - 这一步到底做什么：新建 `src/client/temporary-sessions/composer-bar.ts` 与本地化词典 `src/client/locales/temporarySessions.ts`，在 `conversation.input.dock` 挂载右对齐切换胶囊：父会话无临时会话时完全隐藏；有至少一条时显示数量与运行态绿点，点击向上展开列表，支持切回主会话、重开已关闭临时会话、行内重命名、**转为正式会话**、关闭和删除确认。
  - 做完你能看到什么：平时零打扰；有临时会话时在主会话输入框上方一眼可见并能随时重开或清理，且严格不放多余的 `+` 新建按钮。
  - 先依赖什么：3.1、3.3
  - 开始前先看：
    - `requirements.md` 需求 1 / 验收 1.5、需求 4 / 验收 4.3–4.5
    - `design.md` §3.1
    - `src/client/locales/`（参考现有中英文词典组织方式）
  - 主要改哪里：
    - `src/client/temporary-sessions/composer-bar.ts`（新建）
    - `src/client/locales/temporarySessions.ts`（新建）
    - `src/client/locale.ts`（合并词典）
    - `tests/temporary-session-composer-bar.spec.ts`（新建）
  - 这一步先不做什么：不在胶囊或弹层里放“新建临时会话” `+` 按钮。
  - 怎么算完成：
    1. 0 条临时会话时组件返回 `null`
    2. 展开/收起弹层仅改本地状态，不触发服务端更新、不丢草稿
    3. 中英文文案齐全、重命名/关闭/重开/删除交互通过单测
  - 怎么验证：
    - `pnpm test -- tests/temporary-session-composer-bar.spec.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.5、需求 4 / 验收 4.3–4.5
  - 对应设计：`design.md` §3.1

- [x] 3.5 注册 Client 功能模块并串通全链路启停
  - 状态：DONE
  - 这一步到底做什么：新建 `src/client/features/temporary-sessions.ts` 并在 `src/client/features/index.ts` 注册 `temporarySessionsFeature`，串通 Store、侧栏过滤、划词浮层、右侧栏页签与输入框切换胶囊，确保在模块启停或 HMR 时彻底释放所有监听与注册。
  - 做完你能看到什么：插件加载后临时会话全链路自动工作，设置页中可按需启停且停用后界面完全还原。
  - 先依赖什么：3.2、3.3、3.4
  - 开始前先看：
    - `requirements.md` 需求 6、非功能需求 2
    - `design.md` §2.1、§2.2
    - `src/client/features/index.ts`、`src/client/features/workspace-session-enhancement.ts`
  - 主要改哪里：
    - `src/client/features/temporary-sessions.ts`（新建）
    - `src/client/features/index.ts`
  - 这一步先不做什么：不触碰 Desktop 侧任何文件或配置。
  - 怎么算完成：
    1. `CLIENT_FEATURES` 已登记 `temporarySessionsFeature`
    2. 启停释放无残留 DOM 节点、无泄漏监听
  - 怎么验证：
    - `pnpm run typecheck && pnpm test`
  - 对应需求：`requirements.md` 需求 6、非功能需求 2
  - 对应设计：`design.md` §2.1、§2.2

### 阶段检查

- [x] 3.6 阶段 3 检查点
  - 状态：DONE
  - 这一步到底做什么：确认客户端 4 个子模块与 Host 已完整接通，单测与类型检查全部绿灯。
  - 做完你能看到什么：一条端到端完整代码链路已经成型，准备进入全量回归与 Stage0 实测。
  - 先依赖什么：3.1–3.5
  - 开始前先看：
    - `requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：仅修复本阶段检查发现的问题
  - 这一步先不做什么：不追加范围外功能。
  - 怎么算完成：
    1. 3.1–3.5 均已 `DONE`
    2. 全部新增单测通过
  - 怎么验证：
    - `pnpm run typecheck && pnpm test -- tests/temporary-session-*.spec.ts`
  - 对应需求：`requirements.md` 需求 1–6
  - 对应设计：`design.md` §2、§3

---

## 阶段 4：全量验证、Stage0 实机验收与收尾

- [x] 4.1 执行全量静态校验与测试套件
  - 状态：DONE
  - 这一步到底做什么：按项目基线跑完类型检查、版本检查、能力矩阵检查与全套单元测试，修复所有相关告警或回归。
  - 做完你能看到什么：仓库 4 条必过校验命令全部退出码 0。
  - 先依赖什么：3.6
  - 开始前先看：
    - 根目录 `AGENTS.md`「Verification Commands」
  - 主要改哪里：仅修复验证中暴露的问题
  - 这一步先不做什么：不擅自修改其他并行会话留下的无关改动；不操作 Desktop。
  - 怎么算完成：
    1. `pnpm run typecheck` 通过
    2. `pnpm run version:check` 通过
    3. `pnpm run capability:check` 通过
    4. `pnpm test` 通过
  - 怎么验证：
    - `pnpm run typecheck && pnpm run version:check && pnpm run capability:check && pnpm test`
  - 对应需求：`requirements.md` 需求 6 / 验收 6.1
  - 对应设计：`design.md` §7.1、§7.2

- [ ] 4.2 Stage0 端到端实机验证并沉淀验收记录
  - 状态：TODO
  - 这一步到底做什么：在用户明确允许或已有 Stage0 环境下，通过浏览器/Playwright 逐项回放核心链路（助手与用户消息划词新建、默认继承父会话外部 Agent 与模型、首条前切换外部 Agent 并发对话、带回主会话无损插草稿、左侧栏隐藏、右侧栏关闭重开、**转为正式会话**后出现在左侧栏并保留历史与 Agent 配置、彻底删除含外部 CLI 清理与刷新/重启不复活），把结果记录到 `specs/spec026-临时会话/docs/20261231-验收记录.md`（按实际验收日期命名）。
  - 做完你能看到什么：有可复查的真实环境验收证据，确认与 DSH 真实渲染/焦点/外部 Agent 运行态完全契合。
  - 先依赖什么：4.1
  - 开始前先看：
    - `requirements.md`「成功定义」
    - `design.md` §7.3「端到端测试」、§8.1「风险」
    - 根目录 `AGENTS.md`「Basic Rules」（严禁擅自启停 Stage0 或操作 Desktop）
  - 主要改哪里：
    - `specs/spec026-临时会话/docs/<YYYYMMDD>-验收记录.md`（新建）
  - 这一步先不做什么：绝不自动启动/重启未授权的 Stage0，绝不触碰 Desktop。
  - 怎么算完成：
    1. `design.md` §7.3 全部 4 条端到端场景均实测通过并记录证据
    2. `design.md` §8.1 风险项（双会话焦点、原生浮层避让、左侧栏隔离）已实测确认
  - 怎么验证：
    - 核对验收记录覆盖全部验收标准
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` §7.3、§8.1

### 最终检查

- [ ] 4.3 最终检查点
  - 状态：TODO
  - 这一步到底做什么：回写 `README.md`、`requirements.md`、`design.md`、`tasks.md` 状态，确认每条需求和设计都能追踪到代码与验证证据。
  - 做完你能看到什么：Spec 完整闭环，无未记录的风险或遗留项。
  - 先依赖什么：4.2
  - 开始前先看：
    - `specs/spec026-临时会话/` 全部文档
  - 主要改哪里：
    - `specs/spec026-临时会话/README.md`
    - `specs/spec026-临时会话/requirements.md`
    - `specs/spec026-临时会话/design.md`
    - `specs/spec026-临时会话/tasks.md`
  - 这一步先不做什么：不追加新需求，不擅自提交、推送或发版。
  - 怎么算完成：
    1. 所有已完成任务均已勾选并回写 `状态：DONE`
    2. 需求、设计、代码与验收证据一一对应
  - 怎么验证：
    - 人工走查 `specs/spec026-临时会话/` 全文并确认 `git status` 干净聚焦
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
