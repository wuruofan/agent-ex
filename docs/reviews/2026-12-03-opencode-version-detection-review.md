# 评审：opencode 版本适配模式（compat）的判定

- 评审对象：[`docs/specs/2026-12-03-opencode-version-detection.md`](../specs/2026-12-03-opencode-version-detection.md)
- 日期：2026-12-03
- 方式：只读评审（未改任何代码；未跑真实任务；只用两份二进制跑 `--version` / `--help`）
- 实测环境：1.x = `~/.opencode/bin/opencode`（`1.19.6`）· 2.x = `/var/folders/.../oc2/node_modules/.bin/opencode`（`opencode v2.4.4`）
- 上游事实源：[`docs/research/opencode-1x-vs-2x.md`](../research/opencode-1x-vs-2x.md) · 落点：[`docs/research/2026-12-03-opencode-2.0-impact.md`](../research/2026-12-03-opencode-2.0-impact.md)

## 1. 结论

**方向对，但现在不能直接进入实现。** D1（探能力）、D2（显式覆盖优先）、D4（不暴露 `standalone=false`）在方向上都站得住，D3（探测失败 fail fast）也对，但它的落地方式没写清、照字面实现会把任务卡死在 `running`。真正的阻断是四条 P0：① 探测必须同时收 **stderr**——实测 1.x 的 `--help` 全在 stderr（stdout 0 字节），任何只取 stdout 的实现会让**所有现有 1.x 用户在默认 `auto` 下直接失败**，正好违反 §7 的回归承诺；② `detectStandaloneSupport` 的返回契约（空串/垃圾 → `null`）与它给出的正则表达式（非命中 → `"v1"`）自相矛盾；③ §5 说探测失败「报错退出」，但 runner 的 `main().catch` 是 `process.exit(1)`、不会把任务落 `failed`，任务会永远停在 `running`；④ §5 矩阵对 `auto` 的**误判方向**和「显式 compat + 探测失败」两格没有定义。把这几条补上（并修 §6 的接口连带），这份 spec 可以进入实现。

## 2. 发现清单

### P0

#### P0-1　探测必须同时读 stderr；只读 stdout 会让 1.x 默认失败

**问题**：spec §4（第 96–116 行）说「跑 `bin --help`，在**输出**里找 `--standalone`」，但没说输出是 stdout 还是 stderr。实测两版 `--help` 的流向**相反**：1.x 全部写 stderr，2.x 全部写 stdout。用 Node 最常见的 `execFileSync(bin, ["--help"])`（返回值 = stdout）去探 1.x，拿到的是空串。

**证据**（本机实测）：

```text
# 1.x
$ opencode --help >out 2>err; echo $?
exit=0
stdout bytes: 0    stderr bytes: 4278
grep --standalone out → (none)   grep --standalone err → (none)

# 2.x
$ opencode --help >out 2>err; echo $?
exit=0
stdout bytes: 2367  stderr bytes: 0
grep --standalone out → line 11: --standalone  Run with a private server ...

# execFileSync 的返回值（stdout）
oc1 execFileSync-return-len= 0   containsStandalone= false
oc2 execFileSync-return-len= 2367 containsStandalone= true
```

若 `probeCompat` 只读 stdout：1.x → `""` → 按 §7「空串 → null」→ `auto` 判失败 → 按 §5「auto + 失败 → 报错退出」⇒ **今天所有 1.x 用户升级后默认全部失败**。这正是 §7 最后一条「`compat=auto` 在只有 1.x 的环境下行为与今天完全一致」要防的回归。

**建议改法**：
- §4 明确写「探测必须**合并 stdout + stderr**（1.x 的 help 在 stderr、2.x 在 stdout；两版实测都是 exit 0）」。
- `probeCompat` 的实现用 `spawn`/`execFile` 同时收集两路（可复用 `src/model-check.ts:99-131` 的 `defaultRunImpl` 形态，它本来就同时收 stdout/stderr），不要用 `execFileSync` 的返回值。
- §2 的 fixture 导出命令写成 `opencode --help >/dev/null 2>tests/fixtures/opencode-help-1.19.6.txt`（1.x 必须取 stderr）与 `... >tests/fixtures/opencode-help-2.4.4.txt 2>/dev/null`（2.x 取 stdout），否则 1.x fixture 是空文件。

#### P0-2　`detectStandaloneSupport` 的返回契约与实现自相矛盾

**问题**：§4 第 98 行签名是 `"v2" | "v1" | null`，§7 第 161 行要求「空串/垃圾 → `null`」；但第 107 行的实现 `/(^|\s)--standalone(\s|$)/m.test(helpText) ? "v2" : "v1"` 对**任何非命中**（含空串、垃圾）都返回 `"v1"`，永远返回不了 `null`。照抄这行代码，§7 的纯函数用例必红；而若为了过测试改成「空串 → null」，又得决定「垃圾非空串」到底算 `v1` 还是 `null`。

**证据**：spec 第 98、107、161 行三处；`/(^|\s)--standalone(\s|$)/m.test("") === false`（实测）。

**建议改法**：把契约钉死成：
```ts
export function detectStandaloneSupport(helpText: string): "v2" | "v1" | null {
  if (helpText.trim() === "") return null;          // 没拿到任何 help ⇒ 不知道
  return /(^|\s)--standalone(?:[=\s,]|$)/m.test(helpText) ? "v2" : "v1";
}
```
并把 §7「空串/垃圾 → null」改成「空串/纯空白 → null；非空但不含该 flag → v1」（「垃圾」无法与合法 help 区分，不能要求 null）。

#### P0-3　探测失败不能 `process.exit`，必须把任务落 `failed` + 通知

**问题**：§5 第 124 行只说「**报错退出**，文案带 bin 路径与 stderr 尾部」。但 runner 在组装 argv 之前**已经把任务从 queued 认领成 running**（`src/runner.ts:299` `claimToRunning`），而顶层兜底是 `main().catch(... => process.exit(1))`（`src/runner.ts:745-749`），**不会** `finalize` 任务。若实现者按字面「抛错 / 退出」，任务会永远停在 `running`——正是仓库反复修的「没人知道它没了」故障形态。

**证据**：
- `src/runner.ts:299`：`if (!store.claimToRunning(taskId, process.pid)) {...}`（先落 running）。
- `src/runner.ts:356`：`const fullArgv = executor.buildCommand(...)`（探测会插在这附近或 `main` 里）。
- `src/runner.ts:745-749`：`main().catch(async (e) => { console.error(...); await terminateAgentTree(); process.exit(1); });` —— 没有 `finalize`。
- 对照：`runAgent` 里 `new Promise((resolve)=>{...})` 内同步抛错会变成 rejection，冒泡到 `main().catch` → 退出，任务仍 running。

**建议改法**：在 §5 明确失败路径是**任务级失败**：
```ts
// compat=auto 且 probeCompat() 返回 null 时：
finalize(store, task, "failed", {
  error: `opencode compat probe failed for bin "${bin}": ${stderrTail}`,
}, cfg);
void exitAfterNotify(store, task);   // 等终态卡落地再退
return;                              // 不进入 spawn
```
并在 §7 加一条「`compat=auto` + 探测失败 ⇒ 任务状态是 `failed`、错误文案含 bin 路径，**不是** `running`」的集成断言。

#### P0-4　§5 矩阵不穷尽：缺「auto 误判」与「显式 compat + 探测失败」

**问题**：§5（第 120–128 行）的七行把「探测结果」和「实际版本」当成必然一致，但 D1 的探测本身就可能误判（见 P1-1）。矩阵里**没有**这两类行：
1. `auto` + 探测 `v1` + 实际 2.x（假阴性）—— 不加 `--standalone` ⇒ 挂共享 service ⇒ 静默烧 token / cancel 失效（§5.1 自己认定的最危险方向）。
2. `auto` + 探测 `v2` + 实际 1.x（假阳性）—— 加 `--standalone` ⇒ 1.x exit 1 ⇒ 响亮失败（可接受但没写）。
另外，**「显式 `compat=v1|v2` + 探测失败」这一格不存在**：按 D2「显式覆盖优先」，显式值时到底还探不探？探失败要不要拦？

**证据**：spec 第 120–128 行；`docs/research/2026-12-03-opencode-2.0-impact.md:362` 明确「把 v2 当 v1 ⇒ 静默错误，最危险」。

**建议改法**：
- 矩阵补两行 `auto` 误判（并注明「假阳性=响亮失败可接受；假阴性=必须靠更强的匹配降低概率，见 P1-1」）。
- 明确**显式 compat 不探测**（或探测仅用于 warning、失败不阻断）：`v1`/`v2` 是用户的决策，不该被一个 `--help` 的成败否决。把这句写进 §3/§5：「`compat=auto` 才探测；`v1|v2` 直接采用，跳过探测（因此不存在『显式 + 探测失败』这一态）」。这样矩阵就闭合了。

### P1

#### P1-1　`--standalone` 正则对若干真实 help 形态会假阴性（危险方向）

**问题**：`/(^|\s)--standalone(\s|$)/m` 只匹配「前后都是空白/行首行尾」的 token。实测以下形态**不匹配**，其中 `--standalone,` / `--standalone=false` 是 CLI 帮助里很常见的写法：

```text
exact-spaces   "  --standalone            Run..."  → true
equals         "  --standalone=false ..."           → false
angle          "  --standalone=<bool> ..."          → false
short-alias    "  --standalone, -S ..."             → false
prose-period   "Use --standalone. It is private."   → false
prose-comma    "pass --standalone, then done"       → false
line-start     "--standalone\nRun..."               → true
```

当前 2.4.4 恰好是「空格分隔」（匹配），但一旦上游把别名/取值写进同一行（`--standalone, -S` 或 `--standalone=<bool>`），就会**2.x 被认成 1.x** ⇒ 不加 `--standalone` ⇒ 静默走共享 service。方向最坏，且 §5 矩阵没接住（P0-4）。

**证据**：上述 `node -e` 实测；spec 第 107 行。

**建议改法**：匹配放宽到「token 边界」而非「空白边界」：
```ts
/(^|\s)--standalone(?:[=\s,]|$)/m
```
或更稳：先按空白/逗号切 token，再判断 `token === "--standalone" || token.startsWith("--standalone=")`。并在 §7 把上面这些形态做成表驱动用例（见 §5）。

#### P1-2　§6 的 config 接口连带没列全，照做会被静默忽略 / 报错

**问题**：§6 只说「加 `executors.opencode.compat`，要一起改白名单并单独评审」，但没列清实际要改的点。现状：

- `src/config.ts:7-10` 的 `ExecutorConfig` **只有 `bin` / `extra_flags`**，没有 `compat`。不补类型，`runner` 读 `executorCfg.compat` 会 TS 报错；即便用 `as any`，`collectConfigIssues`（`src/config.ts:168-291`）**不校验未知字段**，写错的 `compat`（如 `v3`）会被静默接受。
- `src/config-cmd.ts:33-37` 的 `WRITABLE` 没有它；`EXECUTOR_BIN_KEY`（第 49 行）只匹配 `.bin`；`setConfigValue` 的写回只处理 `notify`/`defaults`（第 200-204 行）。直接 `config set executors.opencode.compat v2` 会抛 `Unknown key`。
- `src/config-cmd.ts:125-129` 的 `listConfig().executors` 只回显 `bin`。
- `tests/config-cmd.test.ts:126` 有一条 `Object.keys(WRITABLE).sort()` 的**精确相等**断言，加字段会红。

**证据**：上述文件行号。

**建议改法**（按 AGENTS「改动连带」表）：
1. `src/config.ts`：`ExecutorConfig` 增 `compat?: "auto" | "v1" | "v2"`；`collectConfigIssues` 增一条 `executor.compat`（非法值 → error，fix 指向 `config set`）。
2. `src/config-cmd.ts`：新增 `EXECUTOR_COMPAT_KEY = /^executors\.([^.]+)\.compat$/`（或在 `WRITABLE` 里显式列出）；`setConfigValue` 增分支只接受 `auto|v1|v2`；`listConfig` 回显 `compat`（缺省展示 `auto`）。
3. `tests/config-cmd.test.ts:126` 的精确断言同步；`tests/config-issues.test.ts` 加非法 compat 用例。
4. 文档：`config.example.json`（opencode executor）、`docs/user-guide/configuration.md` 字段表、`README.md` + `docs/README.zh-CN.md` 配置表与 `config set` 白名单说明（`README.md:191` / `docs/README.zh-CN.md:180` 都逐字列了白名单）。
5. `src/cli.ts:118` 的 usage 文案（它打印 `Object.keys(WRITABLE)`）会随之更新，但模式键需单独列。

#### P1-3　env 通道可行，但 CLI `--opencode-compat` 没有落点

**问题**：§6 表格里 CLI 行写 `--opencode-compat auto|v1|v2`「进程启动参数」。但 runner 是由 `spawnDetachedRunner` 以 `args(taskId)` 拉起的（`src/spawn-runner.ts:9-23`），**没有**任何 per-task CLI flag 的传递面；MCP server 又是宿主按 stdio 拉起的，用户不会在命令行给它传 flag。这一行目前无处落地。

env 通道是成立的：`spawn-runner.ts:52` 用 `env: { ...process.env }`，而 server 启动时 `loadEnvFile()` 把 `$AGENT_EX_HOME/.env` 灌进 `process.env`（`src/server.ts:35`、`src/env-file.ts:33-39`）。所以 `AGENT_EX_OPENCODE_COMPAT` 放 `.env` 或宿主给 server 的环境里，runner 都能读到。

**证据**：上述行号；`src/runner.ts:284-286` 只读 `process.argv[2]`。

**建议改法**：删掉 CLI 行，或改成「`AGENT_EX_OPENCODE_COMPAT`（runner 继承 server 的 `process.env`，含 `.env`）」。若确实要 CLI 入口，必须同时改 `spawn-runner.ts` 的 `runnerCommand`/`spawnDetachedRunner` 与 `submit`，把 flag 透传——这超出「改一个开关」的范围，建议不做。

#### P1-4　compat 怎么进 `buildCommand`、与既有 `extra_flags` 如何交互，没定

**问题**：`Executor.buildCommand(bin, extraFlags, resumeSessionId)`（`src/executors/types.ts:20`）没有 compat 入参。§6 只说「决策发生在构造 argv 的地方」，没给签名或注入点。另外用户可能已经在 `extra_flags` 里手写了 `--standalone`（`config.example.json` 的 opencode 是 `["--auto"]`，但不排除用户加）：`compat=v2` 再追加会重复；`compat=v1` 则会被既有 flag 顶掉、1.x 仍 exit 1。

**证据**：`src/executors/types.ts:20`；`src/runner.ts:356`；`src/executors/opencode.ts:37-45`。

**建议改法**：二选一并写进 §6：
- 首选：runner 解析出 `standalone: boolean` 后，先**剔除** `extra_flags` 里已有的 `--standalone`（及 `--standalone=*`），再按决策追加一次；`buildCommand` 签名不变。
- 或给 `buildCommand` 加第 4 个可选参数 `opts?: { standalone?: boolean }`，由 `opencodeExecutor` 负责去重。两种都要在 §7 加「`extra_flags` 已含 `--standalone`」的用例。

#### P1-5　`compat=v1` 撞 2.x 是静默方向，仅「一次 warning」不够

**问题**：§5 第 126 行 `v1` + 2.x =「不加 + 一次 warning」。这是 §5.1 自己认定的**静默烧 token / cancel 失效**方向。但 runner 是 detached 进程，warning 若只写 runner 日志（`task.log_path`），用户通过 `status` 未必看到，等于没告警。

**证据**：§5.1 第 135 行；`src/runner.ts` 的日志写入是任务日志，不是用户通道。

**建议改法**：明确 warning 的**可见面**：至少写进任务的 `result`/`error` 摘要，或走 `pushQuotaWarning` 同款飞书提示卡（`src/runner.ts:704`）。若坚持只写日志，需在 §9 说明「用户需自行查 task log」，否则这条逃生舱对最危险方向没有保护。

#### P1-6　「1.x 收 `--standalone` → 响亮失败」的论证成立，但证据要补 stream/退出码

**问题**：B 要求实测。结论是**成立**：1.x `run --standalone` 打 `run` 帮助到 **stderr**、exit 1；runner 的 `close` 拿到 `code=1`、`stdout` 空，`isTransientError` 不命中帮助文本，最终走 `finalize(... "failed", { error: stderrTail })`，**不是**「成功但无输出」。

**证据**（实测）：
```text
$ opencode run --standalone --format json </dev/null >out 2>err; echo $?
exit=1   stdout bytes: 0   stderr bytes: 2952
stderr 首行: "opencode run [message..]"
transient 关键词扫描 stderr → 无命中（不会重试，直接 failed）
```
代码路径：`src/runner.ts:529-533`（收 stderr 进 `stderrTail`）、`:535-548`（close 拿 code）、`:572-580`（`code!==0` 且非瞬时 → break）、`:612-618`（`resultIsError`/非 0 → failed）。注意 `stderrTail` 只留末 2048 字节（`:531`），帮助 2952 字节会被截头，但仍可读。

**建议改法**：把这段实测写进 §5 的注脚，作为 D3「响亮失败」成立的依据；§7 加一条集成断言「`compat=v2` 指向 1.x ⇒ 任务 `failed` 且 error 含 `opencode run`」。

### P2

#### P2-1　Windows 下 bin 是 `.cmd`，`--help` 探测方式不同
`src/opencode-runtime.ts:48-51` 在 win32 用 `opencode.cmd`；`src/bootstrap.ts:149-158` 的 `resolveNpm` 对 `.cmd/.bat` 做了 `cmd.exe /d /s /c` 包装。探测模块若要跨平台，必须复用同样的包装，否则 Windows 上 `spawn("opencode.cmd", ["--help"])` 会 ENOENT/EINVAL。spec 未提。建议在 §4 补「Windows：bin 为 `.cmd/.bat` 时用 `ComSpec /d /s /c` 包装，与 `bootstrap.resolveNpm` 同法」。

#### P2-2　裸命令名 bin 的探测解析与缓存键
`config` 允许 `bin: "opencode"`（裸名）。`realpath("opencode")` 会失败（缓存键失效）；且 spawn 用 `agentEnv.PATH`（`src/runner.ts:363-366` + `src/agent-env.ts:41`）解析，而 `resolveBinPath` 用 `process.env.PATH`（`src/config.ts:323-333`）。探测若用 runner 自己的 PATH，可能与真正 spawn 的不是同一个二进制。建议：探测前用与 spawn 相同的解析逻辑（或至少 `resolveBinPath`），缓存键用解析后的绝对路径；裸名解析失败即视为探测失败。

#### P2-3　「长驻 MCP server 按 mtime 失效」在现有架构里用不到
决策发生在 runner（每任务一个进程），MCP server 不构造 argv，也不调用 `probeCompat`。所以 §4 第 113-114 行「长驻进程（MCP server）额外按 mtime 失效」目前无消费者。要么删掉，要么明确「未来若把决策前移到 server 才需要」。

#### P2-4　探测结果是否落日志/DB 仍未决
§9 第 185 行「倾向写进 runner 日志一行，不进 DB」仍是待决项。一份「能直接实现」的 spec 应把它定下来（建议：写 `_runner` 事件 `{event:"compat_probe", bin, result, source:"auto|env|config"}` 一行，便于事后归因；不进 DB）。

#### P2-5　探测结果与 `OPENCODE_CALIBRATED` / `.version` 不一致时怎么办，未定
`src/opencode-runtime.ts:26,34` 的 `.version`/`OPENCODE_CALIBRATED` 是「事件解析校准」的判据，与「认不认 `--standalone`」是两件事。spec §3.1 说清单只留给 doctor，但没写「probe 说 v2、`.version` 却是 1.19.6」时 doctor 怎么报。建议明确：两者独立，doctor 的 compat 提示只看 probe（能力），版本戳只报「解析未校准」，不要互相推断。

#### P2-6　bootstrap 2.x 与用户自装 1.x 并存的行为，未定
Phase 2 后自举装 2.x，用户可能把 `executors.opencode.bin` 指回自己的 1.x。探测按 bin 走，本身没问题；但 doctor 的「自举版本戳」逻辑（`src/doctor.ts:669-715`）只判以 `opencodeRuntimeDir` 开头的 bin，用户 1.x 不受影响。建议在 spec 一句话说明「按 bin 探测、与自举无关」。

#### P2-7　「`--help` 无网络、无副作用」只验到退出码/流向/耗时
实测 1.x `--help` 约 0.25–0.29s、2.x 约 0.05s，均 exit 0；**没有**验证是否读网络/写状态。建议 §3.1 把措辞降为「实测无 stdout 污染、exit 0、耗时 < 0.3s」，或补一次 `strace`/网络隔离验证。

## 3. 与上游事实清单的出入

| spec 说法 | 事实清单说法 | 判定 |
| :-- | :-- | :-- |
| §2：1.x `1.19.6` 的 `--version` 输出裸版本号 | `opencode-1x-vs-2x.md:32,189` 同 | 一致 ✅ |
| §2：2.x `opencode v2.4.4` | `opencode-1x-vs-2x.md:32,190` 同 | 一致 ✅ |
| §1：2.x 需要 `--standalone`，1.x 传了 exit 1 | `opencode-1x-vs-2x.md:87,97` 同 | 一致 ✅（注意：仅 `run --standalone` exit 1；`opencode --standalone --version` 实测 exit 0、忽略未知 flag，spec 语境是 `run`，无碍） |
| §3.1：两版 `--help` 都 exit 0、无网络无副作用 | 事实清单未记录 `--help` 的流向/退出码 | 方向一致，但**事实清单缺这条**；且 spec 漏了「1.x help 在 stderr」这一关键事实（本次实测补上） |
| §1：`input.path` / `models` 无参 / `error.message` / `sessionID=` 都能字段兼容 | `opencode-1x-vs-2x.md` §4、§3.2 同 | 一致 ✅ |
| §4：一次真实 run 2.8–4.0s | `opencode-1x-vs-2x.md:64` 同 | 一致 ✅ |
| §5.1：上一版调研建议「探测失败按 v2 处理」 | `2026-12-03-opencode-2.0-impact.md:364` **确实**这么写 | **spec 与 impact 文档冲突**（spec 改判为 fail fast）。属有意推翻，但 impact 文档没同步，且 `opencode-1x-vs-2x.md:167` 又写「探测失败必须响亮失败」——三份文档口径需要统一 |
| §7：2.x 集成断言 `files_changed` 非空 | `opencode-1x-vs-2x.md:116` `input.path` ✅ 实测 | 一致 ✅ |
| §2：npm `allowScripts` 警告但 macOS arm64 仍可装 | `opencode-1x-vs-2x.md:209-210` 同（其他平台 ❓） | 一致 ✅（spec 已限定 macOS，没把 ❓ 当事实） |
| §1：`OPENCODE_CALIBRATED` 只留给 doctor | `2026-12-03-opencode-2.0-impact.md` §3.2 同 | 一致 ✅ |

**没有发现 spec 把事实清单标 ❓ 的东西当成事实**：2.x 错误 taxonomy（❓）、postinstall 平台差异（❓）、后台子代理影响（❓）都没有被 spec 用作判定前提。

## 4. 我未能验证的

- **`--help` 是否真的无网络/无副作用**：只测了 exit 码、stdout/stderr 字节数、耗时；未做网络隔离或文件系统监控。
- **Windows 下 `.cmd` 的 `--help` 探测**：本机是 macOS，未验证 `spawn("opencode.cmd", ...)` 的实际行为。
- **真实 2.x `--standalone` 端到端**（read/write、cancel、zen-free）：任务书禁止跑真实任务（额度），未做。
- **`spawn` 是否用 `options.env.PATH` 解析裸命令名**：依据 Node 文档与代码注释判断，未在本仓做隔离实验。
- **未来上游 help 格式**：正则的假阴性风险基于对常见 CLI help 写法的推断（已用构造字符串验证正则行为），非真实上游版本。
- **宿主（Claude/opencode）如何把用户环境传给 MCP server**：决定了 `AGENT_EX_OPENCODE_COMPAT` 是否真的能到达 server 的 `process.env`；取决于宿主配置，未验证。

## 5. 对 §7 测试矩阵的补充建议（可执行）

1. **探测流合并（补 P0-1，最关键）**——纯函数测不到流向，必须测 `probeCompat`：
```ts
// stub RunImpl 同时返回 stdout/stderr
const oc1Help = readFileSync("tests/fixtures/opencode-help-1.19.6.txt", "utf8"); // 从 stderr 导出
const oc2Help = readFileSync("tests/fixtures/opencode-help-2.4.4.txt", "utf8"); // 从 stdout 导出
expect(await probeCompat("/x", async () => ({ code: 0, stdout: "", stderr: oc1Help }))).toBe("v1");
expect(await probeCompat("/y", async () => ({ code: 0, stdout: oc2Help, stderr: "" }))).toBe("v2");
expect(await probeCompat("/z", async () => ({ code: 1, stdout: "", stderr: "boom" }))).toBeNull();
expect(await probeCompat("/t", async () => ({ code: null, stdout: "", stderr: "" }))).toBeNull(); // 超时
```
`probeCompat` 需接受 `RunImpl` 注入（复用 `src/model-check.ts:32-33` 的类型），否则只能起真进程。

2. **返回契约（补 P0-2）**：
```ts
expect(detectStandaloneSupport("")).toBeNull();
expect(detectStandaloneSupport("   \n\t")).toBeNull();
expect(detectStandaloneSupport("no flags here")).toBe("v1");
```

3. **正则形态表驱动（补 P1-1）**：
```ts
for (const s of [
  "  --standalone            Run ...",
  "--standalone\nRun ...",
  "  --standalone, -S ...",
  "  --standalone=<bool> ...",
  "  --standalone=false ...",
]) expect(detectStandaloneSupport(s)).toBe("v2");
```

4. **回归 argv 用 `toEqual`（补 §7 最后一条，防恒真）**：
```ts
// auto + 1.x（或 env=auto 且 probe=v1）时，argv 必须与改造前逐字相同
expect(buildResolvedArgv({ compat: "auto", probed: "v1", extraFlags: ["--auto"] }))
  .toEqual([bin, "run", "--format", "json", "--auto"]);
expect(buildResolvedArgv({ compat: "auto", probed: "v1", extraFlags: ["--auto"], resumeSessionId: "ses_1" }))
  .toEqual([bin, "run", "--session", "ses_1", "--format", "json", "--auto"]);
```
用 `toEqual` 而非 `toContain`——后者对「多加了 `--standalone`」不会红。

5. **矩阵逐行 + warning 次数（补 §7 第二/三条）**：把 §5（修正后）的表做成表驱动；用 `vi.fn()` 注入 logger，断言 warning **恰好一次**（`toHaveBeenCalledTimes(1)`），不是「至少一次」。

6. **显式 compat 不探测（补 P0-4）**：
```ts
const run = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
expect(await resolveCompat({ compat: "v2", probe: run })).toBe("v2");
expect(run).not.toHaveBeenCalled();   // 显式值直接采用，不因探测失败被拦
```

7. **失败落终态（补 P0-3）**：集成断言 `compat=v2` 指向 1.x 后，任务状态是 `failed`、`error` 含 `opencode run`，且**不是** `running`（可用现有 fake runner 机制或 env-gated 真 bin）。

8. **缓存（§7 第三条）**：注入计数 `RunImpl`，断言同一 `realpath` 只调用一次、不同 `realpath` 各一次；mtime 变化重探（若保留该行为）。

9. **fixture 约定**：沿用现有 `tests/fixtures/opencode-events-<version>.jsonl` 的命名风格（`opencode-help-1.19.6.txt` / `opencode-help-2.4.4.txt`）；1.x 从 **stderr** 导出、2.x 从 **stdout** 导出，并在 fixture 顶部注释写明来源与导出命令。

10. **结构守卫（对齐 `tests/bootstrap.test.ts:214-243`）**：加一条「`opencode-runtime.ts` / `config.ts` / `server.ts` 没有对探测模块的静态 import」，防止把 `child_process` 拖进 doctor 静态依赖链（硬约束 7）。

## 6. 落地前的决策清单（建议 spec 直接补进正文）

1. `probeCompat` 合并 stdout+stderr；`detectStandaloneSupport` 空串/空白 → null。
2. `compat=v1|v2` **不探测**；`auto` 才探测。
3. 探测失败 → `finalize(failed)` + 通知，不 `process.exit`。
4. 正则放宽到 token 边界（`[=\s,]`）。
5. `ExecutorConfig.compat`、`WRITABLE`/模式键、`collectConfigIssues`、`listConfig`、`config-cmd.test.ts:126`、文档×2 + user-guide + config.example.json 一并改。
6. env 通道只保留 `AGENT_EX_OPENCODE_COMPAT`（runner 继承 `.env`/宿主 env）；删掉无落点的 CLI flag，或明确透传改造。
7. compat 注入 `buildCommand` 的方式，以及 `extra_flags` 已有 `--standalone` 的去重规则。
8. `compat=v1` 撞 2.x 的 warning 可见面（任务结果/飞书卡）。
9. §9 三条待决项（MCP 入参、新 flag、是否进 DB）给默认结论。
