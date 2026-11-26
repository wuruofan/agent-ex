# executor 自举 — 实施计划

- 日期：2026-11-26
- 状态：**Task 1–8 全部完成**（2026-11-26；Task 8 的干净环境端到端证据见 [`docs/diagnostics/2026-11-26-bootstrap-e2e.md`](../diagnostics/2026-11-26-bootstrap-e2e.md)）；改动**均未提交**
- 依据：`docs/specs/2026-11-26-executor-bootstrap.md`（已实现并验收）+ `docs/reviews/2026-11-26-executor-bootstrap-review.md`（worker 评审 + 调度方复核）

## 0. 双方共识与分歧裁决

worker 的 5 条 P0 里 **4 条成立、1 条被我实测驳回**。下表是裁决结果，plan 按此实现：

| 来源 | 处置 |
| :--- | :--- |
| P0-1 连接器开箱可用未解决 | **成立**（我也认为是最硬的缺口）→ 用 Task 3+4 解，**不新增 MCP 工具**（决策 A） |
| P0-2 §5.4 违反零 I/O 契约 | 成立，但措辞更正为「不起子进程」→ Task 5 只读版本戳 |
| P0-3 pin 1.19.6 未校准 | **驳回**：实测 1.19.6 事件与 fixture 逐项同构，且真实建出文件 → 决策 C |
| P0-4 npm 依赖不成立 | 降级 P1：D3 下 init 在用户 shell 跑，`npx …init` 隐含 npm；未知项只剩「托管 Node 是否带 npm」，进 Task 8 实测 |
| P0-5 「bin 已有则跳过」改既有交互 | 成立 → Task 3 用局部 `skipBinPrompt` |
| P1-1 / P1-2 / P1-4 / P1-5 / P1-7 / P1-8 | 全部采纳 → 分散在 Task 1/3/4/5/6/7 |
| P1-6 安全举证 / P2-1~5 | 采纳 → Task 2/4/7 |
| Q2 附注「可能是 node shim」 | 驳回：`file` 实测为 Mach-O arm64 原生二进制，运行期不需要 node |

## 1. 已定死的决策（实现时不得再改）

| ID | 决策 | 理由 |
| :-- | :--- | :--- |
| A | **不新增 MCP 工具**（不做 `agent_ex_setup`） | ① 平台建议单请求 30s，装 174MB 必须拆成 detached + 轮询 = 把 runner 能力在 server 内重写一遍；② 新增工具要改 4 处断言 + 触发平台复审；③ 更小的解是让 `init` 可非交互，AI 在会话里代跑一条命令，同样零终端 |
| B | `init` 新增 `--yes` 与 `--download-opencode` 两个 flag，**`--yes` 单独不会下载** | 174MB 必须是显式决定；AI 代跑时也应先问用户，再带 flag |
| C | 自举装 **`opencode-ai@<OPENCODE_VERSION>`**（`src/opencode-runtime.ts`，当前 `1.19.6`），**不用 `@latest`**；装完校验 `--version` 精确等于该值，并把实际输出写进 `.version` | 自举是唯一由我们控制的路径，就该保证装出来的组合一定校准过。`@latest` 会让它变成唯一会漂移的地方，而漂移的表现是任务报告静默缺工具明细（`parseEvent` 返回 `null` 只降级）。代价是上游修复要等发版，但常量是单点 |
| C2 | `OPENCODE_CALIBRATED` 记录已实测同构的版本（`1.18.33`、`1.19.6`），doctor 仅对**用户自装**的偏离版本提示；测试断言 `CALIBRATED.includes(OPENCODE_VERSION)` | 自举恒等于 `OPENCODE_VERSION`，不需要提示；需要提示的是用户自己装的那个。两条常量必须同源，否则会出现「装的是 A、判据是 B」 |
| D | 自举成功写 `runtime/opencode/.version`；doctor **只读该文件**，不 spawn | `collectConfigIssues` 被所有写盘路径消费，不能塞子进程 |
| E | `bootstrap.ts` **只被 `init.ts` 动态 import** | `server.ts` 顶层 import 必须便宜（硬约束 7）；`config.ts` 静态引用会把 `child_process` 拖进所有 CLI 路径 |
| F | 半成品先删再装；`.installing` 锁防并发；超时/ENOSPC 后清理并保留错误尾部 | 自举是「多步外部副作用」，失败必须可重入 |
| G | 镜像 npmmirror → 官方，双失败才报错 | 174MB 走官方源在真实网络下大概率超时 |
| H | npm 定位：`which("npm")` → `process.execPath` 推导 `npm-cli.js` → 报错 | `detectToolchainDirs` 只返回目录，不解决「找 npm 可执行文件」 |

## 2. Global Constraints（每个 task 隐含）

- `AGENTS.md` 八条硬约束全部适用，尤其：init 用户可见输出**全英文**、`server.ts` 顶层 import 便宜、`collectConfigIssues` 单一真相源。
- 每个 task 完成即 `npm run typecheck && npm test` 全绿，否则不提交。
- 不 push；push / PR 另行确认。
- 不把 `mimo-v2.6-flash-free` 之类具体模型名写进代码或配置（`{model:zen-free}` 占位符只能存在）。

## 3. 文件地图

```
src/opencode-runtime.ts 新增（零 child_process：版本常量 + 安装路径 + 读版本戳）
src/bootstrap.ts     新增（自举核心，只被 init 动态引用）
src/paths.ts         加 runtimeOpencodeDir()
src/init.ts          零 CLI 分支 + --yes/--download-opencode + skipBinPrompt
src/tools/submit.ts   not_initialized 结构化返回
src/config.ts        加 issue 码（不 import bootstrap）
src/doctor.ts        静态版本戳检查（doctor-only finding）
src/server.ts        USAGE 加新 flag
src/cli.ts           usage 同步
tests/bootstrap.test.ts        新增
tests/fixtures/opencode-events-1.19.6.jsonl   新增（本次实测样本）
tests/init.test.ts / init-e2e.test.ts         扩展（且不得回归）
tests/tools.test.ts / doctor.test.ts          扩展
tests/user-facing-text.test.ts                CLI_FACING 加 bootstrap.ts
docs/user-guide/configuration.md / README×2 / SKILL.md / connector/README.md / CHANGELOG.md
```

## Task 1 ✅：`submit` 的 `not_initialized`

- **做什么**：`loadConfig()` 包进 try，只捕 `ENOENT`（其他异常照旧抛），返回结构化对象：
  `{ error_code: "not_initialized", message, next_command: "npx agent-ex-mcp@<pkg.version> init", requires_download_mb: 174 }`。
  `next_command` 用**当前包版本**，不用 `@latest`（review P2-1）。
- **验收**：空 `AGENT_EX_HOME` 调 `agent_ex_submit` → 返回体含 `error_code` 与 `next_command`，且不再出现 `ENOENT` 字样；既有 submit 错误用例（prompt 缺失、project_path 不存在等）不回归。

## Task 2 ✅：`src/bootstrap.ts`

- **做什么**：
  1. 新增 `src/opencode-runtime.ts`（零 `child_process`，doctor 以后也要用）：`OPENCODE_VERSION = "1.19.6"`、`OPENCODE_CALIBRATED = ["1.18.33", "1.19.6"]`、`opencodeRuntimeDir/BinPath/VersionFile`、`readOpencodeRuntimeVersion`；头注释写明 bump 规则（必须先重跑校准实测并补 fixture）。
  2. `ensureOpencode({ home, which, run })`，`run` 注入；流程：加锁 → 半成品清理 → `.version` 精确等于 `OPENCODE_VERSION` 且 bin 存在即复用 → `npm install --prefix <runtimeOpencodeDir> --no-save --no-audit --no-fund opencode-ai@<OPENCODE_VERSION> --registry <mirror>` → 跑 `<bin> --version` 要求**精确等于** `OPENCODE_VERSION` → 把**实际输出**写进 `.version` → 解锁。
  超时 300s 并杀进程树；args 用数组不拼 shell。
  装完顺手把 `1.19.6` 的实测样本存成 `tests/fixtures/opencode-events-1.19.6.jsonl`（校准清单的第一条证据）。
- **验收**：单测 8 条全绿（复用 / 版本不符重装 / 镜像回落 / 双失败 / 无 npm / 装完输出不等于 pin / 残留锁 / 半成品清理），**全程不联网、不落 174MB**；断言 `.version` 写的是 `--version` 的输出而非常量字面量；断言 `OPENCODE_CALIBRATED.includes(OPENCODE_VERSION)`；断言安装命令里出现 `opencode-ai@1.19.6` 且**不出现** `@latest`。
- **实测（2026-11-26，真跑不是 stub）**：临时 home 首次 `ensureOpencode` **5023ms** 走 `registry.npmmirror.com` 成功 → `.version` = `1.19.6`、bin 为 `.bin/opencode → ../opencode-ai/bin/opencode.exe`、`.installing` 已清；第二次 **2ms** `reused: true`（零子进程）；`env -i <abs bin> --version` 在**完全空环境**下输出 `1.19.6` ⇒ 原生二进制 + 绝对路径成立，`buildAgentEnv()` 不继承 PATH 也不影响。单测 11 条（比计划的 8 条多出「陈旧锁接管」「半成品清理」「进度回调」）。

## Task 3 ✅：init 零 CLI 分支（交互）

- **做什么**：`found.length===0` → 三选一（默认 1：Download / 2：我自己装 / 3：Quit）；选 1 再问 `Download opencode 1.19.6 from npm (~174 MB, MIT)? [y/N]` 默认 N（版本号从 `OPENCODE_VERSION` 插值，不写字面量）；是 → `opts.installer ?? ensureOpencode`；成功后置局部 `skipBinPrompt`。
  **484 的询问与前两档文案一字不动**（P0-5）。
- **验收**：① 新用例（`which` 对 claude/opencode 返回 null + stub installer）→ config 的 `executors.opencode.bin` = stub 路径、profile = `opencode-zen-free`、`cost="free"`；② `tests/init-e2e.test.ts` 两个现有答案序列**仍绿**。

## Task 4 ✅：`init --yes` / `--download-opencode`（零终端的关键）

- **做什么**：`--yes` = 全默认不提问；检测不到 CLI 且无 `--download-opencode` → **退出码 2** + 可读指引（含该 flag）；带 flag 则自举。
- **验收**：空环境 `init --yes` → exit 2 且输出含 `--download-opencode`；`init --yes --download-opencode`（stub）→ 写出 config，随后 `agent_ex_status` 正常；`USAGE` / `cli.ts` / README×2 三处同步（连带规则表）。

## Task 5 ✅：doctor 静态检查

- **做什么**：比对 `runtime/opencode/.version` 与 `executors.*.bin` 存在性 → 一条 **doctor-only** finding（不加 `severity`，不进 `validate()`）。`.version` 不在 `OPENCODE_CALIBRATED` 内 → 再加一条 info：「opencode X.Y.Z is not in the calibrated set (1.19.6); event parsing may be incomplete — report it if task reports look truncated」。**.version 与 `OPENCODE_VERSION` 不等时措辞分开**：自举路径说明「runtime is stale, re-run init」，用户自装路径说明「you installed it yourself」。
- **验收**：删掉 `.version` → doctor 输出「missing/stale」且不抛异常；把 `.version` 写成 `9.9.9` → 输出「uncalibrated」且 `npm test` 里 `validate()` 行为不变（现有 config 测试全绿）。

## Task 6 ✅：守卫测试

- **做什么**：~~`CLI_FACING` 加 `bootstrap.ts`~~（Task 2 已顺手加，12 条文案测试通过）；剩：新增源码扫描断言 `src/config.ts` / `src/server.ts` 中不出现指向 `bootstrap.js` 的静态 import。
- **验收**：手动加一行静态 import → 测试变红（验一次后还原）；`npm test` 全绿。

## Task 7 ✅：文档 + 市场文案

- **做什么**：README×2 安装章节；`docs/user-guide/configuration.md` 写 `runtime/opencode` 的位置/体积/如何换自装 CLI；SKILL.md 加「`not_initialized` → 先问用户 → 代跑 `init --yes --download-opencode`」；隐私三条（内容发往 zen / 免费池轮换 / 可能 429）；`connector/README.md` 把「唯一代码阻塞项」改写；CHANGELOG 一条。
- **验收**：`grep -En "唯一.{0,6}阻塞项" connector/README.md` 无命中（⚠️ **不能用 `git grep`**：`connector/` 目前是未跟踪目录，`git grep` 只搜已跟踪文件 ⇒ 恒 0 命中、假通过）；`grep -En "not_initialized|download-opencode" skills/agent-ex-dispatch/SKILL.md` 有命中。

## Task 8 ✅：干净环境端到端（上架证据）

- **做什么**：`HOME=$(mktemp -d)`、空 `AGENT_EX_HOME`、`PATH=/usr/bin:/bin`（保证无 claude/opencode）→ `init --yes --download-opencode` 真下载 → 派「创建 hello.txt 写入 ok」→ 等待终态 → 读报告。顺带记录**托管 Node 是否带 npm**（P0-4 唯一未知项）。
- **验收**：终态 `done` 且报告含文件内容；命令与输出存档到 `docs/diagnostics/2026-11-26-bootstrap-e2e.md`；失败也如实记录卡点。

## 4. 对 spec 的修订（plan 生效即执行）

| spec 位置 | 改成 |
| :--- | :--- |
| D3 | 「自举只在 **init**」保持不变，但补一句：init 必须支持非交互（`--yes --download-opencode`），否则 AI 无法代跑 |
| §5.1 菜单 | 选项 1 不直接下载，先进 `y/N`（默认 N）；默认档位仍是 1 |
| §5.2 | 补 H（npm 定位）、F（半成品/锁/清理）、装 `@<OPENCODE_VERSION>` + 写 `.version`、`--no-audit --no-fund` |
| §5.4 | 改为「doctor 读 `.version` 静态判断，不 spawn」+ 未校准版本给 info |
| §7 | 「484 改为局部 `skipBinPrompt`，前两档不动」 |
| §9 | 版本行改为「自举恒等于 `OPENCODE_VERSION`；用户自装偏离时 doctor 提示」，并补「上游阻塞性 bug 要等发版」这条代价 |
| §10 | 三条未决结案（y/N 强制 ✓、镜像 ✓、隐私三条 ✓）；市场口径与版本策略见本 plan §6 |

## 5. 提交策略

每个 task 一个 commit（`feat:` / `fix:` / `test:` / `docs:`），英文正文；不 push。Task 1–3 可独立验收，建议先做这三个再决定 4/5 是否本轮完成。

## 6. 决策记录（2026-11-26 已定）

| # | 问题 | 结论 |
| :-- | :--- | :--- |
| 1 | 市场口径是否接受「首次需一条 setup 命令（AI 可代跑）」？ | **接受**（用户已定）→ 走 Task 1+4，不新增 MCP 工具 |
| 2 | 自举装哪个 opencode 版本？ | **与当前 agent-ex 版本对应的固定版本**（用户已定，`OPENCODE_VERSION`），不用 `@latest`；用户自装偏离时 doctor 提示，见决策 C / C2 |
| 3 | 若平台后续仍要求「零终端」，是否做 Stage 2 `agent_ex_setup`？ | **暂不做**，等平台反馈。它有 4 处连带改动（工具断言 / 冒烟 / README×2 / 复审），不该和本轮混 |
