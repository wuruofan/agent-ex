# review：executor 自举 spec（`docs/specs/2026-11-26-executor-bootstrap.md`）

- 日期：2026-11-26
- 评审对象：`docs/specs/2026-11-26-executor-bootstrap.md`（状态：待评审）
- 评审基线：HEAD `b668982`（调度方给的锚点为 `1381a1c`，行号已按当前工作区现取）
- 评审方式：只读代码 + 本地 `opencode --version` 实测；未跑 `npm test`、未跑真实自举下载
- 结论：**不能直接进实现**。核心矛盾是「自举只放 init」与「连接器点连接直接用」不兼容；另有 4 条 P0 级可行性/验收/硬约束问题。

## 结论摘要

1. D3「自举只发生在 init」+ §5.3「只翻译 submit 报错」**没有解决 WorkBuddy 连接器「连接后可用」**：连接器用户不会去终端跑交互式 init，而 server 里没有任何自举/设置入口，验收 §11.4 不可满足。
2. §5.4 把「`--version` 探测」塞进 `collectConfigIssues`，直接违反该函数「同步纯函数、零 I/O、所有写盘路径都消费」的契约（`src/doctor.ts:655,709`），会把 spawn 加到每次 `loadConfig` 上。
3. D5 固定 1.19.6，但 `parseEvent` 只按 1.18.33 校准（`src/executors/opencode.ts:7`）；spec 没有 1.19.6 `--format json` 事件证据，自举路径可能「装得上、`run` 出 OK、但事件解析错」。
4. §7「484 询问改为 bin 已有则跳过」若按字面实现，会改掉「已探测到 CLI」的既有交互，破坏 spec 自己的验收 #3（逐字节一致）并打断现有 e2e 答案序列。
5. 结论：方案方向（固定版本、装到 `$AGENT_EX_HOME/runtime`、先校验后落盘）可保留；但 **Q1 的连接器链路必须由人先定口径**，然后按 P0 修完再进实现。

## 必须由人裁定

1. **连接器「连接后可用」的口径**：接受「首次需在终端执行一条命令」，还是必须做到零终端（需新增 MCP setup 工具并接受平台复审）？——这是产品/审核承诺，worker 不能替市场口径拍板。
2. **固定版本选 1.18.33（已校准）还是 1.19.6（实测可跑、未校准事件 schema）**？——需要先实测 1.19.6 的 `opencode run --format json` 事件，或接受回退到校准版本。
3. **是否接受 postinstall 拉取 npm tarball 完整性之外的平台二进制**，以及审核时如何举证？——安全/合规口径，需人工确认披露方式。
4. **托管 Node 是否自带 npm、用户终端是否必有 npm**？——需平台方或实测确认；这决定自举在连接器场景下能否成立。

## P0（会让方案不可行 / 验收不可满足 / 违反硬约束）

| # | 问题 | 证据（文件:行号 / 命令） | 修法（一句话） |
| :-- | :--- | :--- | :--- |
| P0-1 | D3+§5.3 只修错误文案，未让连接器「点连接直接用」；用户不会跑 init，server 无设置入口，验收 §11.4 不可满足 | spec D3/§5.3/§11.4；`src/server.ts:193-198`（init 只能交互式）；`connector/mcp.json:1-12`（server 由 npx 托管启动）；`connector/README.md:20-22`（审核方点 submit） | 二选一并写进 spec：新增异步 setup 工具（detached + 轮询，单请求 <30s），或新增非交互 `init --yes --download-opencode` + submit 返回结构化 setup 指引 + SKILL.md 引导；否则把市场口径改为「首次需终端一条命令」并改验收 #4。 |
| P0-2 | §5.4 把 `--version` 探测放进 `collectConfigIssues`，违反「同步纯函数、零 I/O」，且每次 `loadConfig`/写盘都会起子进程 | `src/doctor.ts:654-657,709`（动态证据明确不进 collectConfigIssues）；`src/config.ts:217`（形状校验零 I/O）；`src/config.ts:307-313`（validate 直接消费） | 把版本探测放到 doctor 的「动态证据」段（仿 6c），或由 bootstrap 写版本戳文件、`collectConfigIssues` 只做 `existsSync`/读戳；**不要 spawn**。 |
| P0-3 | 固定 1.19.6 但事件解析只按 1.18.33 校准；spec 只测了 `run` 输出 OK，没有 `--format json` 证据，自举产物可能解析错 | `src/executors/opencode.ts:7`（v1.18.33 校准）；spec §6 第 6 行（只测 `run … "Reply with exactly: OK"`）；spec §9 把版本差异甩给「既有风险」 | 要么 pin 到 1.18.33，要么补 1.19.6 的 `--format json` fixture + `executors-opencode` 用例，证明 schema 兼容后再 pin 1.19.6。 |
| P0-4 | 自举依赖「用户 shell 有 npm」；连接器用户很可能只有托管 Node（不一定带 npm），spec 只给一句报错，等于把这类用户堵死 | spec D3「init 由人执行、PATH 里有 npm」；`connector/mcp.json:7-11`（runtime node）；`src/agent-env.ts:52-58`（which 走 shell） | 明确 npm 定位顺序（`which("npm")` → `process.execPath` 推导 `npm-cli.js` → 失败提示），并在验收里实测「托管 Node 是否带 npm」；不带则需服务端 Node-only 安装器或改口径。 |
| P0-5 | §7「484 询问改为 bin 已有则跳过」按字面会改掉已探测到 CLI 的交互，破坏验收 #3 并打断现有 e2e 答案序列 | spec §7:133；`src/init.ts:484-486`（当前无条件问）；`tests/init-e2e.test.ts:114-116,138-140`（答案序列含 bin 那一项） | 只给自举路径加局部标志 `skipBinPrompt`，`found.length===1/>1` 两档的 484 询问与文案保持原样。 |

## P1

| # | 问题 | 证据 | 修法（一句话） |
| :-- | :--- | :--- | :--- |
| P1-1 | `ConfigIssue.severity` 只有 `"info" \| "error"`，§5.4 要的 `warn` 表达不出来；若加 `warn`，`validate()` 的 `severity !== "info"` 会把它当 error 抛 | `src/config.ts:147`；`src/config.ts:312` | 要么保持 doctor-only 的 warn finding；要么加 `"warn"` 并把 `validate()` 改成只对 `"error"` 抛。 |
| P1-2 | D6「下载确认默认 N」与 §5.1 选项 1 `[default]` 矛盾；选 1 后再拒绝 y/N 的行为未定义 | spec D6 vs §5.1:65-67 | 菜单默认改成 `3) Quit`，或把 y/N 合进菜单；明确拒绝后回菜单还是 abort。 |
| P1-3 | npm 定位未定义；`detectToolchainDirs` 只返回目录，不返回 npm 可执行文件 | `src/agent-env.ts:75-90`；`src/init.ts:449` | 复用可注入的 `opts.which("npm")`；加 `process.execPath` → `../lib/node_modules/npm/bin/npm-cli.js`（Windows `npm.cmd`）兜底。 |
| P1-4 | 新增 `src/bootstrap.ts` 的用户可见文案不在英文扫描范围；spec §8 未列测试改动 | `tests/user-facing-text.test.ts:10`（CLI_FACING 不含 bootstrap.ts）；`tests/init.test.ts:228`（只扫 init.ts） | 把 `bootstrap.ts` 加进 `CLI_FACING` 与 init 英文扫描；bootstrap 所有用户可见串必须英文。 |
| P1-5 | §5.3 捕获 ENOENT 后返回 `{error}` 是**成功**的工具结果（无 `isError`），不是 spec 暗示的「错误」；且未与 `agent_ex_doctor` 已有的 setup 提示对齐 | `src/server.ts:22`（json 不设 isError）；`src/tools/submit.ts:162`；`src/doctor.ts:418-424`（已有 config.json unusable + init fix） | 返回结构化 `{error_code:"not_initialized", setup_command, requires_terminal, download_mb}`，并让 submit 与 doctor 用同一句 setup 指引；SKILL.md 写明识别与引导。 |
| P1-6 | 安全举证不足：postinstall 拉取的平台二进制不在 npm tarball integrity 内，spec 无 lockfile/校验和；`--ignore-scripts` 会直接装坏 | spec §9:161（只有固定版本+MIT+来源）；spec §5.2:79 | 记录/固定 `dist.integrity`（lockfile 或 `npm view … dist.integrity`），能拿则校验二进制 checksum，并明确「必须允许 scripts」的原因与披露。 |
| P1-7 | 失败模式只写「两镜像都失败」；缺并发、半成品、磁盘、权限、超时杀进程树、zen 全挂、装成功但 spawn 失败等定义 | spec §5.2:83-88；spec §9 | 按 Q7 的清单逐条写一句定义（见下文 Q7）。 |
| P1-8 | `connector/README.md` 仍写「这是上架前唯一的代码阻塞项」，与 spec 的新结论冲突 | `connector/README.md:22` | 同步改写为「首个 submit 的 ENOENT 已修；连接器仍需首次 setup（见 SKILL/市场文案）」。 |

## P2

| # | 问题 | 证据 | 修法（一句话） |
| :-- | :--- | :--- | :--- |
| P2-1 | 指引写 `npx agent-ex-mcp@latest init`，但连接器 pin `0.6.0`；@latest 可能写出新 server 不认识的 config | `connector/mcp.json:6`；spec §5.3:95 | 指引用当前包版本（`agent-ex-mcp@<pkg.version>`）或全局 `agent-ex init`。 |
| P2-2 | `--version` 幂等判据用 `startsWith` 会误判 `1.19.60`/多行 banner | 本地实测 `opencode --version` → 单行 `1.19.3`；spec §5.2:83 | `trim()` 后**精确等于**固定版本；多行取第一行再比。 |
| P2-3 | npm 参数与路径安全未定义；300s 超时要能杀掉 npm 及其 postinstall 子进程 | spec §5.2:79,85 | 用 `spawnSync(..., {args 数组, timeout, killSignal})` 并 kill 进程树；补 `--no-audit --no-fund --no-package-lock`；路径含空格不拼 shell。 |
| P2-4 | `runtime/` 路径没有单一常量，散在 bootstrap/init/doctor 会漂 | `src/paths.ts`（目前无 runtime 目录函数） | 在 `paths.ts` 加 `runtimeOpencodeDir()`，三处共用。 |
| P2-5 | 选项 3 / abort 用 `process.exit(1)`，新分支无法在单测里覆盖 | `src/init.ts:486`；spec §8 | 让 `runInit` 返回退出码或注入 exit，测试断言而非杀进程。 |

## 逐条答复 Q1–Q8

### Q1（最关键）D3 只放 init，连接器开箱可用是否被解决？

**没有解决。** 连接器用户的工作流是「点连接 → 直接对话」，不会去终端跑交互式 `init`；server 里没有 setup 工具（`src/server.ts:193-198` 只把 `init` 作为 CLI 子命令，且 `runInit()` 无参数、只能 readline 交互）。§5.3 只把裸 ENOENT 换成一句「去跑 init」，用户仍然无法在当前会话里完成任务，验收 §11.4「作为连接后可用证据」不可满足。

- **a) 新增 `agent_ex_setup` 工具**：能真正零终端，但 174MB 远超平台建议的 30s/请求。必须做成「立即返回 + detached 后台安装 + 轮询工具/状态」；且 server 跑在托管 Node 上，需确认它带 npm（见 P0-4）。新增工具要同步 `tests/server-tools.test.ts` 的 6 工具断言、`scripts/smoke-stdio.mjs` 的 `PRODUCTION_TOOLS`、README×2 工具表，并触发平台复审。
- **b) submit 返回结构化 setup 指引 + SKILL.md 引导**：成本最低，但链路成立需要三个条件同时满足：① 返回结构化字段（不是裸字符串）；② 有**非交互**的 `init --yes --download-opencode`（当前 init 只有 readline，AI 的 shell 无 TTY 跑不了）；③ WorkBuddy 给 AI 暴露 shell 工具，或用户愿意复制命令到终端。若 ③ 不成立，它只是「更友好的错误」，仍不是「连接后可用」。
- **c) 服务端 Node-only 安装器**：用 Node 内置 fetch + 解包 + 执行 postinstall，绕开「server 没有 npm」，但 scope 最大、安全审核面也最大。

**结论：只做 §5.3 的错误翻译，不够支撑上架「连接后可用」。** 它只够把「打回级 ENOENT」降级为「可解释的错误」；是否够上架取决于平台对「首次需终端一条命令」的接受度——这是必须由人裁定的第 1 条。

### Q2 自举产出的 symlink bin 能否过校验？buildAgentEnv 绝对路径够吗？

**能过。** `resolveBinPath()` 对含 `/` 的路径直接 `accessSync(bin, X_OK)`（`src/config.ts:323-325`），`accessSync` 会跟随符号链接；`.bin/opencode → ../opencode-ai/bin/opencode.exe` 解析到真实可执行文件即通过。`collectConfigIssues` 的 bin 检查走同一个 `binIsExecutable`（`src/config.ts:197,336-337`）。`buildAgentEnv()` 用 `dirname(resolveBinPath(bin))` 打头构造 PATH、不读 `process.env.PATH`（`src/agent-env.ts:20-23,33-43`），自举给绝对路径足够。两个前提要写进 spec/验收：① 若 postinstall 失败留下悬空 symlink，`accessSync` 失败 → config 被拒（属于失败模式，见 Q7）；② 若 `.bin/opencode` 是 node shim（`#!/usr/bin/env node`），worker PATH 必须含 node 目录——`detectToolchainDirs` 已把 node 目录写进 `path_dirs`，需实测确认 shim 类型。

### Q3 init 跑 `npm install` 时 npm 一定在吗？detectToolchainDirs 解决了吗？

**不一定。** 常见路径 `npx agent-ex-mcp@latest init` 隐含 npm/npx 存在；但 `agent-ex init`（全局安装）或 `node dist/init.js`、以及连接器托管 Node 场景不保证。`detectToolchainDirs()` 只把 `node/npm/bun/git` 的**目录**写进 `path_dirs`（`src/agent-env.ts:75-90`），**不返回 npm 可执行文件**，所以它没有解决「定位 npm 来跑 install」。可复用的是可注入的 `which`（`src/agent-env.ts:52-58`，init 已通过 `opts.which` 注入，`src/init.ts:443,449`）：直接 `opts.which("npm")`。更稳的兜底是 `join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js")` 用 `process.execPath` 执行（Windows 用 `npm.cmd`），因为 `npx` 用的 node 与 `process.execPath` 通常同源。spec §5.2-5 只写了「找不到 npm 就报错」，应补这条定位顺序，并在验收里覆盖「只有托管 Node」的场景。

### Q4 `--version` 输出形状稳定吗？自装 vs 自举会不会行为不一致？

本地实测：`command -v opencode` → `/Users/wuruofan/.opencode/bin/opencode`；`opencode --version` → 单行 `1.19.3`。调度方实测 1.19.6 的 `--version` 也是 `1.19.6`。形状是单行裸版本号，但 spec 用「以固定版本号开头」判等不稳（`1.19.60`、未来加 banner 都会误判），应 `trim()` 后精确等于，多行取首行。更关键的是**行为不一致**：`parseEvent` 按 v1.18.33 校准（`src/executors/opencode.ts:7`），而 spec 固定 1.19.6——两者都写 `executor: "opencode"`、同一份 `extra_flags`，若 1.19.6 的 `--format json` 事件字段有漂移，同一 config 在「用户自装 1.19.6」和「自举 1.19.6」下行为相同，但相对「已校准的 1.18.33」都会变；而用户自装任意旧版又另说。spec §9 把版本差异归为「既有风险」不准确：**自举路径新引入了一个未经事件校准的版本**，这是新增风险。修法见 P0-3。

### Q5 逐条对照 AGENTS.md 8 条硬约束 + 连带改动表

1. **英文输出**：新菜单是英文，但 `src/bootstrap.ts` 的用户可见串（安装中/失败/体积提示）会经 init 输出，而现有扫描只覆盖 `CLI_FACING`（`tests/user-facing-text.test.ts:10`）与 init.ts（`tests/init.test.ts:228`）——**必须把 bootstrap.ts 加进去**（P1-4）。
2. **config/profile 写入口白名单**：spec 不新增写入口；bootstrap 只写 `runtime/` 与既有 init 写 config，OK。
3. **profile env 禁写 NODE_OPTIONS/PATH/LD_*/DYLD_***：spec 不写 profile env，OK；实现时 bootstrap 不得顺手设这些变量。
4. **`{model:zen-free}` 不得硬编码模型**：spec 保留 zen-free 占位符，OK；§6 证据里的 `mimo-v2.6-flash-free` 只用于实测，不要进代码/配置。
5. **init 全量覆盖**：bootstrap 产物在 `runtime/` 外于 config，重跑 init 不会删；spec 应写明「切回选项 2 后 runtime 成为孤儿，不自动清理」。
6. **校验单一真相源**：§5.4 违反 `collectConfigIssues` 的纯函数契约（P0-2）；且 `severity` 没有 `warn`（P1-1）。这是本 spec 与硬约束冲突最硬的一处。
7. **server.ts 顶层 import 便宜**：bootstrap.ts 必须只被 init.ts（动态 import）引用，不能被 `server.ts` 顶层或 `config.ts` 静态拖入；若为 issue 码让 `config.ts` import bootstrap，会把 child_process 拖进所有 CLI 路径，违规。
8. **worker 不继承 shell**：自举给绝对 bin、`buildAgentEnv` 自建 PATH，OK；需确认 shim 需要的 node 目录已进 `path_dirs`（见 Q2）。

连带表：spec 列了 README×2 / user-guide / CHANGELOG / SKILL / connector README，但**漏了**：`tests/user-facing-text.test.ts`（加 bootstrap.ts）、`tests/init.test.ts`（英文扫描 + 零 CLI 分支）、`connector/README.md:22` 的「唯一阻塞项」改写；若采纳 setup 工具方案，还漏了 `tests/server-tools.test.ts` 的 6 工具断言、`scripts/smoke-stdio.mjs`、README×2 工具表。若新增 `init` 参数，还要改 `src/server.ts` 的 `USAGE`（`:179-190`）、`src/cli.ts` 的 usage、README×2 的 CLI 表。

### Q6 测试可注入点？按 §8「注入假 installer」怎么接？现有测试会不会断？

可注入点已经有两个：`runInit(input, opts)` 的**输入流**与 `opts.which`（`src/init.ts:411-422`）；`ask`/`askYesNo` 虽未导出，但由输入流驱动，现有测试用 `PassThrough` feeder 逐条喂答案（`tests/init-e2e.test.ts:50-60,110-116`）。具体接法：给 `InitOptions` 增加可选 `ensureOpencode?: (o: { home: string; npmBin: string | null }) => Promise<{ bin: string; reused: boolean }>`（或叫 `installer`），默认实现调 `src/bootstrap.ts`。可选字段向后兼容，现有只传 `{which}` 的调用无需改。新零 CLI 用例：`which` 对 claude/opencode 返回 `null`、对 npm 返回 `/bin/ls`，feeder 喂 `["1", …]`，stub 返回 `/bin/ls`（必须真实可执行，否则写盘前校验失败），断言 `executors.opencode.bin === "/bin/ls"`、profile 为 `opencode-zen-free`、`cost === "free"`。

现有测试**不会断的前提**是 484 的 bin 询问只对自举路径跳过：`tests/init-e2e.test.ts:114-116`（只探测到一个时仍喂一个 bin 答案 `""`）、`:138-140`（两个都探测到时喂 `["claude", "", …]`）都依赖这个询问存在。若按 §7 字面「bin 已有则跳过」全局生效，答案序列整体前移，这些用例会断（见 P0-5）。另外要防止测试误触真实下载：默认 installer 在无注入时不应被零 CLI 分支意外调用，建议测试里强制注入，或加 test-mode 守卫。

### Q7 §5.2 只写「两次镜像都失败」，还缺哪些失败/边界？

每条一句话定义，建议补进 spec §5.2/§9：

1. **磁盘不足（ENOSPC）**：安装中检测到 ENOSPC → 删除 `runtime/opencode` 半成品、不写 config、提示所需空间（~174MB + 余量）。
2. **装到一半被打断（SIGINT/断电）**：留下无 `.bin` 或 `--version` 不匹配的目录 → 下次判定为「半成品」，先清理再重装，不复用。
3. **并发两次 init**：用 `runtime/opencode/.installing` 锁（含 pid/时间）；第二个实例等待或直接报「another init is installing」。
4. **`runtime/`/`$AGENT_EX_HOME` 无写权限**：明确报错并给「换 `AGENT_EX_HOME` 或选 2」的下一步。
5. **300s 超时**：必须杀掉 npm 及其 postinstall 子进程树，否则后台继续下载/写盘；超时后按半成品清理。
6. **zen 免费池全挂（429/模型全没了）**：自举仍可能「成功」，但任务会失败；spec 要定义此时 submit/doctor 的可读提示，不能把「装上 opencode」等同于「可用」。
7. **用户选 1 后又在下载确认处反悔**：定义回到三选一菜单（而非直接 abort），且不留下任何目录。
8. **自举成功但 executor 仍 spawn 失败**（架构不符/缺共享库/被杀软拦）：`--version` 通过不等于 `run` 可用；定义任务失败时给出「重跑 init 或选 2」的提示（可选：安装后做一次最小 `run` 冒烟）。
9. **npm 的 `ignore-scripts=true` / 企业代理阻断 GitHub**：postinstall 拉不到平台二进制 → `--version` 失败；定义检测与「检查 npm 配置/代理」提示。
10. **固定版本被下架/镜像缺包**：两镜像都 404 → 报「pinned version unavailable」并给升级/选 2 的路径。
11. **`$AGENT_EX_HOME` 含空格/非 ASCII**：用 args 数组 spawn，不拼 shell 字符串。

### Q8 安全与审核还缺什么？托管 Node 与自举 Node 会错配吗？

**缺可举证材料**：npm 只校验 registry 给的 tarball integrity；`opencode-ai` 的 postinstall 会再从网络拉平台二进制，**不在**这个完整性范围内，而 spec §9 只有「固定版本 + MIT + 来源」四项，不足以回答「是否下载并执行第三方二进制」。应补：① 记录/固定 `opencode-ai@1.19.6` 的 `dist.integrity`（lockfile 或 `npm view … dist.integrity`）；② 若上游发布 checksum，安装后校验平台二进制；③ 明确「必须允许 scripts，否则装不出二进制」并解释为什么这是必要的；④ 在市场文案/SKILL 披露「首次会从 npm 及其 postinstall 下载并执行平台二进制」。`npx` 缓存关系：bootstrap 用 `--prefix` 独立目录，**不共享** `~/.npm/_npx` 缓存，所以即使用户以前 `npx opencode-ai` 过，首次自举仍会重下 ~174MB——这点要写进体积提示，避免用户以为复用缓存。

**Node 错配**：连接器 `runtime: {type:"node", version:">=22.5.0"}` 管的是**跑 MCP server** 的托管 Node；自举用的是**用户 shell 的 npm/Node**，两者可以是不同安装。opencode 是独立二进制，其运行不依赖用户 Node，所以「托管 Node 22.5+ 跑 server、shell 用另一个 Node 装 opencode」本身不冲突。真正的错配是：① shell 根本没有 Node/npm（只有托管运行时）→ 自举无法进行（P0-4）；② shell Node <22.5 时 `npx agent-ex-mcp@latest init` 可能仍能跑（init 不 import `node:sqlite`），但 server 起不来——需实测并在文档里说清「init 与 server 对 Node 的要求不同」。spec §9 说「托管 Node <22.5 与自举无关」只对了一半：托管 Node 决定 server，shell Node 决定 init/自举，两条链要分别验证。

## 调度方复核（2026-11-26，逐条验过，未直接采信）

复核方式：`git log` 取基线、`sed`/`grep` 取原文、独立跑 `npx opencode-ai@1.19.6 run --format json` 取真实事件流、`file` 验二进制类型。

| 编号 | worker 结论 | 复核判定 | 依据 |
| :-- | :--- | :--- | :--- |
| P0-1 | 连接器开箱可用未解决 | **成立** | 与调度方自己的疑虑一致；`src/server.ts:193-198` 确认 init 只能交互式 |
| P0-2 | §5.4 违反 `collectConfigIssues` 零 I/O 契约 | **成立（措辞需更正）** | `src/doctor.ts:654-657` 原文即「同步纯函数、零 I/O（所有 config 写盘路径都消费它）」；但契约的真实边界是「不起子进程」，不是「无任何 fs 调用」（bin 存在性检查本就在里面做）。修法采纳：只读版本戳，**不 spawn** |
| P0-3 | pin 1.19.6 但事件只按 1.18.33 校准 | **驳回（证据相反）** | 独立实测 `opencode-ai@1.19.6 --format json`：事件类型与顶层键与 fixture **逐项同构**（`step_start/tool_use/text/step_finish` × `part,sessionID,timestamp,type`）；`part.state.status=completed`、`part.state.input.filePath`、`part.reason=stop`、`part.text` 全部存在；且真实建出 `probe.txt`（内容 `ok`）。→ 可 pin 1.19.6，并把这份样本存成 fixture |
| P0-4 | npm 依赖不成立 | **降级 P1（条件性）** | D3 下 init 由用户 shell 执行，`npx agent-ex-mcp init` 隐含 npm 存在。真正未验的是「WorkBuddy 托管 Node 是否带 npm」——只在采纳 in-server 安装时才升级为 P0 |
| P0-5 | 「bin 已有则跳过」会改既有交互 | **成立** | `tests/init-e2e.test.ts:112`（`feeder(["", …])`）与 `:138`（`["claude","",…]`）都依赖 484 的询问；改为局部 `skipBinPrompt` |
| P1-1 | `severity` 无 `warn`，加 warn 会被当 error 抛 | 成立 | `src/config.ts:147`、`:312`（`severity !== "info"`）；采纳「doctor-only finding，不加 severity」 |
| P1-2 | D6 与「选项 1 [default]」矛盾 | 成立（措辞问题） | 采纳：菜单默认 1，但进入后仍需 `y/N`（默认 N）作为下载同意闸门 |
| Q2 附注 | `.bin/opencode` 若是 node shim 需 node 在 PATH | **驳回** | `file` 实测装出来的 `bin/opencode.exe` = `Mach-O 64-bit executable arm64`，原生二进制，运行期不需要 node |
| P1-4/5/7/8、P2-1~5 | 见原文 | 采纳 | 已并入 plan 的对应 task |

**净结论**：5 条 P0 中 4 条成立、1 条（P0-3）被实测驳回。方案方向可进实现，前提是先解 P0-1 的口径，再按 plan 的 task 顺序做。

## 调度方复核时的独立实测（补充证据）

```
$ npx -y opencode-ai@1.19.6 run --format json --auto -m opencode/mimo-v2.6-flash-free \
    "Create a file named probe.txt containing exactly: ok"
事件：3x step_start / 2x tool_use / 3x step_finish / 1x text   （顶层键均为 part,sessionID,timestamp,type）
内层：part.state.status=completed, part.state.input.filePath=<绝对路径>,
      part.reason=stop, part.text 存在        → 产物 probe.txt 内容 "ok"
$ file node_modules/opencode-ai/bin/opencode.exe
→ Mach-O 64-bit executable arm64
```

## 附：本次评审的只读证据

- `command -v opencode` → `/Users/wuruofan/.opencode/bin/opencode`；`opencode --version` → `1.19.3`（单行）。
- `src/init.ts:475-486`：零 CLI 分支只问绝对路径，空则 `aborting` + `process.exit(1)`。
- `src/init.ts:484`：无论是否已探测到 bin，都会问一次「Absolute path to …」。
- `src/init.ts:516`：opencode 分支 zen 默认 `true`。
- `src/config.ts:323-337`：`resolveBinPath` 用 `accessSync(X_OK)`（跟随 symlink），`binIsExecutable` 复用。
- `src/config.ts:147,312`：`severity` 只有 info/error；`validate()` 用 `severity !== "info"` 取第一条错误。
- `src/doctor.ts:654-657,709`：动态探测（起子进程）明确不进 `collectConfigIssues`。
- `src/server.ts:22`：工具结果 `json()` 不设 `isError`；`src/server.ts:193-198`：init 无参数、交互式。
- `src/tools/submit.ts:162`：`submit` 直接 `loadConfig()`。
- `src/agent-env.ts:52-58,75-90`：`which` 走 shell；`detectToolchainDirs` 只返回目录。
- `tests/user-facing-text.test.ts:10`：英文扫描的 `CLI_FACING` 不含 bootstrap.ts。
- `tests/init-e2e.test.ts:114-116,138-140`：现有答案序列包含 484 的 bin 询问。
- `connector/README.md:20-22`：现有口径把裸 ENOENT 称为「上架前唯一的代码阻塞项」。
- `connector/mcp.json:6-11`：`npx -y agent-ex-mcp@0.6.0` + 托管 Node `>=22.5.0`。
