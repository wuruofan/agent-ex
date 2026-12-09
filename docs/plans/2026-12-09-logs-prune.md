# 任务日志清理（下个迭代，不在 0.8.0）

**状态**：未开工。2026-12-09 调研完毕，用户决定推迟到下一迭代。

**问题**：`~/.agent-ex/logs/` 只增不减。`src/` 里没有任何轮转 / 保留 / 清理代码（`grep prune|retention` 零命中）。

## 1. 现场规模（2026-12-09 实测）

```
task_<id>.jsonl: 163 个，合计 58.8 MB，均值 361 KB
分布：<10KB 40 个 | 10–100KB 9 个 | 100KB–1MB 108 个 | >1MB 6 个
月度：10 月 48 个/17.6MB · 11 月 92 个/34.2MB · 12 月 23 个/7.0MB
runner-<id>.log: 全部合计 40 KB（可忽略）
年化：约 1.1 GB/年
```

⇒ 按体积砍没用（砍掉最大的 6 个只省 8 MB），**时间才是主轴**。

## 2. 先搞清楚谁在读这些文件

| 文件 | 谁读 | 缺失时 |
| :--- | :--- | :--- |
| `task_<id>.jsonl` | `agent-ex wait` → `extractReport(row.log_path)`（`src/wait.ts:297`） | **静默返回空串**，`REPORT_CHARS=0`，不报错 |
| `task_<id>.jsonl` | runner 的 `readRoundInput()` 查本轮 prompt | 只在任务运行期用，那时文件必然在 |
| `runner-<id>.log` | `doctor` 回看 7 天内的飞书失败证据（`NOTIFY_HISTORY_DAYS = 7`） | 丢通知排障证据 |
| 其他（`status` / `list`） | 只读 SQLite | 无影响 |

**关键耦合**：`wait.ts:17` 的 SELECT 不含 `result`，报告只从日志重算（上限 `REPORT_TEXT_MAX = 1200`，
`src/report.ts:3`）；而 DB 里本来就存了 `result`（上限 `MAX_RESULT_LEN = 4000`，`src/runner.ts:35`）。
⇒ 日志对「任务最后说了什么」不是必需的，只是取全文更完整。**删日志之前必须解开这个耦合**，
否则被删掉日志的任务，`wait` 会静默返回空报告。

## 3. 四种思路与取舍

| 思路 | 省多少 | 代价 |
| :--- | :--- | :--- |
| **A 压缩归档**（终态超 N 天 gzip） | 58.8 MB → ~6 MB（JSONL 压缩比约 10×） | `extractReport` 要认 `.gz`；证据全保留、可随时解压取证 |
| **B 按时间删**（终态超 N 天） | 线性封顶 | 丢工具级细节（`execute.toolCalls`、`input.path`、重试序列），DB 只剩最终文本 |
| **C 分层保留**（A/B 的前提） | 同上 | `failed` / `needs_input` / `notify_failed` 永不按时间删——那才是要复盘的那批 |
| **D runner 退出时自动清** | 无 | ❌ 不做：副作用不可见、多 runner 并发有竞态，且恰好会删掉「这次跑坏了」的证据 |

## 4. 建议的落地顺序

1. **解耦 `wait`**：SELECT 加 `result`，`extractReport` 返回空时回退到 DB 的 `result`。无论删不删都该做。
2. **一条幂等命令**：`agent-ex logs prune [--keep-days 30] [--mode delete|gzip] [--include-failed] [--dry-run]`
   - 默认只碰 **completed** 且已过 `keep-days` 的任务；`--dry-run` 先打印计划（删哪些、省多少）
   - 默认 `--mode gzip`：日志是这个工具**唯一的证据面**（排 `execute`、排配额、排通知失败全靠它）
   - 幂等：没有可做的事就明确说 `nothing to prune`
3. **doctor 超阈值只 warn**：总量 > 200 MB 或最老日志 > 90 天 → `fix: agent-ex logs prune`
   （与 `skill.outdated` 同一个模式：**检测准确 + 一条幂等命令**，不静默动手）

只求省空间、绝不丢证据：**只做 ①+②（gzip）** 就够，58 MB → 6 MB，一年约 100 MB。

## 5. 连带改动（AGENTS.md「改动连带」表）

新增 CLI 子命令要同步：`src/server.ts` 的 `USAGE`、`src/cli.ts` 的 usage、README×2 的 CLI 命令表。

## 6. 验收标准

- `agent-ex logs prune --dry-run` 在 163 个日志的现场打印计划且不改任何文件
- 删掉（或归档）一个已完成任务的日志后，`agent-ex wait <id>` 仍能给出非空 `REPORT_TEXT`（走 DB 回退）
- 幂等：连跑两次，第二次输出 `nothing to prune`
- 不碰 `failed` / `needs_input` 任务的日志（除非显式 `--include-failed`）
