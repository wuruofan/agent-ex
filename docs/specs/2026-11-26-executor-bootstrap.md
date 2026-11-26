# spec：executor 自举（让 `init` 在没有 claude / opencode 的机器上也能跑完）

- 日期：2026-11-26
- 状态：**已实现并验收**（§10 三条未决已裁决；端到端证据见 [`docs/diagnostics/2026-11-26-bootstrap-e2e.md`](../diagnostics/2026-11-26-bootstrap-e2e.md)）
- 关联：[`docs/reviews/2026-11-26-executor-bootstrap-review.md`](../reviews/2026-11-26-executor-bootstrap-review.md) · [`docs/plans/2026-11-26-executor-bootstrap-plan.md`](../plans/2026-11-26-executor-bootstrap-plan.md) · `connector/README.md`（WorkBuddy 市场上架包）

## 1. 一句话

`init` 在「一个 agent CLI 都没装」时不再 abort，而是**问用户要不要下载 opencode**（版本与当前 agent-ex 对应、MIT、零密钥走 zen 免费池）；用户已装的 claude / opencode 依然优先。

## 2. 背景：为什么现在必须做

三条事实叠在一起，指向同一个结论——**开箱不可用**。

| # | 事实 | 证据 |
| :-- | :--- | :--- |
| 1 | 全新环境（未 `init`）第一个 `agent_ex_submit` 抛裸 `ENOENT … config.json` | 隔离 `AGENT_EX_HOME` 探针，`isError: true` |
| 2 | `init` 检测不到任何 CLI 时只问绝对路径，空则 `aborting` + exit 1 | `src/init.ts:475-486` |
| 3 | WorkBuddy 连接器市场要求「连接后可用」 | `open.workbuddy.cn/docs/connector` 提交检查清单 |

即：**没装 CLI 的机器上，agent-ex 既配不出来，也跑不起来**。而 claude code 必须自备 key 或登录，opencode + zen 免费池是唯一能做到「零手工安装 + 零密钥」的路径（§6 实测）。

## 3. 目标 / 非目标

### 目标

- 干净机器上 `npx agent-ex-mcp@latest init` 一路回车（含同意下载）即可得到可跑配置。
- 已装 CLI 的用户**行为完全不变**（现有探测三档中的前两档不动）。
- 下载是显式的、可拒绝的、有体积与来源说明的。

### 非目标

- ❌ 不消除对外部 agent 的依赖。agent-ex 的定位是编排层，executor 是纯 CLI 适配器（`src/executors/types.ts`），不在此 spec 内自研 agent 循环。
- ❌ 不在 MCP server 运行期静默下载（理由见 D3）。
- ❌ 不做 `agent-ex uninstall`；`runtime/opencode` 由用户自行删除。
- ❌ 不改 `AGENT_CLIS` 的优先级（claude 仍排在 opencode 前）。

## 4. 决策

| ID | 决策 | 理由 |
| :-- | :--- | :--- |
| D1 | 只新增「一个都没找到」这一档；`found.length===1` / `>1` 的分支与文案不动 | 现有逻辑已被实测覆盖，动它只会引入回归 |
| D2 | 兜底选 opencode **不是偏爱**，而是只有它能零密钥跑通（claude 必须 key/登录） | 避免后人误读为倾向性选择；写进代码注释 |
| D3 | 自举**只发生在 `init`**，不在 MCP server 里 | init 由人执行、PATH 里有 npm；server 可能跑在无 npm 的托管 Node 上，静默拉 174MB 不可接受 |
| D4 | 装到 `$AGENT_EX_HOME/runtime/opencode/`，不碰全局 npm | 不污染用户环境（与 Connector 规范「不写入用户全局环境」一致） |
| D5 | 装 **与当前 agent-ex 版本对应的 opencode**：版本写死在 `src/opencode-runtime.ts` 的 `OPENCODE_VERSION`（当前 `1.19.6`），不用 `@latest`；装完把实际版本写进 `runtime/opencode/.version` | 自举是唯一由我们控制的路径，就该保证「装出来的组合一定是校准过的」。用 `@latest` 会让它成为唯一会漂移的地方，而漂移的表现是任务报告静默缺工具明细。代价是上游修复要等 agent-ex 发版，但常量是单点、发补丁版很便宜 |
| D5a | `OPENCODE_CALIBRATED` 记录**已实测过事件格式同构**的版本（当前 `1.18.33`、`1.19.6`），doctor 据此对**用户自装**的版本给一条 info | 自举路径恒等于 `OPENCODE_VERSION`，无需提示；真正可能不校准的是用户自己装的那个。测试断言 `CALIBRATED.includes(OPENCODE_VERSION)`，防止只改一处 |
| D6 | 下载前必须 y/N 确认，默认 **N** | 网络下载 + 之后执行第三方二进制，属用户可感知的外部动作 |
| D7 | 顺带修 `submit` 缺 config 的报错文案（指回 `init`） | 上架前唯一的「审核方一点就撞」的坑，10 行以内 |

## 5. 行为规格

### 5.1 `init` 的档位

| 探测结果 | 现状 | 本 spec 后 |
| :--- | :--- | :--- |
| 恰好一个 CLI | 直接用它，不问 | **不变** |
| 两个都有 | 问用哪个 | **不变** |
| 一个都没有 | 问绝对路径 → 空则 abort | 新增三选一（下），选完再进入原有流程 |

新增的三选一（`src/init.ts:475` 的空分支）：

```
No coding-agent CLI found (claude / opencode). Agent Ex needs one to run tasks.

  1) Download opencode 1.19.6 from npm (~174 MB, MIT licence) — free models, no API key  [default]
  2) I'll install one myself — I'll enter its absolute path
  3) Quit
```

- 选 1 → 走 §5.2；成功后 `executor="opencode"`、`bin=<自举路径>`，**跳过** 484 行的路径询问。
- 选 2 → 回到现有行为（问绝对路径，空则 abort）。
- 选 3 → exit 1。
- 自举成功后进入既有 opencode 分支，那里的 `Use opencode zen free model` 默认已是 `true`（`init.ts:516`），默认 profile 即 `zen-free` —— **无需新增问答**。

### 5.2 自举过程

```
目标目录  $AGENT_EX_HOME/runtime/opencode/
命令      npm install --prefix <目标目录> --no-save --no-audit --no-fund \
                         opencode-ai@<OPENCODE_VERSION> --registry <镜像>
产物 bin  <目标目录>/node_modules/.bin/opencode   （→ ../opencode-ai/bin/opencode.exe，Mach-O/ELF 原生二进制）
版本戳    <目标目录>/.version          （内容 = 装完实际跑出来的 --version）
```

1. **幂等判定**：`.version` 存在、`bin` 存在且可执行 → 直接复用，不起子进程（doctor 也只读这个文件）。
2. **镜像**：先 `registry.npmmirror.com`，失败（非 0 退出）再试 `registry.npmjs.org`；两次都失败 → 打印两段 stderr 尾部 + 指向 `init` 重试。
3. **超时**：单次 300s；超时杀掉 npm 及其 postinstall 进程树，并按半成品清理。
4. **校验**：装完必须跑一次 `<bin> --version`，输出须**精确等于** `OPENCODE_VERSION`；不等则按失败处理（清了重试一次，仍不等就报版本不符，不留半成品）。`.version` 写实际输出，而不是写常量字面量 —— 两者一旦不同就是 bug，写实际值能让 doctor 看出来。
5. **npm 缺失**：`which("npm")` → `process.execPath` 推导 `npm-cli.js` → 都找不到则报「npm not found — install Node.js (which ships npm) or choose option 2」。
6. **写配置仍然是「先校验、后落盘」**（`init.ts:555` 的既有顺序），自举失败时旧 config 原封不动。

### 5.3 运行时不做自举，但要有可读错误

`agent_ex_submit` 在 `config.json` 不存在时，返回：

```
not initialized: run "npx agent-ex-mcp@<pkg.version> init" first (it also offers to download a coding-agent CLI)
```

替代当前裸 `ENOENT: no such file or directory, open '…/config.json'`。
`loadConfig()` 保持抛异常（它是 CLI 的共用入口），**只在 `tools/submit.ts` 捕获并翻译**，避免影响 `config set` 等子命令的既有语义。

### 5.4 `doctor` 补一条检查

自举目录存在但 `--version` 不匹配 / bin 丢失 → 输出一条 warn：「bootstrapped opencode is missing or stale — re-run `agent-ex init`」。沿用 `collectConfigIssues` 的单一真相源，不另写一套。

### 5.5 用户可感知的告知（四层，缺一不可）

| 层 | 内容 |
| :--- | :--- |
| `init` 交互 | §5.1 的文案（体积 / 许可 / 来源 / 免密钥） |
| `README.md` + `docs/README.zh-CN.md` | 安装章节一句话：「agent-ex runs an external coding-agent CLI (claude / opencode). If none is installed, `init` can download opencode for you.」 |
| `docs/user-guide/configuration.md` | `runtime/opencode` 的位置、体积、如何换成自装的 CLI |
| 市场文案（`connector/connector-meta.json` + `skills/agent-ex-dispatch/SKILL.md`） | 首次使用可能有一次下载；**任务内容与代码会发往 opencode.ai 的 zen 服务**；免费池会轮换、可能 429 |

> 隐私那句是审核必问项，也是用户点「连接」前有权知道的事。

## 6. 实测证据（2026-11-26，本机 darwin / node 22.22.2 / npm 10.9.7）

| 断言 | 命令 | 结果 |
| :--- | :--- | :--- |
| npm 可提供 opencode | `npx -y opencode-ai --version` | `1.19.6` |
| 装进隔离目录可跑 | `npm install --prefix $P --no-save opencode-ai@1.19.6` | 4s；`.bin/opencode → ../opencode-ai/bin/opencode.exe`；`--version` → `1.19.6` |
| 落盘体积 | `du -sh $P/node_modules` | **174 MB**（含 postinstall 拉取平台二进制） |
| 许可 | `npm view opencode-ai license` | `MIT` |
| zen 模型清单免鉴权 | `curl https://opencode.ai/zen/v1/models` | `200`，含 `*-free` 若干 |
| **零登录零密钥可推理** | 隔离 `HOME`/`XDG_*` 下 `opencode run -m opencode/mimo-v2.6-flash-free "Reply with exactly: OK"` | 输出 `OK`，exit 0 |
| 全新环境 submit 现状 | 隔离 `AGENT_EX_HOME` 走 stdio 调 `agent_ex_submit` | `ENOENT … config.json`，`isError: true` |

## 7. 文件结构与改动清单

```
src/bootstrap.ts             新增：ensureOpencode({home, npmBin?}) → {bin, reused} | 抛 BootstrapError
                             （放 src/ 顶层，不进 executors/ —— 它不是 CLI 适配器，与 zen-free.ts 同层）
src/init.ts                  改：475 空分支三选一；484 询问改为「bin 已有则跳过」
src/tools/submit.ts          改：捕获 loadConfig 的 ENOENT，翻译成可读错误
src/config.ts                改（小）：自举目录的 issue 码，供 doctor 用
src/doctor.ts                改：消费上面那条 issue
tests/bootstrap.test.ts      新增
tests/init.test.ts           扩展：零 CLI 分支
tests/tools.test.ts          扩展：缺 config 的错误文案
```

连带（按 `AGENTS.md` 的连带规则表）：README×2、`docs/user-guide/configuration.md`、`CHANGELOG.md`、`skills/agent-ex-dispatch/SKILL.md`（首次使用可能下载）、`connector/README.md`（审核方要知道首连会下载）。
> `connector-meta.json` 的 `description_*` 受 100 字符上限，塞不下这件事 —— 市场侧靠 SKILL.md 与连接后的提示覆盖，不硬塞。

## 8. 测试策略

- `bootstrap` 全部用**注入的 fake 执行器**（`install` / `version` 两个函数），不联网、不落 174MB。
  - 覆盖：版本匹配复用、版本不匹配重装、镜像失败回落官方、两次都失败、npm 缺失、装完 `--version` 不匹配。
- `init` 零 CLI 分支：注入 `which` 返回 `null`，注入答案序列 `["1"]` + 自举 stub，断言生成的 config `executors.opencode.bin` 指向 stub 路径、`profile` 为 `zen-free`。
- `submit`：`AGENT_EX_HOME` 指向空目录 → 断言错误信息含 `init`，且不再出现 `ENOENT`。
- 集成测试**不触发真实下载**（沿用 `fake` executor）。

## 9. 风险与边界

| 风险 | 影响 | 处理 |
| :--- | :--- | :--- |
| 首次下载 174 MB | 慢网/弱网失败 | 显式确认 + 双镜像回落 + 300s 超时 + 可读失败提示 |
| zen 免费池是第三方服务 | 轮换、429、随时可能变 | 已有 `zen-free.ts` 的 fail-safe 与 429 告警；文档写明「免费池会轮换、可能限流」 |
| 用户自装 opencode 不在 `OPENCODE_CALIBRATED` 内 | 事件字段漂移时 `parseEvent` 返回 `null`，任务报告可能缺工具明细 | doctor 给一条 info（自举路径不会触发：它恒等于 `OPENCODE_VERSION`）；已实测 1.18.33 与 1.19.6 事件格式同构 |
| 对应版本的 opencode 出现阻塞性 bug | 用户要等 agent-ex 发补丁版 | 常量是单点，改一行 + 重跑校准就能发版；用户也可自行 `npm i -g opencode-ai@x` 覆盖（init 探测到就会优先用它） |
| WorkBuddy 托管 Node < 22.5 | 连接器起不来（`node:sqlite`） | **与自举无关，但必须在提交审核前实测**（`connector/README.md` 已列为待办） |
| 审核对「下载并执行第三方二进制」的质疑 | 上架被卡 | 来源（npm 官方包）+ MIT + 显式确认 + 版本戳，四项都可举证 |

## 10. 已裁决（2026-11-26）

| # | 问题 | 结论 |
| :-- | :--- | :--- |
| 1 | 下载前是否强制 y/N？ | **必须**，默认 N（D6） |
| 2 | 默认镜像 | 先 `registry.npmmirror.com`，失败回落官方 |
| 3 | 隐私措辞范围 | 三条都写：内容发往 zen、免费池轮换、可能 429 |
| 4 | 自举的 opencode 版本 | **与当前 agent-ex 版本对应的固定版本**（`src/opencode-runtime.ts` 的 `OPENCODE_VERSION`），不用 `@latest`（D5）；用户自装的版本偏离时由 doctor 提示（D5a） |
| 5 | 市场口径 | 接受「首次需一条 setup 命令（AI 可代跑）」；in-server `agent_ex_setup` 暂不做 |

实施顺序与每个 task 的验收见 `docs/plans/2026-11-26-executor-bootstrap-plan.md`。

## 11. 验收

> **验收结果（2026-11-26）**：1 ✅、2 ✅（干净环境真下载 + 真派单，见诊断文档）、3 ✅（`tests/init-e2e.test.ts` 既有答案序列未回归）、4 ✅（`.version` = `1.19.6` 精确匹配，测试钉住 `CALIBRATED ⊇ VERSION` + fixture 存在）、5 ✅（诊断文档即上架证据）。未覆盖项见该文档 §6。

1. `npm test` 全绿；`npm run typecheck` 干净。
2. **干净环境端到端**（新 `HOME` + 空 `AGENT_EX_HOME` + 无 claude/opencode）：
   `npx agent-ex-mcp@latest init` → 选 1 → 下载成功 → `agent_ex_submit` 派「创建 hello.txt 并写入 ok」→ 终态 `done` → `result` 含报告。
3. 同一台机器上已装 claude 的用户跑 `init`，交互与生成的 config 与改动前**逐字节一致**（回归）。
4. 自举成功后 `runtime/opencode/.version` 的内容**精确等于** `OPENCODE_VERSION`，且 `tests` 里有断言钉住 `OPENCODE_CALIBRATED.includes(OPENCODE_VERSION)`。
5. 产物作为 WorkBuddy 连接器提交审核的「连接后可用」证据。
