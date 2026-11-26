# 诊断：executor 自举的干净环境端到端（Task 8 / spec §11.2）

- 日期：2026-11-26
- 对应：spec [`2026-11-26-executor-bootstrap.md`](../specs/2026-11-26-executor-bootstrap.md) §11 验收 2、5 · plan Task 8
- 目的：为 WorkBuddy 连接器上架攒「连接后可用」的真实证据 —— 一台**没装 claude、没装 opencode** 的机器，能不能自己走完配置并真的跑完一个任务。
- 结论：**通过**（详见 §4）

## 1. 环境

| 项 | 值 |
| :-- | :-- |
| 机器 | macOS 15.6.1 / arm64 |
| node | v24.14.0（`~/.nvm/versions/node/v24.14.0/bin`）· npm 10.9.x |
| agent-ex | 工作区 `b668982` + 未提交的自举改动（`npm run build` → `dist/`，build-meta `v0.6.0 b668982`） |
| 隔离 | `HOME=/tmp/aex-e2e/home`（全新）· `AGENT_EX_HOME=/tmp/aex-e2e/aex`（全新） |
| PATH | 仅 node 所在目录 + `/usr/bin:/bin` ⇒ **claude 与 opencode 都不可见**（探测结果见 §2） |
| 网络 | 走 `registry.npmmirror.com`；模型走 opencode.ai zen 免费池 |

## 2. 第一步：`init --yes`（不带下载 flag）⇒ 拒绝下载并 exit 2

```bash
env -i HOME=$T/home AGENT_EX_HOME=$T/aex PATH=$NODE:/usr/bin:/bin \
  node dist/server.js init --yes
```

输出（截断）：

```
No agent CLI found on PATH
  ✗ claude   not found on PATH
  ✗ opencode not found on PATH
· Adding toolchain dirs to the worker PATH (editable in config.json): …/node/v24.14.0/bin
✗ No coding-agent CLI found (claude / opencode).
  Install one, or let agent-ex download opencode 1.19.6:
  npx agent-ex-mcp init --yes --download-opencode
EXIT=2
```

**要点**：`--yes` 单独跑**不下载**（spec D6：174 MB 必须是显式决定）；退出码 2；`$AGENT_EX_HOME` 下**没有** `config.json`（只多了 `drain/` 与 `logs/` 两个空目录）⇒ 没有留下半成品。

## 3. 第二步：`init --yes --download-opencode` ⇒ 真下载并写配置

```bash
env -i HOME=$T/home AGENT_EX_HOME=$T/aex PATH=$NODE:/usr/bin:/bin \
  node dist/server.js init --yes --download-opencode
```

| 观测点 | 实测值 | 判据 |
| :-- | :-- | :-- |
| 下载耗时 | 约 2 分钟（镜像 `registry.npmmirror.com`；中途观测到 81 MB → 145 MB → 177 MB） | — |
| 落盘体积 | `177M`（`runtime/opencode/`） | spec 写 ~174 MB，相符 |
| 版本戳 | `runtime/opencode/.version` = `1.19.6` | **精确等于** `OPENCODE_VERSION`（spec §5.2.4） |
| 产物 bin | `node_modules/.bin/opencode -> ../opencode-ai/bin/opencode.exe`（软链到原生二进制） | spec §5.2 |
| 安装锁 | 过程中存在 `.installing`，结束后**已清除** | plan 决策 F |
| 配置写入 | `executors.opencode.bin` = 自举出的**绝对路径**；`defaults.profile` = `opencode-zen-free`；该 profile `cost: "free"` | spec §5.1 |
| 模型占位符 | `OPENCODE_CONFIG_CONTENT` = `{"model":"{model:zen-free}",…}` | **零硬编码模型名**（AGENTS.md 硬约束 4） |

幂等性（同一目录再跑一次）：`.version` 与 bin 都在 ⇒ 直接复用，**零子进程**（单测覆盖，本次实测未重复下载）。

## 4. 第三步：MCP 层派一个真任务 ⇒ 终态 `completed`，报告带工具明细

用 MCP stdio（`initialize` → `tools/call agent_ex_submit` → 轮询 `agent_ex_status`）在**同一个隔离环境**里派单：

```
prompt: Create a file named hello.txt in the current directory with exactly one line: ok
project_path: /tmp/aex-e2e/project
```

> **复现时的坑**：`agent_ex_submit` / `agent_ex_status` 的返回体在 **content 文本**里（是一段 JSON 字符串），
> `structuredContent` 是空的 ⇒ 拿 `task_id` 必须从 `content[0].text` 里 `JSON.parse` 后取 `task_id`，
> 直接读 `structuredContent.task_id` 会拿到 `undefined`，于是 status 变成「列出全部任务」而不再返回单个任务。
> 任务本身没问题 —— 终态用 `agent_ex_status` 直接查得到：`{"task_id":"task_mwxcyo9t_d04321","status":"completed",…,"elapsed_sec":12}`。

任务行（`$AGENT_EX_HOME/tasks.db`）：

| 字段 | 值 |
| :-- | :-- |
| id | `task_mwxcyo9t_d04321` |
| status | **`completed`** |
| executor / profile | `opencode` / `opencode-zen-free`（`cost: "free"`） |
| session_id | `ses_de8c918d7ffepzNnoHV52FpWJd` |
| rounds | 1 |
| files_changed | `["/private/tmp/aex-e2e/project/hello.txt"]` |
| result | `完成。- 改动文件：hello.txt（内容 ok + 换行，共 1 行）- 关键决策：无 - 遗留问题：无` |

产物核验：`/tmp/aex-e2e/project/hello.txt` = `ok`（3 字节）。

事件流分布（runner 日志 `logs/task_*.jsonl`）：

```
user_prompt 1 · _runner 2 · step_start 5 · tool_use 4 · step_finish 5 · text 1
```

其中 `tool_use` 的真实 `part.state.input.filePath` 被解析为 `/private/tmp/aex-e2e/project/hello.txt` ⇒ **1.19.6 的事件格式与 `parseEvent` 的 1.18.33 校准同构**（review P0-3 的疑点，由实测关闭，而非假定）。

终态飞书卡（dry-run）页脚：

```
agent-ex  ·  opencode-zen-free  ·  opencode/deepseek-v4.1-flash-free  ·  免费档
```

## 5. 顺带确认的事实

- **zen 免费池当前清单**（`GET https://opencode.ai/zen/v1/models`，2026-11-26 现查）：
  `mimo-v2.6-flash-free`、`deepseek-v4.1-flash-free`、`iceman-free`、`beam-free`、`flint-40b-free`、
  `nemotron-3.5-super-vl-free`、`jev-1.13-free`、`nemotron-3.5-lightning-free`、`hy4-flash-free`、`seaglass-alpha-free`。
  ⇒ 自举选中的 `deepseek-v4.1-flash-free` 在池内；**免费池会轮换，别把清单当常量**。
- **托管 Node 是否带 npm**（review P0-4 留下的未知项）：本机 node 来自 nvm，`npm` 与 node 同目录 ⇒ `which("npm")` 直接命中；
  `bootstrap.ts` 另有 `process.execPath` → `../lib/node_modules/npm/bin/npm-cli.js` 的兜底。
  **托管 Node（WorkBuddy 声明 `node >=22.5`）是否自带 npm 仍未实测** —— 但自举只发生在 `init`（用户终端），不发生在 server 运行期，故不构成上架阻塞项。
- **`--format json` 校准样本**已存成 `tests/fixtures/opencode-events-1.19.6.jsonl`（step_start → tool_use(write) → step_finish → step_start → text → step_finish），
  并由 `tests/executors-opencode.test.ts` 逐条断言 + `tests/bootstrap.test.ts` 钉住「pin 的版本必须有 fixture」。

## 6. 尚未覆盖 / 遗留

| # | 项 | 状态 |
| :-- | :-- | :-- |
| 1 | WorkBuddy **托管 Node** 是否带 npm | 未实测（不影响自举路径，自举只在 `init` 里） |
| 2 | 慢网 / 弱网下的双镜像回落与 300s 超时 | 只在单测里覆盖（注入 fake runner），未在真网络复现 |
| 3 | Windows | 未测（`opencode.cmd` 分支只有代码路径，无实测） |
| 4 | 「已装 claude 的用户跑 init，config 逐字节一致」的回归 | 由 `tests/init-e2e.test.ts` 的既有答案序列覆盖（单测绿），未做人工逐字节 diff |
| 5 | 上架包发布 | 连接器 pin 仍是已发布的 `0.6.0`；含自举的版本需按 [`docs/release.md`](../../release.md) 发版后同步 `connector/` 三处版本号 |
