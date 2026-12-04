# 评审（第二轮）：opencode 适配模式（compat）spec + 调研文档

- 评审对象：[`docs/specs/2026-12-03-opencode-version-detection.md`](../specs/2026-12-03-opencode-version-detection.md) ·
  [`docs/research/opencode-1x-vs-2x.md`](../research/opencode-1x-vs-2x.md) ·
  [`docs/research/2026-12-03-opencode-2.0-impact.md`](../research/2026-12-03-opencode-2.0-impact.md)
- 日期：2026-12-03
- 方式：只读评审 + 复现实测（未改任何代码、未跑真实模型任务）；用了本机 1.19.6 与临时装的 2.4.4 两份二进制
- 上一轮：[`2026-12-03-opencode-version-detection-review.md`](./2026-12-03-opencode-version-detection-review.md)（4 条 P0 已并入 spec）
- 结论：**方向成立，事实底座扎实**；但有 2 条 P0 会让「照着实现」直接出错 + 3 条 P1 是清单/签名缺口。本轮已全部修进文档。

## 1. 我复现过的事实（全对 ✅）

| 事实 | 文档口径 | 本轮实测 |
| :-- | :-- | :-- |
| 1.19.6 `--help` | stdout 0B / stderr 4278B / exit 0 / 无 `--standalone` | **逐字节一致** |
| 2.4.4 `--help` | stdout 2367B / stderr 0B / 含 `--standalone` ×2 | **逐字节一致** |
| `--version` | `1.19.6` vs `opencode v2.4.4` | 一致 |
| §4.2 正则 + 三态契约 | — | 用两份**真实** help 复跑：2.4.4→`v2`、1.19.6→`v1`；表驱动 5 例全对；空串/纯空白→`null` |
| §6.4「末尾追加 `--standalone`」 | 未说可行性 | **可行**：2.x 两种位置都接受（`--standalone run --format json` 与 `run --format json --standalone` 都只因「没给 message」退 1） |
| 探测有无副作用 | 仅验到退出码/耗时 | `--help` **不会**拉起共享 service（`service status`=stopped、无残留进程）⇒ 进程侧无副作用；网络侧仍未验 |

spec 里绝大多数 `文件:行号` 引用逐条核对**全部准确**（`runner.ts:299/356`、`config.ts:7-10`、
`config-cmd.ts:33-37/125-129`、`types.ts:20`、`spawn-runner.ts:9-23/52`、`server.ts:35`、
`env-file.ts:33-39`、`opencode-runtime.ts:26/34`、`doctor.ts:669-715`、
`tests/bootstrap.test.ts:214-243`、`README.md:191`、`docs/README.zh-CN.md:180`）。

## 2. 发现清单与本轮修复

### P0-1　§7 的断言在真实行为下必失败（spec 内部自相矛盾）

- **问题**：spec `:355` 要求断言「`compat=v2` 撞 1.x ⇒ `error` 含 `opencode run`」；
  但 `:243` 自己写了「`stderrTail` 只留末 2048 字节，2952 字节的帮助会被截头」——
  **首行恰好在被截掉的那一头**。
- **实测**：1.19.6 `opencode run --standalone --format json </dev/null` → exit 1、stdout 0B、stderr **2952B**，
  首行 `opencode run [message..]`；取末 2048B 后 `含 "opencode run" ? false`、`含 "Usage" ? false`，
  新首行是 `   session id to continue [string]`。
  落进 `error` 的就是这段**选项列表残片**（`--fork/--model/--format/--attach/--port/--thinking/--auto…`）。
  更糟：**1.x 的 stderr 全文里根本没有 unknown option / invalid 这类措辞**（它只是打帮助 + exit 1）。
- **影响**：§7 那条断言按真实行为必红；§5.5「响亮失败（可诊断）」被高估 —— 响亮成立（任务 `failed`、不重试），
  但**可诊断性为零**：用户看到的是一段选项列表，看不出是 `--standalone` 惹的祸。
- **修法（已落进 spec §5.5.1）**：错误文案**自带旗标上下文**（runner 知道「我刚追加了 `--standalone`」），
  断言改为「`error` 含 `--standalone`」；CLI 原文（含被截掉的首行）在**任务日志**里
  （`runner.ts:532` 全量逐块写 `task.log_path`），要细节让用户看日志。

### P0-2　impact 文档还留着一半被推翻的旧设计

- **问题**：spec 的 D1 明写「探能力，不探版本号」、§6.4 明写「不改 `buildCommand` 签名」；
  但 impact 文档只有 §3.4 打了 ⚠️，§3.1-3 / §3.2 / §3.3 / §4 Phase 0-1 / §5 仍是 spec 已否决的形状：
  `probeOpencodeVersion()`（`execFileSync(bin, ["--version"])`）、「把版本传给 `buildCommand`」、
  `buildCommand(…, opts?: { version? })`。
- **影响**：照 impact 实现就会做出 spec 明确否决的「版本→能力映射」，且把「探版本」写进代码。
- **修法（已落进 impact）**：各节加 ⚠️ 指向 spec；**§2.1 的 bootstrap 版本归一化仍然有效**，
  明确与 compat 判定无关，不许一起推翻。

### P1-1　`probeCompat` 的返回类型撑不起 §5.3 的错误文案

- **问题**：`:103` 钉死 `probeCompat(bin, run?): "v1" | "v2" | null`，但 `:218` 的失败文案要 `${stderrTail}` ——
  按这个签名 stderr 在返回 `null` 时被丢掉。
- **修法（已落进 spec §4）**：返回 `{ verdict, stderr }`（`CompatProbeResult`），§7 的用例同步改成
  `toMatchObject({ verdict: null, stderr: "boom" })`。

### P1-2　连带清单漏了 4 处用户可见文本

- **问题**：§6.3 只列了 config-cmd / config.example.json / configuration.md 字段表 / README×2，漏了：
  `src/cli.ts:109`（`config list` 的 `Writable keys: …`）、`src/cli.ts:118`（`config set` 用法错误行）、
  `src/config-cmd.ts:171`（`Unknown key` 错误里逐字列白名单）、
  `docs/user-guide/configuration.md:78`（「走这些命令（`WRITABLE` + `executors.<name>.bin`）」）。
- **修法（已落进 spec §6.3）**：列成表格，四处都要补 `executors.<name>.compat`。

### P1-3　§7 用了两个正文没定义的 API

- **问题**：`:343` 的 `resolveCompat({compat, probe})`、`:349` 的 `buildResolvedArgv({compat, probed, extraFlags})`
  在 §4/§6 都没有签名；且 `buildResolvedArgv` 的 `probed`（外部喂结果）与 §4 的 `probeCompat`（自己探）语义不同。
- **修法（已落进 spec §4 / §6.4）**：补齐 `CompatProbeResult` / `CompatDecision` / `resolveCompat` /
  `buildResolvedArgv` 的签名与调用链，并钉死「判定式只有一份」：
  `standalone = compat === "v2" ? true : compat === "v1" ? false : probed === "v2"`。

### P2（3 条）

| # | 问题 | 修法 |
| :-- | :-- | :-- |
| P2-1 | 「零 `child_process`」被归到 AGENTS.md **硬约束 7**（硬约束 7 管的是 `server.ts` 顶层 import） | 改引 AGENTS.md:40 的 Project layout 段 + `tests/bootstrap.test.ts` 的结构守卫 |
| P2-2 | 没说「只在 executor=opencode 时探测」 | §4.3 补上；§7 加「claude profile 不 spawn 探测进程」 |
| P2-3 | wrapper 老用户（只转发 `run`、不支持 `--help`）升级后会从「能跑」变「每个任务 failed」，而 §7 的回归承诺只覆盖「标准 1.x bin」 | §5.3 错误文案给逃生口令；§7 写明承诺边界；新增 §11「发版说明必须写进去的两条行为变化」 |

### 额外发现（改文档时挖出来的，不在原清单里）

**§5.4 与 §5.2 自相矛盾**：§5.2 定了「显式 compat 不 spawn、不校验」，
§5.4 却要求报「探测到 2.x 能力，但 config/env 指定了 v1」——**不探测就没有冲突可报**。
两条路只能选一条，本 spec 选「不探测」（逃生舱必须永远可用），并把后果写明：

- `compat=v2` 撞 1.x ⇒ 响亮失败（自带旗标上下文）；
- `compat=v1` 撞 2.x ⇒ **没有保护**，只能靠「默认值是 `auto`」+ 文档逐条写清三条后果
  （挂共享 server / worker env 不生效 / cancel 杀不掉）。
- 将来若要这类告警，走独立的 best-effort 通道，**不要**把 §5.2 改成「显式也探测」。

## 3. 本轮改了什么（文档）

| 文件 | 改动 |
| :-- | :-- |
| `docs/specs/2026-12-03-opencode-version-detection.md` | 状态行指向本报告；§4 补 4 个 API 签名与 `CompatProbeResult`；§4.3 补探测范围 / `resolveBinPath` / 模块归属 / 纯函数分离；§5.2-§5.4 重写（显式不探测的取舍）；§5.3 错误文案带逃生口令；§5.5 拆出 §5.5.1（截断实测 + 旗标上下文）；§6.3 连带清单补 4 处；§6.4 补调用链与唯一判定式；§7 用例按新签名重写；新增 §11 发版说明要点 |
| `docs/research/2026-12-03-opencode-2.0-impact.md` | 状态行说明「compat 判定以 spec 为准」；§3.1-3 / §3.2 / §3.3 / §4 / §5 逐处加 ⚠️；保留 §2.1 bootstrap 版本归一化的有效性 |
| `docs/reviews/2026-12-03-opencode-compat-review-2.md` | 本文件 |

**未改代码**：`src/` 与 `tests/` 一行未动 —— compat 功能尚未实现，本轮只把 spec 改到「照着实现不会错」。

## 4. 我未能验证的

- `--help` 是否走网络（只验了无进程副作用、无残留 service）。
- Windows 下 `.cmd` 的探测包装。
- 2.x 真实 e2e（read/write、cancel、zen-free env 继承）。
- 2.x 配额耗尽的日志形态（taxonomy 仍未采全）。
- 「宿主如何把环境传给 MCP server」—— 决定 `AGENT_EX_OPENCODE_COMPAT` 是否真能到达 server 的 `process.env`。
