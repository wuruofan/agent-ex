---
name: agent-ex-dispatch
description: 通过 agent-ex MCP server（agent_ex_submit / agent_ex_status / agent_ex_cancel）把编码任务派发给后台 worker agent（claude/opencode）执行。当用户想「派个任务给 claude 后台跑」「把 X 丢给 worker 做」「dispatch a task to the worker agent」「agent-ex 派活」「后台任务跑完了没」时使用本 skill。用户希望任务不阻塞当前对话、由独立 runner 进程在指定项目目录里干活、终态推飞书通知的场景都适用。用户提到「连续跑一批任务」「让 worker 依次做完这几件事」「起个 loop 自主推进」时**同样使用本 skill**——连续派发必须由本 skill 的规范裁决（批量连发 vs 有人值守的连续推进），不要裸发多个 submit。在派发前先用本 skill 的规范拼出自包含的任务 prompt（worker 不共享会话上下文），并遵守同目录写任务不并发、只读任务可并行、needs_input 续跑等约束。
agent_created: true
---

# Agent Flow Dispatch

> 📦 **安装方式**：skill **随 npm 包分发** —— 使用者 `npm i -g agent-ex-mcp` 后跑 `agent-ex skill install`
> （装出实体副本到 `~/.agents/skills`，并给本机存在的宿主各建一条软链；`agent-ex skill install`
> 需要 **`agent-ex-mcp >= 0.4.0`**）；本仓库开发者用
> `./scripts/install-skill.sh`（软链到本仓库，改完即时生效）。
> 只装某几家宿主用 `--agent <名字>`（`claude` / `claude-code` / `cursor` / `gemini` / `github-copilot` …，
> `'*'` = 全部需要建链的宿主），`agent-ex skill status` 能看谁还没链。
> **WorkBuddy 只扫 `~/.workbuddy/skills`、不读 `~/.agents/skills`** —— 但多数 WorkBuddy 安装自带
> 自动桥接脚本（`~/.workbuddy/hooks/sync-agents-skills.sh`），`agent-ex skill install` 会检测到并提示
> 「不用手工链」；没有该脚本的机器用 `agent-ex skill install --agent workbuddy` 补一条。
> ⚙️ **运行依赖**：等待环节调用 `agent-ex wait`，要求 **`agent-ex-mcp >= 0.3.1`**（`agent-ex` 需在 PATH 上）。
> 0.3.0 只有 `wait`；「[回来先查]」兜底所需的 `include_finished` 是 0.3.1 加的，旧 server 会静默吞掉它。
> 使用者 `npm i -g agent-ex-mcp`；本仓库开发者在仓库根 `npm link`。CLI 与 MCP server 的探针见「前置检查」。
> 🧩 **agent CLI 依赖**：agent-ex 自己不干活——真正写代码的是外部 CLI（claude / opencode）。
> 一个都没装时，`init` 可以下载一份 opencode 到 `$AGENT_EX_HOME/runtime/`（~174 MB，MIT 许可）。
> 走 zen 免费池意味着**任务内容与代码会发往 opencode.ai**；免费池会轮换、也可能 429——
> 那是上游的限流，不是本工具的 bug（任务会落 `failed` 并给出可读原因）。

## Overview

通过 agent-ex 的 MCP 工具把编码任务派发给**独立后台 worker**（真实 `claude` / `opencode` CLI，detached 子进程），立即返回 `task_id`、不阻塞当前对话；任务终态（完成/失败/取消）自动推飞书，无需轮询。worker 在指定 `project_path` 目录下工作，**不共享当前会话的任何上下文**。

## 什么时候用协作、什么时候自己干

「派给外部 agent」有三种形态，本质都是 `submit` 的不同 prompt，**不需要任何新工具**：

| 形态 | 典型 prompt | 落点 |
| :--- | :--- | :--- |
| **派发实现** | 自包含工单：目标 + 文件现状 + 验收标准 | worker 直接改文件 |
| **独立起草方案** | "读 docs/ 与代码，产出设计方案写到 docs/plans/xxx.md" | **落文件**，不留在对话里 |
| **相互 review** | "审阅 docs/plans/xxx.md，按可执行性/遗漏/矛盾列问题" | 审阅结论落文件或回对话 |

**该派**：
- 需要**独立视角**——方案不显然、想拿「第二意见」，或担心自己的思路已经跑偏；
- spec/plan 阶段的方案起草与 review——让外部 agent 读文档 + 代码产出判断，落成文件而不是留在对话里；
- 实现类任务且上下文能自包含地写清楚。

**别派**（这几条是铁律，优先级高于上面）：
- **返工量小且强依赖当前会话上下文**——审阅结论、按 Task 边界拆 commit 的 Task→文件映射、两条 nits。重新喂给 worker 比自己做更贵，而且容易走样。9/15 实测：一个 24 文件的脏树 + 6 处修正，自己做完（8 个 commit）比写一份能覆盖全部上下文的工单更快、更准。
- 需要与用户实时交互、或用户只是想讨论方案。

> 派发纪律见下方铁律；spec/plan 阶段的具体做法见「Phase 1：制定期勘察与制定 loop」，实现阶段的连续推进见「Phase 2：执行期自主推进 loop」。

## 铁律（违反会导致踩文件 / 丢上下文 / 误操作）

1. **prompt 必须自包含**：worker 看不到本会话内容。prompt 里必须写全：任务目标、项目路径、相关文件路径与现状事实、技术栈/约束、验收标准、Git 纪律、交付物格式。缺上下文 = worker 瞎猜 = 返工。
2. **同一 `project_path` 的写任务禁止并发**：裁量对象是**写**，不是目录——多个任务写同一目录会互相踩文件；**只读任务（模板 C，且不执行会写盘的命令）任意数量可并行**。派发前先查活跃任务，按 Step 1 的读写矩阵判定：写 × 写必须串行（等它终态）/ 换目录 / 向用户确认。
3. **worker 不做会话外动作**：默认在 prompt 中指示 worker **不要 git commit / push / 发通知**，只改文件并汇报变更摘要——除非用户在任务里显式授权。worker 以 `--dangerously-skip-permissions` 运行，没有二次确认。
4. **不轮询**：任务提交后返回 `task_id` 即结束本轮；终态会推飞书。只在用户主动问进度、或收到飞书/需要续跑时再查 `agent_ex_status`。**唯一豁免**：为「Phase 2」起的后台 `agent-ex wait` 进程，每个新 turn 最多查一次（见该节「[回来先查]」）——那是**接续**，不是盯进度。
5. **配置只读：写配置只能由用户发起，任务过程不构成授权。**
   - 「只读」随时可用：`profile list` / `config list` / `agent-ex doctor`（**不带 `--fix`**）。诊断不需要许可。
   - 「写」= `profile create|set|use`、`config set`、`doctor --fix`、以及任何对 `~/.agent-ex/config.json` 的直接编辑。**只有用户在本轮明确要求时才执行**，并在回报里写清改了哪个字段、从什么改成什么。
   - **禁的是因果，不是命令**：为了让任务跑下去而写配置——429/额度上限、free 池全挂、模型下线、超时、失败、同目录冲突——一律停、报告、给选项；不得用换 profile / 换默认 / 调超时 / 改密钥把任务"救活"。
   - **"顺手"同样禁止**：清理旧 profile、补 `path_dirs`、切默认、调 `timeout_sec`，没有用户当轮指令就不做。需要不同超时或模型时用 `submit` 的参数，不要改默认。
   - **参数口径：`allow_metered` 只在「切到**当前默认档以外**、且会花钱的 profile」且用户本轮明确指定了那个 profile（或明确同意付费）时传。** 用**当前配置里的默认档**（`defaults.profile`）**不需要**它——那是用户自己的选择，agent 照着用就行；切到免费档也不需要。它是**参数**不是配置，同样能被 agent 自己加上（老 server 上还会被静默剥离 ⇒ 以为闸门在工作）。429 / 额度上限 / free 池全挂 / 模型下线 / 超时 / 失败 / 同目录冲突 **都不构成同意计费**——遇到这些一律停、报告、给选项，**不要加 `allow_metered: true` 重试**。
   - 判据一句话：**这行命令是用户这轮让我干的吗？** 不是，就只读。

## 前置检查（Preflight）

调用工具前确认：

- **包版本门槛 `agent-ex-mcp >= 0.3.1`**：`agent-ex wait` 自 0.3.0 起提供，但 Phase 2「[回来先查]」兜底要用的 `agent_ex_status({ include_finished: true })` 是 **0.3.1 才加的**。0.3.0 的 server 会**静默剥离**这个未知参数、只返回进行中的任务 → 空列表，宿主分不清「不支持」和「真的没有任务」。
- **MCP server 能力探测**：`agent_ex_version` 报告 < 0.3.1，或 `tools/list` 里 `agent_ex_status` 的 schema 没有 `include_finished` ⇒ 旧 server。此时**不要**把空列表当成结论：让用户升级到 >= 0.3.1，或用手上已知的 task_id 走 `agent-ex wait <id> --once`。`agent-ex wait --help` 只能证明 CLI ≥ 0.3.0，**不能**证明 MCP server 有这个参数（两者可能是不同构建）。
- **计费闸门能力探测**：`tools/list` 里 `agent_ex_submit` 的 schema 有没有 `allow_metered`。**没有 ⇒ 不能声称"闸门生效"**：切到计费档 profile 的派发必须先取得用户明确同意（人工确认，而不是靠参数兜底）。两种旧 server 形态都不能当成"闸门在工作"：≥ 0.3.1 的 `.strict()` 会**响亮拒绝**未知参数（`Unrecognized key(s)`），0.3.0 的非 strict 会**静默剥离**它。
- **CLI 版本门槛 `agent-ex >= 0.3.0`**：Phase 2 的等待改用 `agent-ex wait`，旧包（0.2.0 及更早）没有这个子命令。探针 `agent-ex wait --help`：新版 **exit 0** 且打印 `usage: agent-ex wait <task_id> …`；旧版 **exit 2**，把 `wait` 当未知子命令并打印 `no command: start the MCP server on stdio`——此时**不要继续调用**，旧版会静默起一个等 stdin 的 MCP server（挂住不返回）。没装全局包时：正式路线 `npm i -g agent-ex-mcp`，源码路线在仓库根 `npm link`；宿主 shell 里找不到命令时可退回 `npx -y agent-ex-mcp@latest wait <task_id>`（每次走 npx，更慢且要联网）。实际等待时**以 stdout 的 `WAIT=` 行为判据**，不要只看退出码（`WAIT=timeout` 也是 exit 2，与旧版撞码）。
- MCP server 可用：工具名 `agent_ex_submit` / `agent_ex_status` / `agent_ex_cancel`（WorkBuddy 中可能带前缀如 `mcp__agent-ex__*`）。若工具不可用，先检查 `~/.workbuddy/mcp.json` 注册与 `agent-ex/dist/server.js` 是否已 build，**不要**尝试用其他方式派发。
- 需要 worker 干活的机器上 `project_path` 存在且可写；executor 的 agent CLI 已配置（`$AGENT_EX_HOME/config.json`，默认 `$HOME/.agent-ex/config.json`）。运行时密钥在 `$HOME/.agent-ex/.env`，**不要**在 prompt/参数里写任何密钥。
- **未初始化（`error_code: "not_initialized"`）**：`agent_ex_submit` 返回这个码，说明这台机器**还没跑过 `init`**（`$AGENT_EX_HOME` 下没有 `config.json`）。响应里带 `next_command` 与 `download_hint`。处理顺序：
  1. **先问用户**——`init` 属于铁律 5 的「写配置」，而下载 opencode（~174 MB）更是用户可感知的外部动作。**不要**自作主张代跑。
  2. 用户同意后按 `next_command` 执行。若机器上**一个 agent CLI 都没有**（claude / opencode 都没装），再加 `--download-opencode`：`npx agent-ex-mcp@<当前版本> init --yes --download-opencode`。注意 `--yes` 单独跑**不会**下载（174 MB 必须是显式决定）：缺 CLI 时它会 exit 2 并把该命令打印出来。
     **执行时加硬超时**（`timeout 20`）：`--yes` 要 0.7.0 才有，旧版会忽略它并挂住（见「前置检查」里的版本门槛）。超时或长时间无输出 ⇒ 判定为旧版，停止代跑，把 `agent-ex init`（交互式）交给用户在终端执行。
  3. 跑完**原样**重新提交一次原来的 prompt——worker 不共享会话上下文，重写 prompt 等于换了个任务。
- **`init --yes` 的版本门槛 `>= 0.7.0`**：`--yes` / `--download-opencode` 是 0.7.0 才加的。旧版会**忽略**这两个 flag、退化成交互式 readline，在 stdio 被宿主长期持有的环境里**挂住不返回**（实测：0.6.0 带 `--yes` 10s 未退出；0.7.0 同样条件 76ms 退出）。所以①先看 `agent_ex_version`，< 0.7.0 就别跑 `--yes`；②非要跑也**必须带硬超时**（`timeout 20 …`），超时即判「旧版」，改为让用户自己在终端跑交互式 `agent-ex init`——**不要**重试同一条命令，重试只会再挂一次。
- 飞书通知 `dry_run` 状态：`config.json` 中 `notify.dry_run=false` 时终态会**真发飞书**；首次验证链路可先确认该配置。

## Workflow

### Step 1 — 并发检查（判据是「写」，不是「目录」）

调用 `agent_ex_status`（不带 `task_id`）列出活跃任务。`agent_ex_submit` 返回的 `warning` 只报「同一 `project_path` 有活跃任务」，**不区分读写**——判读看下表（铁律 2 的判据在这里展开）：

| 本单 \ 在途 | 只读在途（模板 C） | 写在途 |
| :--- | :--- | :--- |
| **只读** | ✅ 任意并行 | ⚠️ 可并行；但**任何依赖当时树快照的结论**（计数 / 全量 grep / 行号 / 调用链 / 行为验证）都必须在写任务终态后复核 |
| **写** | ⚠️ 同上 | ❌ 串行：等终态 / 换目录 / 向用户确认 |

> 「只读」的判据是**模板 C 且不执行会写盘的命令**。跑测试 / 构建的「只读勘察」会写 `.vitest` 缓存、`tsbuildinfo`、`coverage/`——那是写任务，按写 × 写 处理。只读性靠 prompt 自律，不靠机制。

不同 `project_path` 的任务一律可并行，不受影响。

**用户问「能不能一起派 N 个任务 / 让 worker 连续跑」时，先分两类，别混为一谈：**

- **批量连发（N 个任务之间没有复核）→ 不能。** 理由可查：`agent_ex_submit` **没有批量/链式字段**（只有 `prompt` / `project_path` / `profile` / `timeout_sec` / `continue_of` / `allow_metered`），"一起派"只能是连发 N 个；而同 `project_path` 的写任务又禁止并发 ⇒ 同仓写任务本来就会串行化，**付了批量的代价却拿不到并行收益，只是把中间的 review 闸门拆掉**。闸门正是缺陷的唯一发现点（9/21 实测三例：spec 内部断言数自相矛盾——写工单时才发现、假参数、以及"0 fail"其实是沙箱有 `ps` 的环境依赖），批量派发会把每一条都变成 worker 的自报。另两条：串行时**任务 2 的基线 = 任务 1 未复核的产物**（缺陷在 1 与假回归在 2 无法区分）；待核报告**三份一起核并不比逐个核便宜**，却失去了在下一任务开始前用 `continue_of` 反问的机会。
- **有人值守的连续推进（等终态 → 复核 → 按置信度决定是否派下一个）→ 可以**，见下面「Phase 2：执行期自主推进 loop」一节。
- **真正自洽的批量条件**：文件面互不相交 + 无输出依赖 + 各自带可执行判别器，且每个任务之间**必须提交**——按此标准绝大多数"后续任务"不成立，逐个派更省。

**别用"历史上没发生过"论证"没有需求"**（9/23 自查并撤回的一个循环论证）。历史 66 个任务的执行区间**零重叠**（同 `project_path` 0 对、跨全部 0 对），但零重叠正是并发禁令的产物，拿它反推"无并行需求"是循环论证。改用不受禁令影响的判据重测 51 个连续任务对（问的是"事后看是否本可并行"）：**文件面有重叠 69%**（最多重叠 11 个文件）、prompt 无前序依赖信号 73%、间隔 ≤60min 占 29%，**三条同时成立仅 2/51 ≈ 4%**。⇒ 结论方向没变但根因换了：**阻碍并行的是任务本身的性质，不是纪律**——一个 plan 拆出的 Task 1/2/3 天然落在同一片代码上。**杠杆在派发前的任务分解（拆成文件面不相交的任务），不在调度器**；调度器层面的并行加上也用不上。

**并行 / worktree 隔离的评估结论（9/23，结论：先别上）**：worktree **不需要改 agent-ex 一行代码**（`project_path` 已是任意目录，`submit.ts:78/80` 只校验 `isDirectory`），但有两个 P0：① **工单里的绝对路径全部失效**——派发前自检清单第 1/2/4 项都靠绝对路径写进 prompt，进 worktree 后全变成 `/tmp/af-*/…`；且 `files_changed` 存的是以 `project_path` 为前缀的绝对路径，复核时 `git diff` 对不上，需要前缀翻译。② **未提交工作不进 worktree**——HEAD 常在 WIP 分支、工作树常脏 ⇒ worktree 基线 ≠ 实际状态，是"任务 2 没有基线"的放大版。另有 P1：gitignore 产物缺失（motelet 有 6 处 `node_modules`，根 385M，每个 worktree 要么重建 6 处软链要么重装）、回流 merge 冲突。**没有明确收益场景前不要上 worktree**；真要上，先手动 worktree 派一个真实任务，实测那两条 P0 是否可控。

### Step 2 — 拼自包含 prompt

按 `references/prompt-templates.md` 的模板拼装，核心字段：

| 字段 | 说明 |
|---|---|
| Mission | 一句话目标（做/修/查什么） |
| Context | 项目路径、技术栈、相关文件绝对路径、现状事实（关键！worker 看不到会话） |
| Constraints | 允许/禁止改动范围、遵循的规范（如 commit 风格、目录约定） |
| Acceptance criteria | 可验证的编号验收清单 |
| Git discipline | 默认"不 commit/push，只改文件并输出变更摘要"；用户授权才放宽。**例外——任务序列已作为 plan 预先批准时（见「Phase 2：执行期自主推进 loop」末段），在工单里指示 worker 每完成一个"实现+验收都过"的里程碑就地 commit（不 push，遵循仓库 commit 风格）**：超时被杀时未提交工作近乎全损，里程碑 commit 让 salvage 成本趋近零，也让"改到一半"的脏树自带可回退边界（9/28：两个超时单的产出全靠人工 salvage 代提交抢回，若已里程碑化则无需人工） |
| Deliverables | worker 最终要交什么（摘要/文件清单/测试结果），以文字汇报给调度方 |

#### 工单粒度与预算（9/28 实测：5 单 3 超时，粒度与 timeout 一起定）

当日数据：11/19min 的单 plan 任务全过；合并单 69/90min 险过；两个超时（60/60、90/90）都死在**全量回归的尾巴**而非实现——验证单被杀时对抗测试已 15/15 通过、就差套件集成。超时不重试且报告必然截断（见 Step 4），每个超时近乎一次全损的尝试。

- **一张工单 = plan 的一个 Task，不合并**。当日唯一接近超时还幸存的就是合并单（69/90）。
- **"实现"与"全量回归/收尾"拆成两张**：凡工单包含"跑全量测试套件"或横跨两个子系统（如 gateway+TUI），把回归尾巴单独成单——回归尾巴单独跑总能在预算内完成，报告也不截断。
- **验证类任务是例外：不拆、改加预算**。对抗测试与全量回归共享同一份工作现场，拆开意味着下一张工单花 20-30min 重新熟悉代码；这类单直接把 `timeout_sec` 提到 10800（实测 5400 差约 10min）。
- **经验阈值：预期工作量 ≤ 预算的 75%**（3600s 预算 ⇒ 预期 ≤45min）。plan 本身切得细时（11/19min 的单）**不要过度拆**——每多一张单多一次派发往返、人工验收窗口与上下文重建，是负收益。

- **🔒 硬约束：worker 上下文在 ~72k tokens 就会触发压缩**（10/2 实测，非配置笔误）。压缩后 agent 丢失状态 → 重读同一批文件（实测 `backup.ts` Read 19×/Edit 17×、`handlers.ts` Edit 22×）→ 单调拉长耗时 → 撞超时。**加 `timeout_sec` 治不了这个**，只会让锯齿多循环几轮。
  - **根因链**（claude-code v2.1.150 反推）：MiniMax 模型不在 Claude 模型表 → 兜底窗口 `_L_=200000`；`CLAUDE_CODE_AUTO_COMPACT_WINDOW=384000` 被 `Math.min` **静默截断为 200000**；再乘 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=40`（在 `~/.claude/settings.json` 的 `env` 块）⇒ 阈值 `min(180000×0.40, 180000−13000) = 72000`。实测峰值 71670，吻合。
  - **这两个变量不是重复配置，是乘法关系**，不要因为"看起来重复"就删错：`PCT_OVERRIDE` 管比例、`AUTO_COMPACT_WINDOW` 管绝对窗口，后者永远被模型窗口 `min` 压制。
  - **`AUTO_COMPACT_WINDOW=384000` 不是"无用配置"，是"永不生效的 ceiling"**——语法合法、表达意图，但 `Math.min(200000, …)` 使其恒等于 200k。留着无害，**但别误以为它在起作用**。真正的浪费是：MiniMax 服务端实测支持 **1,000,000 tokens**（1,041,362 tok 返回 200；再高一档 400 `context window exceeds limit (2013)`），而客户端只承认 200k，**浪费了 80% 的服务端能力**。
  - **✅ 想要「大窗口 + 可调压缩比例」，正解是给模型名加 `[1m]` 后缀**（10/5 实测，官方机制）：`bW(H){ return /\[1m\]/i.test(H) }` ⇒ `JG()` 在兜底 `_L_=200000` **之前**就返回 `1e6`；`LG()` 里有 `.replace(/\[1m\]$/,"")` 证实这是官方约定的后缀。反向开关是 `CLAUDE_CODE_DISABLE_1M_CONTEXT`。**实测**：`ANTHROPIC_MODEL=MiniMax-M3.1-Flash-Preview[1m]` ⇒ `modelUsage.contextWindow` 从 `200000` 变 `1000000`，且 init 的 `slash_commands` 里 **`compact` 仍在** ⇒ **自动压缩完整保留**。
  - **推荐配置（可调比例 + 512k 上限）**：
    ```json
    "ANTHROPIC_MODEL": "MiniMax-M3.1-Flash-Preview[1m]",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "512000",
    "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE": "90"
    ```
    阈值 = `min(1e6, max(1e5,512000)) − 20000 = 492000` 再乘 PCT ⇒ `min(492000×0.90, 492000−13000) = 442,800`。PCT=70→344,400；80→393,600；不设→479,000。**加了 `[1m]` 后 `AUTO_COMPACT_WINDOW` 才真正生效**（`Math.min` 的另一侧从 200k 变成 1e6）。**这三个 key 必须成对/成套设**——只加 `[1m]` 而不设 window，阈值会涨到 967,000 逼近服务端 1M 红线。
  - **端到端实测已验证**（同一份 ~857k token 负载 = 8 个 `cat` × ~107k）：`[1m]`+`window=100000` → **压缩 ×2**；`[1m]`+`window=512000` → **压缩 ×0**；不带 `[1m]`+`window=100000` → 压缩 ×2。⇒ 既证明 window 在 `[1m]` 路径下真实生效，也证明 **512k 下自动压缩仍活着**。
  - **备选（不依赖 `[1m]`）代价明确**：成对设 `DISABLE_COMPACT=1` + `CLAUDE_CODE_MAX_CONTEXT_TOKENS=512000` 也能到 512k（`JG()` 只在 `DISABLE_COMPACT` 为真时读后者），但会**禁用 `/compact` 命令**（实测 init 的 `slash_commands` 里 `compact` 消失）、提示语退化成 `Context low (X% remaining) · /clear to continue`，**撞到上限直接报错、无任何自动救援**。⇒ 除非特殊需求，优先用 `[1m]`。
  - **`buildAgentEnv()` 不继承 `process.env`**（只有 `HOME`/`TMPDIR`/`PATH` + profileEnv），但 **`HOME` 会传** ⇒ claude 二进制自己读 `~/.claude/settings.json` 注入 env，所以 `settings.json` 里的值对 worker 仍然生效。改配置要认这条路径。
  - **要改阈值就在 agent-ex 侧改，profile env 优先级更高**（10/5 查证，反直觉但已验证逻辑链）：`~/.claude/settings.json` 的 `env` 块**不会**覆盖已存在的环境变量——`kf5()` 只在 `JN8` 非 null 时才过滤，而 `JN8` 需要 `CLAUDE_CODE_ENTRYPOINT ∈ {claude-desktop, claude-desktop-3p, local-agent}` 才非 null；**agent-ex 不设 ENTRYPOINT ⇒ `JN8=null` ⇒ `Object.assign` 无条件写入**。⇒ 修法：在 `~/.agent-ex/config.json` 的 `profiles.default.env` 里**同时**设 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`（如 `"90"`）和 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`。**两个都要搬**——只搬窗口不搬比例，settings.json 的 40 仍会通过 HOME 生效。
  - **派发时的实际判据**：单张工单的**累计工具调用数控制在 150 以内**。10/2 实测 85 个任务的分档——1–30 次压缩率 4.5%/超时 0%；30–80 次 21.7%/0%；80–150 次 41.4%/13.8%；**150–250 次压缩率 100%**；250+ 次超时率 66.7%。这个数字比 `timeout_sec` 更早暴露"这单会超时"。
  - **判断某单是否会超时**：查 `~/.agent-ex/logs/task_*.jsonl`，数 `type:"assistant"` 里的 `tool_use` 数量；>150 就先拆。

#### 派发前自检清单（来自 9/3 真实任务演进）

不要把"能查的"丢给 worker 自己去查——调度方事前查清能让 prompt 字数翻 3-5 倍但 worker 跑得更快、token 用得更省。派发前对照下面 9 项自查，每项**写进 Context** 而不是口头交代：

1. **项目路径 + 技术栈 + 构建/测试命令**：从仓库根 `package.json` / `AGENTS.md` 现拿，不要凭印象。⚠️ `README.md` 是**用户文档**（安装 / 配置 / 排错），**不含构建与测试命令**——别在那儿找。
2. **必读文档**：项目内 spec/plan/调试文档（如 `docs/superpowers/plans/xxx.md`、`docs/debug/yyy.md`）的**绝对路径**——worker 自己 `find` 可能错过。
3. **已跑过的命令与结果**：你（或前序 worker）已经做过的"事实"——如"`bun --version` 输出 1.4.0"、"已 grep 确认 render-node-to-output.ts 双改动共存"、"前序 worker 在 5 次采样中测得 CPU 53%"。**标注来源**（"由调度方已确证 / 由前序 task_xxx result 第 §Y 节确认"）。**计数类结论必须连口径一起给**（数的是什么、在哪份语料上数的）——9/15 实测：一次 `grep` 把"自动压缩触发 0 次"数成 8 次并推出成本论证，语料里命中的全是对话引用的源码文本；口径错的数字会让 worker 照着假前提动手（`references/confidence-check.md` 第 10 条）。**任何写进工单的机器标识符（sha / 版本号 / 端口 / 行号）都必须由命令现取，不许手打**——9/30 实测：工单里一个 40 位 sha 的尾部 33 位是编的，`git rev-parse --verify` 直接报 `fatal: Needed a single revision`，worker 第一步就撞空（它自己 `rev-parse HEAD` 纠正了，但这份工单的"钉住 <sha>"本意全废）。要钉版本就写 `$(git rev-parse HEAD)` 让 worker 现取，或写短 sha 并注明"以 `rev-parse` 为准"。
4. **已 grep / 已 cat 过的嫌疑代码行号**：如"`use-selection.ts:116/136 setter 在 127/143 行`"。worker 不用再排查，直接读这些行号就能动手。
5. **已知失败模式 / 排除路径**：如"8-26 文档 §1.6 记载 `--parallel=2` 158s/12 fail 兜底基线"、"已确认不是 `mock.module()` 污染"。让 worker 不要重走已排除的路。
6. **环境陷阱**：机器上并存多个版本（双 bun、双 claude、双 node）、用户的预存在 dev 进程、PATH 注入要求——这些 worker 会踩。
7. **验收标准可证伪吗（派发前先自己跑一遍）**：逐条读 plan/验收清单里的命令，尤其 **grep/search 类**——搜索范围里是否包含**本任务将要新建的文件**？那种「期望无输出」的验收从设计上就不可能成立。9/13 实测：一条 `grep -rn "read_spec_section" gateway/src gateway/test` 期望无输出，而该任务正要新建的 tripwire 里就写着这个字符串 ⇒ 该验收**永远不可能通过**，worker 只能误报 "No matches found"。**发现不可证伪的验收，先改 plan 再派发**；同理，把本机已知的**环境性失败**（如沙箱禁 `ps` 导致某测试必失败）写进 prompt，标注"这些失败不是你造成的"，否则 worker 要么瞎修要么漏报。
   **七个更隐蔽的变体（9/15-9/16 实测，同一份 plan 上先后抓到 5 处 + 10 处 + 3 处；第 7 条 10/01 补）**：
   - **算术不闭合的断言**：验收里的数字**根本够不到它要越的那条线**。9/15 实测：回归 pin 写 `usage.input = 100_000`，而阈值是 `contextWindow - bufferTokens` = 200,000 − 13,000 = **187,000** ⇒ 该断言按字面写**不可能通过**，worker 只会把它"修"成一个**因为错误原因而变绿**的断言。判据：把验收里的**每个数字代入式子算一遍**，别只读文字。同理——断言里若写 `!==` 来区分两个函数，先确认 fixture 上**两者真的不同**（9/15：无 usage 时两个估算函数回落到同一条 walk ⇒ `!==` 恒假，断言是空的）。
   - **plan 的行号会在任务落地后失效**：同一份 plan 里的任务串行落到**同一个文件**时，**先落地的那个任务会让后面所有任务的 `:NNN` 全部偏移**。9/15 实测：B1 给 `context-compactor.ts` 加了 9 行 ⇒ Task 3 的 `:107`/`:142` 变成 `:108`/`:151`；照 plan 字面改会改到**另一行**（`const messages = context.messages;`）而且**改完看起来是对的**。⇒ 派发前对每处 `:NNN` 用 `git log -S`/直接读树**重新推导**，并在 prompt 里给**当前**行号 + 明确写出"这是 post-<前序任务> 行号"。**重新推导必须覆盖该节全部 `:NNN`，抽查不构成核对**：9/16 实测，先抽查 2 处 → 报"2 处失效"、看起来已核完；全量重推 → **6 处失效**（另有 4 处因行号正确而抽查不到）。数字小到像一个正常的抽查结果，正是它危险的地方。
   - **前序任务的产出会推翻后续任务的断言**（行号失效的语义版）：一个「清点 / 勘察」类任务的结论落地后，同一份 plan 里**别的 Task 的断言可能已经不成立**，而错的那句仍写在 plan 上等着被执行者照做。9/30 实测：Task 1（出站调用点清点）证明 `permission-assembly.test.ts` 的探针切片是**扁平**字面量 ⇒ Task 5 那句「本任务若重排该对象字面量，它会红 —— **预期内的假红**」是过强的，而它的危险不是多写一句废话：Task 5 的执行者会按它把**真的语义信号**（锚点失配 / 字段被删）归进「假红」放过去。⇒ **复核一个任务时，除了它自己那节，还要扫一遍「它新产生的事实在哪些别的 Task 上是前提」，并在同一个 commit 里修掉**（零成本：你手上就有新事实，执行者没有）。
   - **断言的"范围"大于它的"意图" ⇒ 会为错的理由变红**（前两条的镜像）。9/15-9/16 实测：验收写"prompt 里不出现「系统」"，而该断言的**真实意图只是角色标签**（`[系统]` 不该再出现），可是同一任务要新写的 prompt 模板**故意保留中文说明性散文**（跟随 reply-language），正文里合法地出现"系统"二字就让整条断言失败。⇒ 逐条问"这条断言的**主语范围**是否就是我要测的东西"；否定式断言尤其要先划边界（限定到被改造的那一段文本，而不是整个产物）。
   - **验收要用一个"没定义的量" ⇒ worker 会连比较式一起发明**。9/16 实测：Step 写"then check the hard limit (`summaryContextWindow`) for ④"，这是**方向不是算术**（比什么、`>` 还是 `>=`、留多少余量都没写），而同 plan 的测试要点里**有一条必须触发 ④ 的验收** ⇒ 谁写那条 fixture 谁就得顺手发明比较式，再对着自己的发明写测试。⇒ 逐条问"这一步里的每个量，**定义**在哪？"；只要某个量在 plan/spec 里搜不到定义，就**先补定义再派发**（本轮补出 D17，并顺带发现按最自然的读法 ④ 是**永远不会及时生效的死分支**——余量项不能省）。
   - **要求 worker 补 pin，却只给语义不给算术 ⇒ 夹具会没有判别力**（第 4 条的镜像）。9/16 实测：plan 写"两条 `user` 验收行拆成独立测试"，worker 照做了、断言也如实，但**没有任何变异能让它们红**——夹具是"巨大 user + 一条小 assistant"，规则写错也不会有任何 `trimmed.*` 变化（实测把 `user` 计入预算后四个测试文件 **89/89 仍全绿**，而"`user` 不进软预算"正是这轮设计的核心权衡）。判据："这条断言能红"≠"这条断言有判别力"。⇒ 工单里凡是要求"补一条 pin"的地方，必须同时给**算术**：夹具里那个"规则错了就会被销毁"的行 + 一条证明输入真的越线的断言（本例 `serializedChars > SUMMARY_INPUT_TOKEN_BUDGET * 4`）。少了后者，前几条会在下次有人调夹具尺寸时一起变空洞，而它自己不会报错。
   - **「跑一次看结论」的取证步骤，两臂给出同一个粗粒度观测 ⇒ 结论是反的，而且看起来有证据**（第 5 条的同族）。10/01 实测：plan 要判「每轮 `clearFileReadState()` 对 `file_edit` 的 stale-check 有没有额外语义」，对照实验却只跑**一个场景**（盘上文件已被改过），而该场景下**有清空 / 无清空两边都拒绝**（`not_read` vs `file_modified_since_read`）⇒ 按 plan 自己写好的规则「结论相同 ⇒ 无额外语义 ⇒ 可删」，会**删掉一个承担语义的每轮调用**（正是该 plan 上一轮的 P0）。真正有判别力的是**另一格**（盘上未变）：有清空 = `not_read`、无清空 = **放行**。⇒ 判据：**先问「哪一格能把两种假说分开」，再挑观测粒度** —— 「拒绝 vs 拒绝」不够，要「拒绝 vs 放行的**理由**」；两臂在预期方向上必然给出同一粗粒度观测时，它就不是对照实验。同族反例：**一个测试若必须「手工造出违例状态」才能跑，它钉的是被调函数的局部语义、不是这条修复**（9/30 实测：测试自己 `new` 两个 manager 挂同一文件，修复落地后再跑照样红 ⇒ plan 那一条**不可满足**）——要改成「沿生产路径走到违例状态」；且**在工单里写死每格预期的错误码**，否则脚本跑错了（mtime 没推进、分支压根没进）也会输出一个"看起来像结论"的东西。
   - **「红的目标测试」如果与 plan 的 API 形状不一致，它比没有测试更糟 —— 而证明「可满足」的办法是按 plan 写一遍最小实现**（10/01 实测）。任务分两步时（Task 1 写红测试、Task 2 实现），那份红测试**同时就是 Task 2 的契约**；契约与 plan 不一致 ⇒ Task 2 的执行者读到**两份互相矛盾的形状**，三个坏结局都可达：照 plan 实现（测试报形状错，看起来像测试写坏了）/ 照测试实现（plan 变成错的）/ 把断言改弱到两边都过。10/01 实测三处不一致：工厂写成了位置参数而 plan 定的是对象；把 scope 当参数传给一个 plan 定为「收 id 的纯函数」的 helper；helper 少了 `makeRecord` 参数。⇒ **核验方式不是再读一遍代码，而是按 plan 的形状写一个 50 行临时 stub（不提交、用完即删）跑一次**：校正前 `2 pass / 3 fail` + `0 pass / 3 fail`（失败**全部**是形状不匹配，报错原文即证据），校正后 `8/8`，删掉 stub 就回到「模块解析期失败」的红 —— 一次同时证明了三件事：断言对文档形状**可满足**、红的理由**确实只是缺模块**、以及那句「预期为红」不是自我实现。再加两个变异确认它非空（共用容器 ⇒ 两条红；去掉幂等 ⇒ 幂等断言红）。**副产品**：同一个 stub 会证伪 plan 对"哪些断言仍红"的预期（10/01：plan 说两条要到后续任务才绿，实际任何 per-scope 容器都让它们绿）⇒ 顺手改掉，否则下一个执行者会因为"提前变绿"而怀疑自己。**判据：一个测试文件的覆盖范围按「它断言的对象」读，不按文件名读。**
   - **改动面要按「这个接口的消费者」实测，不能只数一个包**（10/01 实测）。plan 写「11 处读点按类型报错逐个改」——那只数了 `src`，而被改的字段是**导出的必填字段**，另**15 个测试文件 / 134 行**在手工构造它（`grep -rl <字段名> <包的 test 目录>` 一条命令就能量出来）。低估一个数量级 ⇒ 派给 worker 的是一个「自己一行行发现」的迁移面，最可能的产物是**留一个兼容别名**（悄悄违背 plan 的 grep-零命中验收）或在改名时**顺手改弱断言**。⇒ 派发前对每个被改的导出接口跑一次"谁在构造它"，把**文件清单 + 逐形状对照表**（构造 / 塞进 ctx / set / get / size / `new Set(values)`）写进工单，并显式写死「不许兼容层、不许借改名改弱断言」。另注意**同一形状的函数往往有两个导出面**（10/01：`createSessionAndRegister` 与 `createSessionAndEmit` 收同一个 map，plan 只提了前者）。**并且别把验收写成算术目标**（"pass 应比基线多 8"）——两侧沙箱已知失败集不同，让 worker **自己前后各跑一次取数**、比大小即可。
   - **plan 是分阶段写的：前置任务落地会同时推翻它的清单、断言与形状，而这三样都可能静默失效**（10/06 实测，在 motelet 的 channel Task 4 上一次性抓到 6 处）。四个子形态：① **清单** —— Files/夹具清单停在成稿时。前置 spec 新建的两个测试文件不在清单里，而它们**恰恰是编译器抓不到的**：手工 conn 字面量经 `as any`/`as never` 转型 ⇒ 摘字段既无 excess-property 错也不报缺字段，**只有跑它们才炸**。判据：被改的若是**可选字段**或**经 `any` 转型的字面量**，编译器只枚举**读点**、不枚举**构造点** ⇒ 派发前必须自己 `grep -rl <字段名> <包的 test 目录>` 量构造面，并在工单里**分开列出"会报错的"与"不会报错的"**（后者要逐文件点名）。② **断言越界** —— 一个 Task 的测试清单里出现了**后面 Task 才交付的 API**（Task 4 的测试断言 `broadcast`，而 `broadcast` 是 Task 5 才建的模块）⇒ 该断言在该 Task **不可能通过**，执行者只会把它改弱到能过，而"改弱"看起来像正常 TDD 迭代。判据：逐条问「这条断言依赖的模块/API，在本 Task 结束时**存在**吗」。③ **形状两处不一致** —— 同一份 plan 在两个地方写同一个形状的**必填性**不同（§1 写 `runtime: T` 必填、§4.2 写"惰性物化"⇒ 可选）：这是「两份互相矛盾的形状」的 **plan 内部版**，比 plan↔测试不一致更难发现，因为没有第二个文件可供对照 ⇒ 一发现就当场统一，并在两处互相指路。④ **spec 草案的类型缩写被当成规范** —— 草案里 `followUpQueue: string[]` / `activeCrews: Set<string>`，而代码里是 `AgentMessage[]` / `Set<Agent>`；任务只"搬家不换型"，但照草案抄就会**静默改语义**（队列排空后喂不进下一轮 / `.abort()` 无处可调）⇒ 草案里每一行类型都回代码对一次，对不上就当场改 spec 并写明"只搬家不换型"。⑤ **能力列是"必要不充分"** —— 清单里有一列写"`sessionId` 可达性"并标 ✅，读起来像"该点已具备改造条件"；但**有钥匙不等于有门**：把发射点从 `sendTo(terminalId,…)` 改成 `broadcast(sessionId,…)` 还要求**发射点所在的层能拿到 `terminals`**，而它只在 `handlers.ts`/`server.ts`，`orchestration.ts` / crew executor / `compaction.ts` / `context-compactor.ts` 手里只有 `sendTo`+`terminalId`+`sessionId`（10/06 在 channel Task 5 上实测，§5.2 整条漏了注入步骤）。判据：**逐条问「这个点要用到的东西（容器 / 闭包 / 函数），在它的作用域里真的拿得到吗」**，而不是问「它有没有那个 id」。漏掉这步的代价是执行者二选一都错：要么自建模块级注册表（正是前置 spec 明令禁止的形态），要么把新字段做成可选 + `?? 旧路径` 兜底（于是该任务**要证的每一个断言都被静默降级成旧行为**）。⑥ **改了 helper 的签名，真正要改的是它的调用点**（10/06 在 channel Task 5 上实测）。把 `emitSessionCompaction(sendTo, terminalId, …)` 改成 `(broadcast, sessionId, …)` 时，改了 4 个调用点、漏了第 5 个（`commands/handlers/compact.ts`）——**照样编译通过**（两个函数类型结构兼容 + `string` 位置不变），于是**零红测试、零 tsc 报错**，但 `/compact` 的 compaction 行对同会话第二个客户端永久不可见。这类漏改之所以危险，是它同时躲过三道常规信号：类型系统（结构兼容）、测试（该路径没有 pin）、grep 验收（改的是参数名不是字段名）。判据：**一个 helper 的「发射点」是它的调用点，不是它本身** —— 改签名后不要只 grep 新参数名，要 grep **helper 名**（`grep -rn emitSessionCompaction src/`）逐个数调用点，并逐个问「这一处的 `sessionId` 在作用域里从哪来」；顺手把**旧参数名**再 grep 一遍（漏改的那处必然还留着旧的 `terminalId`/`sendTo`），这是最便宜的一个交叉验证。⑦ **worker 自报的 tsc 计数不可信；「禁跑全量」是持有方的债**（10/06 在 channel T7 上实测）。执行者报 tsc「base=177 new=175、新增 0」，持有方实测 before **493** / after **492** —— **差 316**，并因此**漏报了 4 条真实新增的 TS7006**。同一单里它自陈「11 文件之外仍有测试引用受影响的类型、不排除要补调用点」，但工单写了「不要在本任务里跑全量回归」，于是它**没去验证**，那 5 条红全部落在持有方。判据两条：① **工单里写「禁跑全量」时必须同时写明「持有方会补跑」，并在收到终态后由持有方真的跑**（不是可选步骤）；② **worker 的 tsc 计数只当线索、不当证据** —— 自己 `./node_modules/.bin/tsc --noEmit` 数一遍再采信，尤其当它报「新增 0」时。

8. **这条验收无人值守跑得动吗？** 两类必须**在派发前挑出来**，否则 worker 只能空跑或伪造：
   - **跑不了的**：需要真实终端 / 交互式 REPL / 人工输入 / GUI 的步骤（9/14 实测：plan 要求 `bun run chat` 后手打一句话、断言模型回复含 `BANANA`——`chat` 是 readline REPL，后台进程无法可靠驱动，模型挂起或凭据缺失时也没有干净的失败信号）。这类**划给会话持有方**，并在 prompt 里明确写「跳过、不要尝试、不要凑一个"看起来过了"的输出」；能管道化的变体（`printf '…\n/exit\n' | bun run chat …`）作为可选替代写进「未决问题」，不要擅自执行。
     **但"跑不了"这个判断本身也要探**：先问这条流程有没有**真实的分发路径**可以无人值守驱动，REPL/UI 往往只是壳。9/15 实测：`chat` 只在 REPL 里特判 `/exit` 与 `/quit`，斜杠命令根本不经过它（分发在 `handlers.ts` 的 `chat.send`，即 WS 路径）⇒ 用一个几十行的 WS 客户端就无人值守跑通了 `/remember` 与 `/rewind`，而且斜杠命令在回合之前短路，**不烧模型额度**。同一轮还纠正了管道变体的失败原因：不是「turn 被截断」（CLI 确实 `await` 了它），而是 readline 丢掉「没有 pending question 时到达的行」且没人在 `close` 上退出 ⇒ `/exit` 被吃、卡在 EOF。**无人值守驱动交互式 CLI 的正确形状**：自己持有 stdin（别用一次性管道），只在看到下一次提示符后再写下一行——提示符即使 stdout 重定向到文件也会落进那个文件，可作就绪信号。
   - **先改 plan，再派发**（当被派发的产物本身就是可提交的 plan 时）：worker 读的是 plan，plan 里写着跑 `chat` 它就会去试、或去凑一个"看起来过了"的输出——**只在 prompt 里单方面绕开是不可靠的**。若本仓有「验收步骤跑不动 / 观测不到 / 不可能失败 ⇒ 改 plan 并把原因写进 commit」的约定，就照做：单开一个 commit 把 Task 拆成「worker 可跑」+「会话持有方（显式标注 skip — do not simulate、reported as not run）」，再派发。9/14 实测：motelet 阶段 2 plan 的 Task 8 拆成 8a/8b 后提交，比在 prompt 里打补丁干净。同一 commit 里顺手写清「环境性失败不归 worker」（如某基线失败源于沙箱禁 `ps`，而 worker 的 detached shell 有 `ps` ⇒ 它报 0 fail 不是矛盾），否则 worker 要么瞎修要么漏报。
   - **自己把自己跑空的**：验收命令解析的是**移动的 ref**，而任务本身会把树改干净。9/14 实测：`bun run test:changed`（= `--changed=HEAD`）在任务全部提交后打印 `--changed: 2 changed files, but no test files are affected` / `Ran 0 tests` —— 「Expected: 0 fail」被"一个测试都没跑"满足，是假通过。⇒ 换成**显式文件清单**。
   - **观测不到的**：验收写「输出应包含 X」，但那条命令的**输出通道根本不携带 X**。9/14 实测：plan 要求跑 `bun run chat` 后断言模型回复含 `BANANA` —— `chat` 的 `sendTo` 只处理 `captain_start`/`captain_end`/`crew_start`，而助手文本以 `captain_<event.type>` 抵达、落进一个**没有 default 分支**的 switch ⇒ 回复永远不会打到 stdout（`cli.ts:159-166`）。⇒ 约定：**对"输出含 X"类验收，先确认通道**；能落到**持久化产物**就断言产物（session jsonl / 日志文件）而不是 stdout —— 日志尤其常见：项目把 DEBUG 写进 `~/.motelet/logs/*.log` 而非 stderr。
   - 通用规则：**「0 fail」必须附带非零的测试数才算证据**（`Ran 0 tests across 0 files` 不是通过）。这条同时写进核验侧。
   - **「X 让 Y 结构上不可能」类实现断言也要探针**：走一遍**真实路径**（往往是「先钩子、后工具」两步），别用单次调用代替。9/15 实测：spec 论证「写层拒绝 ⇒ 工具碰不到 memory ⇒ `backupFile` 不需要谓词」，而钩子在工具**之前**跑 ⇒ 被拒的调用已经进了备份索引。断言"某路径不会到达某个写入者"时先问**谁会先到那里**；守卫要加在唯一写入口上，不能建在"调用方会先拒绝"上（详见 `references/confidence-check.md` 第 8 条）。
9. **多文件测试的"调用形式"也要抄对**：同一个文件清单，裸跑 vs 带 `--isolate` 会给出相反结论。9/14 实测：15 个文件的 backup/rewind 清单，**裸跑 `bun test <15 files>` = 104 pass / 55 fail；`bun test --isolate --parallel=4 <同样 15 files>` = 159 pass / 0 fail**（总数同为 159）。worker 报的是后者。⇒ plan 里给的命令若没带 `--isolate`，**先自己跑一遍再加**；否则 worker 会照抄出一个"你这机器上坏了"的结论，或者自己偷偷加上却不汇报。

只补必要的，不要把整份调查文档贴进 prompt——worker 会看花眼。**原则：调度方查事实，worker 执行策略**。

### Step 3 — Submit

调用 `agent_ex_submit`，参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `prompt` | ✅ | Step 2 拼好的自包含任务工单 |
| `project_path` | 建议恒填 | worker 工作目录；缺省是 MCP server 的 cwd，**不要依赖缺省** |
| `profile` | | 运行 profile 名。**省略 = 用户设定的 `defaults.profile`**；只有用户本轮点名 profile 时才填（见铁律 5）。 |
| `timeout_sec` | | 单轮超时秒数；缺省 3600。**按「工单粒度与预算」定档**：实现单 3600；验证/全量回归型单 5400–10800。注意真超时**不重试**（`runner.ts` `if (outcome.timedOut) break`），预算宁可有富余 |
| `continue_of` | | 仅续跑 `needs_input` 任务时填目标 `task_id`，此时 `prompt` 填对该任务问题的答复 |
| `allow_metered` | | **计费授权**：只有「切到**当前默认档以外**、且会花钱的 profile」才需要传 `true`；用当前默认档、或切到免费档都不需要。**只在用户本轮明确指定了那个 profile（或明确同意为这次派发付费）时**才传——429 / 额度上限 / free 池全挂 / 超时 / 失败**都不构成同意**（铁律 5 的参数口径）。被拒时的错误文案里会有目标 profile 名与 `defaults.profile` 的名字：让用户切默认、还是这次带个授权，照它判断。 |

返回 `{ task_id, status, rounds }` 或 `{ error }`；成功结果可能带可选 **`warning`** 字段（9/28 加）：同 `project_path` 已有活跃任务时返回——这是铁律 2 的**被检查版本**，但它**不区分读写**。出现时按 Step 1 矩阵判读：本单或在途任务只读 → 记录后继续；任一侧要写 → 停下向用户确认或等前序任务终态。

### Step 4 — 提交后

派发后立即把 `task_id`、任务摘要与实际使用的 profile（含是否计费）报给用户。**不轮询、不主动 status**——终态会推飞书。

但**飞书唤醒的是人，不是会话**：宿主不会因为后台任务完成就自动开新 turn（MCP 是请求/响应，没有 server→client 推送）。所以「结果回来后由谁接着处理」要分两种，**判据是场景、不是任务长短**：

- **预期在本会话接着做**（用户在场等结果、这是 plan 的下一步、或你需要复核它的产出）⇒ 派发完**立刻**起后台 `agent-ex wait <task_id>`（`run_in_background`），再结束本轮，并把该 task_id 登记进「待消费清单」。唤醒正常时下一 turn 自动接上；宿主不支持唤醒时，靠下一 turn 的「[回来先查]」兜底（见「Phase 2：执行期自主推进 loop」）。
- **只是先跑着**（用户明确说待会儿自己回来看、或要去忙别的）⇒ 不起 wait，只报 `task_id` 与飞书通知。

> 12/09 实测代价：只报 `task_id` 就结束本轮，任务 8 分钟就 completed，而会话毫无反应——用户只能自己回来问「是不是完成了」。

**收到飞书终态卡后的核验流程（防假阳性约定）**：worker 报告**默认不完全采信**。按 `references/confidence-check.md` 走 5 问核对（worker 自报的数字/路径/行号每条能否定位到证据；不能定位即标低置信度）+ 置信度三档（高/中/低）分级。低/中 → 取**完整**报告复核（⚠️ `agent_ex_status` 返回的 `result` **会被截断**，长报告拿不到；全文在 `~/.agent-ex/logs/task_<task_id>.jsonl`，见排错表）；不能闭环 → `agent_ex_submit({ continue_of, prompt: <反问> })` 走 needs_input 反问或 `agent_ex_cancel` 重派。**不要把"看起来完成"的报告直接转给用户**。

**终态是 timeout / 没有报告时**：先看项目根 `HANDOFF.md`（worker 临近预算用尽时会写：已完成的改动、残留部分、下一步、如何验证），再 `git status` + `git diff --stat` + 逐项对照工单，判断是"改完了没验"还是"改到一半"——前者按验收清单自己跑完（**变异必须亲手补跑**，那正是超时时跳过的一步），后者才重派并在工单里写明残留。别因为"没有报告"就当作"没有产出"。另：`error TS` 这类"回到基线"的验收要按**集合**证，不能按计数证（+1 新错误可能被 −1 无关修好抵消）。

`failed` 的第三种成因（9/17 实测）：**不是超时，而是模型侧 429 额度上限**（`"error": "API Error: Request rejected (429) … Token Plan 用量上限"`，`rounds: 1`、`elapsed < timeout`）。额度恢复后 **不要重派**，**更不要换到付费档重派**（换档是花钱的决定，只能由用户做，见铁律 5）——**也不要自己加 `allow_metered: true` 重派**（那是同一个花钱决定的另一种写法，见铁律 5 的参数口径）——工作树是完好的，按上面的流程自评一遍即可。三个具体点：
- `agent_ex_status` 的 `files_changed` **可能比 `git status` 列得多**（worker 做变异测试时 `cp` 改了又还原本，如 `helpers.ts` / 被 scope out 的文件；9/19 实测另一成因：**只是被 Read 过、从未编辑**的文件也进列表 —— 850 报 6 个、实际改 2 个，多出的正是它自己声明"未碰"的 spec 与脚本）→ 以 `git status` 为准，别当成不一致。**"Read 也算"这条成因 9/20 已修**（runner 侧按工具名过滤，只读工具的路径不再进列表）；`cp` 类"改了又还原"仍是真实的过度报告，下一条复算规则也照旧。**同理，报告里的增删行数也不可直接采信**：850 自报 src `+15/-1` / test `+180/-18`，`git diff --numstat` 实为 `+14/-1` / `+166/-17` —— 一律以 `numstat` 复算。
- 中断点在"源码改完、验收未跑完"时，最容易的残留是**它新写的测试代码自带新 `error TS`**（实测 600→605，5 行 / 3 条唯一，全在新增测试里：类型谓词不可赋值、`toBe` 两侧一边带 `!` 一边是 union、`SessionEntry` 没窄化）。这类修一下就好，但**必须自己修**——那是判"是否回到基线"的分母。
- 取基线的**首选方法**是 `git worktree add --detach /tmp/<name> <base-sha>` + 软链 `node_modules` → 在 worktree 里跑本地 bin 的 tsc。**完全不碰当前工作树**，比 `stash`/`checkout --` 安全得多（两者都会把未提交的成果置于风险中），用完 `git worktree remove --force` 收尾。归一化时注意 worktree 会改变相对路径前缀（`../packages/…` vs `packages/…`）与内嵌的绝对路径——先按前缀归一，再 `comm`，否则会看到成对假阳性。
  **软链必须逐个 workspace 都链，别手写那几行**：`for d in $(/usr/bin/find . -maxdepth 3 -name node_modules -type d -not -path "*/node_modules/*"); do t="${d#./}"; ln -s "$PWD/$t" "/tmp/<name>/$t"; done`。9/30 在 motelet 实测：monorepo 的 `packages/*` 各是**独立安装**（`packages/ink/node_modules` 有 `wrap-ansi`/`es-toolkit`，`packages/base/node_modules` 有 `strip-ansi`/`@earendil-works/*`，root 都没有）。手写清单必然会漏，而两种漏链症状**方向相反、都像真结论**：漏 `tui/` 让 tsc 根本不跑、随后的 `grep -c "error TS"` 打印 **0**（读起来像"干净"）；漏 `packages/ink/` 让 `test:tui` 报 **2 fail**（`Cannot find package 'wrap-ansi'`、`Cannot find module 'es-toolkit/compat'`），读起来像回归。

**验收型脚本（探针）的复核另有一套六问**——它的产物是"一次观测"，不是断言本身，所以"跑绿了"不等于"验到了"。9/17 实测：一份结构完全正确、隔离严密、RED/GREEN 都能判别的探针，**它跑的那次压缩其实什么都没压**，而它自己写的"确实切掉了东西"断言恒真，没能拦住。
- **它观测到的主体动作真的发生了吗？** 别用脚本自己报的"PASS"当证据，去读被观测对象的**持久化产物里的真值字段**。同一个"压缩是否生效"的例子里，`marker 是否还在` 是启发式，`details.removedCount` 是事实——优先事实。
- **断言的候选集里有没有"事件之后才产生"的元素？** 有就恒真。上例的判据集是 `全部标记 − kept 段里的标记`，而其中一个标记是**验证轮**（边界之后）才生成的提示词，天然不在 kept 段里 ⇒ 永远非空 ⇒ 断言不可能失败。写判据时先问：这个元素在事件发生前存在吗？
- **脚本里有没有 `skip` 分支？** `if (… ) { fail } else { console.log("skipping …") }` 是回归的藏身处——真正该做的是把 else 也变成 fail，或说明为什么那条路走不到。一个验证脚本里出现"跳过断言"就是缺陷本身。
- **报"观测成功"时附上它测的量级**。上例若早报一句 `removedCount=0, serializedChars=0`，"成功"会立刻露出问题。
- **参数是否让被测行为不可达？** 两个不同口径的量（触发用的 usage 口径含系统提示开销，切分用的 char 口径只看消息）会让触发先于切分预算达成 ⇒ 被测动作结构上不可能发生。这类问题改参数，不是改代码，但**必须改**，否则整轮验证没有意义。
- **改法：把尺寸从"试出来的常量"改成"运行时测量 + 不满足就拒绝"**。上例的定式（可直接套）：先在第一轮观测里**测出**固定开销 `H`（= 首轮 `tokens − 2×prompt`），规则是 `H < threshold − 4P`（第 k 轮触发满足 `tokens(k) = H + (k+2)P`，要 k ≥ 3 才代表上下文里已有两轮重消息、切分才切得到种子标记），由此**反推** window/prompt 两个默认值（实测 H ≈ 7 179 → window 66 000 / prompt 48 000）。再补两条便宜但关键的自检：**期望的 threshold 必须等于被观测进程报出的 threshold**（否则配置替换没落地，后面所有算术都是虚构的）、**验证轮若又触发一次压缩就算失败**（否则它那条 `messages=` 是压缩前的数，报告会自己骗自己）。拒绝要带**可执行的修复值**（"re-run with --context-window X"），不要只说"参数不对"。
- **谁改：诊断已在手里、改动只有几行时，自己改比再派一轮快**，而且省一次上下文传递（这次就是这么做的：改 4 处、自己跑 GREEN/RED、恢复用 `cmp` 证明）。只有当修复需要**新的探索**（根因还没定位，或要改动被测代码本身）时才重派，并且工单里要带上已有诊断，别让 worker 从头再查一遍。
- 复核完毕记得**清现场**：探针的临时根里常有配置副本（可能含密钥），跑完核对该副本与用户真实配置都没被动过，再删。

### Step 5 — needs_input 续跑

`agent_ex_status` 显示 `status: "needs_input"` 时，返回里有 `question`（worker 的问题）。把问题连同可选项呈现给用户 → 用户给答案后，用 `agent_ex_submit({ continue_of: <task_id>, prompt: <答案> })` 续跑（同一任务最多 5 轮）。答案 prompt 要完整自包含，worker 会带着原上下文继续。

### Step 6 — 取消

任务卡死/派错时：`agent_ex_cancel({ task_id })`。running 任务会 SIGTERM 级联杀进程组；已终态任务幂等返回当前状态。

## Phase 1：制定期勘察与制定 loop（spec/plan 制定，9/28 定稿；10/30 补 loop）

流程分两段：**制定期**（主 agent + worker 配合完成方案设计，本节）与**执行期**（自主推进 loop，下节）。制定期的派发全部**只读**（模板 C），因此**不需要任何授权、随手可派**（只读任务不受铁律 2 限制，可多路在途，见 Step 1 矩阵）。与执行期的本质区别在产出物：worker 交的是**证据和建议**，plan 的撰写与收敛留在主 agent，拍板留给用户。**不派"设计型"工单让 worker 直接写 plan**——"写工单时被迫把断言写具体"本身就是缺陷发现点（9/21 的 spec 断言自相矛盾正是写工单时抓到的），外包掉等于丢掉这道闸门。

**两段都是 loop，同形不同闸门**——分界点是用户对整份 plan 的**一次批准**：

| 维度 | Phase 1 制定期 loop（本节） | Phase 2 执行期 loop（下节） |
| :--- | :--- | :--- |
| 循环单位 | **分叉点**（一个待查证的问题） | plan 的**一个 Task** |
| 产出物 | 证据 + plan 文本 | 代码 + commit |
| 等待方式 | **非阻塞优先**：派完继续讨论，只在判断需要它时才等 | 阻塞：后台 wait 到终态再复核 |
| 每步闸门 | **5 问**（`references/confidence-check.md`，对勘察报告；自己查证的结论按同套自检） | 复核 1–4 步 + 置信度三档 |
| 授权 | 不需要（只读） | 整个 plan 预先批准 |
| 退出 | 分叉点清零 + 收尾评审消化 → 请求批准 | plan 跑完 → 最终报告 |

**三个触发时机**（派发非阻塞：worker 查证的同时，主 agent 继续与用户讨论，不被占住）：

1. **分叉点缺事实**：方案取舍取决于可查证的代码事实（现状行号、基线数字、调用链、环境陷阱）→ 派只读勘察，结论进 Context；
2. **分叉点缺判据**：方案里有"结构上不可能"类断言 → 派探针走真实路径验证（探针六问见 Step 4）；
3. **草稿完成——固定收尾动作**：plan 草稿写完**必派一次只读评审**：fresh eyes 对照代码现状，挑断言不可满足、行号失效、计数口径错误；评审发现的问题修完才进入结束流程。

**Phase 1 loop 协议（10/30 定稿）**：

- **入口**：用户给了一个需要方案/设计的任务即进入，**无需批准**（只读派发不产生副作用）；这与 Phase 2 不同——那边的人工闸门是整份 plan 的批准。注意**讨论阶段只在出现分叉点时派**：没有要查证的问题就纯讨论，别为派而派（对齐「别派」）。
- **一步** = 识别一个分叉点 → 派只读勘察（模板 C，可多路，**派完不等**）→ 结论过 5 问 → 过则写进 plan 的"已确证事实"并标注来源；不过则换切法 / 换模板重派 → 回到与用户的讨论。
- **等待策略：非阻塞优先**。派发后主 agent 继续与用户讨论；只有当"下一步判断必须用到这份结论"时才起后台 `agent-ex wait`（用法同下节），多路在途时逐个唤醒、逐个过 5 问。**不要套用执行期「派 → 等 → 复核 → 派下一个」的串行节奏**——Phase 1 的空等没有收益，讨论节奏本身就是等待。
- **放行判据是 5 问，不是置信度三档**：闸门强度按**不可逆性**定——Phase 1 的结论错了，代价是改 plan 一句话；Phase 2 错了是不可逆的代码 + commit。
- **反空转（停止判据，否则 loop 会变成"为派而派"）**：
  - 自己几条命令 / 十分钟内能查清的，**不派**——派发的固定成本是写自包含工单 + 复核；
  - **同一分叉点最多 2 轮**：第一轮结论过不了 5 问 → 第二轮换切法或换模板；仍不过 ⇒ 把不确定性显式暴露给用户，不再派。
- **退出条件 = 进入批准流程**（三条全满足）：① 三个触发时机均不再触发（无未决分叉点、无待验断言）；② 收尾只读评审已派且问题已修完；③ 在途勘察全部到终态并消化。

**结束 = 请求用户批准（两段共用同一道闸门）**：

1. 在途勘察任务全部到终态并消化（needs_input 的答掉或取消；只读任务可多路在途，见 Step 1）——执行期首个 submit **必然**带同目录 warning（只读勘察的「余温」也会触发它），按 Step 1 判读即可，**别把它当成写冲突**；
2. 勘察结论**过 5 问之后**才写进 plan 的"已确证事实"，标注来源（"调度方查证 / worker 报告 task_xxx + 已核"）；
3. plan 按粒度规则（见 Step 2「工单粒度与预算」）拆成任务序列，逐条验收可证伪（自检第 7 项）；
4. 显式请求用户批准整个序列（含每任务验收标准与 commit 授权）。**批准动作 = Phase 1 的终点 = 下节 loop 的入口。**

## Phase 2：执行期自主推进 loop（可选；含后台 `agent-ex wait`）

**用途**：把「等终态 → 复核 → 派下一个」这条链路里的**空等**自动化，但**不拆掉复核闸门**。飞书通知的是人，而复核需要人和主 agent 同时在场——这一节补的就是最后一公里。9/23 用户确认形态 A（有人值守的连续推进）；**9/28 升级为自主推进 loop**（升级制闸门，协议见本节末尾）：入口由用户批准整个 plan，之后自主"派发→复核→放行/升级"迭代直到 plan 跑完。

与 Step 1 反对的"批量连发"的区别：这里**一次只有一个写任务在跑**（铁律 2 仍生效），且每个任务之后仍有复核。它省掉的是"用户回来触发"，不是复核本身。

> **本节的续跑不依赖宿主唤醒能力**：唤醒是**预期行为，不是保证**——有些宿主不会在后台进程完成后主动开新 turn
> （例证与探针见 `docs/diagnostics/2026-10-20-trae-no-wake-channel.md`）。下面「[回来先查]」给出一条
> 宿主无关的兜底：**每个新 turn 先查一次未消费的 wait 进程**，查到什么就接什么。
> 唤醒正常时它是空操作；唤醒缺失时它自愈。

**为什么必须是后台进程、而不是会话内轮询**（设计红线，不是风格偏好）：会话内每轮询一次就是一次完整 API 往返，而**一次往返要把整段会话上下文重新发一遍**。所以轮询成本 ≈ **(任务时长 ÷ 轮询间隔) × 整个会话**，与「状态行有多长」毫无关系 —— 中位 22min 的任务按 60s 轮询 ≈ **22 次全量重放**，p75（39min）≈ 39 次。它同时还占住会话，等待期间用户没法跟主 agent 说话。⇒ 会话内轮询**两头都输**：既贵，又丢掉了「唤醒后带着上下文继续」这个最该保住的东西。

要用 `agent-ex wait` 起**后台进程**：等待发生在独立进程里，模型完全不参与 ⇒ **等待期间成本精确为零**，唤醒时**只发生一次**上下文重放，且这次重放落在**原会话**里（前序任务的事实、当前 plan 的约束、用户期间说过的话都还在）。

> 🔧 **命令来源**：`agent-ex wait` 由 npm 包 `agent-ex-mcp` 提供（`wait` 子命令自 0.3.0 起、本 skill 要求 **>= 0.3.1**，见「前置检查」），**不随本 skill 分发**（skill 只装文档，
> 不再自带等待脚本，也不需要 `$SKILL_DIR` 定位）。`agent-ex` 必须在宿主 shell 的 PATH 上；版本探针与安装方式见「前置检查」。
> 命令只用 node 内置模块 + 只读打开任务库，`--home` 默认读 `$AGENT_EX_HOME`（缺省 `~/.agent-ex`），无外部依赖。

```bash
agent-ex wait <task_id> --report-out /tmp/<task_id>.report.md
```

> 全部选项见 `agent-ex wait --help`：`--interval-sec` / `--max-wait-sec` / `--once` / `--copy-dir` /
> `--no-digest` / `--verbose` / `--home`。参数都是 `--key value` 形式，没有 node flag，也不再需要 `--disable-warning`。

> 🛡️ **只读沙箱里也能用（10/16 起）**：宿主 shell 沙箱若禁止写 `~/.agent-ex`（Trae 的默认策略就是：
> `filesystem.default="read_only"`、`readWrite` 为空、`commandRules` 白名单里没有 `node`），直接读库会失败
> —— CLI 会自动把 `tasks.db(+wal/+journal)` 整组复制到可写目录再读，输出 `DB_SOURCE=copy`；若连副本目录也不可写，用
> `--copy-dir <你工作区里的目录>`。**`WAIT=db_unreadable`（exit 6）是环境问题，不是「任务不存在」**
> （后者是 `WAIT=not_found` / exit 3），两者别混。0.3.0 起任务库默认改用 `journal_mode=TRUNCATE`，
> 静止态不再需要 `-wal`/`-shm`，只读沙箱可直接读；库头仍是 WAL 时才走上面的副本降级。
> 背景见 `docs/diagnostics/2026-10-16-readonly-sandbox.md`。

以 `run_in_background` 方式启动，**不要**前台跑。

> **[回来先查] 宿主无关的兜底**：唤醒是**预期行为，不是保证** —— 后台进程活着 ≠ 我被叫醒了。
> 有些宿主**不会**在后台进程完成后主动开新 turn（例证与探针见
> `docs/diagnostics/2026-10-20-trae-no-wake-channel.md`）。所以本 skill 的续跑**不依赖唤醒**：
> **每个新 turn 开始时**（用户说了任何话、或我被别的事件拉起），先看本会话里有没有**还没消费**的
> wait 进程，**有就先查它再往下走**。
>
> **怎么查（只用跨宿主都成立的手段）**：重跑
> `agent-ex wait <task_id> --once`
> —— 幂等、**不改任务状态、不重派任务**（只 `SELECT` 任务库；副作用仅限落一份 `REPORT_PATH`、
> 以及只读沙箱下把 `tasks.db` 复制到可写目录，见上一段的 `DB_SOURCE=copy`）。
> 宿主若另提供「查后台任务状态」的工具（各宿主工具名不同），可作为等价手段用它；**不要依赖某一个
> 宿主专有的工具名**——那在别的宿主上不存在或不可用。
>
> **查到之后按 `WAIT=` 分流**（`WAIT=` 是权威字段，退出码会被沙箱改写）：
> - `WAIT=terminal`（exit 0）→ 走下面「**终态到手后必须走的流程**」1–4 步。
> - `WAIT=needs_input`（exit 5）→ **最该被立刻发现的一支**：任务没结束，worker 在等答复。
>   读 `QUESTION`（完整问题在 `agent_ex_status` 的 `question`），能自己答就
>   `agent_ex_submit({ continue_of: <task_id>, prompt: <答案> })`，需要用户拍板就停下问用户。
>   答复后**对同一 task_id 重新起一次 `agent-ex wait`**（任务已回到 `running`）。
> - `WAIT=timeout`（exit 2）→ 任务**还在 `running`**，不是终态。多半是 runner 过了自己允许的最坏情况
>   仍未 finalize（多半已死）。此时**由我决定**继续等（重起 `agent-ex wait`）／`cancel`／重派，不自动续等。
> - `WAIT=not_found`（exit 3）→ 本会话记错了 task_id，或库被换过（见下一条）。
> - `WAIT=db_unreadable`（exit 6）→ **环境问题，不是任务问题**：只读沙箱里加 `--copy-dir <可写目录>`，
>   或让该命令在沙箱外跑（见上一段）。
>
> **task_id 丢了**（会话重启、上下文被压缩、换会话）：**先按「前置检查」确认 MCP server ≥ 0.3.1**
> （`agent_ex_version`，或 `tools/list` 里 `agent_ex_status` 的 schema 有 `include_finished`）。
> 0.3.0 会静默剥离该参数、只回活跃任务 ⇒ **空列表不能当成「没有任务」**；那种情况下让用户升级，
> 或用手上已知的 id 跑 `agent-ex wait <id> --once`。确认支持后调 `agent_ex_status` **带
> `include_finished: true`**（可配 `limit`）—— 它会连**已结束**的任务一起列出来（按创建时间倒序），
> 默认列表**只有进行中的任务**，而「上次派的那个」通常已经结束了。每条都带 `project_path` 与
> `started_at`，按这两个字段认回自己派的那个。仍认不回就问用户，别猜。
>
> **标记「已消费」，避免重复复核**：复核完成后**在会话里明确记一笔**「`task_xxx` 已消费」（写进
> 回复正文或待办清单并划掉，不要只靠隐式记忆）。否则用户隔天问个无关问题，兜底会把昨天已经
> 复核过的终态报告再拉一遍（重读报告是 token 大头，且可能误当成新变更再报一次）。
> **兜底只对「没被消费的」任务生效。**（若 task_id 已随上下文压缩一起消失，反而不必担心——
> 没有 id 就无从再查；这也是把标记写进会话文本而非只存心里的理由。）
>
> **与「不轮询」的关系**：铁律 4 / Step 4 的「不轮询」指的是**不要为了盯进度反复查**（那是每轮
> 全量重放会话上下文，昂贵且占住会话）。本兜底**不违反**它——它**每个 turn 最多查一次**，
> 只针对**已知待消费的 wait 进程**，查完就消费掉，不重复。
>
> 这样「唤醒成功」时这一步是空操作，「没被唤醒」时也能自愈，**完全不依赖宿主是否具备唤醒能力**
> —— 宿主将来补上，这个兜底自然什么都不做。

**为什么这样可行（已实测）**：

- **能等多久：三层，只有中间那层是 `wait` 的事**（9/23 查清）：
  - **工具层 —— 后台进程不会被 Bash 调用的 timeout 杀掉**。两个探针（9/23 实测）：带显式 600s timeout 的仍活到 700s（vXyTDb，`sleep 700` 跑满并落盘）；**不带 timeout**（走 120s 默认）的 mvr3kW 由 `for i in $(seq 1 180); do …; sleep 30; done` 每 30s 打点，**180 点全部落齐、跑满 90 分钟（5403s）后自然结束** —— 是 120s 默认的 **45 倍**、600s 上限的 **9 倍**。⇒ 后台任务的寿命由它自己决定，工具层不介入（前台调用才会受 timeout 约束，超时会自动转后台而不是被杀）。
  - **wait 层 —— `--max-wait-sec`，默认由任务自己的 `timeout_sec` 推导**：`3 × timeout_sec + 90 + 120`。依据是 runner 的真实上界：每次尝试**各自计时**（`runner.ts:219` 的 `setTimeout(..., timeout_sec*1000)` 包在 `runAgent` 内），瞬时错误最多重试 3 次、退避 30s/60s（`runner.ts:40-42`），而**真超时本身不重试** ⇒ 任务不可能活过 `3 × timeout_sec + 90s`。等到比这再往后 2 分钟，超时才变成**有信息量的信号**（"runner 活过了它自己允许的最坏情况，多半是没 finalize 就死了"），而不是噪音。`--max-wait-sec 0` = **永不放弃**。真实例：`timeout_sec=5400` 的任务 → 预算 `16410s`（已在真实任务上验证输出 `MAX_WAIT_SEC=16410`）。
  - **任务层 —— 每个任务都会自己结束**：runner 一定 finalize 到 `completed` / `failed` / `needs_input`，`queued` 也会被立刻 spawn 的 runner 认领。单轮超时有 **8s 宽限兜底**：agent 不退出（逃逸子进程占住 stdout、进程卡死）时，runner 也会自己落 `failed(timeout)` 并推卡 ⇒ **agent 卡死不会让任务永远停在 `running`**（2026-11-16 修，旧实现把落终态挂在 agent 的 `close` 事件上，管道被占住就不触发）。唯一还能永久停在 `running` 的情形是 **runner 进程自己被强杀而没 finalize** —— 那正是上面这个推导预算要抓的东西。
- **超时后不会自动再等**（这是刻意的）：`wait` exit 2 就结束，**重起等待 / `cancel` / 重派由主 agent 决定** —— 只有主 agent 知道该等还是该放弃。而按上面的推导预算，超时本身已经是「可能卡死」的信号，不该无条件续等。要"等到天荒地老"就显式传 `--max-wait-sec 0`。
- 等待期间**不占会话、不消耗 token**；进程在**「终态 或 需要我」**时退出 → **唤醒我**（后台任务完成会通知；**宿主可能不具备唤醒能力**，那种情况下由上面「[回来先查]」兜底接上 —— 唤醒是预期行为，不是保证）。
- 终态直接给出复核所需的全部字段：`STATUS` / `ELAPSED_SEC` / `FILES_CHANGED` / `LOG_PATH` / `REPORT_PATH` / `REPORT_CHARS`，外加一个**自带的报告摘要**（见下一小节）。
- **报告提取已内置，覆盖两种 executor 的日志形状**：claude 的 `type=="assistant"` + `message.role=="assistant"` + `message.content[]`，以及 opencode 的扁平 `{"type":"text","text":…}`（`executors/opencode.ts:45-47`）。claude 侧两道过滤缺一不可——compaction 摘要挂在 `role:"user"` 上、可能是报告的几十倍长（`task_mu9jj2zd_9b3341`：摘要 12 936 字符 vs 终报 3 322 字符）。**9/23 修**：此前只认 claude 形状，opencode 任务会**静默返回空串**（同一份报告文本实测：claude 440 字符 / opencode 0），已补齐并加守卫。
- 退出码：`0` 终态 / `5` **需要我（needs_input，附 `QUESTION`）** / `2` 超时（含 `--once` 查到但未终态）/ `3` 无此任务 / `6` 任务库不可读（环境/沙箱，已与 `3` 分开）/ `4` 用法错 / `1` 内部错误 / `130`、`143`（SIGINT / SIGTERM，退出时会清理副本目录）。只想查一次状态时加 `--once`。**判据看 stdout 的 `WAIT=` 行，别只看退出码**：`WAIT=timeout` 也是 exit 2，而旧包的「未知子命令」同样 exit 2。
- **终态到手的两种状态**（9/23 修）：`WAIT=terminal`（exit 0）与 `WAIT=needs_input`（**exit 5**）。后者**不是终态**（答复后任务回到 `running`），但 worker 已经停下等答复，**只有我能让它继续**。早期版本把它当「继续等」：判别性实测中，一个已经在问问题的任务把 30s 时钟等满才退出，默认情形下就是**白等 2 小时再报一个无用的 `timeout`**，恰好把最该被唤醒的那一刻吞掉。

**终态下实际能拿到什么（9/23 逐类真实任务验证）**：

| `STATUS` | `ERROR=` | 报告（`REPORT_*`） | 实测例 |
|---|---|---|---|
| `completed` | 无 | **完整报告**——取自日志，**不受** DB `result` 那道 4012 字符截断（`trunc(s, 4000)` + `…(truncated)`）影响 | `task_mtla69fx_3872f3` → 11 461 字符的正式报告（而 DB `result` 只有 401 字符，是收尾语） |
| `failed`（runner 超时） | `timeout after <N>s (round R)` | **可能为空或只是中途片段，绝不是结论** | 三个真实超时任务：`REPORT_CHARS` = **0 / 230 / 278** |
| `failed`（执行错误：429 / 529 / 退出码非 0） | 完整错误文案 | **同上**；片段甚至可能是 worker 的中间推理 | `task_mu3tojte_7d2fa8` → 237 字符是它思考“fixture 为何不触发”的推理，不是报告 |
| `cancelled` | 无（`cancel` 不写 `error`） | 近乎空 | `task_mtdu655x_5b4564` → 11 字符 |

⇒ **`failed` / `cancelled` 时以 `ERROR=` 为主信息**；`REPORT_TEXT` / `REPORT_HEAD` 只是「死前写到哪」的残留，**不要当终报去复核**（复核 5 问在 failed 上没有对象）。另外 `REPORT_CHARS=0` **不等于**「worker 什么都没说」——也可能是日志里根本没有 assistant 文本块（`task_mtuu3i3h_46139d` 即如此，超时时零输出）。

**省 token 的读法（9/23 实测）**：

- **等待期间零 token** —— `wait` 是独立进程，模型不参与；完成通知也**只带 stdout 的文件路径、不带内容**（实测探针 YvERVF：300 行 / 21k 字符的输出，通知仍只有约 200 字符）。⇒ **唤醒之后读什么**才是唯一的成本项。
- `WAIT=needs_input` 时**不给 digest**（QUESTION 就是要的信息），但仍会落 `REPORT_PATH`，需要看「已经做到哪了」时再读。
- **默认只读 `wait` 的 stdout，别急着读 `REPORT_PATH`**。`wait` 自带摘要，按报告长度自动选形态：
  - `REPORT_OUTLINE` —— 章节结构（几十 token）。一眼看出报告有没有缺掉承诺的小节。
  - `REPORT_TEXT` —— 报告 **≤1200 字符**时**直接内联全文**，此时**完全不需要读文件**（内联与读文件的 token 等价，但省一次工具调用）。
  - `REPORT_HEAD` —— 报告 **>1200 字符**时给前 700 字符（通常已含变更清单与验收数字）。
  - 实测：5242 字符的报告，stdout 只占 1476 字节（**23%**）；且 digest 里那行 `git diff --numstat` 的实算数字，正是 5 问要核的东西。
- **只有摘要留下真实疑点时**才读 `REPORT_PATH`，且**读切片不读全文**（用 `grep -n` 定位，或用 Read 的 offset/limit 只取相关段）。
- **为什么这条重要**：报告全文一旦进入主上下文，**后续每一轮都会重复计费**。一个 5000 字符的报告若后面还有 10 轮，实际成本是 5 万字符量级，远超读它那一次。digest 挡掉的正是这一块。
- **不要把复核（更不要把唤醒）外包给 subagent**。那会丢掉最贵的东西：唤醒之所以值钱，正是因为主 agent 带着**前序任务的事实 + 当前 plan 的约束 + 用户期间说过的话**回来判断（9/23 用户明确要求这条不能省）。subagent 只有 `REPORT_PATH` 和一句指令，它的结论不能替代这个判断。只在一种窄场景下可用：疑点**纯局部**（如「这个数字和文件里对得上吗」）且**不涉及任何前序依赖** —— 即便如此，结论仍需主 agent 自己确认后才算闭环。

**终态到手后必须走的流程（这就是闸门，不许省）**：

1. **先看 `WAIT=`**：
   - `WAIT=needs_input`（exit 5）→ 任务**没结束**，worker 在等答复。读 `QUESTION`（完整问题在 `agent_ex_status` 的 `question`）→ **用本会话上下文去回答**：能自己答就直接 `agent_ex_submit({ continue_of: <task_id>, prompt: <答案> })`；需要用户拍板（选项取舍之类）则停下问用户 → 答复后**对同一 task_id 重新起一次 `agent-ex wait`**（任务已回到 `running`）。
   - `WAIT=terminal`（exit 0）→ 走下面 2–4 步。
2. 读 `REPORT_PATH` 拿**完整**报告（不经过 `agent_ex_status`，所以没有截断问题），按 `references/confidence-check.md` 走 5 问 + 置信度三档分级；
3. **高置信度** → 报变更摘要 + commit（若整个任务序列已作为一个 plan 预先批准，则直接 commit、**不 push**）→ 起下一个任务，回到 Step 1 并发检查；
4. **中/低置信度** → **停下来问用户**，不要自动派下一个。低置信度的典型形状：自报数字/行号定位不到证据、报告被截断、`REPORT_CHARS=0`、项目根出现 `HANDOFF.md`（worker 预算用尽）。**连续 2 次中置信也必停**（哪怕每次单独都答得上来）——模式比单点更值得人看，通常意味着 plan 本身有问题。

#### 自主推进 loop 协议（9/28 定稿：升级制闸门）

- **入口（唯一的人工闸门）**：用户把**整个任务序列**作为一个 plan 批准（含每个任务的验收标准与 commit 授权）——即上节制定期结束时的批准动作。没有这个批准就没有 loop——退化为单任务派发。
- **Loop 一步** = Step 1 并发检查 → Step 3 submit → 后台 `agent-ex wait` → 终态到手走上面 1–4 步 → 回到 Step 1，直到 plan 跑完。
  **唤醒没来也不阻塞**：上面「[回来先查]」兜底保证每个 turn 都能接上没被唤醒的那一支
  —— loop 的**进度由任务状态驱动，不由唤醒驱动**，所以宿主唤醒能力变化不影响协议本身。
- **放行规则（升级制）**：高置信 → commit（不 push）+ 派下一个；中/低置信、plan 偏离、或 needs_input 中只有用户能答的（选项取舍/方向）→ 停下问；连续 2 次中置信 → 停（见上）。needs_input 中能自己答的，用 `continue_of` 续跑不中断 loop。**授权范围不含配置写入**——profile / `config.json` / `doctor --fix` 一律按铁律 5 停下问用户。**授权范围也不含计费授权**：`allow_metered` 同理——loop 里撞到计费档一律停下问用户，不得自己加参数续跑。
- **终态**：plan 全部跑完 → 交最终报告（汇总各任务的 commit、验收结果与遗留），loop 结束。
- **为什么敢自主**：5 问防假阳性协议正是从三类真实缺陷（spec 断言自相矛盾、假参数、"0 fail" 实为沙箱有 `ps`）长出来的；里程碑 commit 让任何一步可回退；submit 同目录 warning 防踩。**代价是复核一步绝不允许为"让 loop 跑下去"而省略**——复核被跳过的 loop 比人工逐个派更危险。
- **两个边界**：loop 活在本会话里，用户随时可打断（这是特性，不是缺陷）；会话意外结束时，飞书终态卡仍是带外安全网。

**解除 commit 阻塞**：连跑会被「commit 需确认」卡住。把**整个任务序列**（含每个任务各自的验收标准）预先作为一个 plan 交用户批准，之后中途 commit 直接执行、不 push —— 这符合既有规范「已确认 plan 内的 commit 直接执行」。没有这一步，连跑在每个任务之间仍要停一次。

## 状态机速查

```
queued → running → needs_input →(continue_of)→ running →(≤5 轮)→ completed | failed
                          └───────────────────────────┘
cancelled ← 任意非终态可取消
```

> 「超时」是两个**不同**的东西，看到时先分清：**runner 层超时**落成 `failed` + `ERROR=timeout after <N>s` —— 任务**真的结束了**，报告多半是空的；**wait 层超时**是 `WAIT=timeout`（exit 2）—— 任务**还在 `running`**，意味着 runner 过了它自己允许的最坏情况仍未 finalize，多半已经死了。

## 排错

| 现象 | 处理 |
|---|---|
| 工具不存在 / MCP 未连 | 检查 `~/.workbuddy/mcp.json` 与 `dist/server.js` 是否 build；重启后重试 |
| **刚 submit 完，`agent-ex wait` 就报 `WAIT=not_found` / `agent_ex_status` 报 `not found`**（`task_muxhq896_247f77` 这种 14+ 字符 id） | **先怀疑自己打错了 id，不要怀疑任务没提交**。submit 的返回是权威，但它是一串长得像随机的字符，**手抄进 `agent-ex wait` / `agent_ex_status` 极易漏一个字符**（10/07 实测：把 `…hq896…` 抄成 `…h896…`，两个入口都报 `not found`，白白以为派发失败）。处置：**从 submit 的返回里复制粘贴**，别凭记忆敲；已报 not found 时用**不带参数的** `agent_ex_status`（列全部活跃任务）取回真实 id，再用它重起 `agent-ex wait`。 |
| `agent_ex_submit` 返回带 `warning` 字段 | 同 `project_path` 已有活跃任务（铁律 2 的被检查版，**不区分读写**）——按 Step 1 矩阵判读：只读可继续，任一侧要写就停下等前序终态或向用户确认。 |
| `agent_ex_submit` 被拒，报 `is not the profile currently configured` | 计费闸门拦下了（口径见铁律 5 的参数口径）：你要切到一个**当前默认档以外、且会花钱**的 profile。**不要自己加 `allow_metered: true` 重试**——那是用户的决定。把目标 profile 名、当前 `defaults.profile`、以及「这次要花钱」一起报给用户：想长期用那个档就让他切默认（`profile use`，写配置要他点头），只想这一次就让他明确同意，之后带 `allow_metered: true` 重派。 |
| **`agent-ex wait` 报 `WAIT=db_unreadable`（exit 6）**，或报 `WAIT=not_found` 但 `agent_ex_status` 说任务在 | **这是环境问题，不是任务问题**（10/16 实测定案）。最常见成因：宿主 shell 沙箱禁止写数据目录，SQLite 做 WAL recovery 需写 `-wal`/`-shm` 时被拒。CLI 已内置降级（整组复制 `tasks.db(+wal/+journal)` 到可写目录再读，输出 `DB_SOURCE=copy`）；降级也失败时 `--copy-dir <可写目录>` 指到工作区，或让该命令在沙箱外跑。**判据：`STATUS`/`WAIT` 是权威字段，退出码不是**——沙箱拒绝会让宿主把退出码报成 1，而任务本身可能已经 completed。0.3.0 起任务库默认 `journal_mode=TRUNCATE`，静止态不需要 `-wal`/`-shm`，只读沙箱可直接读；库头仍是 WAL 时才需要降级（转换要求「所有连接都退出」的窗口 ⇒ 重启 MCP server）。背景见 `docs/diagnostics/2026-10-16-readonly-sandbox.md`。 |
| 任务 `failed`，`error: failed to spawn runner … ENOENT` | executor `bin` 解析失败（裸名 + PATH 找不到）→ 把这条命令**转给用户执行**：`agent-ex config set executors.<name>.bin <绝对路径>`（写配置须由用户发起，见铁律 5；不要手改 `config.json`） |
| 飞书不推送 | `notify.dry_run` 还是 `true`；或 `FEISHU_WEBHOOK_URL` 不在 `.env` / server 环境。**先跑 `agent-ex doctor`**（或 MCP 工具 `agent_ex_doctor`）——它一次给出结论 + 病因 + 修复命令，不用自己翻日志猜。 |
| **飞书不推送，但 `dry_run=false`、URL 也在**（任务照常终态，人什么都没收到） | **先跑 `agent_ex_doctor` / `agent-ex doctor`**：它会扫 `~/.agent-ex/logs/runner-*.log`（runner 的 stdout/stderr 重定向在这里，**排查通知的唯一证据面**；`tasks.db` 只给一个布尔 `notify_failed`，分不清「拒收」和「网络不通」）并按 `code` 聚合，直接告诉你病因与修法。手工排查时读该日志里的 `[notifier] feishu rejected: HTTP 200 code=XXXX msg=...`：**判定用 `code` 不用 `res.ok`**（飞书出错也返 HTTP 200）。**行尾的 `card=<标签>` 说明是哪张卡**：`card=completed|failed|needs_input` = 终态卡（任务通知本身失败，DB 里 `notify_failed` 会被标上）、`card=quota_warning` = 配额告警卡（只是早期提示丢了，`notify_failed` 不受影响）——doctor 按这个标签分桶报，别把两者混成一件事。常见码：`19024` 关键词不匹配（改 `notify.keyword` 与机器人「安全设置 → 自定义关键词」对齐）、`19001` **webhook 地址本身失效**（机器人被删/重建 ⇒ 要换地址，改关键词没用）、`19021` 勾了「加签」（本工具不发 `timestamp`/`sign` ⇒ 取消勾选）、`19022` IP 白名单。改 `config.json` **不需要重启 MCP server**：runner 是独立进程、每次 `loadConfig()` 新读。⚠️ **10/16 实测的坑，比"两边不一致"更隐蔽**：闸门是对**整张卡片**做子串匹配，**worker 的报告正文里只要偶然出现该词，卡就能过**——所以配置错了也可能长期"看起来正常"。10/13→10/15 连续 **23 个任务 0 通知**（旧名 `agent-flow-ex` 一直留在 live config 里没改），直到某张卡的正文恰好提到了新名才被误判为"已恢复"。⇒ **验通知必须用正文不含产品名的自检卡**（`agent-ex doctor --send` 就是），别用真实任务报告当探针。 |
| `{env:VAR}` 报 not found | 对应密钥缺在 `$HOME/.agent-ex/.env`，补上后重启 MCP server |
| **`agent_ex_status` 的 `result` 只给到一半**（长报告在句子中间断掉、承诺的小节没出现） | **不要重派、不要据此猜结论**。全文落在 `$AGENT_EX_HOME/logs/`（默认 `~/.agent-ex/logs/`）下的 `task_<id>_<hash>.jsonl`（每行一个 JSON；注意文件名带一段 hash 后缀，用 `ls`/`find` 定位，别假设只有 id）。抽法：逐行 `json.loads` → 递归收集 `{"type":"text"}` 的 `text`，**且只收 `role == "assistant"` 的块** → **先打印每块的字符数**，最终报告是其中最长的那块（**别盲取最后一块**：实测 T0 报告是第 2 块、阶段 2 是第 18 块）。**按 role 过滤是必须的，不是可选的**：被压缩（compact）过的任务日志里**最长的文本块是 compaction 摘要，不是报告** —— `task_mu9jj2zd_9b3341` 实测：摘要 12 936 字符（内容以 `This session is being continued from a previous conversation…` 开头）挂在 **`role: "user"`** 上，而 23 个 `role: "assistant"` 文本块才是 worker 自己的叙述与终报（终报 3 322 字符 = **最后一块**，条数比 23∶1）。⇒ 不按 role 过滤，就会把"继续上次工作"的摘要当成交付报告来复核（本会话真踩到过）。9/20 一天踩了三次（11 088 字符的报告 MCP 只回一半）。**最省事的做法：`agent-ex wait <task_id> --once --report-out <path>`** —— 已内置同一套提取，且覆盖 claude / opencode 两种日志形状，见「Phase 2：执行期自主推进 loop」。若要手写，用**当前解释器**（`python3 -c` 即可，不要硬编码任何机器上的 python 绝对路径），把最长块写到 `/tmp/t<stage>_report.md` 再 `Read`。|
| **要回读「工单正文」而不是报告**（核对某阶段当初派了什么 / 查 task_id ↔ 阶段的对应） | 工单是 JSONL 的**第一条**记录，形状 `{"type":"user_prompt","round":…,"text":"…"}` —— **顶层 `text` 字段**，**不是** `message.content`（后者是 assistant 侧文本块的形状）。字段用错会**静默拿到空串**：9/20 实测按 `type=="user"` + `message.content` 抽 12 个文件全空，差点误判成"日志没存工单"。另：`task_id` 带随机后缀 + 阶段号只写在工单正文里 ⇒ 想知道「阶段 N 是哪个 task_id」只能这样回读，不要凭记忆写进 spec。|
| **要统计 worker 的工作量 / 定位"为什么这单超时"** | 日志形状有三个必知的坑：① **只有 `type:"user"` 行带 `timestamp`**，`assistant` / `system` 行只有 `uuid` ⇒ 算耗时只能用 assistant 的 `tool_use.id` 配对到 user 行里的 `tool_result`，`system/task_started`、`task_notification` **无时间戳**不能当计时锚点；② 压缩标记用**完整短语 `ran out of context`** 匹配（出现在一条 `role:"user"` 的 text 里）——直接 grep `compact` 会误命中 75 行（`system` 行的 `autocompact` 字段），比例被显著高估；③ 上下文占用 = assistant `usage` 的 `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`。**"有没有卡死"看相邻事件时间戳最大间隔**（实测超时任务最大空窗 3.2min ⇒ 没卡死，是真在干活）。超时根因见 Step 2「🔒 硬约束：worker 上下文在 ~72k tokens 就会触发压缩」。|

## Resources

- **外部命令 `agent-ex wait`**（由 `agent-ex-mcp` 提供，`wait` 自 0.3.0 起、本 skill 要求 **>= 0.3.1**，**不随本 skill 分发**）—— 等待任务到终态**或需要我（needs_input）**并提取完整报告（后台运行，不受单次 Bash 600s 上限约束）；退出码 **0**=terminal / **5**=needs_input / **2**=timeout / **3**=not_found / **6**=db_unreadable（环境/沙箱）/ **4**=usage / **1**=内部错误 / **130、143**=信号。`--copy-dir` 指定「库目录只读」时的降级副本落点。安装与版本探针见「前置检查」，用法与唤醒后的复核流程见「Phase 2：执行期自主推进 loop」。实现在仓库 `src/wait.ts` + `src/report.ts`，测试在 `tests/wait.test.ts` / `tests/report.test.ts`，不再由 skill 自带脚本。
- `references/prompt-templates.md` — 派发工单 / needs_input 答复 / 只读评审 三类提示词模板。
- `references/confidence-check.md` — 收到 worker 终态报告后的防假阳性 5 问 + 置信度三档分级 + 采信前的十个机械核对（git 数改动 / 重量行为断言 / 检查 plan 是否偏离消费方 / 测试结论先对齐沙箱 / 「无输出」类验收自己重跑 / 接口字段逐条对测试 / 「0 fail」必须附非零测试数 / 「结构上不可能」类断言用探针走完整路径 / plan 断言表与测试名对表 / 计数先定口径、按结构字段数）+ 把交付按 Task 边界落成 commit 时的文件重叠规则 + 「这条断言在旧代码上会失败」要自己用最小 mutation 跑出来（含基线测量的文件级 cp 法）+「plan 步骤本身不可满足时先修 plan，不要改 worker 已正确的代码」。
