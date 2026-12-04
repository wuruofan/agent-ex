# 评审（第三轮 · 盲点清扫）：opencode 适配模式（compat）

- 评审对象：[`docs/specs/2026-12-03-opencode-version-detection.md`](../specs/2026-12-03-opencode-version-detection.md) ·
  [`docs/research/2026-12-03-opencode-2.0-impact.md`](../research/2026-12-03-opencode-2.0-impact.md)
- 日期：2026-12-03
- 方式：只读 + 实测。目标不是找「写错的地方」，而是找**「文档默认成立、但没验过」的假设**。
- 上一轮：[`2026-12-03-opencode-compat-review-2.md`](./2026-12-03-opencode-compat-review-2.md)
- 结论：10 条盲点 —— **3 条实测推翻了文档里的机制性假设**（照原文档实现会按错的机制写）、
  7 条设计缺口。全部已并入 spec / impact。另有 2 条猜测实测后**不成立**，记下来免得重复讨论。

## 1. 实测推翻的三条（机制级，必须先改文档）

### 1.1 探测不是零副作用：2.x 的 help 会往全局日志写一行

spec §4.3 原写「只看 help，**不执行任务**，无 stdout 污染」，隐含「无副作用」。实测（2.4.4）：

```text
before ~/.local/share/opencode/log/opencode.log: size=26575151
after  （跑 1.x --help + 2.x --help + 2.x run --help）: size=26575303   (+752B)
新行: message="cli starting" version=2.4.4 args="[\"--help\"]" role=cli
      message="cli starting" version=2.4.4 args="[\"run\",\"--help\"]" role=cli
```

已核：

- **不碰 DB**（`opencode.db` mtime 不变）✓
- **不拉起共享 service**（`service status`=stopped、无残留进程）✓
- 这行是 **INFO、不含 session** ⇒ 不会误触 `watchExternalErrors`（它要 `level=ERROR` +
  `message="stream error"` + session 命中，三条都不匹配）✓

正面价值：`args="[...]"` 是**独立证据** —— 任务失败后可以直接从 opencode 自己的日志核对
「agent-ex 到底带没带 `--standalone`」，比 `_runner` 事件可信（那是 agent-ex 自己写的）。

⇒ spec §4.3 改为「不碰 DB、不起 service，但会往 opencode 全局日志写一行」；
§7 加一条副作用边界的集成断言；§11 发版说明补一条。

### 1.2 相对路径 bin：探到的可能不是将被 spawn 的那个

spec §4.3 原断言「探到的那个与将被 spawn 的那个**必然**是同一个文件」。实测不成立：

```text
spawn("./x.sh", [], { cwd: "/tmp/v3b" })  →  执行 /tmp/v3b/x.sh（按子进程 cwd 解析）
resolveBinPath("./x.sh")（runner/server 自己的 cwd）→  找不到
```

`runner.ts:361` 是 `spawn(executorCfg.bin, argv, { cwd: task.project_path, env: agentEnv })` ——
相对路径按**项目目录**解析；`resolveBinPath`（`src/config.ts:323-333`）按 **runner 自己的 cwd + PATH** 解析。
两者可能指向不同文件，甚至「探得到、spawn 不到」。

⇒ spec §4.3 改为**探测与 spawn 同构**（同一个 bin 字符串、`cwd: task.project_path`、`env: agentEnv`），
缓存键取这样解析出的 `realpath`；§7 加一条同构用例；是否直接在 `collectConfigIssues` 拒相对路径 bin 记入 §9.6。

### 1.3 `--standalone` 的「可 cancel」机制写错了：私有 server 自成进程组

research §2.1 原写「SIGTERM 掉 client 后子进程一并消失 ⇒ **杀进程树即可取消任务**」。
按 agent-ex 的同构条件实测（agent 继承 runner 进程组）：

```text
node(runner)  pgid = 18955
client pid 18959  pgid 18955   ← 继承 runner 的组 ✓
server pid 18964  pgid 18964   ← 自成进程组 ✗
```

⇒ `killTree` 的组播 `process.kill(-rootPid, SIGTERM/SIGKILL)`（`proc-tree.ts:125/135`）**打不到私有 server**。
今天它会消失，靠两件事：

1. `killTree` / `terminateAgentTree` 的 **ps 快照**逐点杀后代；
2. client 一死，**stdio 管道断开**，子进程读到 EOF 自己退（实测：只 SIGKILL client、不做组杀，2s 内子进程已消失）。

⇒ 「可 cancel」的真实保证是 **ps 快照 + stdio EOF**，不是进程组。compat 落地后**每个 2.x 任务都多一个
逃出进程组的后代**；`proc-tree.ts:19` 记录过 ps 不可用时只能组播、逃逸子进程会漏杀。
spec §7 加 e2e 门槛（cancel / timeout / runner 崩溃三条路径 + ps 不可用降级），impact §2.2 与 §5 矩阵同步改写。

## 2. 设计盲点（文档里完全没出现）

| # | 盲点 | 结论 / 落点 |
| :-- | :-- | :-- |
| 1 | **探顶层 `--help` 不如探 `run --help` 稳**：我们真正构造的是 `run` 的 argv；实测两版 `run --help` 都存在且 2.x 同样列全全局 flag。若上游把全局 flag 从顶层 help 挪走，顶层探测会**假阴性**（最危险方向） | spec §4 改探 `bin run --help`（允许顶层兜底）；§4.1 补第二张实测表（1.x 2952B stderr / 2.x 1999B stdout）；fixture 导出命令同步 |
| 2 | **`--server` 与 `--standalone` 互斥**（实测两种顺序都 exit 1：`--server and --standalone cannot be combined`）。若照旧追加，compat 一落地**所有配了 `--server` 的用户每个任务硬失败** | spec §6.4：`resolveExtraFlags` 检测到 `--server` / `--server=*` 就**不加** + 写 `_runner` 事件与任务日志；§7 加断言；§11 说明这类用户不受影响 |
| 3 | **compat 单独落地 = 打开「半校准」的 2.x 路径**：compat 只管 argv；2.x 事件解析未校准（`OPENCODE_CALIBRATED` 只有 1.18.33 / 1.19.6）、配额识别（2.x 错误事件无 `statusCode`）、外部日志 watcher（`sessionID=` + 新措辞）都没适配 | spec 新增 §12 上线门槛（三条 + 两项未验 e2e）；impact Phase 2 的退出标准加前置门槛 |
| 4 | **探测失败的爆炸半径**：一次失败 = 任务失败、无自动降级；慢盘 / 网络盘 / 冷启动（182MB 二进制首次 mmap）超 5s 就全挂 | 第一版：超时可配 `AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS` + **三种失败分开报**（ENOENT / 超时 / 非 0 或空输出，§5.3）+ doctor 体检前置。持久化探测缓存记入 §9.7（**第一版不做**，附三条理由） |
| 5 | **env 侧非法值没定义**：`AGENT_EX_OPENCODE_COMPAT=1` / `V2` / `true` 静默当 auto 会让用户以为生效了 | spec §6.1：非法值 fail fast（任务 failed + 列合法值），与 D3 一致；§7 加断言 |
| 6 | **doctor 没有 compat 体检**：探测失败要等第一个任务失败才知道 | spec §6.3-7：doctor 动态 import 探测模块跑一次，失败就报「任务会全部失败 + 逃生口令」；只看「探测能不能跑」，不据此推断版本（§9.4） |
| 7 | **重跑 `init` 会丢 `compat`**：`src/init.ts:260` 重建 `executors: { [name]: { bin, extra_flags } }`（硬约束 5） | spec §6.3-8：第一版先在 configuration.md / README 的 init 说明里写明，不顺手改 init 的覆盖语义；§11 发版说明补一条 |

## 3. 实测后**不成立**的猜测（别再讨论）

- **自定义 executor 名（`executors.opencode2`）不可行**：`getExecutor` 按 `claude` / `opencode` / `fake`
  查表（`src/executors/types.ts:52`）⇒ spec 写死 `executors.opencode.compat`、env 只能全局一个，是对的。
- **探测不会拉起共享 service、不会碰 DB**：已实测（`service status`=stopped；DB mtime 不变）。

## 4. 本轮改动（文档）

| 文件 | 改动 |
| :-- | :-- |
| `docs/specs/2026-12-03-opencode-version-detection.md` | 状态行指向本报告；§4 改探 `run --help`（+ §4.1 第二张表）；§4.3 补探测副作用与「探测与 spawn 同构」；§5.3 补三种失败分开报；§6.1 补 env 非法值 fail fast；§6.3 补 doctor 体检与 init 覆盖；§6.4 补 `--server` 互斥规则；§7 同步全部用例（含 cancel e2e 门槛）；§9 补两条待决；新增 §12 上线门槛；§11 扩成 6 条发版说明 |
| `docs/research/2026-12-03-opencode-2.0-impact.md` | §2.2 修正 cancel 机制（自成进程组 / ps 快照 / stdio EOF）；§4 Phase 2 加前置门槛；§5 矩阵的 cancel 行改写 |
| `docs/reviews/2026-12-03-opencode-compat-review-3.md` | 本文件 |

**未改代码**：`src/` 与 `tests/` 一行未动。

## 5. 仍未验证的

- `--help` / `run --help` 是否走网络（只验了不碰 DB、不起 service）。
- Windows 下 `.cmd` 的探测包装（`ComSpec /d /s /c`）。
- `--standalone` 下 `--session` 续跑读同一 DB（`needs_input` 续跑核心）。
- 2.x 后台子代理 / Code Mode 对 `run` 退出时机与 `files_changed` 的影响。
- 2.x 配额耗尽的日志形态与 taxonomy。
- 「ps 快照不可用」时 cancel 是否漏杀私有 server（`proc-tree.ts:19` 记录过这条降级路径，没有可复现环境）。
