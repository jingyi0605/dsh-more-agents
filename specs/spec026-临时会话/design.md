# 设计文档 - 临时会话（Temporary Sessions）

状态：Draft

关联文档：[Spec 概览](./README.md) | [需求文档](./requirements.md) | [任务清单](./tasks.md) | [补充文档](./docs/README.md)

## 1. 概述

### 1.1 目标

- 基于真实的 DSH `Session` 实现轻量级**临时会话（Temporary Sessions）**，复刻 `botseat-rs`（Spec 023 Side Chats）的核心支线对话心智，同时零重复建设聊天消息流、附件、审批、提问卡与翻译管线。
- 严格收敛创建入口：仅在用户于主会话的**助手消息或用户消息**正文中划词选中文本时弹出悬浮按钮“新建临时会话”；在临时会话中划词时仅弹出“带回主会话”，形成“划词开支线 → 并排/切换讨论 → 划词带回草稿”的闭环。
- 完整支持当前已启用的全部外部 Agent 适配器及 DSH 原生模式：创建时默认继承父会话当前的 Agent 与模型配置（及角色、权限模式、翻译开关），首条消息发送前允许自由切换，且与主会话并发执行互不阻塞。
- 桌面端宽屏通过 DSH 原生 `sidebarRight` 在右侧栏以独立标签页并排挂载临时会话（主会话不卸载、草稿零丢失），窄屏/移动端优雅降级为全屏右栏或 `uiWorkspace.openSession`。
- 左侧工作区树零污染（独立于 `peerHost` 开关的可组合 `workspaces.list` 隐藏过滤），关闭、**转为正式会话**与永久删除严格分离；转正通过 DSH `workspaceRegistry` 原生 `attachSession` 零迁移升级为正式工作区会话，永久删除与父会话删除级联直接复用 `spec021`（`SessionDeletionService`）与 `spec025` 外部 CLI 清理器。

### 1.2 覆盖需求

- `requirements.md` 需求 1：消息划词新建临时会话（唯一创建入口）
- `requirements.md` 需求 2：外部 Agent 适配器支持与父会话配置默认继承
- `requirements.md` 需求 3：从临时会话“带回主会话”
- `requirements.md` 需求 4：右侧分栏并排展示、窄屏适配与输入框上方切换胶囊
- `requirements.md` 需求 5：左侧栏隐藏、关闭与显式永久删除（复用 `spec021` / `spec025`）
- `requirements.md` 需求 6：DSH 能力边界、模块注册与多 Host 兼容

### 1.3 技术约束

- **宿主与运行时**：DSH `>=0.3.0-rc.1`（当前测试基线 `0.4.0-rc.2`），插件通过 Cordis 注入服务运行在 DSH Host（Node.js / TypeScript ESM）与 DSH Client（React + TypeScript）。
- **能力边界规范**：所有 DSH 宿主/客户端接口探测必须位于 `src/dsh-capabilities/`，并在 `src/dsh-capabilities/types.ts`、`matrix.ts`、`routes.ts` 登记，通过 `pnpm run capability:check`、`pnpm run version:check`、`pnpm run typecheck` 与 `pnpm test`；业务模块严禁直接写 DSH 版本 `if` 分支或导入私有实现。
- **持久化存储**：Host 状态目录 `resolveStateDirectory()` 下的原子 JSON 文件（`temporary-sessions.json`），采用串行写队列 + 临时文件 `write -> rename` 替换，不引入额外数据库依赖。
- **安全与隔离**：遵循 `AGENTS.md` 桌面端绝对隔离规则；所有 Host RPC 通过现有 `connection.rpc` 命名空间 `temporarySessions/*` 鉴权（删除等破坏性操作复用 `isCodingNsOwnerPeer` 与 `localRequest` 校验）；日志仅记录元数据 ID，不记录消息正文或凭据。

## 2. 架构

### 2.1 系统结构

```mermaid
flowchart TD
    subgraph Client["DSH Client（src/client/temporary-sessions/*）"]
        Sel["消息划词浮层\nSelectionActionPopover\n（主会话: 新建临时会话 / 临时会话: 带回主会话）"]
        Dock["输入框上方切换胶囊\nconversation.input.dock\n（数量为0时隐藏，有数据时向上展开）"]
        RightTab["右侧栏临时会话标签页\nsidebarRightTabs + sidebar.right.pane.tab\n（挂载 SessionProvider + conversation.session）"]
        Filter["可组合侧栏隐藏过滤\nworkspaces.list 过滤临时 sessionId"]
        DraftBridge["草稿引用桥接\nconversation.input.for(scope)\ninsertQuote / insertText + persistDraft"]
        CliSlots["现有 cli-slots.ts\n（按 sessionId 独立挂载 Agent/模型/权限选择器）"]
    end

    subgraph Cap["DSH 能力边界（src/dsh-capabilities/）"]
        CapDraft["client/temporary-session-draft-adapter.ts\n（insertQuote / insertText / focus）"]
        CapPane["client/sidebar-right-session-pane-adapter.ts\n（sidebarRightTabs / SessionProvider / uiWorkspace 降级）"]
    end

    subgraph Host["DSH Host（src/host/temporary-sessions/*）"]
        Feature["host/features/temporary-sessions.ts\nRPC: temporarySessions/*"]
        Store["FileTemporarySessionStore\nstateDir/temporary-sessions.json"]
        NativeBridge["CodingNsNativeSessionBridge\nsessionController.create({ cwd })"]
        CliFeature["cli-adapters（session/get & session/set）\n默认继承父会话 Agent 与模型"]
        DelSvc["spec021 SessionDeletionService\n+ spec025 外部 CLI 清理器"]
    end

    Sel -->|"1. 创建临时会话"| Feature
    Sel -->|"带回主会话"| DraftBridge
    Dock --> Feature
    RightTab --> CliSlots
    RightTab --> CapPane
    DraftBridge --> CapDraft
    Feature --> Store
    Feature --> NativeBridge
    Feature --> CliFeature
    Feature --> DelSvc
    DelSvc -->|"父会话删除回调"| Feature
    Feature -->|"隐藏 sessionId 列表"| Filter
```

#### 存储与会话载体选型结论

| 候选方案 | 核心问题或优势 | 结论 |
| --- | --- | --- |
| 在插件内自建消息表与对话 UI | 无法复用 DSH 附件、审批、提问卡、流式渲染、翻译与 17 个外部 CLI 适配器，维护成本极高 | **拒绝** |
| 直接依赖 DSH 内部 `SessionHeader.origin = 'side'` | `dsh-api-session-controller` 的公开 `session/create` 请求不接受 `origin` 参数，强改 JSONL 头会耦合 DSH 持久化私有格式，升级易碎 | **拒绝** |
| **复用真实 DSH `Session` + Host `temporary-sessions.json` 索引 + 客户端 `workspaces.list` 过滤** | 完整复用 DSH 会话能力与全部外部 Agent 适配器；不依赖未公开参数，跨 `0.3.x`/`0.4.x` 稳定；删除直接复用 `spec021`/`spec025` | **采用** |

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `src/shared/contracts/temporary-session.ts` | 定义临时会话记录、创建/更新/关闭/删除 RPC 契约、错误码、标题截断与选区摘要纯函数 | 原始参数与选区文本 | 归一化类型、派生标题（≤ 24 字符）与错误类型 |
| `src/host/temporary-sessions/store.ts` | 串行原子持久化 `temporary-sessions.json`、`clientId` 创建幂等索引、损坏容错与失效磁盘条目对账 | 增删改查请求、Host 已有会话集 | 持久化快照、幂等命中结果 |
| `src/host/temporary-sessions/service.ts` | 编排临时会话创建（读取父会话 `cwd` 与外部 Agent 绑定、校验适配器是否启用、`sessionController.create({ cwd })`、写入初始 `cli/session/set`）、重命名、开关状态更新、**转为正式会话**（解析目标工作区 + `attachSession` + 同步标题 + 移出临时索引）、两阶段安全删除（取消活跃轮次 + 委托 `spec021`/`spec025`）及父会话删除级联清理 | RPC 参数、DSH `sessions`/`sessionController`/`workspaceRegistry`/`cliAdapters`/`sessionDeletion` | `TemporarySessionRecord`、转正结果（`sessionId`/`workspaceId`）、删除状态（`deleted` / `queued_restart`） |
| `src/host/features/temporary-sessions.ts` | 注册 Host `FeatureModule`（`temporarySessions`），挂载 `temporarySessions/*` RPC 命名空间，并订阅父会话永久删除事件触发级联清理 | `CodingNsHostServices` | Host RPC 路由与生命周期资源清理 |
| `src/dsh-capabilities/client/temporary-session-draft-adapter.ts` | 封装 DSH `conversation.input.for(scope)` 的 `insertQuote(text, summary)` 与回退 `insertText` + `persistDraft` + `focus` 能力探测 | `uiContext`、目标 `sessionId`、选中文本与摘要 | 是否成功插入草稿及可解释失败原因 |
| `src/dsh-capabilities/client/sidebar-right-session-pane-adapter.ts` | 封装 `sidebarRightTabs.register` / `sidebarRight.openResource` / `<SessionProvider>` + `conversation.session` 挂载能力与窄屏/旧宿主 `uiWorkspace.openSession` 降级 | `uiContext`、父/临时 `sessionId`、标题栏动作回调 | 打开/关闭右侧栏临时会话页签的方法与降级模式标识 |
| `src/client/temporary-sessions/store.ts` | 管理客户端临时会话快照缓存、隐藏 `sessionId` 集合（供可组合的 `workspaces.list` 过滤器消费）及并发拉取去重 | `CodingNsRpcClient`、当前会话 ID | 面向 UI 组件的 `useSyncExternalStore` 订阅源 |
| `src/client/temporary-sessions/selection-popover.ts` | 监听主会话与临时会话消息正文内的文本选区（助手消息 + 用户消息），定位并渲染唯一悬浮动作按钮（主会话显示“新建临时会话”，临时会话显示“带回主会话”） | DOM 选区、当前会话归属关系 | 触发创建临时会话或带回主会话草稿 |
| `src/client/temporary-sessions/composer-bar.ts` | 在 `conversation.input.dock` 渲染父会话上方的临时会话切换胶囊（数量为 0 时返回 `null`），支持向上展开、切换/重开、行内重命名、关闭与删除确认 | 当前 `sessionId`、临时会话列表、运行态快照 | 紧凑切换胶囊与弹层 UI |
| `src/client/temporary-sessions/rightbar-pane.ts` | 注册右侧栏临时会话标签页（含顶部标题、提示语、重命名/关闭/删除按钮）及窄屏回退时的顶部返回条 | 临时会话记录、DSH `SessionProvider` | 独立可交互的完整会话面板（含外部 Agent 选择器） |
| `src/client/features/temporary-sessions.ts` | 注册 Client `FeatureModule`（`temporarySessions`），统一编排上述 UI 组件、侧栏过滤与清理释放 | `CodingNsClientServices` | 完整客户端生命周期管理 |

### 2.3 关键流程

#### 2.3.1 划词创建临时会话与外部 Agent 继承流程

1. **选区判定（Client）**：用户在主会话的消息流中拖选/双击文本并松开指针（或键盘 `Shift+方向键` 结束选区）。`selection-popover.ts` 检查：
   - 选区非折叠且 `text.trim() !== ''`；
   - 选区起止节点均位于同一个 `[data-conversation-session]` 容器内的消息正文区域（助手消息 `[data-chat-flow-kind="assistant"], [class*="assistantRow"]` 或用户消息 `[data-chat-flow-kind="user"], [class*="userRow"]`），且不在输入框 `[data-composer-card]`、工具栏、左侧栏、弹窗或只读卡片按钮内；
   - 当前 `sessionId` 不是远端虚拟会话（`parseVirtualSessionId(sessionId) === null`）；
   - 当前 `sessionId` 不是临时会话（若本身是临时会话，走 §2.3.2“带回主会话”）。
2. **定位弹出**：按选区末尾 `Range.getClientRects()` 与 `visualViewport` 计算防溢出坐标，通过 `createPortal(..., document.body)` 渲染“新建临时会话”按钮；点击外部、滚动、切换会话或按 `Esc` 立即收起。
3. **原子创建与配置继承（Host）**：点击后生成 `clientId = randomUUID()` 调用 RPC `temporarySessions/create({ parentSessionId, selectedText, clientId })`：
   - 校验 `parentSessionId` 存在、非临时会话、非远端虚拟会话；若命中同 `clientId` 则直接返回已有记录（幂等）。
   - 解析父会话的真实工作目录 `cwd`（优先当前动态工作目录，回退 `session.header.cwd` / 所属工作区主目录）。
   - 调用 `sessionController.create({ cwd })` 创建真实 DSH 会话（不传 `workspaceId`，避免挂入工作区常规列表）。
   - 读取父会话的 Agent 配置（通过 `cliAdapters` 内部查询或 `cli/session/get` 等价接口）：
     - 若父会话为外部适配器且该适配器在 `settings.agentAdapters` 中处于启用状态，则将 `{ adapterId, modelId, effortId, serviceTierId, nativeApprovalMode, translationEnabled, roleSlug, roleSnapshot }` 写入新临时会话的 `cli/session/set`；
     - 若父会话为 DSH 原生（或原外部适配器已禁用），新临时会话保持 DSH 原生，并在原生 `session/selectModel` 可用时继承父会话当前的原生模型选择（`nativeSessions.modelSelection(parentSessionId)`）。
   - 生成初始标题（去除代码块与 Markdown 符号后截断至 ≤ 24 字符，空时回退为本地化默认名“临时会话”），写入 `temporary-sessions.json` 并返回完整 `TemporarySessionRecord` 与继承后的 `cliConfig`。
4. **隐藏、打开与引用插入（Client）**：
   - 将新 `sessionId` 立即加入客户端 `temporary-sessions` store 与隐藏集合（防止在 `sessions.refresh()` 时闪现到左侧栏），同步预热 `cli-slots.ts` 的 `selections` 缓存（`publishSessionSelection`）避免输入框适配器按钮短暂闪回默认值。
   - 宽屏桌面端通过 `sidebar-right-session-pane-adapter` 打开右侧栏临时会话标签页；窄屏或能力缺失时回退到 `uiWorkspace.openSession(tempSessionId)`。
   - 等待新会话的 `SessionScope` 就绪后，通过 `temporary-session-draft-adapter` 调用 `SessionInput.insertQuote(selectedText, summary)`（旧版不支持 `insertQuote` 时降级为 Markdown `> ` 引用文本 + `persistDraft`），并调用 `input.focus()`。
   - 若创建失败则保持主会话原地不动并提示错误；若创建成功但引用插入失败，保留已打开的临时会话并通过 `input.notify('error', ...)` 提示用户手动粘贴（或自动复制到剪贴板回退说明），不损坏主会话草稿。

#### 2.3.2 从临时会话“带回主会话”流程

1. **选区判定（Client）**：用户在临时会话的消息正文（助手消息或用户消息）中选中非空文本并释放指针，悬浮按钮仅显示“带回主会话”。
2. **安全校验**：点击后先检查父会话 `parentSessionId`：
   - 未被永久删除且未处于归档状态（参考 `terminal-sharing-adapter.ts` 的 `isArchivedSession` 校验）；
   - 父会话对应的 `SessionInput` 不处于提交中（`phase === 'plain' || phase === 'claimed'`）。
3. **无损插入草稿**：
   - 若宽屏下父会话已在左侧挂载并保留 `scope`，直接通过 `conversation.input.for(parentScope)` 插入引用，**不关闭也不卸载右侧临时会话标签页**；
   - 若窄屏下父会话未保留 `scope`，先调用 `uiWorkspace.openSession(parentSessionId)` 切回父会话并等待 `scope` 就绪后再插入（临时会话保持存在，随时可从切换胶囊重开）。
   - 优先调用 `parentInput.insertQuote(selectedText, summary)`；若宿主无 `insertQuote`，在父输入框现有内容末尾追加 `\n\n> ...\n`（不替换选中文本、不覆盖已有草稿），随后执行 `persistDraft()` 与 `parentInput.focus()`。
   - 整个过程**绝不调用 `submit()`**。

#### 2.3.3 关闭、转为正式会话与两阶段安全删除流程（复用 spec021 / spec025）

1. **关闭（Close）**：
   - 客户端调用 `temporarySessions/update({ sessionId, isOpen: false })` 并关闭右侧栏对应标签页（窄屏下导航回 `parentSessionId`）。
   - Host 仅更新 `isOpen = false` 与 `updatedAt`；不停止运行中的轮次，不清理磁盘数据。用户随时可从父会话输入框上方的切换胶囊重新打开（`isOpen: true`）。
2. **转为正式会话（Promote to Regular Session）**：
   - 用户在临时会话顶部菜单或父会话切换胶囊 `...` 菜单中点击“转为正式会话”后，客户端调用 `temporarySessions/promote({ sessionId })`。
   - **目标工作区解析（Host）**：复用 `readWorkspaceCleanupAdapter(dshContext)`（位于 `src/dsh-capabilities/host/session-deletion-adapter.ts`）读取 `workspaceRegistry.list()`，按以下优先级定位目标工作区：
     1. 当前包含 `record.parentSessionId` 的工作区；
     2. `id === record.workspaceId` 的工作区；
     3. 主目录（`readWorkspaceEntityMainDirectory`）匹配 `record.cwd` 的工作区；
     4. `workspaceRegistry.defaultWorkspaceId` 对应的默认工作区。
   - **零迁移挂载与索引移除（Host）**：
     - 若 `targetWs.sessionIds` 尚未包含 `sessionId`，调用 `await targetWs.attachSession(sessionId)` 将该真实 DSH 会话挂载到目标工作区（若 `attachSession` 不可用或失败，则不修改 `temporary-sessions.json` 并返回 `TEMP_SESSION_PROMOTE_FAILED`）；
     - 尽力调用 `sessionController.rename({ sessionId, title: record.title })` 同步展示标题（空白会话或宿主暂不支持时静默跳过，不阻断转正）；
     - 从 `temporary-sessions.json` 移除该条目；原 DSH 会话日志、附件、`cli-adapters` 外部 Agent 绑定与运行中轮次全部保持不变。
   - **客户端切换**：将 `sessionId` 从客户端 `temporary-sessions` store 与隐藏集合移除，刷新 `workspaces.list` / `sessions.refresh()` 使之立即出现在左侧工作区会话树中，关闭右侧栏临时页签并调用 `uiWorkspace.openSession(sessionId)` 在主视图打开。转正后该会话成为常规会话：不再受原父会话删除级联影响，且在其消息中划词将重新显示“新建临时会话”。
3. **显式永久删除（Delete）**：
   - 用户在切换胶囊或临时会话顶部点击“删除”并确认二次弹窗后，客户端调用 `temporarySessions/delete({ sessionId })`（要求本地 Owner 权限，复用 `spec021` 鉴权口径）。
   - **阶段 1（围栏与中止）**：Host 先在 `temporary-sessions.json` 写入 `deletingAt = Date.now()`（立即从可见列表移除、拒绝后续读写），并尽力尝试取消该临时会话正在执行的原生或外部 CLI 轮次。
   - **阶段 2（复用 `spec021` + `spec025` 清理）**：
     - 读取该临时会话的外部 CLI 绑定（`readCliSessionRecordsFromFile`）与 DSH 会话位置，调用 `SessionDeletionService` 的 `prepare -> commit`（或共享的内部删除入口）以及 `spec025` 外部清理器（`src/host/session-cleanup/external/`）与附件零引用 GC：
       - 若立即删除成功：从 `temporary-sessions.json` 物理移除该条目，清除 `cliSessions` 索引，触发 `api-session/removed` 通知，返回 `{ status: 'deleted' }`；
       - 若因活跃写租约无法立即删盘：自动委托 `spec021` 写入“下次重启时删除”队列，保留 `deletingAt` 隐藏状态（重启回放完成后自动移除条目），返回 `{ status: 'queued_restart' }` 并由前端给出明确提示。
   - 客户端收到结果后关闭对应右侧栏标签页（若当前主视图正处于该临时会话则切回父会话），刷新 `temporary-sessions` store 与原生会话列表。
4. **父会话删除级联**：
   - 在 `src/host/features/session-deletion.ts` 与 `src/host/features/session-cleanup.ts` 的 `onSessionRemoved(parentSessionId)` 钩子中通知 `temporarySessions` 服务：查找所有仍在 `temporary-sessions.json` 中且 `parentSessionId === removedId` 的未转正临时会话并依次执行上述删除流程（跳过二次弹窗，直接级联清理或入重启删除队列）。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6

- **客户端可组合侧栏隐藏器（`src/client/native-workspace-store.ts` 扩展）**：
  - 新增 `registerHiddenWorkspaceSessionPredicate(uiContext, predicate, subscribe)`，以引用计数方式包装一次 `workspaces.list.getSnapshot` / `subscribe`，把命中的 `sessionId` 从 `items[].sessionIds` 与 `archivedSessionIds` 中过滤掉。
  - 独立于 `peerHost` 模块生命周期：无论 `peerHost` 启用、禁用还是热重载，临时会话都不会出现在左侧工作区树中，且两个模块可按任意顺序启用/停用互不覆盖。
- **划词悬浮操作条（`src/client/temporary-sessions/selection-popover.ts`）**：
  - 监听 `document` 的 `pointerdown` / `pointerup` / `keyup` / `selectionchange`（仅在指针抬起后用单次 `requestAnimationFrame` 读取 `window.getSelection()`），零高频 `MutationObserver`。
  - 精确定位到选区末端下方（靠近视口底边时翻转到选区上方），遵循 DSH 主题变量（`dshPopupSurfaceStyle`、`dshThemeColor`、`uiFontSize`）与 `pointer-events` 防误触。
  - 避免与 DSH 原生可能存在的选区浮层重叠：检测紧邻位置若有同类浮层时做轻度纵向避让。
- **输入框上方切换胶囊（`src/client/temporary-sessions/composer-bar.ts`）**：
  - 通过 `slots.inject('conversation.input.dock', ...)` 挂载到父会话输入框上方，右对齐紧凑胶囊形态（参考 `botseat-rs` `ComposerSessionBar.tsx`）。
  - 列表为空时直接返回 `null`；非空时显示图标、“临时会话”文案/数量与运行态绿点；展开弹层通过本地 `useState` 控制（切换父会话自动复位 `false`），支持：
    - 切回“主会话”项
    - 每条临时会话的标题、运行态圆点、已关闭标签、`...` 菜单（重命名 / **转为正式会话** / 关闭或重开 / 删除）
  - **不包含任何 `+` 新建按钮**（严格遵守唯一划词创建入口）。
- **右侧栏临时会话页签（`src/client/temporary-sessions/rightbar-pane.ts`）**：
  - 通过 `sidebarRightTabs.register({ id: 'codingns-temporary-session', kind: 'codingns-temporary-session', multiple: true, keepMounted: false, patterns: ['dsh-resource://codingns-temp-session/**'], ... })` 与 `sidebar.right.pane.tab` / `sidebar.right.pane.tab.title` 注册。
  - 在页签内保留目标临时会话的 `SessionReference`，包裹 `<SessionProvider session={ref}>` 并渲染 `renderSlot('conversation.session', {})`，顶部渲染紧凑工具条（标题、归属提示、重命名、**转为正式会话**、关闭、删除）；因使用真实 `SessionProvider` 与 `conversation.session`，`cli-slots.ts` 会自动为该临时会话独立渲染 Agent 选择器、模型选择器和权限控制。
  - 若当前宿主 `sidebarRightTabs` 不可用或处于移动端窄屏，降级走 `uiWorkspace.openSession(tempSessionId)` 并在顶部通过 `conversation.session.header.actions` / 顶栏条提供“返回主会话 / 重命名 / **转为正式会话** / 关闭 / 删除”。

### 3.2 数据结构

覆盖需求：1、2、4、5、6

#### 3.2.1 `TemporarySessionRecord`（持久化于 `stateDir/temporary-sessions.json`）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `sessionId` | `string` | 是 | 对应的真实 DSH `SessionId` | 主键、唯一、本地有效 ID |
| `parentSessionId` | `string` | 是 | 所属主会话 `SessionId` | 不可指向另一条临时会话 |
| `workspaceId` | `string` | 否 | 创建时父会话所属工作区 ID（用于诊断与回退） | 可选 |
| `cwd` | `string` | 是 | 继承自父会话的工作目录绝对路径 | 非空 |
| `title` | `string` | 是 | 临时会话展示标题 | 1–80 字符；初始由选区派生 ≤ 24 字符 |
| `clientId` | `string` | 是 | 前端创建幂等键（UUID） | `(parentSessionId, clientId)` 唯一 |
| `isOpen` | `boolean` | 是 | 视图是否处于打开状态（关闭仅设为 `false`） | 默认 `true` |
| `inheritedAdapterId` | `string` | 否 | 创建时继承的适配器 ID（如 `'claude-code'`、`'dsh'`） | 仅作元数据观测；真实运行态以 `cli-adapters` 为准 |
| `createdAt` | `number` | 是 | 创建时间戳（ms） | `> 0` |
| `updatedAt` | `number` | 是 | 最后状态变更时间戳（ms） | `>= createdAt` |
| `deletingAt` | `number` | 否 | 进入删除围栏的时间戳（ms）；存在时从列表隐藏并禁止读写 | 删除完成后移除整条记录 |

持久化文件根结构 `TemporarySessionStoreFile`：

```ts
export interface TemporarySessionStoreFile {
  readonly version: 1
  readonly items: readonly TemporarySessionRecord[]
}
```

#### 3.2.2 新增 DSH 能力 ID（`src/dsh-capabilities/types.ts` & `matrix.ts`）

| 能力 ID | 运行时 | 支持版本 | 用途与降级策略 |
| --- | --- | --- | --- |
| `conversation.input.quote` | `client` | `>=0.3.0-rc.1` | 探测 `conversation.input.for(scope).insertQuote(text, summary)`；不可用时降级为 `insertText` Markdown 引用块 |
| `conversation.input.dock` | `client` | `>=0.3.0-rc.1` | 探测向 `conversation.input.dock` 插槽注册父会话切换胶囊的能力；不可用时降级到 `conversation.session.header.actions` 入口 |
| `sidebar.right.session-pane` | `client` | `>=0.3.0-rc.1` | 探测 `sidebarRightTabs` + `sidebarRight.openResource` + `SessionProvider` 渲染独立会话的能力；不可用时降级为 `uiWorkspace.openSession` |

### 3.3 接口契约

覆盖需求：1、2、3、4、5、6

所有 Host RPC 挂载在统一命名空间 `temporarySessions` 下（通过 `context.services.rpc.register('temporarySessions', ...)`），客户端通过 `callCodingNsRpcResult(rpc, 'temporarySessions/<action>', payload)` 调用。

#### 3.3.1 `temporarySessions/list`

- 类型：RPC
- 输入：`{ readonly parentSessionId?: string; readonly includeHiddenIds?: boolean }`
- 输出：
  ```ts
  {
    readonly items: readonly TemporarySessionRecord[]
    readonly allHiddenSessionIds: readonly string[]
  }
  ```
- 说明：省略 `parentSessionId` 时返回本机全部未处于 `deletingAt` 的临时会话及全量需隐藏的 `sessionId`（含 `deletingAt` 未最终删盘条目，确保重启前绝不泄露到左侧栏）；同时对已在磁盘上消失的失效条目执行惰性清理。

#### 3.3.2 `temporarySessions/create`

- 类型：RPC
- 输入：`{ readonly parentSessionId: string; readonly selectedText: string; readonly clientId: string; readonly title?: string }`
- 输出：
  ```ts
  {
    readonly record: TemporarySessionRecord
    readonly duplicate: boolean
    readonly inheritedConfig: CodingNsCliSessionConfig
    readonly inheritedNativeModel?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  }
  ```
- 校验：
  - `parentSessionId`、`clientId` 非空，`selectedText.trim()` 非空；
  - `parentSessionId` 必须是本机非临时、非归档会话，且可解析有效 `cwd`；
  - 同一 `(parentSessionId, clientId)` 重复请求返回 `duplicate: true` 与原记录，不重复创建 DSH 会话。
- 错误：`TEMP_SESSION_INVALID_INPUT`、`TEMP_SESSION_PARENT_NOT_FOUND`、`TEMP_SESSION_NESTING_FORBIDDEN`、`TEMP_SESSION_REMOTE_UNSUPPORTED`、`TEMP_SESSION_CREATE_FAILED`

#### 3.3.3 `temporarySessions/update`

- 类型：RPC
- 输入：`{ readonly sessionId: string; readonly title?: string; readonly isOpen?: boolean }`
- 输出：`{ readonly record: TemporarySessionRecord }`
- 校验：`sessionId` 必须存在且未处于 `deletingAt`；`title` 若提供则 trim 后长度须在 `1..80` 字符之间。
- 错误：`TEMP_SESSION_NOT_FOUND`、`TEMP_SESSION_DELETING`、`TEMP_SESSION_INVALID_INPUT`

#### 3.3.4 `temporarySessions/promote`

- 类型：RPC
- 输入：`{ readonly sessionId: string; readonly workspaceId?: string }`
- 输出：
  ```ts
  {
    readonly sessionId: string
    readonly workspaceId: string
    readonly title: string
  }
  ```
- 校验：`sessionId` 必须存在于临时会话索引且未处于 `deletingAt`；必须能解析到可用目标工作区且工作区支持 `attachSession`（或已挂载在该工作区下）。
- 错误：`TEMP_SESSION_NOT_FOUND`、`TEMP_SESSION_DELETING`、`TEMP_SESSION_WORKSPACE_NOT_FOUND`、`TEMP_SESSION_PROMOTE_FAILED`

#### 3.3.5 `temporarySessions/delete`

- 类型：RPC（要求本地 Host Owner：`isCodingNsOwnerPeer` + `localRequest === true`）
- 输入：`{ readonly sessionId: string }`
- 输出：
  ```ts
  {
    readonly sessionId: string
    readonly status: 'deleted' | 'queued_restart' | 'already_deleted'
    readonly externalCleanup?: { readonly status: 'deleted' | 'skipped' | 'failed'; readonly reason?: string }
  }
  ```
- 说明：幂等；若记录已不存在返回 `already_deleted`；先写入 `deletingAt` 并尝试取消活跃轮次，再调用 `spec021` + `spec025` 清理链路。
- 错误：`TEMP_SESSION_FORBIDDEN`、`TEMP_SESSION_LOCAL_OWNER_REQUIRED`、`TEMP_SESSION_DELETE_FAILED`

## 4. 数据与状态模型

### 4.1 数据关系

```mermaid
erDiagram
    PARENT_DSH_SESSION ||--o{ TEMPORARY_SESSION : "1:N (parentSessionId)"
    TEMPORARY_SESSION ||--|| DSH_SESSION : "1:1 (real sessionId, shared cwd)"
    TEMPORARY_SESSION |o--o| CLI_SESSION_RECORD : "optional external Agent binding"
    TEMPORARY_SESSION |o--o| DELETION_QUEUE_RECORD : "spec021 restart-replay when busy"
```

- 每个 `TemporarySessionRecord` 唯一绑定一个真实 DSH `Session` 和一个非临时父会话 `parentSessionId`。
- 外部 Agent 绑定继续由既有 `cli-adapters` 的 `session-store` 管理（以 `dshSessionId = tempSessionId` 为键），不复制第二份 Agent 状态真源。

### 4.2 状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `open`（`isOpen = true, deletingAt = undefined`） | 活跃可见的临时会话，可在右侧栏与切换胶囊中交互 | `temporarySessions/create` 成功，或从切换胶囊重开 | 点击“关闭”进入 `closed`；点击“转为正式会话”进入 `promoted`；点击“删除”或父会话删除进入 `deleting` |
| `closed`（`isOpen = false, deletingAt = undefined`） | 已收起视图，历史与运行中的后台轮次保留，仍可从父会话切换胶囊重开 | `temporarySessions/update({ isOpen: false })` | 在切换胶囊点击打开进入 `open`；点击“转为正式会话”进入 `promoted`；点击“删除”或父会话删除进入 `deleting` |
| `promoted`（移出临时索引并挂载工作区） | 已升级为正式工作区会话，脱离临时会话生命周期并出现在左侧栏 | `temporarySessions/promote` 成功完成 `attachSession` 与索引移除 | 终态（作为普通 DSH 会话持续演进，不再受原父会话删除级联影响） |
| `deleting`（`deletingAt != undefined`） | 已围栏隐藏、拒绝读写，正在执行立即删盘或等待 `spec021` 重启回放 | `temporarySessions/delete` 或父会话删除级联触发 | 物理删除完成移除索引进入 `deleted` |
| `deleted`（记录移除） | DSH 会话、投影、索引、零引用附件与外部 CLI 会话均已清除 | 删除确认完成或重启回放完成 | 终态（不可重开） |

## 5. 错误处理

### 5.1 错误类型

- `TEMP_SESSION_INVALID_INPUT`：缺少必填参数、选区仅空白或标题超长。
- `TEMP_SESSION_PARENT_NOT_FOUND`：父会话不存在、已被删除或无法解析有效 `cwd`。
- `TEMP_SESSION_NESTING_FORBIDDEN`：尝试对一条临时会话再创建子级临时会话。
- `TEMP_SESSION_REMOTE_UNSUPPORTED`：Phase 1 下对远端 PeerHost 虚拟会话调用本机创建接口。
- `TEMP_SESSION_NOT_FOUND` / `TEMP_SESSION_DELETING`：目标临时会话不存在或已进入删除围栏。
- `TEMP_SESSION_WORKSPACE_NOT_FOUND` / `TEMP_SESSION_PROMOTE_FAILED`：转为正式会话时无法定位目标工作区或 `attachSession` 失败。
- `TEMP_SESSION_FORBIDDEN` / `TEMP_SESSION_LOCAL_OWNER_REQUIRED`：非本机 Owner 调用删除接口。
- `TEMP_SESSION_CREATE_FAILED` / `TEMP_SESSION_DELETE_FAILED`：DSH `sessionController.create` 或底层删除失败。

### 5.2 错误响应格式

遵循 Codingns4DSH 既有 RPC 错误结构（`CodingNsRpcError`）：

```json
{
  "ok": false,
  "error": {
    "code": "TEMP_SESSION_NESTING_FORBIDDEN",
    "message": "Temporary sessions cannot spawn nested temporary sessions",
    "details": {}
  }
}
```

### 5.3 处理策略

1. **创建失败零脏数据**：若 `sessionController.create` 成功但后续写索引失败，尽力清理刚创建的空会话并向上报错，绝不在 `temporary-sessions.json` 留半截条目。
2. **外部适配器继承降级**：父会话的外部适配器若已被禁用或 `cli/session/set` 拒绝，静默回退到 DSH 原生模式并记录 `debugWarn`，不阻断临时会话创建。
3. **带回主会话草稿失败**：若父会话已归档、正在提交消息或找不到草稿编辑器，明确弹出 toast / notice，不修改父会话草稿且不清空用户当前选区。
4. **删除占用降级**：当被删临时会话持有活跃写租约而无法立即物理删盘时，立即围栏隐藏并委托 `spec021` 加入重启删除队列，避免卡死界面或报错后复活。
5. **索引文件损坏恢复**：`temporary-sessions.json` 解析失败时备份损坏文件（`.corrupt.<ts>`）并回退为空集合，记录 `debugWarn`，不影响插件其余模块启动。

## 6. 正确性属性

### 6.1 属性 1：单一创建入口与无嵌套约束

*对于任何* 主会话与临时会话，系统都应该满足：只有通过划选消息文本触发的“新建临时会话”才能创建临时会话；任何临时会话的 `parentSessionId` 均不得指向另一条临时会话。

**验证需求：** `requirements.md` 需求 1、需求 3

### 6.2 属性 2：草稿零覆盖与零自动发送

*对于任何* “新建临时会话”或“带回主会话”操作，系统都应该满足：父会话原有未发送文本、引用与附件草稿不被清空或覆盖，且不会自动触发 `submit()` 发送任何消息。

**验证需求：** `requirements.md` 需求 1、需求 3

### 6.3 属性 3：外部 Agent 隔离与并发独立性

*对于任何* 继承了父会话外部 Agent（如 Claude Code / Codex / Antigravity）的临时会话，系统都应该满足：修改临时会话的 Agent/模型不会修改父会话的 `cli-adapters` 绑定，且两者拥有独立 `sessionId` 可并发执行互不串台。

**验证需求：** `requirements.md` 需求 2

### 6.4 属性 4：左侧栏隔离与删除彻底性

*对于任何* 处于 `open`、`closed` 或 `deleting` 状态的临时会话，无论 `peerHost` 模块是否启用，系统都应该满足：其 `sessionId` 均不出现在 DSH 左侧工作区会话列表中；删除确认后（或父会话永久删除后），其索引条目不会在刷新或重启后复活。

**验证需求：** `requirements.md` 需求 5、需求 6

## 7. 测试策略

### 7.1 单元测试

- `tests/temporary-session-store.spec.ts`：原子读写、`clientId` 创建幂等、损坏文件恢复、失效条目对账、`deletingAt` 围栏过滤。
- `tests/temporary-session-service.spec.ts`：父会话 `cwd` 解析、禁止嵌套与远端虚拟会话拒绝、外部 Agent 与模型配置继承（含禁用适配器回退 DSH 原生）、关闭/重开、**转为正式会话**（工作区解析、`attachSession`、标题同步、失败回滚与不再受父会话级联删除）、复用 `spec021` + `spec025` 删除（含立即删除与忙时入重启队列）、父会话删除级联清理。
- `tests/temporary-session-draft-adapter.spec.ts`：`insertQuote` 正常路径、无 `insertQuote` 降级 Markdown 引用块、父会话已归档/提交中拒绝插入且不覆盖已有草稿。
- `tests/temporary-session-selection-popover.spec.ts`：助手消息与用户消息选区触发、输入框/侧栏/空白选区不触发、主会话与临时会话按钮文案切换（“新建临时会话” vs “带回主会话”）、远端虚拟会话静默跳过、防溢出定位与 `Esc`/外部点击关闭。
- `tests/temporary-session-composer-bar.spec.ts`：数量为 0 时隐藏、非空时显示胶囊与运行态点、展开/收起不影响服务端 `isOpen`、重命名/关闭/重开/删除交互、无 `+` 新建按钮断言。
- `tests/temporary-session-sidebar-filter.spec.ts`：独立于 `peerHost` 的可组合 `workspaces.list` 隐藏过滤，验证与 `peerHost` 任意顺序启停互不覆盖。

### 7.2 集成测试

- `tests/temporary-session-capabilities.spec.ts`：针对 DSH 能力矩阵的新增条目（`conversation.input.quote`、`conversation.input.dock`、`sidebar.right.session-pane`）构造可用/缺失夹具测试，并运行 `pnpm run capability:check`、`pnpm run version:check`、`pnpm run typecheck`、`pnpm test`。
- Host + Client 模块启停与资源释放测试（验证 `temporarySessions` 模块禁用或重载后无事件监听/Slot 泄漏）。

### 7.3 端到端测试（Mac Stage0 真实回放）

- 在 Stage0 Web UI 中打开一个本机工作区会话并绑定外部 Agent（如 Claude Code / Codex）与一个 DSH 原生会话：
  1. 在助手消息和用户消息中分别划词选中文本 → 验证悬浮“新建临时会话”按钮出现 → 点击后右侧栏并排打开临时会话、输入框带入所选引用、主会话原草稿完好无损；
  2. 验证新临时会话默认继承父会话的 Agent 与模型，并在首次发送前切换为另一个已启用的外部 Agent 发送消息，确认与主会话并发运行不串台；
  3. 在临时会话中划词点击“带回主会话” → 验证内容无损插入父会话草稿且未自动发送；
  4. 验证左侧工作区树不出现未转正的临时会话；关闭右侧栏标签页后从父会话输入框上方切换胶囊重开；验证将一条临时会话点击“转为正式会话”后立刻出现在左侧工作区树、历史与外部 Agent 绑定完整保留并在主视图打开；最后对另一条临时会话执行删除并确认磁盘会话、外部 CLI 会话及刷新后列表均已彻底清除。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §2.3.1、§3.1、§3.3.2 | `temporary-session-selection-popover.spec.ts`、`temporary-session-service.spec.ts`、Stage0 回放 |
| `requirements.md` 需求 2 | `design.md` §2.3.1、§3.3.2、§4.1 | `temporary-session-service.spec.ts`、Stage0 外部 Agent 并发回放 |
| `requirements.md` 需求 3 | `design.md` §2.3.2、§3.2.2 | `temporary-session-draft-adapter.spec.ts`、`temporary-session-selection-popover.spec.ts`、Stage0 回放 |
| `requirements.md` 需求 4 | `design.md` §3.1、§3.2.2 | `temporary-session-composer-bar.spec.ts`、Stage0 宽屏/窄屏回放 |
| `requirements.md` 需求 5 | `design.md` §2.3.3、§3.1、§3.3.4、§4.2 | `temporary-session-sidebar-filter.spec.ts`、`temporary-session-service.spec.ts`、Stage0 删除与重启验证 |
| `requirements.md` 需求 6 | `design.md` §2.2、§3.2.2、§5.3 | `temporary-session-capabilities.spec.ts`、`pnpm run capability:check`、`pnpm test` |

## 8. 风险与待确认项

### 8.1 风险

- **DSH `sidebar.right.pane.tab` 嵌套 `<SessionProvider>` 的焦点与快捷键冲突**：右侧栏嵌入第二个完整 `conversation.session` 时，需在 Stage0 实测验证回车发送、`Esc` 收起菜单与滚动锚点仅作用于当前聚焦的会话，且切换主会话时右侧栏正确保存/恢复对应父会话的临时会话页签。若发现 DSH 原生某版本对双 `conversation.session` 实例存在全局选择器假设，可在 `sidebar-right-session-pane-adapter.ts` 中回退到复用 DSH 原生 `subagentchat` 资源渲染或主视图切换。
- **DSH 未来版本自带划词引用浮层重叠**：若 DSH 后续版本在消息正文中新增原生划词工具条，需在 `selection-popover.ts` 中检测相邻浮层边界并微调定位，避免按钮重叠遮挡。
- **`sessionController.create({ cwd })` 在不同 DSH 版本上的工作区归属行为**：部分 DSH 版本可能会把与现有工作区同 `cwd` 的会话自动归类显示；因此客户端 `workspaces.list` 过滤必须作为强约束保留，不能仅依赖不传 `workspaceId`。
- **外部 CLI 原生会话清理覆盖度**：部分外部 Agent（如独占 SQLite 或云端形态）在 `spec025` 中本就标记为不支持自动删除原生侧记录；删除这类临时会话时应沿用 `spec025` 策略彻底清理 DSH 侧并在结果中如实说明外部侧跳过原因。

### 8.2 待确认项

- 无阻塞型待确认项（唯一划词入口、助手+用户消息双支持、默认继承父会话 Agent/模型且首条前可改、带回主会话草稿、关闭与删除分离均已由用户确认）。
- 实施阶段 3 前在 Mac Stage0 实测确认两项实现细节：
  1. DSH `0.4.0-rc.2` 中 `sidebar.right.pane.tab` 直接挂载 `<SessionProvider>` + `conversation.session` 与 `dsh-resource://subagentchat/session/...` 两种渲染路径的实际表现对比，择更稳定者落地于 `sidebar-right-session-pane-adapter.ts`。
  2. `temporarySessions` 模块默认启用开关（建议 `enabledByDefault: true`，用户仍可在设置页随时关闭）。
