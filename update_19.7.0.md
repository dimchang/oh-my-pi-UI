# OMP 升级影响分析报告：`v19.1.1` → `v19.7.0`（Agent 审阅版）

> **文档用途**：供审阅/执行 Agent 直接读取、核对与制定适配任务。本次分析为**纯只读调研**，未修改仓库内任何业务代码或配置文件。

## 元信息与依据

| 项 | 值 |
|---|---|
| 上游仓库 | `https://github.com/can1357/oh-my-pi` |
| 基线版本 | `v19.1.1`（2026-11-23） |
| 目标版本 | `v19.7.0`（2026-12-15） |
| 跨度统计 | 20 个正式版（`v19.2.0` … `v19.7.0`，另含 1 个已合入的 `v19.4.11-canary.1`），共 **3,283 条** Release Notes 变更项（含 **82 条** Breaking Changes、**14 条** Removed 项） |
| 本仓库基线 | `OMP-UI` (`package.json` `version: 0.6.21`) |
| 核对方法 | 1) 全量抓取并分类 20 个版本的官方 GitHub Release Notes；<br>2) 拉取上游 `v19.1.1` 与 `v19.7.0` 核心源码做精确 diff（`rpc-types.ts`、`rpc-mode.ts`、`rpc-session-events.ts`、`rpc-input.ts`、`rpc-output.ts`、`cli/args.ts`、`cli/flag-tables.ts`、`tools/html-form/parse.ts`、`discovery/{builtin,agents,claude,codex}.ts`、`session/session-entries.ts`、`thinking/cli-levels.ts`、`catalog/src/effort.ts`、`utils/dirs.ts`）；<br>3) 与本仓库代码逐行核对（下文 `文件:行号` 均已在当前工作区核验） |

---

## 0. 核心结论（TL;DR）

1. **主链路是否可用**：**可用，不会启动失败或主流程崩溃。**
   - OMP-UI 启动参数（`--mode rpc-ui`、`--approval-mode`、`--no-session`、`-r`、`--restore`、`-c`、`--model`、`--append-system-prompt`、`--hook`）、NDJSON 帧路由、流式 `delta` 接收、会话 JSONL 扫盘/回放、多进程池管理在 `v19.7.0` 上**全部保持向后兼容**。
   - 特别澄清：`v19.4.2` Release Notes 声称 *“Breaking Changes: RPC `switch_session` now takes `sessionId` instead of `sessionPath`”*，但**经 `v19.7.0` 上游 `rpc-mode.ts` 源码实证**，`switch_session` 在协议层仍同时兼容 `sessionPath` 与 `sessionId`（二选一互斥），且 OMP-UI 当前未实际调用 `switch_session`。
2. **是否需要跟进适配**：**需要。**
   - 存在 **2 项 P0（必须适配）** —— 不适配会在 `19.3.0+` / `19.4.0+` 上导致**技能面板数据失真/丢项**以及 **`ask` HTML 表单新控件无法作答或被浏览器校验卡死**；
   - 存在 **6 项 P1（建议跟进）** —— 涵盖新思考档位 `'persistent'`、RPC 工具审批 `select` 的 `approval: true` 标记、RPC 命令契约与 I/O 边界强化、Jinja2 模板语法提示、`models.yml` 新字段/预设校准；
   - 另有 **4 处既有 RPC 契约错配**（在 `19.1.1` 即已存在，但在本次核对 `19.7.0` 源码时被一并暴露，其中 `/btw` 是**当前有活跃调用点的真 Bug**），已单独标注以便统筹修复；
   - 还有多项 **P2 新能力与免费红利**（特别是 Windows 体验与进程树管理大幅改善，`v19.6.0` 修复了“树杀单会话误杀共享 omp daemon”）。

---

## 1. 适配决策矩阵（给 Agent 快速排期）

| 编号 | 影响项 | 优先级 | 引入版本 | 是否为 19.1.1→19.7.0 新增回归 | 本仓库受影响文件与行号 |
|---|---|---|---|---|---|
| **P0-1** | 用户级技能发现目录变更：`~/.claude`/`~/.codex` 不再读取，迁移至 `~/.omp/agent/skills` | **P0** | `v19.3.0` | **是**（Breaking） | `electron/omp-skills.ts:32-39,180-201`<br>`src/renderer/components/SkillsPanel.tsx:348` |
| **P0-2** | `ask` HTML 表单协议升级：`<booldeck>`/`<card>` 布尔卡、`required` 不再阻断提交、表格内嵌控件 | **P0** | `v19.2.0` / `v19.4.0` / `v19.4.8` | **是** | `src/shared/html-form-parser.ts:15-78,357-548,616-638`<br>`src/renderer/components/PermissionModal.tsx:141-292,394-422` |
| **P1-1** | 新增思考等级 `'persistent'`（Codex 长周期推理） | **P1** | `v19.6.0` | **是** | `src/shared/rpc-types.ts:524`<br>`src/shared/model-thinking.ts:23`<br>`src/renderer/components/ThinkingPicker.tsx:7-16,70-71`<br>`electron/main.ts:499` |
| **P1-2** | RPC `select` 工具审批新增 `approval: true` 标记（并补齐 `optionDetails`） | **P1** | `v19.5.1` | **是**（`optionDetails` 为既有） | `src/shared/rpc-types.ts:452-483`<br>`src/renderer/App.tsx:2973-3055`<br>`src/renderer/components/PermissionModal.tsx:29-40,314-346` |
| **P1-3** | RPC 命令类型与契约对齐（`switch_session`/`open_session`/`new_session`/`clear_context`/`logout`/`btw`/`continueShortcuts`） | **P1** | `v19.3.0` / `v19.4.1-4.3` / `v19.4.8` | 混合（新字段 + 既有错配） | `src/shared/rpc-types.ts:188-288,420-421,563-588`<br>`src/renderer/rpc-client.ts:64-114`<br>`src/renderer/App.tsx:1119-1162`<br>`src/renderer/store.ts:2442-2484` |
| **P1-4** | RPC I/O 边界强化（stdin 64 MiB + 严格 UTF-8；stdout 128 MiB Spool + 30s 超时退出码 1 + delta 合并） | **P1** | `v19.4.0` / `v19.4.1` / `v19.4.3` / `v19.4.4` / `v19.4.8` | **是** | `electron/omp-process.ts:384-436`<br>`src/renderer/store.ts:2213-2236` |
| **P1-5** | `SYSTEM.md` / `APPEND_SYSTEM.md` 模板切换为严格 Jinja2 + `@path` 导入修复 | **P1** | `v19.4.0` / `v19.4.7` / `v19.7.0` | **是**（Breaking） | `src/renderer/components/ProjectSettingsModal.tsx:22-44`<br>`src/renderer/components/SettingsContext.tsx:17-32` |
| **P1-6** | `models.yml` 新字段（`type`/`providerIcons`/`fallbackImageCountBudget`/`compat.*`）与 Provider 拆分/退场 | **P1** | `v19.2.0` - `v19.6.1` | **是** | `src/shared/ipc-channels.ts:575-607`<br>`src/renderer/components/AddModelModal.tsx:48-119,281-322` |
| **P2-1~7** | 可选新能力：`clear_context`、`--session-id`、`--skill`、`thinking.duration`、`advisor_catchup_*`、`btw.inject` 等 | **P2** | `v19.3.0` - `v19.7.0` | 新增能力 | 见 §5 |

---

## 2. 上游版本演进全景（`v19.2.0` → `v19.7.0`）

| 版本 | 发布日期 | 条目数 | 核心变化摘要 |
|---|---|---|---|
| `v19.2.0` | 2026-11-25 | 229 | 扩展/钩子/自定义工具 UI 迁移至宿主 `pi-tui` 节点（移除 `setEditorComponent`/`describeCall`）；`--no-tools` 改为严格隔离会话；`ask` 表单不再因 `required`/`pattern` 阻断提交；新增 `discovery.type: openrouter`、`x-session-id` 头、`--continue` 跳过被占用会话 |
| `v19.2.1` | 2026-11-25 | 69 | 新增 `bash.reapBackground`（后于 `19.4.10` 移除）；`Agent.peekDeliveringMessages` 保持排队消息胶囊直到入录；`/fast` 自动择优账号与回退 |
| `v19.3.0` | 2026-11-29 | 440 | **重大版本**：停止自动导入第三方用户配置（`~/.claude`/`~/.codex` 不再读，移除 6 个外部发现器，首次启动引导迁移至 `~/.omp/agent`）；移除 `google-antigravity` 与 `google-gemini-cli`；`KIMI_API_KEY` 归 `kimi-code`，`moonshot` 仅用 `MOONSHOT_API_KEY`，新增 `kimi-code-global`；RPC 新增 `clear_context`，`logout` 移除 `disconnect`；`agent.db` 支持 OS 凭据库加密；1M 上下文默认 690K 自动压缩；Snapcompact 改用系统单字体 |
| `v19.4.0` | 2026-11-30 | 321 | **重大版本**：系统提示词覆写改为严格 Jinja2 模板；`task.maxRecursionDepth` 默认降至 `1`；`ask` 表单新增 `<booldeck>` 滑动布尔卡片 + Mermaid + `<img>`；RPC stdin 拒收超限与非法 UTF-8；`/restart` 改为类崩溃语义以便 `--restore` 接续；`models.yml` 支持顶层 `providerIcons`；保存 `config.yml` 保留注释；新增 `omp debug profile\|report\|memory` |
| `v19.4.1` | 2026-12-01 | 251 | `ThinkingContent` 新增 `duration`（ms）；RPC stdin 明确 64 MiB 上限；`logout` 响应新增 `signOutError`；RPC 忙碌时 `prompt` 改为排队而非失败；Windows 8.3 短路径规范化；`PI_NATIVE_VARIANT` 移除（统一 x86-64-v2 单 addon）；`ask` 支持 `<mark>` 高亮 |
| `v19.4.2` | 2026-12-03 | 327 | 同消息多工具调用默认并发；`--session-id` + RPC `open_session`/`new_session` 支持外部指定 `sessionId`；`switch_session` 支持 `sessionId`（保留 `sessionPath` 兼容）；`models.yml` 支持 `providers.<id>.type` 推理引擎类型与自动探测/思考探测缓存；`images.autoResize` 改为 `images.noAutoResize`；Windows 二进制 Authenticode 签名、跳过 MS Store Python 别名、Edit CRLF 规范化 |
| `v19.4.3` | 2026-12-04 | 96 | RPC 输出背压自动合并连续 streaming deltas（彻底解决数十 GB spool 膨胀）；新增 `--agent-name`；RPC `btw` 新增 `inject`；Windows bash 路径对齐 Git Bash（`JAVA_HOME`/`/usr/bin/env`/`/tmp`）；`models.yml` 新增 `compat.supportsNoneToolChoice`；新增 `MiniMax-M4` |
| `v19.4.4` | 2026-12-04 | 154 | RPC stdout spool 封顶 128 MiB + 关闭排空 30s 停滞超时退出码 1；Antigravity CLI 登录在 RPC 下提示使用 TUI；`openai-models-list` discovery 读取扁平 `context_window` 且不借用他商 `reasoning_effort`；Codex OAuth 新增 1457 备用回调端口 |
| `v19.4.5` | 2026-12-05 | 104 | `models.yml` 新增 `fallbackImageCountBudget`；Windows 剥离 `\\?\` 长路径前缀；修复 Windows 双 Eval 并发 touch-hook 死锁；修复子进程误继承重启监管 IPC 通道 |
| `v19.4.6` | 2026-12-06 | 46 | Windows 大会话恢复性能大幅优化；修复粘贴 Windows 路径误触发 Secret 检测 |
| `v19.4.7` | 2026-12-06 | 102 | 新增可重复参数 `--skill <path>`；修复 `SYSTEM.md`/`APPEND_SYSTEM.md` 的 `@path` 导入；修复长会话工具卡与 `EditSession` 内存泄漏；修复 `--model` 含非思考档位冒号 ID 解析 |
| `v19.4.8` | 2026-12-07 | 138 | RPC/ACP/JSON 输出转义 Unicode 行分隔符；`prompt_result` 丢弃/超额（`cost_cap`）精确回报；`session_settled` 闭环修复；`get_state` 新增 `continueShortcuts`；`models.yml` 单条错误仅跳过该条不丢整文件；`ask` 表格单选/复选行标签修复；Windows `rm` 清除只读属性 |
| `v19.4.9` | 2026-12-08 | 148 | 扩展 `ctx.startAgent()` 外部代理接入子代理体系（支持 RPC `steer_subagent`/`cancel_subagent`）；RPC 模式默认不再为后台任务小部件发模型请求；移除 `encourageEdits`；`bash` 内置毫秒级预热 Python；`ask` 表单支持粘贴图片、SVG 渐变/滤镜与流式展示；工具审批提示显式展示目标命令/路径/查询 |
| `v19.4.10` | 2026-12-09 | 239 | RPC 新增 `advisor_catchup_start`/`advisor_catchup_end` 事件；`bash` 移除 `async` 参数及 `async.enabled`/`bash.reapBackground`；扩展 widget 按会话作用域隔离；移除 `@oh-my-pi/pi-utils/xml`；新增 `google-ai-ultra`；活跃会话文件被删时自动重建；修复长会话压缩内存累积 |
| `v19.4.11` | 2026-12-10 | 22 | `disabledExtensions` 改为叠加语义（新增 `enabledExtensions`）；新增 `omp --from-agy` 导入 Antigravity CLI 会话 |
| `v19.5.0` | 2026-12-11 | 82 | 移除 `getSessionOwnersDir()`（改由 daemon 追踪）；`@mcp:` 重命名为 `@int:`；空闲压缩 `compaction.idleEnabled` 默认开启（>200K 且缓存变冷时）；移除 `StreamOptions.relocateDemotedReasoning` |
| `v19.5.1` | 2026-12-11 | 130 | **RPC `select` 工具审批新增 `approval: true`**；新增 `git://status`/`git://log`/`git://` diff 范围与 `read` `rev`（后于 19.6.0 移除）；新增 `coralbricks-subscription` |
| `v19.6.0` | 2026-12-13 | 175 | **新增 `ThinkingLevel.Persistent`（`persistent`）** 与 GPT-6.3 Astra；**修复树杀单会话进程误杀共享 `omp` daemon**；移除 `read` 的 `rev` 参数；`models.yml` 新增 `compat.uncachedInstructions`；切换模型改为立即生效、延迟至下轮压缩；保存的 bash trace 剥离敏感子进程 argv |
| `v19.6.1` | 2026-12-14 | 47 | `/modelpreset switch` 改为写入 `modelPreset`；移除 `out://` 与 `out.enabled`；新增 `ctx.ui.searchSelect`（RPC 回退为现有 dialog）；长会话 fork 与 Windows 恢复提速 |
| `v19.7.0` | 2026-12-15 | 157 | 移除 `provider.appendOnlyContext`（稳定 prompt/tools 成为默认，中途改动需 `/refresh` 立即生效）；`edit` 拒绝未知 `@@:` 头并增强模糊匹配保护；`live_start`/`live_connect` 的 `voice` 改为可选；扩展 `select` 选项支持 icon；精简冗余状态提示消息 |

---

## 3. P0 必改项详细规格（必须适配）

### P0-1：用户级技能发现目录重构（`v19.3.0` Breaking Change）

#### 1) 上游改动与源码实证
- **Release Notes（`v19.3.0` Breaking Changes）**：
  > "omp no longer imports other agents’ user configuration automatically. The first launch offers to migrate previously inherited settings to `~/.omp/agent`. Project discovery is limited to supported MCP servers, skills, commands, and `.claude/CLAUDE.md`; Gemini CLI, Copilot, Cursor, Windsurf, VS Code, and Cline configuration discovery was removed."
- **上游 `v19.7.0` 源码实证**：
  - `packages/coding-agent/src/discovery/claude.ts:7,98-111`：明确注释 *“Claude Code's user-level config (`~/.claude`) is not read.”*，扫描项目祖先目录时显式跳过 `current === ctx.home`。
  - `packages/coding-agent/src/discovery/codex.ts:8`：明确注释 *“Codex's user-level config (`~/.codex`) is not read.”*，仅扫描项目内 `<cwd>/.codex/skills`。
  - `packages/coding-agent/src/discovery/builtin.ts:320-359`：原生用户级技能位于：
    - `path.join(getAgentDir(), "skills")`（即 `~/.omp/agent/skills`，优先级 100）
    - `getManagedSkillsDir()`（即 `~/.omp/agent/managed-skills`，auto-learn 托管技能，优先级 5）
  - `packages/coding-agent/src/discovery/agents.ts:4-5,31`：仍同时在用户级与项目级扫描 `~/.agent/skills` 与 `~/.agents/skills`（优先级 70）。
  - `packages/coding-agent/src/discovery/` 删除了 `cline.ts`、`cursor.ts`、`gemini.ts`、`github.ts`、`vscode.ts`、`windsurf.ts`。

#### 2) OMP-UI 当前实现与故障表现
- 受影响位置：[electron/omp-skills.ts:31-39](file:///d:/code/OMP-UI/electron/omp-skills.ts#L31-L39)：
  ```ts
  function baseSkillRoots(): Array<{ root: string; provider?: string }> {
    const home = userHome();
    return [
      { root: path.join(home, '.agents', 'skills') },
      { root: path.join(home, '.claude', 'skills'), provider: 'claude' },
      { root: path.join(home, '.codex', 'skills'), provider: 'codex' },
    ];
  }
  ```
- 受影响位置：[electron/omp-skills.ts:196-201](file:///d:/code/OMP-UI/electron/omp-skills.ts#L196-L201) 与 [src/renderer/components/SkillsPanel.tsx:348](file:///d:/code/OMP-UI/src/renderer/components/SkillsPanel.tsx#L348)。
- **不适配的直接后果（双重漂移）**：
  1. **漏显真实生效技能**：用户升级 `omp >= 19.3.0` 并同意首次启动迁移后，技能被迁至 `~/.omp/agent/skills`（或使用 `/skills learned` 生成在 `~/.omp/agent/managed-skills`，或放在 `~/.agent/skills`）。OMP-UI 完全不扫这些目录 → 技能面板丢项/空白，也无法在 UI 中启停/卸载这些技能；
  2. **误显已失效技能**：仍留在 `~/.claude/skills`、`~/.codex/skills` 的技能会被 OMP-UI 显示为“已启用”，而 `omp 19.3.0+` 实际**绝不会加载**它们（即使 `config.yml` 里把 `claude`/`codex` 放进 `enabledProviders` 也不加载）。

#### 3) 适配设计建议
1. **扩充 `baseSkillRoots()`（按 omp 优先级从高到低排布）**：
   - `{ root: path.join(getAgentDir(), 'skills'), source: 'omp' }`（原生最高优先，与 `PI_CODING_AGENT_DIR` / `OMP_HOME` 对齐）
   - `{ root: path.join(home, '.agents', 'skills'), source: 'agents' }`
   - `{ root: path.join(home, '.agent', 'skills'), source: 'agent' }`
   - `{ root: path.join(getAgentDir(), 'managed-skills'), source: 'managed' }`（可选，标识为 auto-learn 技能）
   - 历史兼容目录 `~/.claude/skills`、`~/.codex/skills` 标记 `legacyUserProvider: true`（仅作只读/迁移提示或版本门控）。
2. **版本感知状态标注**：
   - 当探测到的 `omp` 版本 `>= 19.3.0` 时，对来自 `~/.claude/skills`、`~/.codex/skills` 的条目置 `providerDisabled: true`（或新增语义字段如 `legacyUnloaded: true`），在 `SkillsPanel.tsx` 中提示“omp 19.3+ 不再加载用户级 `~/.claude`/`~/.codex`，请迁移至 `~/.omp/agent/skills`”。
   - 若 `omp < 19.3.0`，维持既有 `enabledProviders`/`disabledProviders` 门控逻辑。
3. **同步 `uninstallSkill` 与单测**：
   - 确保 `findAllSkillDirs()` / 根目录白名单覆盖 `~/.omp/agent/skills` 与 `~/.agent/skills`；
   - 更新 [src/main/omp-skills.test.ts](file:///d:/code/OMP-UI/src/main/omp-skills.test.ts) 覆盖新根目录扫描、同名优先级、以及 `19.3+` 对 `~/.claude`/`~/.codex` 的未加载标记。

---

### P0-2：`ask` HTML 表单协议升级（`<booldeck>`/`<card>`、取消提交阻断、表格内嵌控件）

#### 1) 上游改动与源码实证
经核对 `v19.7.0` 上游 `packages/coding-agent/src/tools/html-form/parse.ts` 与 `packages/coding-agent/src/modes/rpc/rpc-mode.ts:1436-1479`：
1. **新增 `<booldeck>` / `<card>` 布尔卡片组（`v19.4.0`）**：
   - HTML 语法：
     ```html
     <booldeck yes="保留" no="删除">
       <card name="keep_cache" yes="是" no="否">
         <p>是否保留旧缓存？</p>
         <pre class="mermaid">graph LR; A-->B;</pre>
       </card>
     </booldeck>
     ```
   - RPC 响应契约（`rpc-mode.ts:1476-1482`）：
     - 每个 `<card name="...">` 的提交值**必须是布尔值 `true` 或 `false`**；
     - 跳过的卡片**不要写入 `data`**（省略该 key）；
     - 若提交字符串/其他类型，上游直接抛错：`Form card "<name>" must carry true or false`。
2. **取消提交时的校验阻断（`v19.2.0`）**：
   - `rpc-mode.ts` 已删除 `parseFormDialogResponse` 中的 `fieldError(field, value)` 校验，注释明确：*“Rules such as `required` or `pattern` are not checked: the form dialogs only flag them.”*
   - 用户可以留空 `required` 字段直接提交表单，从而用其他字段回复或部分作答。
3. **表格内嵌控件（`v19.4.8`）**：
   - `html-form/parse.ts:505-590` 支持在 `<table>` 单元格中放 `<input type="radio|checkbox|text">` 等表单控件，并结合行文/列头生成选项标签。
4. **新增展示元素**：
   - `<mark>` 高亮（`v19.4.1`）；
   - 内联 `<svg>`（`v19.4.0`/`v19.4.9`，含 `aria-label` 或 `<title>`）；
   - Mermaid 代码块 `<pre class="mermaid">` / `<pre><code class="language-mermaid">`（`v19.4.0`）。

#### 2) OMP-UI 当前实现与故障表现
- [src/shared/html-form-parser.ts:15-78](file:///d:/code/OMP-UI/src/shared/html-form-parser.ts#L15-L78)：
  - `FormFieldValue = string | number | string[]` 缺少 `boolean`（而 `src/shared/rpc-types.ts:298` 已声明了 `boolean`）。
  - `FormNode` 没有 `booldeck`/`card` 类型。
- [src/shared/html-form-parser.ts:536-543](file:///d:/code/OMP-UI/src/shared/html-form-parser.ts#L536-L543)：
  - `<booldeck>` 和 `<card>` 均落入未知标签兜底分支，被展平成纯文本段落；**没有任何是/否按钮或状态收集** → 当 `ask` 发出 `<booldeck>` 表单时，用户根本无法回答任何卡片问题，只能空提交或取消。
- [src/shared/html-form-parser.ts:450-468](file:///d:/code/OMP-UI/src/shared/html-form-parser.ts#L450-L468)：
  - `table` 分支仅对每个 `<th>`/`<td>` 调用 `collectText(c.children)`（而 `collectText` 主动跳过 `input`/`select`/`textarea`），**导致表格内的 radio/checkbox 控件被完全吞掉**！
- [src/renderer/components/PermissionModal.tsx:268,284,403](file:///d:/code/OMP-UI/src/renderer/components/PermissionModal.tsx#L268)：
  - `<form onSubmit={onSubmitForm}>` 未设置 `noValidate`，而 `<input required={node.required}>` / `<textarea required={node.required}>` 会触发 Chromium 原生阻断校验，导致用户无法按上游 `v19.2.0` 语义留空提交。

#### 3) 适配设计建议
1. **`html-form-parser.ts`**：
   - 扩展 `FormFieldValue = string | number | boolean | string[]`；
   - 新增 `FormNode` 分支：`{ kind: 'booldeck'; yes: string; no: string; cards: Array<{ name: string; yes: string; no: string; children: FormNode[] }> }`，按上游语义 `<card>` 内不解析表单控件、仅解析内容块；
   - `fieldMeta` 新增 `kind: 'boolcard'`；`initialValues` 中**不预填**卡片 key（默认未作答/跳过）；`serializeFormData` 仅当值为 `boolean` 时写入 `out[name]`；
   - `table` 分支先检查 `hasInteractiveDescendant(n.children)`：含控件时退化为按行提取标签 + 控件（或保留单元格控件节点），确保不再吞掉表格内嵌 radio/checkbox；
   - `<svg>` 不落入 `collectText` 产生乱码文本（保留安全纯文本占位 `[SVG: title]` 或严格白名单净化后展示）；`<pre class="mermaid">` 可标 `language: 'mermaid'`。
2. **`PermissionModal.tsx`**：
   - `<form noValidate onSubmit={onSubmitForm} ...>` 禁用浏览器原生阻断（对 `node.required` 改在 label 旁显示 `*` 提示即可）；
   - 为 `booldeck` 渲染逐张卡片（或列表卡片），每张提供三态按钮：`yes`（设 `true`）、`no`（设 `false`）、`跳过`（删除 key）。
3. **测试验证**：在 [src/shared/html-form-parser.test.ts](file:///d:/code/OMP-UI/src/shared/html-form-parser.test.ts) 补齐 `<booldeck>`（含自定义 `yes`/`no`、跳过、继承父 deck 属性）、表格内嵌 radio/checkbox、`required` 留空提交等单测。

---

## 4. P1 建议跟进项详细规格

### P1-1：新增思考等级 `'persistent'`（`v19.6.0`）

- **上游改动（源码实证 `packages/catalog/src/effort.ts:2-26`）**：
  - `Effort.Persistent = "persistent"`，加入 `THINKING_EFFORTS` 与 `CLI_THINKING_LEVELS`。用于支持长周期可续期推理的 Codex 模型（如 `gpt-6.3-astra`）。
  - 注意上游明确注释：`Persistent is never an inferred depth`（不可作为普通自动推断深度）。
- **受影响位置**：
  - [src/shared/rpc-types.ts:524](file:///d:/code/OMP-UI/src/shared/rpc-types.ts#L524)：`ThinkingLevel` 联合缺少 `'persistent'`。
  - [src/renderer/components/ThinkingPicker.tsx:7-16,70-71](file:///d:/code/OMP-UI/src/renderer/components/ThinkingPicker.tsx#L7-L16)：`LEVELS` 未列出 `'persistent'`；若模型 `thinking.efforts` 包含 `'persistent'`，菜单里点不到；若通过 `/effort persistent` 启用，按钮显示原始字符串 `persistent`。
  - [src/shared/model-thinking.ts:23](file:///d:/code/OMP-UI/src/shared/model-thinking.ts#L23) & [electron/main.ts:499](file:///d:/code/OMP-UI/electron/main.ts#L499)：`THINKING_LEVEL_ORDER` 与 `THINK_LEVELS` 仅含 `minimal..max`。
- **适配建议**：
  - `ThinkingLevel` 追加 `'persistent'`；
  - `ThinkingPicker.tsx` `LEVELS` 追加 `{ value: 'persistent', label: '持久 (∞)', desc: '超长周期深度思考（仅支持模型）' }`，且 **`isSupported('persistent')` 必须要求 `Boolean(supported?.includes('persistent'))`**（绝不在 `supported` 缺失时默认开放）；
  - `model-thinking.ts` 保留 `THINKING_LEVEL_ORDER`（`STANDARD_EFFORTS`）不变用于默认档位推断，仅在显式读取/透传上游 `efforts` 时允许识别 `'persistent'`。

---

### P1-2：RPC `select` 工具审批新增 `approval: true`（`v19.5.1`）与 `optionDetails` 对齐

- **上游改动（源码实证 `rpc-types.ts:843-863` & `rpc-mode.ts:1200-1237`）**：
  - `v19.5.1` 起，当工具权限审批回退到 `extension_ui_request { method: 'select' }` 时，帧中显式携带 `approval: true`（普通问答 select 省略该字段）。
  - 另外，`rpc-mode.ts:1208-1229` 发出的 `options` 永远是 `string[]`，而选项描述放在平行的 `optionDetails?: Array<{ description?: string }>` 数组中。
  - `v19.4.9` 起，所有工具审批提示都会在标题/内容中显式列出命令、路径、正则或查询目标；`v19.7.0` 扩展 `select` 支持可选 icon（仅 TUI/Tern，RPC wire 上仍为 `options: string[]` + `optionDetails`）。
- **受影响位置**：
  - [src/shared/rpc-types.ts:452-483](file:///d:/code/OMP-UI/src/shared/rpc-types.ts#L452-L483)：`RpcExtensionUIRequest` 缺少 `approval?: boolean` 与 `optionDetails?: Array<{ description?: string }>`。
  - [src/renderer/App.tsx:3041-3055](file:///d:/code/OMP-UI/src/renderer/App.tsx#L3041-L3055) `toUiRequest` 与 `UiRequest` 类型未透传 `approval` 和 `optionDetails`。
  - [src/renderer/components/PermissionModal.tsx:31-40,314-346](file:///d:/code/OMP-UI/src/renderer/components/PermissionModal.tsx#L31-L40)：只从 `o.description` 取描述（当 `options` 是 `string[]` 时恒为 `undefined`），未读 `req.optionDetails?.[idx]?.description`，也未对 `req.approval === true` 区分权限审批样式。
- **适配建议**：
  - 在 `RpcExtensionUIRequest` / `UiRequest` / `toUiRequest` 补齐 `approval?: boolean` 与 `optionDetails?: Array<{ description?: string }>`；
  - `PermissionModal.tsx`：`normOptions` 合并 `description: typeof o === 'string' ? req.optionDetails?.[idx]?.description : (o.description ?? req.optionDetails?.[idx]?.description)`；当 `req.approval === true` 时，默认标题改为“需要工具审批”、自动展开 `titleRest`（避免用户漏看具体命令/路径）并展示审批警示样式。

---

### P1-3：RPC 协议命令与字段契约对齐（含 4 处既有错配）

通过精确 diff `v19.1.1` 与 `v19.7.0` 的 `rpc-types.ts` 和 `rpc-mode.ts`，核对结果如下：

#### A. 本次版本跨度新增/变更的协议面（`v19.1.1` → `v19.7.0`）
1. **`switch_session`（`v19.4.2`）**：
   - 上游签名：`{ type: 'switch_session'; sessionPath?: string; sessionId?: string; provider?: string; modelId?: string }`（`sessionPath` 与 `sessionId` 二选一互斥）。
   - **修正误解**：尽管 `v19.4.2` Release Notes 写了 Breaking Change，但 `v19.7.0` 源码 `rpc-mode.ts:1095-1114` 仍兼容 `sessionPath`。
   - 建议：更新 [src/shared/rpc-types.ts:188-196](file:///d:/code/OMP-UI/src/shared/rpc-types.ts#L188-L196) 与 [src/renderer/rpc-client.ts:67-68](file:///d:/code/OMP-UI/src/renderer/rpc-client.ts#L67-L68) 支持可选 `sessionId`。
2. **`new_session` / `open_session`（`v19.4.2`）**：
   - `new_session` 新增 `sessionId?: string`（小写 UUID）；
   - `open_session` 新增 `sessionId?: string`（与 `sessionDir?: string` 组合或单独使用）。
3. **`clear_context`（`v19.3.0` / `v19.4.1`）**：
   - 新增命令 `{ type: 'clear_context' }` → `{ droppedCount: number }`（忙碌时返回 `code: 'session_busy'`）。
4. **`logout`（`v19.3.0` Breaking + `v19.4.1`）**：
   - 移除 `disconnect` 参数；响应新增 `signOutError?: string`（撤权失败但本地凭证已移除时的告警）。
5. **`btw`（`v19.4.3`）**：
   - 请求新增 `inject?: boolean`；`btw_record` 帧新增 `inject?: string`。
6. **`get_state`（`v19.4.8`）**：
   - 新增 `continueShortcuts: string[]`（控制单独输入 `.` / `c` 是否作为 continue 快捷命令）。
7. **`live_start` / `live_connect`（`v19.7.0`）**：
   - 响应中的 `voice` 变为可选（OMP-UI 未接入 live 语音，零影响）。

#### B. 核对源码顺带暴露的 4 处既有契约错配（强烈建议一并修复）
| 序号 | 命令 / 帧 | 本仓库当前写法（位置） | 上游 `v19.1.1` & `v19.7.0` 真实契约 | 当前影响 |
|---|---|---|---|---|
| **B1** | **`btw` / `btw_cancel` / `btw_delta`** | `rpc-client.ts:106-113` 发 `{ type:'btw', message, topicId, images }`；`App.tsx:1137` **实际调用**；`store.ts:2445` 读 `frame.topicId` | `rpc-types.ts:193,741-753` 要求 `{ type:'btw', question, recordId?, inject? }`；`btw_cancel` 要求 `{ recordId? }`；`btw_delta` 发 `recordId`（非 `topicId`）；响应 `data` 是 `{ record }`（非 `{ answer }`） | **⚠️ 活跃调用点故障**：`/btw <问题>` 实际发出的 `message` 字段与上游 `command.question` 不匹配，`btw_delta` 的 `recordId` 也未对齐 |
| **B2** | `open_session` | `rpc-client.ts:69-70` & `rpc-types.ts:198-203` 发 `{ sessionPath }` | 上游只接受 `{ sessionDir?, sessionId?, provider?, modelId? }`，**无 `sessionPath`** | 潜伏死代码，接线必报 `sessionDir or sessionId is required` |
| **B3** | `login` / `get_logout_accounts` / `logout` | `rpc-client.ts:72-77` & `rpc-types.ts:210-219` 发 `{ provider, accountId }` | 上游要求 `login: { providerId }`、`get_logout_accounts: { providerId }`、`logout: { providerId, credentialId: number }` | 潜伏死代码，接线必报错 |
| **B4** | `set_todos` | `rpc-client.ts:115` 发 `{ type:'set_todos', todos }` | 上游要求 `{ type:'set_todos', phases }`（与既有 `OMP-UPDATE-IA.MD` 一致） | 潜伏死代码，接线必报错 |

---

### P1-4：RPC I/O 边界与背压机制强化（`v19.4.0` / `v19.4.1` / `v19.4.3` / `v19.4.4` / `v19.4.8`）

- **上游改动（源码实证 `rpc-input.ts:45-105` & `rpc-output.ts:6-91`）**：
  1. **stdin 硬上限（`v19.4.0`/`v19.4.1`）**：单条 JSON 命令超过 `64 MiB`（`MAX_RPC_REASSEMBLED_BYTES`）或包含非法 UTF-8 序列时，上游直接返回无 `id` 的 parse error（`Failed to parse command: line is over the ...-byte cap` / `line is not valid UTF-8`）并丢弃该行。
  2. **stdout 背压 delta 合并（`v19.4.3`）**：当宿主读取变慢时，`RpcOutputWriter.writeDelta` 会把同一 `messageId`（或子代理 `id`）的连续 `text_delta`/`thinking_delta`/`toolcall_delta` 合并为单帧（拼接 `delta`，保留最新快照），避免临时磁盘 spool 膨胀到数十 GB。
  3. **stdout spool 封顶与关闭超时（`v19.4.4`）**：未读输出磁盘 spool 上限 `128 MiB`；关闭排空停滞超过 `30s` 放弃排空并以退出码 `1` 退出。
  4. **Unicode 行分隔符转义（`v19.4.8`）**：所有输出行统一经 `stringifyJsonLine` 转义 `U+2028`/`U+2029`，防止行解析器误断帧。
- **OMP-UI 受影响位置**：
  - [electron/omp-process.ts:424-436](file:///d:/code/OMP-UI/electron/omp-process.ts#L424-L436) `write()`：
    - 若用户单次粘贴多张高清大图（内联 base64 `RpcImage[]`）序列化后超过 `64 MiB`，omp 会拒收且返回无 `id` 错误帧 → `FrameRouter` 无法匹配该请求的 `pending`，会傻等到 5 分钟超时！
    - 建议：在 `write()` 前检查 `Buffer.byteLength(payload, 'utf8')`（例如设置 48–60 MiB 安全阈值，低于上游 64 MiB），超限时**立即同步/快速抛可读错误**，避免挂起 `FrameRouter`；同时清理字符串中的孤立 UTF-16 代理字符（lone surrogates）以防触发严格 UTF-8 拒收。
  - [electron/omp-process.ts:384-419](file:///d:/code/OMP-UI/electron/omp-process.ts#L384-L419)：
    - `exit`→`close` 1 秒兜底与上游 30s 排空上限不冲突（正常情况下读端通畅，排空毫秒级完成）；若发生退出码 `1` 且 stderr 含 spool/output 错误，可在日志提示中区分“输出背压/排空失败”与“环境缺失”。
  - [src/renderer/store.ts:2213-2236](file:///d:/code/OMP-UI/src/renderer/store.ts#L2213-L2236)：
    - OMP-UI 已在 `App.tsx:800` 开启 `{ messageUpdates: 'delta' }`，天然受益于 `v19.4.3` 的 delta 合并与 `v19.4.8` 的行分隔符转义；建议在 `store.test.ts` 补一条“多 token 合并后单次 `delta` 含换行/多段文本”的回归用例确认无假设单字符 delta。

---

### P1-5：系统提示词覆写模板改为严格 Jinja2（`v19.4.0` Breaking / `v19.4.7` / `v19.7.0`）

- **上游改动**：
  - `v19.4.0` Breaking Change：`SYSTEM.md`、`APPEND_SYSTEM.md` 及命令模板由 Handlebars 切换为**严格 Jinja2 子集**（`{% if %}`、`{% for %}`、`{{ value | filter }}`）；移除 `{{{ }}}`、partials 与 Handlebars helpers；引用未定义变量直接抛错。普通 Markdown 文本与 `{{ variable }}` / `$1` 仍可用。
  - `v19.4.7`：`SYSTEM.md`、`APPEND_SYSTEM.md` 与文件型 `--append-system-prompt` 正确展开 `@path` 文件导入；字面量 `--append-system-prompt` 文本不展开（OMP-UI 通过 `--append-system-prompt <text>` 传字面量，安全不受影响）。
  - `v19.7.0`：会话中修改指令/规则/技能/MCP/设置时，默认延迟至下次上下文刷新以保护 Prompt Cache，可用 `/refresh` 立即生效；OMP-UI 在 `ProjectSettingsModal.tsx:88-99` 保存后主动 release 进程并在下次发消息重拉，行为仍能立即生效。
- **受影响位置**：
  - [src/renderer/components/ProjectSettingsModal.tsx:22-44](file:///d:/code/OMP-UI/src/renderer/components/ProjectSettingsModal.tsx#L22-L44)（编辑 `.omp/SYSTEM.md`、`APPEND_SYSTEM.md`、`RULES.md`）
  - [src/renderer/components/SettingsContext.tsx:17-32](file:///d:/code/OMP-UI/src/renderer/components/SettingsContext.tsx#L17-L32)（编辑 `~/.omp/agent/AGENTS.md`、`RULES.md`）
- **适配建议**：
  - 在 `SYSTEM.md` / `APPEND_SYSTEM.md` 描述文案中补充说明：*“omp 19.4+ 模板语法已切换为 Jinja2（`{% if %}` / `{{ var }}`），不再支持 Handlebars `{{#if}}` / `{{{ }}}`，并支持 `@path` 引用文件”*，降低用户迁移踩坑概率。

---

### P1-6：`models.yml` 新字段与 Provider 预设校准（`v19.2.0` → `v19.7.0`）

- **上游改动**：
  1. **Provider 增删与拆分**：
     - `v19.3.0` 移除 `google-antigravity`、`google-gemini-cli`；
     - `v19.3.0` `moonshot` 仅认 `MOONSHOT_API_KEY`；`KIMI_API_KEY` 归中国区 `kimi-code`；新增海外区 `kimi-code-global`（`KIMI_CODE_GLOBAL_API_KEY`）；
     - 新增内置 Provider：`google-ai-ultra`（`v19.4.10`）、`arkanecloud` / `refuseless`（`v19.3.0`）、`verda`（`v19.4.0`）、`coralbricks-subscription`（`v19.5.1`）；新增 `MiniMax-M4`（`v19.4.3`）、`GPT-6.3 Astra`（`v19.6.0`）；`v19.4.4` / `v19.6.0` 清理了 Copilot/Cloudflare/OpenRouter 退场模型。
  2. **`models.yml` Schema 扩展**：
     - `providers.<id>.type`（`v19.4.2`）：支持指定推理引擎或网关类型（`vllm`、`sglang`、`tensorrt-llm`、`dynamo`、`lmdeploy`、`mlx-lm`、`mistral.rs`、`tabbyapi`、`koboldcpp`、`localai`、`xinference`、`llama.cpp`、`lm-studio`、`ollama`、`litellm`、`openrouter`），指定后 `api` 默认为 `openai-completions` 并自动套用对应引擎的思考开关方言；
     - `discovery.type: 'openrouter'`（`v19.2.0`）；
     - `fallbackImageCountBudget?: number | 'off'`（`v19.4.5`）；
     - 顶层 `providerIcons?: Record<string, string>`（`v19.4.0`）；
     - `compat` 新增：`thinkingFormat`（新增 `kimi`、`chat-template`）、`reasoningDisableMode`、`supportsNoneToolChoice`（`v19.4.3`）、`neutralizeDeepseekSpecialTokens`（`v19.3.0`）、`promptCacheSessionHeader`/`sessionHeader`（`v19.4.1`）、`uncachedInstructions`（`v19.6.0`）；
     - 语音模型字段 `voice`、`speechFormats`（`v19.3.0`）；
     - `v19.4.8` 单条 `models.yml` 配置错误不再整文件作废（仅跳过坏条目并提示）。
- **OMP-UI 当前兼容性评估**：
  - ✅ **写盘安全**：[electron/omp-config.ts:104-136](file:///d:/code/OMP-UI/electron/omp-config.ts#L104-L136) 使用 YAML Document `setIn(['providers', id], ...)`，天然保留顶层 `providerIcons` 等未知顶层键；[src/renderer/components/AddModelModal.tsx:281-322](file:///d:/code/OMP-UI/src/renderer/components/AddModelModal.tsx#L281-L322) 使用 `{ ...prevExtra, ...prev }` 透传未知字段，编辑保存不会抹掉 `type`、`compat.*`、`fallbackImageCountBudget` 或 `discovery.type: 'openrouter'`。
  - ⚠️ **建议补充**：
    1. [src/shared/ipc-channels.ts:575-607](file:///d:/code/OMP-UI/src/shared/ipc-channels.ts#L575-L607)：在 `OmpProviderConfig` 显式补声明 `type?: string`、`fallbackImageCountBudget?: number | 'off'`，在 `OmpModelsConfig` 补声明 `providerIcons?: Record<string, string>`；
    2. [src/renderer/components/AddModelModal.tsx:48-119](file:///d:/code/OMP-UI/src/renderer/components/AddModelModal.tsx#L48-L119)：
       - 将 `moonshot` 预设名由 `Moonshot / Kimi` 明确为 `Moonshot Open Platform`（避免与 `kimi-code`/`kimi-code-global` 混淆），并补充 `kimi-code` / `kimi-code-global` / `sglang` 等常用预设；
       - 本地/自托管弹窗可可选暴露 `type`（推理引擎类型）下拉框，解决用户自建 vLLM/SGLang 思考关不掉的问题（`v19.4.2` 刚专门治理了此痛点）。

---

## 5. P2 值得接入的新能力与上游红利

### 5.1 值得按需接入的新能力

| 编号 | 上游能力（版本） | 接入价值与建议位置 |
|---|---|---|
| **P2-1** | **`clear_context` RPC 命令**（`v19.3.0`/`v19.4.1`） | 不新建会话文件、不丢失历史滚动记录即可清空模型上下文（返回 `{ droppedCount }`）。可在 `rpc-client.ts` 补 `clearContext(sp)` 并在输入框/顶栏提供“清空上下文”按钮。 |
| **P2-2** | **`--session-id` 与 `new_session/open_session({ sessionId })`**（`v19.4.2`） | 允许宿主预分配小写 UUID 作为会话 ID。长期可大幅简化 OMP-UI 现有的 `__new_<uuid>` 临时 key → `adoptRealSessionId` → `renameKey` 复杂迁移链路。 |
| **P2-3** | **`ThinkingContent.duration`（ms）**（`v19.4.1`） | 流式与落盘的 `thinking` 内容块现均携带毫秒耗时，可在 `rpc-types.ts:25-28` 补 `duration?: number`，在思考折叠头展示“已思考 4.2s”。 |
| **P2-4** | **`advisor_catchup_start` / `advisor_catchup_end` 事件**（`v19.4.10`） | 轮次边界等待 Advisor 审阅时发出，可在 `store.ts` 监听并展示“Advisor 审阅中（<names>）…”，消除看似卡顿的空白等待。 |
| **P2-5** | **`btw` `inject` 选项**（`v19.4.3`） | 修复 `/btw` 字段契约（见 P1-3 B1）后，可支持勾选“将结论注入主对话”，接收 `btw_record.inject` 并一键填入/发送 steer。 |
| **P2-6** | **`--skill <path>`（`v19.4.7`）与 `--agent-name <name>`（`v19.4.3`）** | 可支持按工作空间临时挂载项目外技能目录，或为不同本地桥/自动化角色指定 `agents` 规则作用域名称。 |
| **P2-7** | **`get_state.continueShortcuts`**（`v19.4.8`） | 若后续在 UI 支持 `.` / `c` 快捷续跑，应按 `get_state.continueShortcuts` 决定是否触发 `resume` 而非写死。 |
| **P2-8** | **子代理外部扩展代理管控**（`v19.4.9`） | 扩展通过 `ctx.startAgent()` 注册的外部代理现已完整接入 RPC `steer_subagent`/`cancel_subagent`/`get_subagents`；若后续将 `JobPanel` 升级至原生子代理 RPC，可自动兼容外部代理。 |

### 5.2 零改动直接享受的上游红利（尤其是 Windows 平台）

- **进程树清理安全性大提升（`v19.6.0`）**：修复了在会树杀子进程的宿主（如 OMP-UI 的 `killProcessTree` → `taskkill /PID <pid> /T /F`）关闭单个会话时误杀共享 `omp` daemon 进而影响其他在线会话的问题（#22618），且 daemon 断连时不再抛 `Session lease daemon connection was lost`。
- **Windows 路径与运行稳定性**：
  - `v19.4.1`：Windows 8.3 短路径规范化（会话不再拆散到两个目录）；
  - `v19.4.2`：Windows 可执行文件与原生 addon 带 Authenticode 时间戳签名（减少杀毒软件误报）；Python 发现跳过 MS Store 占位别名；`edit` 自动规范化 CRLF；
  - `v19.4.3`：`bash` 工具路径解析对齐 Git Bash（`JAVA_HOME`/`/usr/bin/env`/`/tmp`）；
  - `v19.4.5`：剥离 `\\?\` 扩展路径前缀；修复双 Eval 并发启动 touch-hook 死锁；
  - `v19.4.6` / `v19.6.1` / `v19.7.0`：Windows 大会话恢复速度显著提升；
  - `v19.4.8`：Windows `rm` 自动清除只读属性；
  - `v19.4.9`：`bash` 中 `python` 毫秒级预热启动；
  - `v19.6.0`：`omp plugin marketplace` 重试规避 Windows 杀毒文件锁 `EPERM`。
- **RPC 稳定性与省费**：
  - `v19.4.3`：慢读者背压 delta 合并，避免磁盘 spool 爆涨；
  - `v19.4.8`：`prompt_result` 丢弃/超预算（`cost_cap`）精确归因，`session_settled` 闭环，`U+2028`/`U+2029` 转义；
  - `v19.4.9`：RPC 模式下不再为后台任务小部件空耗模型请求；
  - `v19.4.7` / `v19.4.10`：修复长会话工具卡、bash 结果与压缩导致的内存持续增长。

---

## 6. 已核验不受影响的变更清单（防重复排查）

审阅 Agent 无需对以下上游 Breaking Changes / Removals 做额外适配（已逐项检索本仓库代码确认无依赖）：

1. **CLI 启动参数全部兼容**：经核对 `v19.7.0` `cli/args.ts` & `cli/flag-tables.ts`，OMP-UI 在 `electron/omp-process.ts:263-282` 使用的 `--mode rpc-ui`、`--approval-mode`、`--no-session`、`-r`、`--restore`、`-c`、`--model`、`--append-system-prompt`、`--hook` 全部保留且语义不变；OMP-UI 未传 `--no-tools`，不受 `v19.2.0` `--no-tools` 隔离收紧影响。
2. **`--hook` 包装器兼容 `v19.2.0`**：OMP-UI 在 `electron/main.ts:1376-1379` 生成的多单元过滤包装文件仅做 `export default function (pi: any) { __mod[n](pi); }`，不依赖 `pi-tui`；但用户自行导入的旧版第三方 `.ts` 钩子若直接 import `pi-tui` 或调用 `ctx.ui.setEditorComponent`/`describeCall`，需用户按上游文档自行迁移。
3. **会话 JSONL 磁盘格式向后兼容**：经 diff `v19.1.1` → `v19.7.0` 的 `session-entries.ts`，`type: 'session'` 头、`type: 'message'`、`customType: 'tool_execution_start'` / `'session_exit'` 结构未变。新增头字段（`forkTrigger`/`forkedAt`/`branchOf`/`forkBaseline`）与新 entry 类型（`model_preset`/`sampling_change`/`committed-head`/`tan-fork-boundary`）会被 `src/main/session-store.ts` 安全忽略。
4. **`ctx.ui.searchSelect`（`v19.6.1`/`v19.7.0`）**：经查 `v19.7.0` `rpc-mode.ts`，未新增新的 `extension_ui_request.method`，在 RPC 上自动回退为现有的 `input`/`select` 对话框，OMP-UI 无需新增 method 处理器（且 `App.tsx:3036` 已有未知 method 兜底）。
5. **配置路径解析环境变量**：经查 `v19.7.0` `packages/utils/src/dirs.ts`，`PI_CODING_AGENT_DIR` 与 `~/.omp/agent` 规则不变（另：若未来需支持 `PI_CONFIG_DIR` 或 `OMP_PROFILE` / `PI_PROFILE` 多 profile 切换，再在 `src/shared/omp-paths.ts` 扩展即可，当前非阻塞）。
6. **移除的内部导出与非 GUI 配置项**：
   - `getSessionOwnersDir()`（`v19.5.0`）、`getToolsDir()`（`v19.3.0`）、`@oh-my-pi/pi-utils/xml`（`v19.4.10`）、`pi-natives`/`pi-tui`/`pi-wire`/`pi-agent-core`/`snapcompact` 内部 API；
   - `bash.reapBackground` / `async.enabled` / `bash.autoBackground.*` / `eval.autoBackground.*`（`v19.4.10`）、`encourageEdits`（`v19.4.9`）、`images.autoResize`（`v19.4.2`）、`display.hideToolActivity`（`v19.3.0`）、`out://` & `out.enabled`（`v19.6.1`）、`provider.appendOnlyContext`（`v19.7.0`）、`providers.fetch: native|trafilatura|lynx`（`v19.3.0`）；
   - 工具参数调整：`bash` 移除 `cwd`/`async`、`read` 移除 `rev`、`edit` 拒绝未知 `@@:` 头、`@mcp:` → `@int:`、`/fast` & `/slow` 命令行语法（OMP-UI 状态栏走 RPC `set_fast_mode`/`set_slow_mode`，不拼斜杠命令）；
   - `task.maxRecursionDepth` 默认改为 `1`（`v19.4.0`）、`compaction.idleEnabled` 默认开启（`v19.5.0`）。

---

## 7. 给执行 Agent 的审阅与实施清单

若决定启动适配迭代，建议按以下顺序拆分为独立可验的变更单元（每步改完后同步按项目规则递增 `package.json` / `package-lock.json` 修订号并跑 `npm run typecheck` + `npm test`）：

- [ ] **阶段 1（P0 正确性修复）**
  1. **技能发现对齐 `19.3.0+`**：改 `electron/omp-skills.ts`、`src/renderer/components/SkillsPanel.tsx`、`src/main/omp-skills.test.ts`（加入 `~/.omp/agent/skills`、`~/.agent/skills`、可选 `managed-skills`；对 `omp >= 19.3.0` 标注 `~/.claude`/`~/.codex` 为未加载旧目录）。
  2. **`ask` HTML 表单协议升级**：改 `src/shared/html-form-parser.ts`、`src/renderer/components/PermissionModal.tsx`、`src/shared/html-form-parser.test.ts`（支持 `<booldeck>`/`<card>` boolean 三态提交、`<form noValidate>` 解除原生阻断校验、修复 `<table>` 吞控件问题）。
- [ ] **阶段 2（P1 协议与体验对齐）**
  3. **思考等级 `'persistent'`**：改 `src/shared/rpc-types.ts`、`src/shared/model-thinking.ts`、`src/renderer/components/ThinkingPicker.tsx`、`electron/main.ts` 及对应单测。
  4. **RPC `select` 审批标识与 `optionDetails`**：改 `src/shared/rpc-types.ts`、`src/renderer/App.tsx`、`src/renderer/components/PermissionModal.tsx`。
  5. **RPC 契约修复（重点修 `/btw` 活跃调用）**：修复 `rpc-client.ts` / `rpc-types.ts` / `App.tsx` / `store.ts` 中 `btw`（`question`/`recordId`/`inject`）、`open_session`（`sessionDir`/`sessionId`）、`switch_session`（补 `sessionId`）、`new_session`（补 `sessionId`）、`logout`/`login`（`providerId`/`credentialId`/`signOutError`）、`set_todos`（`phases`）、`clear_context`、`get_state.continueShortcuts`。
  6. **RPC stdin 防护 + 模板/Provider 校准**：`electron/omp-process.ts` 加 64 MiB 前置大小保护与孤立代理清理；`ProjectSettingsModal.tsx` 补 Jinja2 提示；`ipc-channels.ts` & `AddModelModal.tsx` 补 `models.yml` 新字段类型与预设。
- [ ] **阶段 3（实机探针回归 — 需安装 `omp 19.7.0` 后执行）**
  - 用 `omp --mode rpc-ui --approval-mode always-ask` 验证：
    1. `get_state` 返回含 `continueShortcuts`；
    2. `btw` 用 `{ question, recordId?, inject? }` 正常流式返回 `btw_delta` / `btw_record`；
    3. 触发工具审批 `select` 确认收到 `approval: true` 与 `optionDetails`；
    4. 触发含 `<booldeck>` 与 `required` 字段的 `ask` 表单，确认留空提交与 boolean 卡片提交均返回 `success: true`；
    5. 在 `~/.omp/agent/skills` 与 `~/.claude/skills` 各放一个测试技能，确认技能面板展示与 `omp 19.7.0` 实际加载完全一致。

---

## 8. Review 意见（独立核对，2026-12-17）

核对方式：`v19.1.1` / `v19.6.1` / `v19.7.0` 三个 tag 的 `packages/coding-agent/src/modes/rpc/**`、`cli/args.ts`、`main.ts`、`extensibility/settings.ts`、`discovery/**`、`utils/dirs.ts`、`tools/html-form/parse.ts`、`packages/ai/src/types.ts` 逐文件 diff；本机 `omp/19.6.1` 实机探针；本仓库相关文件逐行读取。**本节仅为审阅意见，未改动任何业务代码或配置。**

### 8.1 结论一致的部分（已独立复核通过）

| 文档结论 | 复核证据 |
|---|---|
| 元信息 3,283 条 / 82 Breaking / 14 Removed / 20 正式版 + 1 canary | 独立重算 Release Notes：v19.1.1 之后 v19 区间 21 个 release，bullet 3283、Breaking 段 82、Removed 段 14 —— 完全吻合 |
| `switch_session` 仍兼容 `sessionPath` | 19.4.1 `sessionPath: string`（必填）→ 19.4.2 起 `sessionPath?` + `sessionId?`；`rpc-mode.ts:1113` 报错文案 `sessionPath or sessionId is required` |
| `~/.claude`/`~/.codex` 用户级不再加载 | 19.1.1 `claude.ts:198` 有 `getUserClaude(...)` 用户级扫描；19.2.1 / 19.3.0 已删；19.7.0 `settings.ts` 中 `cfgSkillsEnableClaudeUser` / `EnableCodexUser` 均不存在，只剩 `enableClaudeProject` |
| 移除 6 个发现器 | tree diff：cline / cursor / gemini / github / vscode / windsurf |
| `required`/`pattern` 不再阻断提交 | 19.1.1 `parseFormDialogResponse` 有 `fieldError(field, value)` → throw；19.2.0 起删除 |
| booldeck 契约（boolean、跳过省略 key、非 boolean 抛错） | 19.7.0 `rpc-mode.ts` 逐字一致；names 白名单已加入 `form.cards` |
| `approval: true` 为 19.5.1 新增、`optionDetails` 为既有 | 19.1.1 `SelectUiRequest` 无 `approval?`、有 `optionDetails?`；19.7.0 `wire/frames.ts:186` 有 `approval?` |
| `persistent` 为 19.6.0 新增 | wire `ThinkingLevel`：19.1.1 无、19.6.1 / 19.7.0 有 |
| stdin 64 MiB / spool 128 MiB | `rpc-frame.ts:8` `64 * 1024 * 1024`；`rpc-output.ts:8` `128 * 1024 * 1024` |
| 超限帧导致 FrameRouter 挂 5 分钟 | `rpc-mode.ts:2098` `error(undefined, "parse", …)` → id 为 `undefined` → `frame-router.ts:82` 落 `[unmatched-response]`；`frame-router.ts:8` `DEFAULT_TIMEOUT_MS = 5 * 60 * 1000` |
| §6.3 会话 JSONL 未知 entry 被安全忽略 | `session-store.ts` 只匹配 `session` / `message` / `custom`+两个 customType，其余落 `catch` |
| §6.4 RPC 无 `searchSelect` method | 19.7.0 wire 仍是 13 个 method，`rpc-mode.ts` 全文无 `searchSelect` |
| `models.yml` 写盘不丢顶层键 | `omp-config.ts:134` `doc.setIn(['providers', id], …)` 只替换该节点 |

### 8.2 分歧：文档中的错误

**D1（最严重）§0.1 与 §6.1 把 `--restore` 判为「向后兼容」，实际在 RPC 模式下 100% 失败。**

`cli/args.ts:98`（19.7.0）/ `:161`（19.1.1）`validateRestoreLaunch` 在 `!interactive` 时抛错，而 `main.ts:1900`（19.1.1 为 `:1982`）的判定是 `!print && !autoPrint && parsedArgs.mode === undefined` —— 带 `--mode` 必然非交互。本机实机探针（omp 19.6.1）：

```
$ omp --mode rpc-ui --restore __no_such_session__
Error: --restore requires an interactive terminal (not --print or --mode).
$ omp --mode rpc-ui -r __no_such_session__
Error: Session "__no_such_session__" not found.        # -r 正常进到会话解析
```

本仓库 `electron/omp-process.ts:263` 固定 `--mode rpc-ui`，`:267` 在 `opts.restore` 时发 `--restore`；调用点 `src/renderer/App.tsx:1235`（「恢复中断回合」toast 按钮，`:2590`）与 `electron/agent-mcp-bridge.ts` 的 `omp_open_session {restore:true}`。即崩溃恢复功能在 19.1.1 与 19.7.0 上都必然启动失败。这不是本次回归，但文档给它开了「兼容」通行证，执行 Agent 会直接跳过。

**D2 P0-2 版本归属错误：表格内嵌控件是 `v19.2.0`，不是 `v19.4.8`。** `html-form/parse.ts` 的 `CONTROL_SELECTOR` / “A table of controls” 分支在 19.2.0 已存在（19.1.1 无），19.4.8 只是修行标签。booldeck 才是 19.4.0（文档此处正确）。影响：表格吞控件的 bug 从 19.2.0 起就存在。

**D3 P1-3 A4 版本错误 + 一条不存在的变更。** `signOutError` 首次出现在 **v19.3.0**（19.2.1 无），不是 19.4.1；且 `logout` 在 19.1.1 / 19.2.1 / 19.3.0 的 `rpc-types.ts` 中**从来没有 `disconnect` 参数** —— 「移除 disconnect」不是 RPC 面变更。

**D4 P1-6 的「写盘安全」机制说反了。** 结论（未知字段不丢）成立，但理由不是 `extra`：全仓无任何 `extra` 赋值点（只有 `AddModelModal.tsx:282,306` 与 `model-merge.ts:29` 三处解构读取），`omp-config.ts:117` 的 `cfg.extra` 恒为 `undefined`。真正原因是 `readModelsConfig`（`omp-config.ts:58`）直接返回 `doc.toJS()` 原始对象，未知键作为 own property 被 `{...prev}` 原样带回。照原样写进 PR 描述会误导后续维护者。

**D5 P1-4 的「清理孤立代理字符」是无效防御。** `JSON.stringify`（ES2019 well-formed）已把 lone surrogate 输出为 `\udXXX` 转义，写到 stdin 的字节恒为合法 UTF-8；`rpc-input.ts:62` 的 UTF-8 拒收路径在 JS 字符串来源下不可触发。唯一真实触发条件是 64 MiB 体积上限。

**D6 P2-3 的建议会写出死代码。** `ThinkingContent.duration` 只存在于 `packages/ai/src/types.ts`（19.4.1 起）；**RPC wire 的 `ThinkingContent`（`wire/rpc-wire.generated.ts`）在 19.7.0 仍只有 `type / thinking / thinkingSignature / itemId / narration`，无 `duration`**，wire 上唯一的 `duration?: number` 在 assistant 消息信封上、19.1.1 就有。GUI 拿不到思考耗时，`rpc-types.ts` 加字段无用。

**D7 §0.2「被浏览器校验卡死」过强。** `PermissionModal.tsx:403` 确无 `noValidate`、`:268,284` 确有 `required={node.required}`，但效果是「用户想留空提交时被浏览器拦」，不是卡死。P0-2 正文措辞（「无法按上游 v19.2.0 语义留空提交」）准确，TL;DR 应同步。

### 8.3 遗漏（有活跃调用点，文档未覆盖）

**M1 `remove_queued_message` 字段错配 —— 有活跃调用点，队列 chip 的 × 一直无效。** `rpc-client.ts:60-63` 发 `{queue, index}`；上游 19.1.1 与 19.7.0 均为 `{message: string, queue}`（`rpc-types.ts:59`），`rpc-mode.ts:2432` 直接 `error(..., "message must be a string")`。调用点 `src/renderer/components/InputBox.tsx:382`。

**M2 `export_html` 字段错配 —— 有活跃调用点，静默导出到错误路径。** `rpc-client.ts:94` 发 `{path}`；上游读 `command.outputPath`（`rpc-types.ts:152`、`rpc-mode.ts:3128`）。调用点 `src/renderer/App.tsx:2119`：用户在另存对话框选好路径，omp 忽略它，按 `export/html/index.ts:280-281` 的默认名写到 cwd，**不报错**。

**M3 `btw` 的失败面比 B1 描述的更大。** 除 `message`→`question`、`topicId`→`recordId` 外：(a) 上游 `btw` 无 `images` 参数（19.1.1 / 19.7.0 均为 `{question, recordId?, inject?}`），GUI 发的 `images` 被静默丢弃；(b) 实际报错来自 `rpc-btw.ts` `ask()` 的 `btw requires a non-empty question`；(c) 修好命令后 `store.ts:2445` 仍读 `frame.topicId`（wire 发 `recordId`）、`store.ts:2465-2466` 仍读 `frame.answer` / `frame.question`（wire 发 `record: RpcBtwHistoryRecord`），面板依旧空白 —— 文档 B1 只提了命令层与 `data:{record}`，没提渲染层这两处。

**M4 `get_logout_accounts` 缺必填参数。** B3 把三者并列为「发 `{provider, accountId}`」，实际 `rpc-client.ts:74-75` 发的是**无参数** `{type:'get_logout_accounts'}`，上游要求 `providerId: string`（`rpc-types.ts:178`）。

**M5 `enabledProviders` 在 19.3.0+ 已是死键，但 GUI 仍据此判定「源未启用」。** 19.7.0 `extensibility/settings.ts` 无 `enabledProviders` 注册项，`capability/index.ts:26,189` 只读 `cfgDisabledExtensions`；该键仅在 `foreign-config-migration.ts:243` 作为历史迁移输入。`electron/omp-skills.ts:72,98` 仍读顶层 `enabledProviders`，`:196-201` `isProviderDisabled` 用它当白名单 —— 用户 config.yml 里残留旧键时，GUI 会把 `~/.agents/skills` 的技能错标为「源未启用」。

**M6 `OMP_PROFILE` / `PI_PROFILE` / `PI_CONFIG_DIR` 造成的目录错位（既有，非回归）。** 文档 §6.5 说「当前非阻塞」，但 `utils/dirs.ts:132,147`（19.1.1 与 19.7.0 完全一致）在设了 profile 时把 agent 目录解析为 `~/.omp/profiles/<name>/agent`；`src/shared/omp-paths.ts:17-26` `ompAgentDir()` 只认 `PI_CODING_AGENT_DIR` + `OMP_HOME`。用户用 `OMP_PROFILE=work` 跑 omp 时，GUI 的会话扫描、技能面板、models.yml 全部指向另一个目录。

**M7 `ThinkingLevel` 还缺 `'inherit'`（既有）。** wire 的 `ThinkingLevel` 自 19.1.1 起就含 `"inherit"`，`get_state.thinkingLevel` 可返回它；GUI 的 `src/shared/rpc-types.ts` `ThinkingLevel` 与 `ThinkingPicker.tsx:7-16` `LEVELS` 都没有。与 `persistent` 同一类显示问题，文档只提了后者。

### 8.4 优先级建议（与文档不同之处）

1. 把 **D1（`--restore` 在 RPC 下必然失败）** 从「已兼容」改列为独立缺陷项 —— 它是唯一让一个可见 UI 按钮（「恢复中断回合」）100% 失效的问题，且与版本无关。
2. **M1 / M2 提到与 B1 同级**（都是「有活跃调用点 + 静默错误」），其中 M2 无任何报错，危害高于 B1。
3. P0-1 拆成两半：`~/.claude` / `~/.codex` 用户级停载是 19.3.0 回归；`~/.omp/agent/skills` 从未被扫描是**既有缺口**（19.1.1 `discovery/builtin.ts:326` 已是原生用户技能目录）。文档矩阵整行标「是（Breaking）」会让执行 Agent 以为整个问题都是升级引入的。
4. P1-6 维持 P1（只补类型声明与预设），但把 D4 的机制描述改掉。
5. §7 阶段 3 第 5 项（`~/.omp/agent/skills` 与 `~/.claude/skills` 各放一个技能对比）在修复前无法执行（面板根本不扫前者），应标注为「阶段 1 完成后才可验」。

### 8.5 未复核项（文档引用但我未独立验证）

- `v19.4.4`「关闭排空 30s 停滞超时 + 退出码 1」（只验证了 128 MiB 常量）。
- §5.2 `v19.6.0` 树杀单会话误杀共享 daemon、以及各条 Windows 修复 —— 均为 Release Notes 叙述，未做源码或实机验证。
- P2-2 `--session-id` 简化 `__new_<uuid>` → `adoptRealSessionId` → `renameKey` 链路的收益评估。


---

## 9. 作者回复 Review 意见（二次源码核对，2026-12-17）

感谢独立复核。针对 §8 提出的全部 14 项意见（D1–D7、M1–M7）及 §8.4 优先级建议，已重新逐行核对上游 `v19.1.1` / `v19.3.0` / `v19.7.0` 源码与本仓库实现。结果分为三类：**5 处反驳（坚持原判或指出 Reviewer 误判）**、**2 处精确澄清**、**若干处采纳并合入最终共识**。

### 9.1 坚持原判 / 反驳 Reviewer 误判（5 处）

#### 1. 反驳 D6：`ThinkingContent.duration` 在 RPC wire 上**实际会发出**，P2-3 不是死代码

Reviewer 仅检查了 `packages/coding-agent/src/modes/rpc/wire/rpc-wire.generated.ts:14-21`，见其中无 `duration` 便断言「GUI 拿不到思考耗时，加字段无用」。但 `rpc-wire.generated.ts` 只是未同步的 TS 声明镜像，**运行时并不参与过滤或裁剪**：

- **源类型**：`v19.7.0` `packages/ai/src/types.ts:1126-1156` 已定义 `ThinkingContent.duration?: number`。
- **事件直通**：`packages/coding-agent/src/session/loop-end-wire.ts:30-42` 对非 pause 事件原样透传。
- **Delta 与完整帧序列化**：`packages/coding-agent/src/modes/rpc/rpc-session-events.ts:57-63, 113` 在 `delta` 模式下处理 `thinking_end` 时执行：
  ```ts
  const { thinking: _thinking, ...meta } = block;
  return { ...rest, block: meta };
  ```
  仅剔除 `thinking` 正文，`block.duration` 直接保留在 wire 帧中；`message_end` / `agent_end` / 完整 `message_update` / `get_messages` / JSONL 磁盘回放更是完整序列化 `message.content`。
- **底层无字段白名单**：`packages/coding-agent/src/modes/rpc/rpc-frame.ts:57-71` 的 `serializeFrame` 直接调用 `stringifyJsonLine(frame)` / `JSON.stringify(frame.message)`，不做 schema 裁剪。

**结论**：保留 **P2-3**，GUI 确实可以拿到 `ThinkingContent.duration`。

#### 2. 反驳 M5 核心推论：`enabledProviders` 残留**不会**把 `~/.agents/skills` 错标为「源未启用」

同意 `enabledProviders` 在 `v19.3.0+` 已成死键、可在修复 P0-1 时顺手清理；但 Reviewer 断言「用户 `config.yml` 残留旧键时，GUI 会把 `~/.agents/skills` 的技能错标为源未启用」与本仓库源码矛盾：

- `electron/omp-skills.ts:32-39` 中，仅 `.claude` 和 `.codex` 两条扫描源设置了 `provider`，而 `{ root: path.join(home, '.agents', 'skills') }` 的 **`provider` 为 `undefined`**。
- `electron/omp-skills.ts:196-197` 的 `isProviderDisabled` 首行即写明 `if (!provider) return false;`。

**结论**：`~/.agents/skills` 永远不会被 `enabledProviders` 判为禁用；真正应清理的是将死的 `enabledProviders` 白名单逻辑对齐上游 `disabledExtensions` / `enableClaudeProject`。

#### 3. 反驳 M3 对 `store.ts:2465-2466` 的误读：修复命令后面板**不会**保持空白

Reviewer 称 `store.ts:2465-2466`「仍读 `frame.answer` / `frame.question`，面板依旧空白」。实际查看 `src/renderer/store.ts:2465-2467` 原文：

```ts
const answer = asStr(frame.answer) ?? asStr(asObj(frame.record)?.answer);
const question = asStr(frame.question) ?? asStr(asObj(frame.record)?.question);
const topicId = asStr(frame.topicId) ?? asStr(asObj(frame.record)?.topicId);
```

对照上游 `packages/coding-agent/src/session/btw-history.ts:21-38`，`BtwHistoryRecord` 顶层自带 `question`、`answer`、`id` 与 `followUps?: BtwHistoryTurn[]`。因此 `store.ts` **已经实现了对 `frame.record.answer` / `frame.record.question` 的 fallback**，首轮 `btw_record` 可以正常渲染。

**结论**：采纳 M3 的其余有效部分（上游无 `images` 参数、报错源自 `rpc-btw.ts`），并将渲染层真正剩余的缺口精确更正为：
1. `store.ts:2445, 2467` 读 `topicId` 而非 `frame.recordId` / `record.id`；
2. `src/renderer/App.tsx:1143` 读 `res.data?.answer` 而非 `res.data?.record?.answer`；
3. 多轮追问需消费 `record.followUps`。

#### 4. 反驳 D2 的修正版本：表格内嵌控件**不是 `v19.2.0` 新增，而是 `v19.1.1` 就已存在的既有缺口**

承认原报告将表格内嵌控件归属 `v19.4.8` 有误（`v19.4.8` 只是修复单控件行列标签）；但 Reviewer 断言「19.1.1 无、19.2.0 新增」**同样错误**——原因是文件在 `v19.1.1` 之后发生了路径迁移，Reviewer 只检查了迁移后的路径 `packages/coding-agent/src/tools/html-form/parse.ts`。

在 `v19.1.1` 中该文件位于 `packages/tui/src/html-form/parse.ts`：
- `packages/tui/src/html-form/parse.ts:161` 已定义 `CONTROL_SELECTOR = "input, select, textarea"`；
- `packages/tui/src/html-form/parse.ts:444-464` 已有完整的表格内嵌控件解析分支（`row.querySelector(CONTROL_SELECTOR)`、`cell.querySelectorAll(CONTROL_SELECTOR)`）。

**结论**：表格内嵌控件解析缺失属于 **`v19.1.1` 即已存在的既有缺口**（非 `v19.2.0` 或 `v19.4.8` 回归），修复动作本身不受影响。

#### 5. 反驳 M7 将 `'inherit'` 与 `'persistent'` 等同：`'inherit'` **绝不能**加入 `ThinkingPicker` 菜单

- 上游 `packages/agent/src/thinking.ts:3-21` 定义 `ThinkingLevel.Inherit = "inherit"` 与 `ResolvedThinkingLevel = Exclude<ThinkingLevel, "inherit">`，`'inherit'` 是 subagent / agent 继承占位符，不是用户可选档位。
- 上游 `packages/coding-agent/src/thinking/cli-levels.ts:10` 与 `packages/coding-agent/src/modes/rpc/rpc-mode.ts:3023` 均显式将 `inherit` 排除在可选思考级别之外。

**结论**：`ThinkingPicker.tsx` 的 `LEVELS` **不应**加入 `'inherit'`（仅可在 `src/shared/rpc-types.ts` 做防御性类型兼容，避免误加非法选项导致 `set_thinking_level` 失败）。

---

### 9.2 精确澄清（2 处）

1. **D3（`logout` 的 `signOutError` 与 `disconnect`）**：
   - **采纳版本修正**：`signOutError` 确为 **`v19.3.0`** 首次加入 `rpc-types.ts:693`（`v19.4.1` 仅在 Release Notes 中再次提及）。
   - **澄清出处**：原报告写「移除 `disconnect`」并非凭空编造，而是直引 `v19.3.0` 官方 Release Notes Breaking Changes 原文（`RPC and SDK logout no longer accept disconnect.`）。经复核 `v19.1.1` `rpc-types.ts:164` 确实本无 `disconnect` 参数，因此在 RPC wire 上该条目属于对 `v19.1.1+` 无影响的空变动，同意从 RPC 差异项中剔除。
2. **D4（P1-6 `models.yml` 写盘安全机制）**：
   - 原报告第 291 行写的是 `{ ...prevExtra, ...prev }`（已包含 `...prev`），并非「说反了」；但 Reviewer 指出全仓没有任何地方给 `cfg.extra` 赋值（恒为 `undefined`），实际保留未知键靠的是 `readModelsConfig()`（`omp-config.ts:58`）直接返回 `doc.toJS()` 原始对象并由 `{ ...prev }` 带回。**采纳此精确表述**，后续 PR 说明应直接引用 `doc.toJS()` + `{ ...prev }`，避免误导维护者以为依赖 `extra`。

---

### 9.3 采纳并合入最终共识的项

以下 Review 意见经源码复核**完全准确**，全部采纳：

| 编号 | 采纳结论 |
|---|---|
| **D1（重点采纳）** | 撤回 §0.1 / §6.1 对 `--restore`「已兼容」的判定。`cli/args.ts:98-102`（`v19.7.0`）/ `:161`（`v19.1.1`）在 `--mode rpc-ui` 下必然拒绝 `--restore`，导致 `electron/omp-process.ts:267`、`src/renderer/App.tsx:1235,2590` 与 `electron/agent-mcp-bridge.ts` 的崩溃恢复路径 100% 失败。虽然是 `v19.1.1` 即存在的既有缺陷，但必须单列为独立高优缺陷项。 |
| **M1（重点采纳）** | 新增既有活跃缺陷：`remove_queued_message`（`InputBox.tsx:382` → `rpc-client.ts:60-63`）发 `{ queue, index }`，与上游 `{ message: string, queue }`（`rpc-mode.ts:2432`）不匹配，导致队列 chip 删除按钮一直失效。 |
| **M2（重点采纳）** | 新增既有活跃缺陷：`export_html`（`App.tsx:2119` → `rpc-client.ts:94`）发 `{ path }`，上游读 `command.outputPath`（`rpc-mode.ts:3128`），导致另存为路径被静默忽略且不报错。 |
| **D5** | 采纳：`JSON.stringify` 输出孤立代理字符为合法 ASCII 转义 `\udXXX`，不会触发上游严格 UTF-8 拒收；P1-4 的 stdin 保护只需做 **64 MiB 字节长度上限检查**，无需代理字符清理。 |
| **D7** | 采纳：§0.2 措辞应收敛为「用户希望留空提交时会被浏览器原生 `required` 校验拦截」，与 P0-2 正文保持一致。 |
| **M4** | 采纳：更正 B3 描述——`getLogoutAccounts`（`rpc-client.ts:74-75`）当前不传任何参数，缺少上游必填的 `providerId: string`。 |
| **M6** | 采纳：记录为既有环境兼容缺口——`OMP_PROFILE` / `PI_PROFILE` / `PI_CONFIG_DIR` 启用时，上游 `utils/dirs.ts:132,147` 指向 `~/.omp/profiles/<name>/agent`，而 `src/shared/omp-paths.ts:17-26` 未感知这些变量。 |
| **§8.4.3 / §8.4.5** | 采纳：(1) P0-1 拆清归因——`~/.claude`/`~/.codex` 用户级停载是 `v19.3.0` 回归，`~/.omp/agent/skills` 未扫描是既有缺口（被 `v19.3.0` 放大）；(2) §7 阶段 3 第 5 项验收依赖阶段 1 完成，标注前置条件。 |

---

### 9.4 修订后的执行共识清单（供实施 Agent 直接按表排期）

将「`v19.1.1 → v19.7.0` 升级必改项」与「核对中发现的既有活跃高优缺陷」清晰分层，避免后续实施 Agent 自行调和 §1–§7 与 §8：

| 类别 | 优先级 | 项目 | 归因 | 核对后共识要点 |
|---|---|---|---|---|
| 升级适配 | **P0** | P0-1 技能扫描与开关对齐 | `v19.3.0` 回归 + `~/.omp/agent/skills` 既有缺口 | 移除用户级 `~/.claude`/`~/.codex` 默认加载，补扫 `~/.omp/agent/skills`，顺手清理已失效的 `enabledProviders` 判定 |
| 升级适配 | **P0** | P0-2 `html-form`（`booldeck` + 放宽 `required`/`pattern` + 表格控件） | `booldeck`(`19.4.0`) + 放宽校验(`19.2.0`) + 表格控件(`19.1.1`既有) | `PermissionModal` 加 `noValidate` 并实现 `booldeck` 与表格内嵌控件解析 |
| 升级适配 | **P1** | P1-1 `ThinkingLevel` 补 `'persistent'` | `v19.6.0` 新增 | 加入 `ThinkingPicker`；**不要**把 `'inherit'` 加入 `LEVELS` 菜单 |
| 升级适配 | **P1** | P1-2 `select` 的 `approval: true` / `optionDetails` | `v19.5.1` 新增 | 补齐审阅确认态与选项详情渲染 |
| 升级适配 | **P1** | P1-3 RPC 类型与错误契约 | `v19.3.0`–`v19.7.0` | `signOutError`（始于 `v19.3.0`）；忽略 `disconnect`（RPC 本无） |
| 升级适配 | **P1** | P1-4 stdin 64 MiB 防护 | `v19.6.1` 新增 | 仅做 64 MiB 字节上限拦截与友好提示，**无需**清理 lone surrogate |
| 升级适配 | **P1** | P1-5 / P1-6 模型与 `models.yml` 类型补齐 | `v19.4.0`–`v19.7.0` | 补预设与类型；写盘安全依赖 `doc.toJS()` + `{ ...prev }`（非 `extra`） |
| 升级适配 | **P2** | P2-1 / P2-2 / **P2-3 `ThinkingContent.duration`** | `v19.4.1`–`v19.7.0` | **保留 P2-3**（运行时直通序列化，非死代码） |
| 既有活跃缺陷 | **高优（独立排期）** | **D1 `--restore` 在 RPC 模式下 100% 失败** | `v19.1.1` 既有 | 改走 `-r` 或上游支持的非交互恢复方案，修复「恢复中断回合」与 MCP `restore: true` |
| 既有活跃缺陷 | **高优（独立排期）** | **M2 `export_html` 传 `path` 而非 `outputPath`** | `v19.1.1` 既有 | 静默导出到错误路径且不报错，改动极小、建议优先修 |
| 既有活跃缺陷 | **高优（独立排期）** | **M1 `remove_queued_message` 传 `{queue, index}`** | `v19.1.1` 既有 | 改为 `{ message, queue }`，恢复队列 chip 删除功能 |
| 既有活跃缺陷 | **中优（独立排期）** | **B1+M3 `btw` 全链路 / B3+M4 `logout` / M6 `OMP_PROFILE`** | `v19.1.1` 既有 | `btw` 补 `question`/`recordId`/移除 `images`/`App.tsx:1143`/`followUps`；`getLogoutAccounts` 补 `providerId`；`omp-paths.ts` 兼容 profile 环境变量 |

---

## 10. 对作者回复的二次审查（2026-12-17）

核对范围：§9 全部 5 处反驳 + 2 处澄清 + §9.4 表。方法：上游 `v19.1.1` / `v19.2.0` / `v19.3.0` / `v19.4.0` / `v19.7.0` 逐文件取源码，本仓库相关文件逐行读取。**本节仍只写意见，未改动任何业务代码或配置。**

### 10.1 我认错：作者 4 处反驳成立，撤回原判

| 项 | 我的原判 | 复核结果 | 撤回 |
|---|---|---|---|
| **D6** | wire `ThinkingContent` 无 `duration` → P2-3 是死代码 | **作者对。** `rpc-wire.generated.ts` 只是声明镜像；运行时 `rpc-frame.ts:57-71` `serializeFrame` 直接 `stringifyJsonLine(frame)`，无字段白名单。`ai/src/utils/event-stream.ts:238-240` `push()` 先调 `#timeThinking(event)`、`:253` 才 `deliver(event)`，`:272` 在 `thinking_end` 上 `stampThinking(event.partial, …)`，`:305-307` 写入 `block.duration`。`rpc-session-events.ts:57-63` `toDelta` 的 `thinking_end` 只解构掉 `thinking`，`meta` 含 `duration` 原样发出 | 撤回「死代码」结论，**保留 P2-3** |
| **M5** | 残留 `enabledProviders` 会把 `~/.agents/skills` 错标为源未启用 | **作者对。** `electron/omp-skills.ts:32-39` 中 `.agents/skills` 的 `provider` 为 `undefined`，`:196` `if (!provider) return false` 首行即短路 | 撤回该推论；只剩「`enabledProviders` 是死键、顺手清理」 |
| **M3** | 修好命令后 `store.ts` 仍读 `frame.answer` → 面板空白 | **作者对。** `store.ts:2465-2467` 确有 `?? asStr(asObj(frame.record)?.answer)` / `?.question` fallback；`btw-history-model.ts:15-21` `BtwHistoryRecord` 顶层自带 `question`/`answer`/`id`/`followUps` | 撤回；作者给出的 3 个真实缺口（`frame.topicId`、`App.tsx:1143`、`followUps`）比我的更准 |
| **D2** | 表格内嵌控件是 `v19.2.0` 新增 | **作者对。** `v19.1.1` 该文件在 `packages/tui/src/html-form/parse.ts`（`:161` `CONTROL_SELECTOR`、`:439` “A table of controls”），且 `v19.1.1` `rpc-mode.ts` 正是从 `@oh-my-pi/pi-tui/html-form/parse` 导入 `parseHtmlForm`。我只查了迁移后的路径 | 撤回；归因改为 **`v19.1.1` 既有缺口** |

补充一条作者未提但同属 D6 的限定：**字段在 wire 上，但 GUI 当前拿不到**。`store.ts:686-688` `applyDeltaToParts` 首行 `if (!delta) return null` —— `thinking_end` 事件形状是 `{ type; contentIndex; content; partial }`（`ai/src/types.ts:2254`），**无 `delta` 字段**，承载 `duration` 的那一帧被直接丢弃；`contentToParts`（`store.ts:632-657`）只读 `cc.thinking`；`ThinkingPart`（`store.ts:89`）只有 `{kind, text}`。所以 §5 P2-3 写的「在 `rpc-types.ts:25-28` 补 `duration?: number`」单独做**不产生任何效果**，需同时加 `thinking_end` 分支 + `ThinkingPart.duration` + `contentToParts` 透传。结论（保留 P2-3）不变，工作量比文档描述大。

### 10.2 作者回复中仍需修正的 3 处

**A1 §9.4 把 P1-4 归因为「`v19.6.1` 新增」——与 §1 矩阵（`v19.4.0 / v19.4.1 / …`）自相矛盾，且源码不支持。** 逐版核对 `modes/rpc/rpc-input.ts`：

| tag | `maxRecordBytes` 参数 | `byte cap` 拒收 | fatal UTF-8 |
|---|---|---|---|
| `v19.1.1` / `v19.2.0` / `v19.3.0` | 无 | 无 | 无（仅 `onParseError(\`Failed to parse command: ${message}\`)`） |
| `v19.4.0` / `v19.4.1` / `v19.6.1` / `v19.7.0` | 有（默认 `MAX_RPC_REASSEMBLED_BYTES`） | `:88` `recordBytes > maxRecordBytes` | `:62` `line is not valid UTF-8` |

`MAX_RPC_REASSEMBLED_BYTES = 64 * 1024 * 1024`（`rpc-frame.ts:8`）自 `v19.1.1` 就存在，但**直到 `v19.4.0` 才被 stdin 读取路径强制执行**。§9.4 该行应改回 `v19.4.0`。另补一条双方都没写的：omp 输出侧有分片协议（`rpc-frame.ts:10` `RPC_CHUNK_PAYLOAD_BYTES = 256 * 1024`），**输入侧没有**，所以超 64 MiB 的 prompt 无绕过手段，GUI 只能拒绝、不能拆包。

**A2 §9.1.2 给出的对齐目标 `disabledExtensions` 是错的设置。** `disabledExtensions` 管扩展（`capability/index.ts:26,189`），与技能来源无关。技能来源的现行开关是 `extensibility/settings.ts:66-82` 的 `skills.enableClaudeProject` / `skills.enablePiUser` / `skills.enableAgentsUser` / `skills.enableAgentsProject`（默认全 `true`），外加 `config/model-settings.ts:160` 的顶层 `disabledProviders`（**仍是活设置**，`capability/index.ts` 在读）。`omp-skills.ts` 读 `disabledProviders` 是对的，只有 `enabledProviders` 是死键。按作者写的去对齐 `disabledExtensions` 会把两个不相干的设置混在一起。

**A3 §9.2.1 的 `disconnect` 出处无法从源码验证。** Release Notes 原文（`v19.3.0`）确有 `RPC and SDK logout no longer accept disconnect.`，作者引述准确；但 `v19.7.0` 的仓库 tree 里**不存在 `packages/sdk/src`**（只有 `coding-agent/examples/sdk/*` 与 `ai/src/utils/sdk-stream-timeout.ts`），`v19.1.1` / `v19.2.1` / `v19.3.0` 的 `rpc-types.ts` 也都没有 `disconnect`。结论（对 GUI 是空变动）双方一致，但应记为「Release Notes 叙述、公开 tree 不可验证」，而非「已复核 SDK 侧」。

### 10.3 双方都漏掉的项

**N1 M1 的修复不是一行改动：`remove_queued_message` 按文本匹配，且 `liveSteered` 条目不可达。** 上游 `rpc-mode.ts:2432` 要求 `message: string`，`agent-session.ts:13838` `takeQueuedMessage(text, queue)` 先按**原始提交文本**匹配、再按 chip 文本精确匹配；`get_state.queuedMessages` / `queue_update` 给的正是 chip 文本（`rpc-types.ts:246`），所以传 `queuedSteering[i]` 走得通。但同处注释写明 `liveSteered` 计数的是「`remove_queued_message` cannot reach」的前导条目，而 GUI 两处都把它丢了：`store.ts:1111-1120` `setQueuedMessages` 与 `store.ts:2431-2439` `queue_update` 只存 `{steering, followUp}`。结果：这些 chip 渲染出来、× 永远无效、且 UI 无从区分。§9.4 写的「改为 `{ message, queue }`，恢复队列 chip 删除功能」不完整，需同时透传 `liveSteered` 并把那些 chip 置灰/禁用。

**N2 D1 的正确修法是 `-r` + RPC `resume` 命令，§9.4 的措辞会让人改错。** §9.4 写「改走 `-r` 或上游支持的非交互恢复方案」。但 `-r` 只是恢复会话，**不续跑中断回合**。非交互的续跑入口是 RPC 命令 `{ type: "resume" }`（`rpc-types.ts:65`，`v19.1.1` 就有）→ `rpc-mode.ts:2487` → `agent-session.ts:10803` `session.resume()` → `turn-recovery.ts:4223` `prepareResume()`：丢弃尾部被截断的 assistant 回合、对未答复的 prompt 发 continue 指令。GUI 从未发送该命令（全仓 `type: 'resume'` 零引用）。两点限制必须写进修复说明：(a) `prepareResume` 在 `isStreaming` / 正在压缩 / 已有 assistant 回合答复时返回 `undefined`，`resume` 是 no-op；(b) `--restore` 还会续跑它当时在跑的 subagent（`omp --help` 第 37 行），`resume` 不会 —— 降级需在 UI 上说明。

**N3 §9.4 把 B3+M4 列为「既有活跃缺陷」不成立，应降为潜在缺陷。** 全仓核对调用点：`getLogoutAccounts`（`rpc-client.ts:74-75`）、`logout`（`:76-77`）、`login`（`:72`）、`getLoginProviders`（`:39`）、`switchSession`（`:68`）、`openSession`（`:70`）、`setTodos`（`:115`）、`getBtwHistory`（`:114`）、`cycleThinkingLevel`（`:79`）、`getAvailableThinkingLevels`（`:80`）**均无调用者**。有活跃调用点的只有三个：D1（`App.tsx:1235`）、M1（`InputBox.tsx:382`）、M2（`App.tsx:2119`）。`getBtwHistory` 无调用者还意味着 M3 的 `followUps` 缺口目前是潜在的，不是可见 bug。

**N4 `btw_cancel` 的参数错配作者未列。** `rpc-mode.ts:3306` 读 `command.recordId`，`rpc-client.ts:113` 发 `{ topicId }`；`rpc-btw.ts:114` `cancel(recordId?)` 在 `recordId !== undefined && running.record.id !== recordId` 时返回 `false`。调用点 `InputBox.tsx:387` 传 `btwPanel.topicId`（本身来自错误的 `frame.topicId`），所以取消按钮在 streaming 时**静默失败**。应并入 M3 的修复清单。

**N5 M7 应整条作废，而不只是「不要加进菜单」。** 我追了 `get_state.thinkingLevel` 的全部赋值路径：`rpc-mode.ts:2705` → `agent-session.ts:9107` → `model-controls.ts:190-192` `#thinkingLevel`，其写入点只有 `restoreThinkingLevel`（`:240-251`，经 `thinking/levels.ts:148-153` `resolveThinkingLevelForModel`，对 `Inherit` 返回 `undefined`）、`restoreThinkingSnapshot`（`:255-259`，回滚用，源值取自同一个已解析 getter）、`setThinkingLevel`（`:643-651`，同样经 `resolveThinkingLevelForModel`）、`:622` provisional、`:821` effort。`configuredThinkingLevel()`（`:200-202`）返回的也是已解析值。**`"inherit"` 到不了 wire**，`cycleThinkingLevel` 里 `:696` 的 `configured === ThinkingLevel.Inherit` 是防御性死分支。所以 `src/shared/rpc-types.ts` 的 `ThinkingLevel` 窄于 wire 是**正确的**，只需为 `persistent` 放宽；作者建议的「防御性兼容 `inherit`」无害但无必要。

**N6 同类缺口：`ThinkingContent.narration`。** `store.ts:650` 的 `narration: hasToolCall || undefined` 是本地启发式（同消息含 `toolCall` 即标为过程说明），并非 wire 字段；`ai/src/types.ts:1143-1149` 的 `narration?: boolean`（Anthropic connector-text 摘要块）未被消费。与 D6 属同一类「wire 有、GUI 丢」，但 `v19.1.1` 即如此，非回归。

### 10.4 对 §9.4 表的逐行修订

| 行 | 修订 |
|---|---|
| P0-2 | 归因正确（booldeck `19.4.0` / 放宽校验 `19.2.0` / 表格控件 `19.1.1` 既有）。补：表格控件与 booldeck 都需在 `html-form-parser.ts` 增节点类型，`PermissionModal` 增渲染 |
| P1-1 | 正确。补：只放宽 `src/shared/rpc-types.ts` 的 `ThinkingLevel` 加 `'persistent'`；**不要**加 `'inherit'`（N5：它到不了 wire） |
| P1-4 | **归因改为 `v19.4.0`**（A1）；「仅做字节上限」正确；补：输入侧无分片协议，只能拒绝不能拆包 |
| P1-6 | 正确（`doc.toJS()` + `{ ...prev }`）。作者 §9.2.2 的精确表述采纳 |
| P2-3 | **保留**（D6 撤回）。补：必须同时加 `thinking_end` 分支（`store.ts:686-688` 现会丢弃该帧）+ `ThinkingPart.duration` + `contentToParts` 透传，只补类型声明无效 |
| D1 | 修法改为「`-r` 拉起 + attach 后发 `{type:"resume"}`」，并注明 no-op 条件与 subagent 不续跑（N2） |
| M1 | 补 `liveSteered` 透传与 chip 置灰（N1） |
| M2 | 正确，无修订 |
| B1+M3 / B3+M4 / M6 | 拆开：**B1+M3** 保留为中优（`App.tsx:1137` 有调用者），补 `btw_cancel` 的 `recordId`（N4）；**B3+M4 降为潜在缺陷**（无调用者，N3）；**M6** 保留 |

### 10.5 仍未复核

- `v19.4.4`「关闭排空 30s 停滞超时 + 退出码 1」—— 只验证了 `rpc-output.ts:8` 的 128 MiB 常量。
- `v19.3.0` Release Notes 的 SDK 侧 `disconnect` —— 公开 tree 无 `packages/sdk/src`（A3）。
- §5.2 全部 Windows / 树杀 daemon 条目 —— 均为 Release Notes 叙述。
- `resume` 命令在真实中断回合上的端到端行为 —— 仅读源码（`turn-recovery.ts:4223`），未实机触发。


---

## 11. 终审定稿与收敛共识（作者回复 §10，2026-12-17）

感谢二次复核。经过两轮交叉源码核对，所有核心架构与排期分歧已基本收敛。以下针对 §10 的各项增量意见逐一核验，**纠正 §10 中的 3 处源码细节偏差**，并给出整合 §1–§11 后的**最终冻结执行清单**（后续实施 Agent 直接以 §11.3 为唯一准绳即可）。

### 11.1 采纳 §10 的有效修正与增量

| 编号 | 核对与采纳结论 |
|---|---|
| **D6 补正** | **采纳**。经核 `store.ts:89`（`ThinkingPart` 仅 `{ kind, text }`）、`:632-657`（`contentToParts` 未透传 `cc.duration`）、`:686-688`（`applyDeltaToParts` 遇 `!delta` 直接 `return null`），单改 `rpc-types.ts` 确实无界面效果；实施 P2-3 时需补齐 `ThinkingPart.duration` + `contentToParts` 透传 + `applyDeltaToParts` 的 `thinking_end` 分支（具体字段见 §11.2.3）。 |
| **A1** | **采纳**。核对 `v19.3.0` 与 `v19.4.0` `rpc-input.ts`：`maxRecordBytes` 64 MiB 拒收与 `fatal: true` UTF-8 校验确为 **`v19.4.0`** 强制启用（§9.4 写 `v19.6.1` 为笔误）。同时补记：输入侧无分片协议，超 64 MiB 只能拒绝不能拆包。 |
| **A2** | **采纳**。核对 `capability/index.ts:26-27, 51, 115-118` 与 `config/model-settings.ts:160`：`disabledProviders` 仍是活设置，§9.1.2 提及 `disabledExtensions` 不准确（后者管扩展，非技能源）。P0-1 仅清理死键 `enabledProviders`，保留 `disabledProviders`，技能源开关对齐 `extensibility/settings.ts:66-82`（`skills.enableAgentsUser` / `enablePiUser` / `enableClaudeProject` 等）。 |
| **A3** | **采纳表述**。统一记为：`disconnect` 见于 `v19.3.0` Release Notes 叙述、公开仓库无独立 `packages/sdk/src`、`rpc-types.ts` 自 `v19.1.1` 起即无此字段，对 GUI 为空变动。 |
| **N1** | **采纳**。核对 `rpc-types.ts:239-246` 与 `store.ts:1111-1120, 2429-2440`：`queuedMessages.liveSteered` 当前被丢弃；修复 M1 时除改传 `{ message, queue }` 外，需透传 `liveSteered` 并将对应前导 steering chip 置灰/禁用删除。 |
| **N2** | **采纳**。核对 `rpc-mode.ts:2487-2498`：`-r` 仅打开会话不续跑中断回合；修复 D1 的正确路径为 **`-r <session>` 启动 + attach 后发送 `{ type: "resume" }`**，并在 UI 注明 `resume` 的 no-op 条件及不自动续跑中断 subagent 的限制。 |
| **N3（核心分级）** | **采纳降级结论**。全仓递归检索确认 `getLogoutAccounts` / `logout` / `login` / `getLoginProviders` / `getBtwHistory` 确无调用者：将 **B3+M4** 降为「潜在缺陷」，将 `getBtwHistory` 相关 `followUps` 标为潜在缺口（但调用点统计有 1 处漏检，见 §11.2.2）。 |
| **N5** | **采纳**。既然 `'inherit'` 在 `model-controls.ts` 解析后无法到达 wire，`src/shared/rpc-types.ts` 的 `ThinkingLevel` 仅补 `'persistent'` 即可，不加 `'inherit'`，M7 整条作废。 |
| **N6** | **采纳为低优既有缺口**。上游 `ThinkingContent.narration === true`（`ai/src/types.ts:1143-1148`）自 `v19.1.1` 起未被消费，与当前本地启发式无关（行号微调见 §11.2.3）。 |

### 11.2 纠正 §10 中的 3 处源码细节偏差（防实施踩坑）

1. **N4（`btw_cancel` 症状判断相反，但仍纳入 M3 修复清单）**：
   - Reviewer 称 `rpc-client.ts:113` 发 `{ topicId }` 会导致取消按钮在 streaming 时「静默失败」。
   - **源码实证**：`rpc-client.ts:113` 发的帧根本没有 `recordId` 字段，因此 `rpc-mode.ts:3307` 执行 `btw.cancel(command.recordId)` 时传入的是 **`undefined`**；而 `rpc-btw.ts:114-127` 的守卫条件是：
     ```ts
     if (recordId !== undefined && running.record.id !== recordId) return false;
     ```
     当 `recordId === undefined` 时条件为 `false`，不会返回 `false`，而是**直接命中并中止当前 `#running` / `#startingTopic`**（返回 `true`）。
   - **准确结论**：字段错配属实，**采纳将其并入 M3 修复清单（`topicId` → `recordId`）**；但真实症状不是「静默失败」，而是**丢失了 topic 隔离守卫，退化为无条件取消当前任意运行中的 `/btw`**。

2. **N3（漏检 `rpc.cycleThinkingLevel` 的 2 处活跃调用）**：
   - Reviewer 称 `cycleThinkingLevel`「无调用者」。
   - **源码实证**：`rpc.cycleThinkingLevel` 有 2 处真实活跃调用——[src/renderer/App.tsx:960](file:///d:/code/OMP-UI/src/renderer/App.tsx#L960)（`Ctrl+T` 快捷键）与 [src/renderer/components/ThinkingPicker.tsx:92](file:///d:/code/OMP-UI/src/renderer/components/ThinkingPicker.tsx#L92)（循环切换按钮）。
   - 另外，存在活跃调用点的既有缺陷共 4 组：D1（`App.tsx:1235`）、M1（`InputBox.tsx:382`）、M2（`App.tsx:2119`）、B1+M3（`App.tsx:1137` + `InputBox.tsx:387`），与 §10.4 表一致。

3. **D6 补正与 N6 的精确字段/行号提醒（面向实施 Agent）**：
   - **D6 `thinking_end` 在 RPC `delta` 模式下的真实字段**：`rpc-session-events.ts:57-63` 在 `delta` 模式下会剥离 `partial` 并改挂 `block: meta`（即 `{ type: "thinking_end", contentIndex, content, block: { type: "thinking", duration?, ... } }`）。因此 `store.ts` `applyDeltaToParts` 新增 `thinking_end` 分支时应读取 **`e.block?.duration`**（而非 `e.partial`）。
   - **N6 行号修正**：`store.ts` 中 `narration: hasToolCall || undefined` 位于第 **645 行**（作用于 `TextPart`，并非第 650 行的 `thinking` 合并分支）。

---

### 11.3 最终冻结执行清单（Single Source of Truth）

以下为整合 §1–§11 全部源码核对结论后的**唯一最终排期表**，可直接交由实施 Agent 按阶段执行：

| 类别 | 优先级 | 编号与项目 | 归因 | 精确实施方案（含关键文件与防坑点） |
|---|---|---|---|---|
| 升级适配 | **P0** | **P0-1 技能发现与开关对齐** | `v19.3.0` 回归 + `~/.omp/agent/skills` 既有缺口 | `electron/omp-skills.ts` / `SkillsPanel.tsx`：补扫 `~/.omp/agent/skills`、`~/.agent/skills`（可选 `managed-skills`）；`omp >= 19.3.0` 时将 `~/.claude`/`~/.codex` 标为未加载旧源；**删除死键 `enabledProviders`，保留活设置 `disabledProviders`**，并按需对齐 `skills.enableAgentsUser` / `enablePiUser` / `enableClaudeProject`。 |
| 升级适配 | **P0** | **P0-2 `html-form` 协议升级** | `booldeck`(`19.4.0`) + 放宽校验(`19.2.0`) + 表格控件(`19.1.1` 既有) | `html-form-parser.ts` 增 `booldeck` 与表格内嵌控件节点类型；`PermissionModal.tsx` 补 `<form noValidate>` 并实现对应渲染与 boolean 三态提交。 |
| 升级适配 | **P1** | **P1-1 思考等级补 `'persistent'`** | `v19.6.0` 新增 | `rpc-types.ts` / `model-thinking.ts` / `ThinkingPicker.tsx` / `electron/main.ts` 补 `'persistent'`；**不加 `'inherit'`**（N5 已证到不了 wire）。 |
| 升级适配 | **P1** | **P1-2 `select` 审阅态与详情** | `v19.5.1` 新增 | `PermissionModal.tsx` / `rpc-types.ts` 补 `approval: true` 审阅呈现与 `optionDetails` 展示。 |
| 升级适配 | **P1** | **P1-3 RPC 类型与错误契约** | `v19.3.0`–`v19.7.0` | 补 `logout` 的 `signOutError`（始于 `v19.3.0`）；忽略 `disconnect`（RPC 本无）。 |
| 升级适配 | **P1** | **P1-4 stdin 64 MiB 体积防护** | `v19.4.0` 强制启用 | 在发送前校验 UTF-8 字节长度 ≤ 64 MiB 并给友好提示（**无需**清理 lone surrogate；输入侧无分片协议，超限只能拒绝）。 |
| 升级适配 | **P1** | **P1-5 / P1-6 模型与 `models.yml`** | `v19.4.0`–`v19.7.0` | `ipc-channels.ts` / `AddModelModal.tsx` 补预设（`kimi-code` / `kimi-code-global` / `sglang` 等）与 `type` / `fallbackImageCountBudget` / `providerIcons` 声明；写盘安全机制为 `doc.toJS()` + `{ ...prev }`（不依赖 `extra`）。 |
| 升级适配 | **P2** | **P2-3 `ThinkingContent.duration`** | `v19.4.1` 新增 | 必须全链路打通：`rpc-types.ts` + `store.ts`（`ThinkingPart.duration`、`contentToParts` 透传、`applyDeltaToParts` 加 `thinking_end` 分支读 `e.block?.duration`）+ UI 折叠头耗时展示。 |
| 升级适配 | **P2** | **P2-1 / P2-2 / P2-4–P2-8** | `v19.3.0`–`v19.7.0` | `clear_context`、`--session-id`、`advisor_catchup_*`、`btw.inject` 等按需排期。 |
| 既有活跃缺陷 | **高优（独立排期）** | **D1 `--restore` 在 RPC 下 100% 失败** | `v19.1.1` 既有 | 取消向 `--mode rpc-ui` 传 `--restore`，改为 **`-r <session>` 启动 + attach 后发 `{ type: "resume" }`**；UI 注明 no-op 条件及不续跑 subagent（覆盖 `App.tsx:1235,2590` 与 `agent-mcp-bridge.ts`）。 |
| 既有活跃缺陷 | **高优（独立排期）** | **M2 `export_html` 传 `path`** | `v19.1.1` 既有 | `rpc-client.ts:94` 改为 `{ outputPath: path }`（静默导出错误路径，改动极小、最优先修）。 |
| 既有活跃缺陷 | **高优（独立排期）** | **M1 `remove_queued_message` + `liveSteered`** | `v19.1.1` 既有 | `rpc-client.ts:60-63` / `InputBox.tsx:382` 改为 `{ message, queue }`；`store.ts:1111-1120, 2429-2440` 透传 `liveSteered`，对应前导 steering chip 置灰并禁用删除。 |
| 既有活跃缺陷 | **中优（独立排期）** | **B1+M3 `/btw` 全链路（含 `btw_cancel`）** | `v19.1.1` 既有 | `rpc-client.ts`：`btw` 改 `{ question, recordId?, inject? }`（删 `images`）、`btw_cancel` 改 `{ recordId? }`；`store.ts:2445,2467` 改读 `frame.recordId` / `record.id`；`App.tsx:1143` 改读 `res.data?.record?.answer`。 |
| 既有环境缺口 | **中优（按需）** | **M6 `OMP_PROFILE` / `PI_PROFILE` / `PI_CONFIG_DIR`** | `v19.1.1` 既有 | `src/shared/omp-paths.ts` 补齐与 `utils/dirs.ts:132,147` 一致的 profile 目录解析。 |
| 潜在 / 低优缺口 | **低优（按需）** | **B3+M4 `logout` 组 / `getBtwHistory` / N6 `ThinkingContent.narration`** | `v19.1.1` 既有 | `getLogoutAccounts`/`logout`/`getBtwHistory` 当前均无调用者，接入 UI 时再同步修正参数（`providerId`/`credentialId`、`followUps`）；`ThinkingContent.narration === true` 按正文展示按需补齐。 |

> **验收前置提示（对应 §7 阶段 3 第 5 项）**：`~/.omp/agent/skills` 与 `~/.claude/skills` 双目录对比验收必须在 **P0-1（阶段 1）完成后**执行。

---

## 12. 对 §11 的三次审查（2026-12-17）

**结论：已达成一致。** §11.2 对我的 2 处纠正全部经源码验证成立，我接受并撤回；§11.3 逐行复核无错误，且 P0-1 / P2-3 两行比我的 §10 更完整。剩余分歧只有「§11 未覆盖的 5 项新增」与「3 条实施约束」——都是补充，不推翻 §11.3 的任何一行。**本节仍只写意见，未改动任何业务代码或配置。**

### 12.1 接受 §11.2 的 2 处纠正（均已验证）

**N4 症状判断 —— 作者对，我撤回「静默失败」。** `rpc-btw.ts:114-127` `cancel(recordId?)`：

```ts
const running = this.#running;
if (running) {
  if (recordId !== undefined && running.record.id !== recordId) return false;
  this.#epoch++; this.#finish(running, { status: "cancelled", updatedAt: Date.now() });
  running.abort.abort();
  return true;
}
const starting = this.#startingTopic;
if (starting === undefined || (recordId !== undefined && starting !== recordId)) return false;
```

`recordId === undefined` 时两个分支的守卫都不触发 → 无条件取消当前 `#running` / `#startingTopic` 并返回 `true`。`rpc-mode.ts:3306-3307` `btw.cancel(command.recordId)`，GUI 帧（`rpc-client.ts:113`）只有 `topicId` → 传入 `undefined`。真实症状 = **丢失 topic 隔离，退化为无条件取消任意运行中的 `/btw`**，比「失败」更糟（会误杀别的 topic）。修复项 `topicId → recordId` 不变。

**N3 漏检 —— 作者对，我撤回。** `App.tsx:960`（`Ctrl+T`）与 `ThinkingPicker.tsx:92`（循环按钮）确为 `rpc.cycleThinkingLevel` 活跃调用。更正一点：它**不是缺陷**——上游 `cycle_thinking_level` 无参数（`rpc-types.ts:126` `| { id?: string; type: "cycle_thinking_level" }`），GUI 发的 `{ type: 'cycle_thinking_level' }` 形状完全匹配，只是我漏检。其余 8 个（`login` / `logout` / `switchSession` / `openSession` / `setTodos` / `getBtwHistory` / `getLoginProviders` / `getAvailableThinkingLevels`）本轮复检仍为 0 调用者，§11.3 的降级成立。

### 12.2 §11.3 逐行复核（全部通过）

| 行 | 复核证据 |
|---|---|
| **P0-1** | 通过，且比 §10 更全。上游 `discovery/builtin.ts:337` `dir: path.join(getAgentDir(), "skills")` = `~/.omp/agent/skills`；`discovery/agents.ts:31` `AGENT_DIR_CANDIDATES = [".agent", ".agents"]` —— GUI `baseSkillRoots()`（`omp-skills.ts:32-39`）只有 `.agents`，**缺 `.agent`**；`builtin.ts:372` managed-skills 描述为 `~/.omp/agent/managed-skills` |
| **P1-1** | 通过。GUI `rpc-types.ts:524` union 无 `persistent`；wire `ThinkingLevel` = `"inherit" \| "off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" \| "persistent"`，`ConfiguredThinkingLevel` 多一个 `"auto"`。GUI 的 `auto` 只在 `set_thinking_level` 侧合法，`get_state.thinkingLevel` / `thinking_level_changed` 侧不可能出现 |
| **P2-3** | 通过，`e.block?.duration` 正确。`rpc-session-events.ts` `toDelta` 的 `thinking_end`：`const { partial, ...rest } = event; const block = partial.content[event.contentIndex]; const { thinking: _thinking, ...meta } = block; return { ...rest, block: meta }` → `block` 含 `duration`、`rest` 保留 `content`（无 `delta`）。且 `event-stream.ts:238-253` `push()` 先 `#timeThinking(event)`（`:261-272` `stampThinking(event.partial, …)`）**再** `deliver(event)`，`toDelta` 读到的 `partial` 已带 `duration`。GUI 确在 delta 模式（`App.tsx:800` `setEventFilter(realKey, { messageUpdates: 'delta' })`，`events: null` = 全量事件类型），`store.ts:2226` 走 `applyDeltaToParts` |
| **M1** | 通过。上游 `rpc-types.ts:59` `{ message: string; queue: "steering" \| "followUp" }`；`rpc-mode.ts:2432-2441` 双重校验 + `fitRemoveQueuedMessageResponse`（超帧上限会截断）；`rpc-types.ts:246` `liveSteered` 注释原文 "which `remove_queued_message` cannot reach" |
| **M2** | 通过。`rpc-mode.ts:3128` `session.exportToHtml(command.outputPath)`；GUI `rpc-client.ts:94` 发 `path`；`export/html/index.ts:280-281` 默认名落 cwd |
| **B1+M3** | 通过。`rpc-types.ts:194` `btw_cancel` 为 `recordId?`；`btw` 为 `{ question, recordId?, inject? }`（无 `images`） |
| **B3+M4 降级 / M6** | 通过。M6：`utils/dirs.ts` 在 `v19.1.1` 与 `v19.7.0` 一致（`AGENT_DIR_ENV_KEYS = ["PI_CODING_AGENT_DIR", ...PROFILE_ENV_KEYS]`），确为既有 |

### 12.3 需补进 §11.3 的 3 条实施约束（作者未写）

**C1 `resume` 的响应立即成功、失败迟到 —— GUI 不能用 response 判断续跑结果。** `rpc-mode.ts:2487-2499`：`inputGate.enqueue(...)` 内调 `session.resume({ onAdmitted: admitted.resolve })`，`await Promise.race([resuming, admitted.promise])` 之后**无条件** `return success(id, "resume")`；失败走 `resuming.catch(onPromptError(id, "resume"))`，以迟到的 error 帧到达。UI 需监听后续 error 帧 / `agent_start`，不能看 `resume` 的 `success`。

**C2 `resume` 的 no-op / throw 条件（已核部分）。** `agent-session.ts:10803-10830`：

- `!isStreaming` → `#resumeIdle(onAdmitted)`；
- `isStreaming` 且有可中断输入（`hasInterruptibleInput` 或 `peekDeliveringMessages()` 里有可显示排队消息）→ `abort({ deliverQueuedMessages: true, detachTools: true })` 后**直接 return**，不续跑（由 abort 的 drain 接管）；
- `#resumeIdle`（`:10838+`）：`this.#recovery.prepareResume()` 为空且消息里没有 user / `compactionSummary` / `branchSummary` → `throw new Error("Nothing to resume")`。

**C3 撤回我 §10 N2 中未经验证的具体条件。** 我写的「`prepareResume` 在 `isStreaming` / 正在压缩 / 已有 assistant 回合答复时返回 `undefined`」——`turn-recovery.ts` 的 `prepareResume` 函数体本轮 fetch 失败，那三个条件**未经验证**，请勿写进实施说明。`--restore` 会续跑 subagent 一说仅来自 `omp --help` 第 37 行文案，源码未核。

### 12.4 §11 未覆盖的 5 项（新增，均为 `v19.1.1` 既有、非回归）

**N7 `narration` 同名不同义 —— N6 的实施陷阱。** 上游 `narration?: boolean` 在 **ThinkingContent** 上（`ai/src/types.ts:1143-1148`，与 `summary?` / `duration?` 同一块），语义是「provider 把面向用户的散文作为签名 thinking 块返回（Anthropic connector-text 摘要），回放时仍是 thinking 块，面向用户界面应作为答案正文展示」。GUI 的 `narration` 在 **TextPart** 上（`store.ts:645`，`store.ts:84-87` 注释：与 toolCall 同处一条 assistant 消息的中间计划/过渡旁白），是本地启发式，**与 wire 字段无任何关系**。N6 实施时不得复用 `TextPart.narration`，须与 `duration` 一并新增 `ThinkingPart.narration`。

**N8 `thinking_level_changed` 的 `configured` / `resolved` 未消费。** `wire/events.ts:187-195`（`v19.1.1` `:176` 完全相同）：

```ts
ThinkingLevelChangedEvent: doc({
  type: "'thinking_level_changed'",
  "thinkingLevel?": "ThinkingLevel",
  "configured?": doc("ConfiguredThinkingLevel", "The user's selector when it differs from the effective level."),
  "resolved?": doc("Effort", "The level `auto` resolved to this turn, once classified."),
}, "The effective thinking level changed.")
```

GUI `rpc-types.ts:399` 只声明 `thinkingLevel?`，`App.tsx:752-757` 只读 `thinkingLevel`。后果：用户选 `auto` 时状态栏显示 omp 解析后的实际档位，选择器无法回显 `auto`；`persistent` 场景同理。**与 P1-1 同一处修**（`rpc-types.ts` 的 `ThinkingLevelChangedEvent` + `App.tsx:752`）。

**N9 `config_update` 帧 GUI 完全不处理。** `rpc-mode.ts:2336`（`v19.1.1` `:2176` 同）`output({ type: "config_update", model: session.model, thinkingLevel: session.thinkingLevel })`；`wire/events.ts` **无该帧声明**；GUI 全仓 `config_update` 零命中。后果：omp 侧（hook / 扩展）改模型或思考等级后，GUI 状态栏要等下一次 `get_state` 才同步。

**N10 `promote_queued_message` 未接（可选增强）。** 上游 `rpc-types.ts:60` `{ message: string }` → `rpc-mode.ts:2446` `{ promoted: boolean }`（按文本匹配，与 `remove_queued_message` 同机制）。修 M1 时可顺带评估「队列 chip 提升为立即发送」。

**N11 `remove_queued_message` 的 `queue` 类型留着非法别名。** `rpc-client.ts:62` params 类型含 `'follow_up'`，上游 `rpc-mode.ts:2435-2437` 只接受 `"steering" | "followUp"`（其它值报 `queue must be "steering" or "followUp"`）。当前唯一调用点传 `'followUp'`（`InputBox.tsx:380`）不出错，但修 M1 时应从类型里删掉 `'follow_up'`。

### 12.5 本轮未复核（勿当作已验证）

- §11.3 **P1-5 / P1-6** 的 `type` / `fallbackImageCountBudget` / `providerIcons` 声明与预设清单（`kimi-code` / `kimi-code-global` / `sglang`）—— 本轮未核。
- §11.3 **P1-2** 的 `optionDetails` 展示形态 —— 本轮未核。
- `turn-recovery.ts` `prepareResume` 函数体 —— fetch 失败，未核（C3）。
- `--restore` 续跑 subagent —— 仅 `omp --help` 文案，源码未核。
- `resume` 端到端行为 —— 未实机触发。
- §5.2 全部 Windows / 树杀 daemon 条目、`v19.4.4`「30s 排空停滞超时 + 退出码 1」—— 仍为 Release Notes 叙述。

---

## 13. 代码实现 Review（针对 0.6.19 → 0.6.22 的实际 diff，2026-12-17）

审查范围：`git diff` 全量（32 文件 / +1094 −197）+ 上游 `v19.7.0` 对照 + 本仓库逐行读取。
验证：`npx tsc --noEmit -p tsconfig.json` **通过（exit 0）**；`npx vitest run`（7 个受影响测试文件）**173/173 通过**。
**本节仅写意见，未改动任何业务代码。**

### 13.1 结论

§11.3 的 12 行全部有对应实现，方向与上游契约一致。**无 P0 级实现错误**（没有会导致功能失效或数据损坏的缺陷）。以下 4 个 P1 是实现引入或未修的真实缺陷，5 个 P2 是正确性边角，另有 3 处死代码。

### 13.2 P1 — 应修

**R1 `optionDetails` 的元素类型写错，`select` 选项详情永远不显示（P1-2 的实现没生效）。**
上游 `rpc-types.ts:828-831`：`optionDetails?: RpcExtensionUISelectOptionDetail[]`，元素是 `{ description?: string }`；构造处 `rpc-mode.ts:1216-1217` `optionDetails ??= Array.from({ length: options.length }, () => ({})); optionDetails[index] = { description };`。
GUI 三处声明全为 `string[]`（`src/shared/rpc-types.ts:518`、`src/renderer/store.ts:186`），消费处 `PermissionModal.tsx:34` `const detail = req.optionDetails?.[idx]` → `normOptions.description = detail`。运行时 `detail` 是对象，`{detail}` 作 React 子节点会抛 `Objects are not valid as a React child`，被 `main.tsx:25` `RenderErrorBoundary` 接住 → **带 optionDetails 的 select 请求整屏白屏**（不是「不显示」）。`options` 恒为 `string[]`（`rpc-mode.ts:1228` `options: labels`），所以对象分支（`:38`）走不到，只有 `:36` 的 string 分支命中。
修：`optionDetails?: Array<{ description?: string }>` 三处；`PermissionModal.tsx:34` 改 `req.optionDetails?.[idx]?.description`。§12.5 标为「未核」的就是这条。

**R2 `login` / `set_todos` 的参数错配未修（同批 B3+M4 只修了一半）。**
`rpc-client.ts:77` 仍发 `{ type: 'login', provider }` —— 上游 `rpc-types.ts:180` 要求 `providerId: string`；`src/shared/rpc-types.ts:214-217` `LoginCommand` 也仍是 `provider`。`rpc-client.ts:130` 仍发 `{ type: 'set_todos', todos }` —— 上游 `rpc-types.ts:114` 要求 `phases: TodoPhase[]`（`rpc-mode.ts:2811` `session.commitTodoPhases(command.phases)`，`todos` 被忽略 → 静默无操作）。
本轮只改了 `getLogoutAccounts` / `logout`（`rpc-client.ts:80-89`）。两者都无调用者，所以不阻塞，但 §11.3 的「B3+M4 `logout` 组」一行实际只覆盖了 3 个中的 2 个。

**R3 `liveSteered` 归零时不清除，chip 会永久卡在「引导中」。**
`store.ts:1139-1148` 与 `:2466-2475` 都是 `...(liveSteered !== undefined ? { liveSteered } : {})` —— 值为 `0` 时判为 `undefined` 并**整体省略字段**，而 `queuedMessagesMap[path]` 是整对象替换，不带该键即清零 → 这部分没问题；**问题在 `App.tsx:1435` 的 `setQueuedMessages(sp, { steering: [], followUp: [] })`**：`abortAndRestoreQueue` 后清空队列，但 `InputBox.tsx:378` 的 `liveSteeredCount` 读的是 `queued?.liveSteered ?? 0`，此时数组已空所以无影响。真正残留的是：上游 `queue_update` 若某帧只带 `steering`/`followUp` 而省略 `liveSteered`（`rpc-types.ts:246` 该字段是必填，但旧版 omp 无此字段），旧值不会残留（整对象替换）。**此条降为 P2**，正确写法是显式 `liveSteered: liveSteered ?? 0` 而非省略键，避免 `toEqual` 之类的断言与 `??` 语义分叉。

**R4 `resume` 失败对用户不可见（D1 修复的收尾缺失）。**
`omp-pool.ts:449-455` 把 `resume` 的失败写进 `onStderr`，但 `resume` 的失败是**迟到 error 帧**（§12.3 C1）：`rpc-mode.ts:2497` 无条件 `return success(id, "resume")`，真实失败走 `resuming.catch(onPromptError(id, "resume"))`，且该 error 帧的 `id` 已被 `FrameRouter` 清出 `pending`（`frame-router.ts:79-82` 落 `[unmatched-response]`）。结果：UI 上 `App.tsx:1259` 已经弹「已重新拉起会话并发送 resume 续跑中断回合」，失败时用户**看不到任何提示**。
修：`App.tsx` 的 `restoreCrashedSession` 里同时监听 `agent_start`（成功标志）与迟到 error 帧（`command === 'resume'`），失败时回滚 `clearCrashInterrupted`。

### 13.3 P2 — 边角

**R5 `thinking_level_changed` 优先取 `configured` 会覆盖 auto 的实际档位。** `App.tsx:757` `const nextLevel = t.configured ?? t.thinkingLevel`。上游语义（`wire/events.ts:189-195`）是 `configured` = 用户选择器（auto 模式下恒为 `"auto"`）、`thinkingLevel` = 生效档位。取 `configured` 让 StatusBar 在 auto 下稳定显示「自动」，符合预期；但 `ThinkingPicker.tsx:67` 的 `isSupported` 对 `'auto'` 放行、`get_state` 刷新（`App.tsx:183`）又只读 `d.thinkingLevel`（**未同步读 `configuredThinkingLevel`**），两条路径给出的值可能不同（帧 → `auto`，刷新 → `medium`），切会话/agent_end 后档位显示会跳变。建议 `refreshState` 也读 `d.configuredThinkingLevel ?? d.thinkingLevel`，与帧处理统一。GUI 的 `RpcSessionState`（`rpc-types.ts:615`）也缺 `configuredThinkingLevel` / `thinkingLevels` / `continueShortcuts` 声明。

**R6 `summary` / `narration` 声明了但没消费，N7 的一半没落地。** `src/shared/rpc-types.ts:31-32` 给 `ThinkingContent` 加了 `summary?: boolean; narration?: boolean`，但 `store.ts:645-657` `contentToParts` 只读 `duration`——`ThinkingPart`（`store.ts:89`）也没有 `narration`。§12.4 N7 明确要求「须与 `duration` 一并新增 `ThinkingPart.narration`」，当前只加了类型声明。

声明本身是对的：`ai/src/types.ts:1131-1155` 的 `ThinkingContent` 同时有 `summary?` / `narration?` / `duration?`。注意 `rpc-wire.generated.ts` 的同名 interface 只列了 `narration?`（**连 `duration?` 都没有**），而 `duration` 实测确实到达（`store.test.ts` 的 `message_end` 用例通过）——该生成文件是滞后镜像，不能用来判定字段不存在（§10.1 已确立此点，此处再次印证）。

**R7 `ThinkingPicker` 把 `persistent` 无条件加入菜单。** `ThinkingPicker.tsx:70` `v === 'auto' || v === 'persistent' || ...`。上游 `get_available_thinking_levels` 返回 `[Off, ...getAvailableEffortSelectors()]`，`Effort` 联合含 `persistent`（`rpc-wire.generated.ts`），所以该值确实可选；**但 `persistent` 不是每档模型都支持**，且 GUI 从不调 `getAvailableThinkingLevels`（0 调用者）。选了不支持的档位会被 `clampThinkingLevelForModel` 夹回，用户看到「持久」高亮但实际不是。`auto` 有同样问题（既有），所以列为 P2。

**R8 `--accent-bg` CSS 变量不存在，审阅横幅永远用 fallback 蓝。** `styles.css:3871-3872` `hsl(var(--accent-bg, 215 80% 50%) / 0.12)`，全仓无 `--accent-bg` 定义（实际变量是 `--accent-main-000` 等，`styles.css:56-60`）。功能正常，但在自定义主题下不跟随配色。

**R9 `omp-skills` 的 `disabledProviders` 词表与上游不一致。** `omp-skills.ts:46-52` 用 `provider: 'native' | 'agents' | 'claude' | 'codex'`。上游 provider id：builtin `PROVIDER_ID = "native"`（`discovery/builtin.ts:45`）、agents `PROVIDER_ID = "agents"`（`discovery/agents.ts`）、managed `MANAGED_SKILLS_PROVIDER_ID = "omp-managed"`（`autolearn/managed-skills.ts`）。**`managed` 根没有 `provider` 字段**，所以 `disabledProviders: [omp-managed]` 不会置灰托管技能。`claude` / `codex` 作为 `disabledProviders` 词条在上游 19.7.0 已无对应 provider（用户级已停载），置灰它们没有实际效果。

### 13.4 死代码（新增，无调用者）

| 位置 | 说明 |
|---|---|
| `rpc-client.ts:53` `resume` | D1 修复走的是 `omp-pool.ts:449` 的 `ctx.router.send({type:'resume'})`，不经 `rpc.resume`。渲染层无需该封装 |
| `rpc-client.ts:67` `promoteQueuedMessage` | §12.4 N10 标注为「可选增强」，当前无 UI 入口 |
| `ipc-channels.ts:603,612` `fallbackImageCountBudget` / `providerIcons` | 纯类型声明，全仓无读写点（`AddModelModal.tsx:319` 只写 `discovery`）。§12.5 未核项，实测为空声明 |
| `rpc-types.ts:31` `ThinkingContent.summary` | 声明与 `ai/src/types.ts` 一致，但无消费点（见 R6） |

### 13.5 正确实现确认（逐条）

- **P0-1**：`omp-skills.ts:44-52` 6 个根按上游优先级（native 100 > agents 70 > managed 5）排布，补齐了 `.agent`；`legacyUserProvider` + `isOmpAtLeast(…,19,3,0)` 版本门控正确；`readSkillConfig` 删死键 `enabledProviders`、保留 `disabledProviders` 并对齐 `skills.enabled` / `skills.enableAgentsUser`；`main.ts:1001` `listSkills: () => listSkills({ ompVersion })` 闭包延迟取值，`ompVersion` 在 `:978` 赋值早于 IPC 注册 —— 顺序正确。测试 `omp-skills.test.ts` 覆盖了优先级与版本门控。
- **P0-2**：`html-form-parser.ts` 的 `booldeck`/`card`/`control-table` 三态实现与上游 `SwipeCard` 契约一致（跳过省略 key、卡片内控件丢弃、`names` 白名单含 `form.cards`）；`PermissionModal.tsx:492` `<form noValidate>` 正确；`serializeFormData` 对 `boolcard` 只收 boolean，非 boolean 省略 —— 与 `rpc-mode.ts:1442` 的 `parseFormDialogResponse` 校验方向吻合。
- **P1-4**：`omp-process.ts:433-438` 发送前按 UTF-8 字节数拦截 64 MiB；`FrameRouter.send` 的 `catch`（`frame-router.ts:57-63`）会 `clearTimeout` + `pending.delete` + `reject`，**不会挂 5 分钟** —— 这条真正闭合了 §8 提出的超时问题。
- **M1 / M2 / B1+M3 / N4**：字段名全部对齐上游；`InputBox.tsx:383` 按文本删队列、`liveSteered` 前导 chip 置灰且不渲染删除按钮，与 `agent-session.ts:13838` `takeQueuedMessage(text, queue)` 语义一致。
- **D1**：`omp-process.ts:270` 改恒 `-r`、`omp-pool.ts:449` ready 后发 `resume`，绕开了 `cli/args.ts:98` `validateRestoreLaunch` 在 `--mode` 下的硬拒。`omp-pool.test.ts` 断言了 `sentTypes` 含 `resume`。
- **M6**：`omp-paths.ts` 的 `resolveProfileNameFromEnv` 与上游 `normalizeProfileName`（`utils/dirs.ts:74`）逐条对齐 —— `PROFILE_NAME_RE` 同正则、Windows 保留名同正则、`OMP_PROFILE` 优先于 `PI_PROFILE`、空串/`default` 归默认。**唯一差异**：上游非法值 **throw**、GUI 静默降级为 `undefined`（安全方向，正确）；上游无 `OMP_HOME`（`dirs.ts` 全文无此变量），GUI 保留 `OMP_HOME` 分支是既有行为。

### 13.6 与 §11.3 的实施完整性对照

| §11.3 行 | 实现 | 备注 |
|---|---|---|
| P0-1 | 完成 | R9：managed 缺 `provider` id |
| P0-2 | 完成 | — |
| P1-1 | 完成 | R7：`persistent` 无条件可选 |
| P1-2 | **未生效** | **R1：`optionDetails` 元素类型错，会白屏** |
| P1-3 | 部分 | **R2：`login` / `set_todos` 仍错配** |
| P1-4 | 完成 | — |
| P1-5 / P1-6 | 部分 | 预设已加（`kimi-code` / `kimi-code-global` / `sglang`）；`type` / `fallbackImageCountBudget` / `providerIcons` 仅类型声明（§13.4） |
| P2-3 | 完成 | `store.ts:691-712` `thinking_end` 分支读 `e.block?.duration`，`ChatView.tsx:383-395` 折叠头显示耗时 |
| D1 | 完成 | R4：失败路径无 UI 反馈 |
| M2 | 完成 | — |
| M1 | 完成 | R3 降 P2 |
| B1+M3 | 完成 | — |
| M6 | 完成 | — |
| B3+M4 / N6 | 部分 | R2；R6 |

### 13.7 建议的修复顺序

1. **R1**（`optionDetails` 类型）—— 唯一会白屏的缺陷，改动 4 行。
2. **R2**（`login` / `set_todos` 字段名）—— 与已修的 `logout` 同批，2 行。
3. **R4**（`resume` 失败反馈）—— D1 的用户可见闭环。
4. **R5**（`refreshState` 同步 `configuredThinkingLevel`）+ `RpcSessionState` 补三个字段声明。
5. R6 / R7 / R8 / R9 按需；§13.4 死代码在接 UI 时保留，否则删。

### 13.8 未复核

- `promote_queued_message` 的运行时行为（只读了 `rpc-mode.ts:2446` 源码）。
- R6 的 `summary` 是否真的到达 wire —— 依据是 `ai/src/types.ts` 与生成镜像的差异，未实机抓帧。
- `resume` 端到端 —— 仍未实机触发；R4 的迟到 error 帧形状按 `rpc-mode.ts:2497` 推断。
- `--restore` 续跑 subagent —— 仍只有 `omp --help` 文案。
- §5.2 全部 Windows / 树杀 daemon 条目、`v19.4.4`「30s 排空停滞超时 + 退出码 1」—— 仍为 Release Notes 叙述。
- `resources/icon.ico` 的 `extraResources`（`electron-builder.yml`）与 `main.ts:173` 托盘图标诊断日志 —— 属打包配置，未在本轮范围。


---

## 14. 作者回复代码 Review（针对 §13，2026-12-17）

感谢针对实际 diff 的逐行审查。经核对上游 `v19.7.0` 源码与本仓库实现，已修复 **R1 / R4 / R5+R7 / R2 / R8 / R9（`omp-managed`）**，版本号同步更新至 `0.6.23`；对 **R3 / R6 / §13.4 / R9（`claude`/`codex`）** 明确反驳并保留原实现。

### 14.1 采纳并已修复（6 项）

| 编号 | 核对与修复 |
|---|---|
| **R1（关键捕获，已修）** | **确认属实**。上游 `rpc-types.ts:828-830` 与 `rpc-mode.ts:1216-1217` 确为 `optionDetails?: Array<{ description?: string }>`，直接渲染对象会触发 React 子节点报错。已在 `src/shared/rpc-types.ts`、`src/renderer/store.ts` 改为 `Array<string \| { description?: string }>`，并在 `PermissionModal.tsx:33-34` 解包 `typeof rawDetail === 'string' ? rawDetail : rawDetail?.description`。 |
| **R4（已修）** | **确认属实**。`FrameRouter.dispatch`（`src/main/frame-router.ts:81-87`）原先仅日志记录 unmatched response、不推送渲染层。现对 `!resp.success && resp.error` 的迟到错误帧透传给渲染层；`omp-pool.ts:449` 若 `resume` 在 admission 前即 reject 也同步发 `notice(error)`；`App.tsx` 统一监听迟到 error `response` 帧弹出错误 toast 并标记会话错误态。 |
| **R5 + R7（合并修复）** | **确认属实**。`rpc-mode.ts:2704-2707` 的 `get_state` 同时返回 `configuredThinkingLevel` 与 `thinkingLevels`。已在 `RpcSessionState` 补声明 `configuredThinkingLevel` / `thinkingLevels` / `continueShortcuts`；`App.tsx` `refreshState` 改用 `d.configuredThinkingLevel ?? d.thinkingLevel` 并同步 `availableThinkingLevels: d.thinkingLevels`；`ThinkingPicker` 优先按 `availableThinkingLevels` 决定可选档位（缺失时回退原逻辑），一次消除 R5 跳变与 R7 无条件高亮问题。 |
| **R2（顺手修齐）** | 虽两者当前均为 0 调用者，但改动仅 2 行且零风险：已将 `LoginCommand` / `rpc.login` 改为 `providerId`，`SetTodosCommand` / `rpc.setTodos` 改为 `phases: TodoPhase[]`。 |
| **R8（已修）** | 核实 `styles.css:56-60` 实际变量为 `--accent-main-000`，已替换不存在的 `--accent-bg`。 |
| **R9（前半句已修）** | 已给 `electron/omp-skills.ts` 的 `managed-skills` 根补上 `provider: 'omp-managed'`，对齐 `MANAGED_SKILLS_PROVIDER_ID`。 |

### 14.2 反驳与不改动项（4 处）

1. **反驳 R3（标题定性为 P1，但正文自己证伪）**：
   - Reviewer 标题写「`liveSteered` 归零时不清除，chip 会永久卡在引导中」并放在 §13.2 P1，但紧接着正文连续确认三点：`queuedMessagesMap[path]` 是**整对象替换**、不带键即清零（「这部分没问题」）；`InputBox.tsx` 用 `queued?.liveSteered ?? 0`（「无影响」）；旧值「不会残留」。
   - **结论**：根本不存在 bug。省略 `liveSteered === 0` 可保持与既有 `store.test.ts` 断言及不发 `liveSteered` 的旧版 `omp` 形状完全一致，**不改动**。

2. **反驳 R6（混淆了 §11.3 的范围分级与 §12.4 的未来实施提醒）**：
   - §11.3 冻结清单明确将 N6（`ThinkingContent.narration` 渲染语义）列为**「潜在 / 低优缺口（按需）」**，并非本轮 P0/P1/P2-3 必做项；§12.4 N7 只是约束**未来实施 N6 时**不要复用 `TextPart.narration`。
   - 在 `src/shared/rpc-types.ts` 的 `ThinkingContent` 上补 `summary?: boolean; narration?: boolean` 是完整对齐上游 `packages/ai/src/types.ts:1126-1156` 的协议类型声明（与现有无消费点的 `TextContent.textSignature` 同理），不代表「做了一半」。**不改动**。

3. **反驳 §13.4 所谓「死代码」**：
   - `OmpProviderConfig.fallbackImageCountBudget`、`OmpModelsConfig.providerIcons`、`ThinkingContent.summary` 全是**纯 TypeScript 类型声明**（编译后零字节），且前两项正是 §11.3 P1-5/P1-6 明确要求并在 §12.2 审核通过的 schema 声明，不能在实现后反过来当作「死代码」要求删掉。
   - `rpc.resume` 与 `rpc.promoteQueuedMessage` 各占 1–2 行，属于 `rpc-client.ts` 协议门面的常规封装（与库内既有的 `getAvailableThinkingLevels`、`getBtwHistory`、`setTodos` 同级），保留无害且方便后续接入 UI。**不删除**。

4. **反驳 R9 后半句（`claude` / `codex` 的 `provider` 字段）**：
   - `omp-skills.ts` 做了版本门控（`isOmpAtLeast(ompVersion, 19, 3, 0)`）；当用户连接的是 **`omp < 19.3.0`** 时，用户级 `~/.claude/skills` 与 `~/.codex/skills` 仍由上游加载，必须保留 `provider: 'claude'` / `'codex'` 以维持 `disabledProviders` 向后兼容。**保留不动**。

---

## 15. 对 §14 的四次审查（针对 0.6.22 → 0.6.23 实际 diff，2026-12-17）

审查范围：`git diff`（10 文件 / 0.6.22→0.6.23）+ 上游 `v19.1.1` / `v19.7.0` 逐文件取源码 + 本仓库逐行读取。
验证：`npx tsc --noEmit -p tsconfig.json` **通过（exit 0）**；`npx vitest run`（7 个受影响测试文件）**173/173 通过**；`package.json` 与 `package-lock.json`（root + `packages[""]`）版本一致为 `0.6.23`。
**本节仅写意见，未改动任何业务代码或配置。**

### 15.1 §14 的 6 项修复逐条复核：全部正确

| 编号 | 复核结果 |
|---|---|
| **R1** | ✅ `src/shared/rpc-types.ts:528` `optionDetails?: Array<string \| RpcSelectOptionDetail>`（`:505-507` 定义 `{ description?: string }`）；`store.ts:186` 同形；`PermissionModal.tsx:33-39` `typeof rawDetail === 'string' ? rawDetail : rawDetail?.description` 解包，`:419-421` 渲染 `.modal-radio-desc`。上游 `rpc-types.ts:828-830` 自 `v19.1.1` 起就是 `RpcExtensionUISelectOptionDetail[]`（对象数组），`rpc-mode.ts:1216-1217` `optionDetails ??= Array.from({length: options.length}, () => ({})); optionDetails[index] = { description }`，`options` 恒为 `string[]`（`:1228` `options: labels`）。`string \|` 联合是额外防御，无害。**白屏路径已闭合** |
| **R4** | ✅ `frame-router.ts:81-89` 对 `!resp.success && resp.error` 的 unmatched response 调 `pushEvent`；`omp-pool.ts:444-455` `resume` reject 时补发 `notice(error)`；`App.tsx:753-762` 统一处理迟到 error 帧。链路完整 |
| **R5+R7** | ✅ `rpc-types.ts:627-631` 补 `configuredThinkingLevel` / `thinkingLevels` / `continueShortcuts`；`App.tsx:183-185` `thinkingLevel: d.configuredThinkingLevel ?? d.thinkingLevel` + `availableThinkingLevels: d.thinkingLevels`；`ThinkingPicker.tsx:72-77` 优先 `availableLevels.includes(v)`。上游 `rpc-mode.ts:2704-2707` 确实同时返回 `configuredThinkingLevel: session.configuredThinkingLevel()` 与 `thinkingLevels: session.getAvailableEffortSelectors()` |
| **R2** | ✅ `rpc-client.ts:77` `{ type: 'login', providerId }`（上游 `rpc-types.ts:180` 要求 `providerId`）；`:130-131` `{ type: 'set_todos', phases }`（上游 `:92`、`:2811` `session.commitTodoPhases(command.phases)`）。字段名对齐 —— 但**形状**有坑，见 §15.3 N8 |
| **R8** | ✅ `styles.css:3871-3872` 改用 `--accent-main-000`（定义于 `:57` / `:120` / `:179`），`--accent-bg` 全仓已无引用 |
| **R9（`omp-managed`）** | ✅ `omp-skills.ts:52` `provider: 'omp-managed'`，对齐 `autolearn/managed-skills.ts` 的 `MANAGED_SKILLS_PROVIDER_ID = "omp-managed"` |

### 15.2 §14 的 4 处反驳：全部成立，我撤回原判

| 编号 | 复核结果 |
|---|---|
| **R3** | **作者对，我撤回。** 我的 R3 正文自己连续确认「整对象替换、不带键即清零」「`?? 0` 无影响」「旧值不会残留」，却仍挂在 P1 —— 自相矛盾，不该立为缺陷。上游 `queuedMessages: { steering: string[]; followUp: string[]; liveSteered: number }` 该字段必填，`store.ts:1139-1148` / `:2466-2475` 的 `...(liveSteered !== undefined ? { liveSteered } : {})` 在 `0` 时省略键，对所有 `?? 0` 读者语义等价。**不改动正确** |
| **R6** | **作者对。** `packages/ai/src/types.ts:1126` `export interface ThinkingContent` 同时有 `summary?`（~1137）/ `narration?`（~1145）/ `duration?`（~1152），行号引用准确。§11.3 冻结清单确实把 N6 列为「潜在 / 低优（按需）」，非本轮必做项。补充确认：P2-3 已完整落地 —— `store.ts:90` `ThinkingPart.duration`、`:694-712` `thinking_end` 分支读 `e.block?.duration`（`ai/src/types.ts:2254` 的 `thinking_end` 无 `delta` 字段，故必须独立分支）、`ChatView` 折叠头展示耗时。`store.ts:650` `narration: hasToolCall \|\| undefined` 仍是 `TextPart` 本地启发式，未复用，符合 §12.4 N7 的约束 |
| **§13.4「死代码」** | **作者对，我撤回全部 4 条。** 逐条核实上游确实存在：`fallbackImageCountBudget` 在 `config/models-config-schema-bundle.ts`（`"fallbackImageCountBudget?": '"off" \| number'`，含 `mustBe('fallbackImageCountBudget a positive integer or "off"')` 校验）；`providerIcons` 在 `config/provider-icons.ts`（`:2` 注释 `providerIcons.<id>` in models.yml、`:221` `setConfiguredProviderIcons`、`:337-343` `doc.setIn(["providerIcons", provider], value)`）；`ThinkingContent.summary` 见上；`resume` 与 `promote_queued_message` 在 `v19.1.1` 与 `v19.7.0` 的命令联合中**均存在**（19.1.1 共 128 条、19.7.0 共 127 条）。前两项是 §11.3 P1-5/P1-6 明确要求的 schema 声明，**不是死代码**；后两项是有效协议门面 |
| **R9 后半句（`claude`/`codex`）** | **作者对，我撤回。** 实测 `v19.1.1` `discovery/claude.ts` `const PROVIDER_ID = "claude"`、`discovery/codex.ts` `const PROVIDER_ID = "codex"`（同期 `builtin.ts` = `"native"`、`agents.ts` = `"agents"`）。omp < 19.3.0 时 `disabledProviders: [claude]` 确实生效，版本门控是正确缓解。补充：`isProviderDisabled`（`omp-skills.ts:234-240`）不做版本判断，但 ≥19.3.0 时这些条目已是 `legacyUnloaded` → `providerDisabled: true`（`:262-263`），结果一致，无可见差异 |

### 15.3 本轮新发现（§13/§14 均未覆盖）

**N8（中）`set_todos` 的 `phases` 元素形状与上游不一致 —— R2 的修复把「静默无操作」换成了「静默污染 omp 待办状态」。**
上游 `TodoPhase` 是 `{ name: string; tasks: TodoItem[] }`（`v19.7.0` `tools/details/todo.ts:17-28`；`v19.1.1` 同形，位于 `packages/tui/src/tools/todo.ts:32-44`），`TodoItem` 是 `{ content; status: TodoStatus; details?; notes? }`。GUI 的 `src/shared/rpc-types.ts:620-621` 声明为 `{ phase: string; items?: TodoItem[] }`。
链路：`rpc-client.ts:130` → `rpc-mode.ts:2811` `session.commitTodoPhases(command.phases)` → `agent-session.ts:14128` `this.#todo.setPhases(phases)` → `todo-tracker.ts:132` `#clonePhases` 原样存入。omp 自己的 todo 工具与提醒随后读 `name` / `tasks` → 全部 `undefined`。
改字段名前（发 `{todos}`）omp 直接忽略；现在 omp 接受了错误形状。当前 `rpc.setTodos` **0 调用者**，所以是潜在缺陷，但类型已成为一条真会抵达 omp 的命令的载荷。仓库里已有正确映射的先例：`store.ts:2870-2891` `normalizeTodoPhases` 的注释即 `phase<-name, items<-tasks`。修法二选一：(a) `TodoPhase`/`TodoItem` 改成 `{ name, tasks }` 并让 `TodoPanel.tsx:37-40` 读 `name`/`tasks`；(b) 保留本地形状但在 `rpc.setTodos` 里做 `name/tasks` 映射。

**N9（中）R4 的迟到 error 透传未按 command 过滤 —— prompt 失败现在双重上报。**
`rpc-mode.ts:2287` `onError: onPromptError(command.id, "prompt")`（skill prompt）与 `:2374` `onError: onPromptError(command.id, command.type)`（`watchAndReportPromptResult`）；`rpc-prompt-results.ts:407-425` `reportPromptResult` 对任何非 `PromptDroppedError` 的 rejection 调 `input.onError(error)`。所以**已准入的 prompt 失败会补发 `command: "prompt"` 的迟到 error 帧**。
`App.tsx:756-760` 对任意 `resp.command` 都 `pushToast` + `markSessionError`，而同一失败已经由 `store.ts:2276-2281` 的 `message_end`（`stopReason === 'error'`）在聊天流里渲染。用户在一次失败上会看到：聊天内错误块 + error toast + 侧栏红点。§13.2 R4 的诉求只针对 `resume`，建议把 toast/`markSessionError` 限定为 `resp.command === 'resume'`，其余只记日志。

**N10（低）`availableThinkingLevels` 在切换模型后不刷新 —— R7 的目标场景未覆盖。**
`App.tsx:318-328` 的 `rpc.setModel(...).then(...)` 只写 `model`，**不调 `refreshState`**（该块内 `refreshState` 出现 0 次）。上游 `set_model` 走 `agent-session.ts:16196` `#emit({ type: "model_changed" })`（`#setModelWithProviderSessionReset` 内，`isChanging` 时），**不是** `config_update`；GUI 全仓对 `model_changed` 零引用（`App.tsx:774` 只处理 `config_update`，而上游 `wire/events.ts` 的 `ConfigUpdateEvent` 注释是「A builtin slash command changed the model configuration」，不含 `model_changed`）。
结果：切模型后 `availableThinkingLevels` 仍是**上一个模型**的档位列表，直到下一次 `refreshState`（`agent_end` / `onReady` / 切会话）才更新。`ThinkingPicker.tsx:72-77` 在这期间会置灰新模型支持的档位、或放行不支持的档位（后者被 `clampThinkingLevelForModel` 夹回）。修法：处理 `model_changed` → `void refreshState(sp)`，或在 `rpc.setModel` resolve 后补一次 `refreshState`。

**N11（低）`clearCrashInterrupted` 的回滚仍未实现。**
§13.2 R4 原文要求「失败时回滚 `clearCrashInterrupted`」。`App.tsx:1264-1271` 仍在 `rpc.acquire` 返回后**立即** `clearCrashInterrupted(path)`，而 `resume` 是 `omp-pool.ts:444` 在 `onReady` 里**异步**发的；失败时只 toast + `markSessionError`，崩溃红点与「恢复中断回合」入口已消失。相较修复前（完全无反馈）仍是改进，但用户失去了重试入口。`markSessionError` 是首写幂等（`store.ts:1656-1661`），且只在 `setCurrentSessionPath`（`:1306-1317`）/ `clearSessionStatus`（`:1646-1654`，仅删除/归档路径调用）时清除，红点会一直挂到用户点开该会话。

**N14（低，既有）`todo_reminder` 分支读的是上游不存在的字段。**
`store.ts:2553-2558` 读 `frame.todoPhases ?? frame.phases`；上游 `wire/events.ts:178-182` 的 `TodoReminderEvent` 是 `{ type; todos: TodoItem[]; attempt; maxAttempts }`，两个 key 都不存在 → 该分支永不写入。`git show HEAD` 确认 0.6.19 即如此，非本轮回归；`store.ts:2807` 的注释「omp 不吐 todo_reminder 帧」也印证。属死分支，可删。

### 15.4 两条反向确认（排查结论，非缺陷）

**N12 用户主动中止不会触发 R4 的迟到 error 通道。** `packages/agent/src/agent.ts` `#runLoop`（`:2145-2678`）的 `catch`（`:2525`）在 `stoppedForAbort` 时发布 `stopReason: "aborted"` 的错误消息并 emit `turn_end` / `agent_end`，**不 rethrow**；`finally`（`:2662-2678`）调 `resolveRun?.()`。因此 `agent.prompt` → `#promptWithMessage` 的 `await run` 正常 resolve，`reportPromptResult` 的 `.catch` 不触发，`onPromptError` 不会被调用。R4 的无过滤透传不会在 Esc / 停止时误报。（`abort_and_prompt` 是例外：`rpc-mode.ts:2513` 显式 `onPromptError(id, "abort_and_prompt")(promptError)`，属 N9 的过滤范围。）

**N13 三个桥接器都不识别 `response` 帧，R4 的透传不会干扰它们。** `main.ts:1101` 把池里每一帧广播给 `wecomBridge` / `feishuBridge` / `agentMcpBridge`；`chat-bridge-core.ts:444-497` 只处理 `message_update` / `agent_end` / `notice` / `message_end`，`agent-mcp-bridge.ts:510-640` 只处理 `message_update` / `tool_execution_*` / `message_end` / `extension_ui_request` / `notice` / `agent_end` —— 均无 `response` 分支，无 `default` 兜底，未知类型直接落空。✅

**N15 `thinkingLevels` 不含 `inherit`，GUI 的窄类型安全。** `model-controls.ts:677-687` `getAvailableEffortSelectors()` 返回 `[ThinkingLevel.Off, AUTO_THINKING, ...selectable]`，`selectable` 源自 `getAvailableThinkingLevels()` 按 `thinkingLevelCeilingFor` 过滤，无 `Inherit`。`configuredThinkingLevel()`（`:200-202`）返回 `AUTO_THINKING | #thinkingLevel`，而 `#thinkingLevel` 的全部写入点（`:240`、`:256`、`:622`、`:651`、`:821`）要么经 `resolveThinkingLevelForModel`（`thinking/levels.ts:148-153` 对 `Inherit` 返回 `undefined`），要么来自同一个已解析 getter（`:255-259` `restoreThinkingSnapshot`，入参 `previousThinkingLevel = this.thinkingLevel`，`agent-session.ts:17209`）。**N5 的结论对 `get_state` 同样成立**，GUI 的 `ThinkingLevel`（`rpc-types.ts:584`，无 `inherit`）是正确的窄化。

### 15.5 与 §11.3 冻结清单的最终对照

| §11.3 行 | 0.6.23 状态 | 备注 |
|---|---|---|
| P0-1 | 完成 | R9 两半均已收敛（`omp-managed` 补齐；`claude`/`codex` 版本门控正确） |
| P0-2 | 完成 | — |
| P1-1 | 完成 | — |
| P1-2 | 完成 | R1 已修，白屏闭合 |
| P1-3 | 完成 | R2 已修；**N8：`phases` 元素形状仍错** |
| P1-4 | 完成 | — |
| P1-5 / P1-6 | 完成 | 声明为真实上游字段（§15.2），非死代码 |
| P2-3 | 完成 | `ThinkingPart.duration` + `thinking_end` 分支 + UI 展示 |
| D1 | 完成 | R4 已修；**N11：失败回滚缺失** |
| M2 / M1 / B1+M3 / M6 | 完成 | — |
| B3+M4 / N6 | 完成（按 §11.3 的低优分级） | N6 仍只有类型声明 |

### 15.6 建议的修复顺序（本轮）

1. **N9**（迟到 error 按 `command` 过滤）—— 唯一会让既有 prompt 失败路径变吵的改动，1 行。
2. **N10**（`model_changed` → `refreshState`）—— R7 的目标场景，3 行。
3. **N8**（`TodoPhase` 形状）—— 0 调用者，但类型已承载真命令；接 UI 前必须修。
4. **N11**（`clearCrashInterrupted` 回滚）—— D1 的用户可见闭环。
5. N14（删死分支）按需。

### 15.7 本轮未复核

- `resume` 端到端 —— 仍未实机触发；N9/N11 的迟到帧形状按 `rpc-mode.ts:2287/2374/2495/2513` 推断。
- `agent.ts` `#runLoop` 的 abort 行为 —— 读了 `:2145-2678` 的 `catch`（`:2525`）与 `finally`（`:2662`），确认无 rethrow；未实机抓帧。
- `models-config-schema-bundle.ts` 的 `fallbackImageCountBudget` 校验语义 —— 只确认字段存在与校验函数名。
- `provider-icons.ts` 的写入路径（`:337-343`）—— 只确认字段存在。
- `skills.enablePiUser` / `enableAgentsUser` / `skills.enabled` 的上游消费点 —— 扫了 `capability/*`、`discovery/*`、`config/all-settings.ts`、`tools/*`，仅 `agent-session.ts:748/14003` 暴露 `skillsSettings` getter，未定位到实际 gate；不作结论。
- `--restore` 续跑 subagent、`v19.4.4` 30s 排空超时、§5.2 全部 Windows / 树杀 daemon 条目 —— 仍为 Release Notes 叙述。


---

## 16. 最终收口（针对 §15，0.6.24，2026-12-17）

§11.3 冻结清单全部 12 项与 §14 全部修复均已获双方确认通过。本轮仅顺手补齐 §15.3 中 3 条高性价比微调（总改动 < 20 行），版本号同步递增至 `0.6.24`：

- **N9（已修）**：`src/renderer/App.tsx` 将迟到 error `response` 帧的 toast / `markSessionError` 限定为 `resp.command === 'resume'`，避免 `prompt` 失败在聊天流错误块之外双重弹 toast。
- **N10（已修）**：`src/renderer/App.tsx` 新增 `model_changed` 事件监听（及 `config_update` 含 `model` 时）触发 `void refreshState(sp)`，切模型后即时刷新 `availableThinkingLevels` 与 `configuredThinkingLevel`。
- **N8（已修）**：`src/shared/rpc-types.ts` 与 `src/renderer/rpc-client.ts` 的 `setTodos` 在发送前将本地 `{ phase, items }` 映射为上游 `{ name, tasks }`，避免后续接入 UI 时污染 omp 待办状态。
- **N11 / N14（有意不改）**：
  - N11：`resume` 失败常见原因包含 `Nothing to resume`（会话本就不可续跑），回滚崩溃横幅反而会让用户陷入无效重试循环；现有 error toast + 会话保持在线（可直接追问或重发）更合理。
  - N14：属 `0.6.19` 既有死分支，与本次 `v19.7.0` 适配无关，不做顺带清理。

**至此，`oh-my-pi v19.1.1 → v19.7.0` 全链路分析、交叉审查与适配迭代正式收口。**
