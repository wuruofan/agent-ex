# Review: opencode 1.x / 2.x 兼容层 — 第 6 轮（HEAD `e5d0d41`）

Range: `origin/main..e5d0d41`（12 个提交，未发布）。
基线文档：`docs/specs/2026-12-03-opencode-version-detection.md` §4.2 / §5.2 / §5.3 / §6.4 / §11 / §12 / §12.1；
`docs/research/2026-12-03-opencode-2.0-impact.md` §2.3 / §4；`docs/research/opencode-1x-vs-2x.md`；
上一轮 `docs/reviews/2026-12-04-opencode-compat-review-5.md`。

环境声明：本机 opencode 为 **1.19.6**，没有 2.x 可执行文件。本报告中所有关于 **2.x 运行时行为**的结论
都标为 **unverified (no 2.x binary)**，只依据代码路径与已归档的调研样本推断，未做端到端复现。
1.x 侧结论来自读代码 + 现有测试。

结论：**P0 = 0 · P1 = 0 · P2 = 1 · P3 = 7**。未发现阻断发布的缺陷；R1–R5 的**文字描述与代码基本一致**，
只有 R4 的「每任务一次」与「每轮一次」需要订正。Q4 的旧口径集中在 impact 调研文档，不在用户文档。

---

## 1. R1：2.x 配额耗尽若不走 stdout `type:"error"`，还有哪条路能发现？

按用户最终看到的信号逐条追：

| 路径 | 是否覆盖「2.x 配额耗尽」 | 代码判据 | 用户看到什么 / 多久 |
| :-- | :-- | :-- | :-- |
| 外部日志 watcher（180s 宽限） | **否（2.x 有意失效）** | `src/executors/opencode.ts:148-152` 要求 `level=ERROR` + `message="stream error"` + `session.id=`；2.x 是 `sessionID=` / `Failed to drain Session`，三条全不匹配。`src/runner.ts:594-604` 只在 `watchExternalErrors` 回调命中时起计时器。 | 不触发。`EXTERNAL_ERROR_GRACE_MS`（`src/runner.ts:92-95`、`:560-591`）在 2.x 上不可达。 |
| 首步看门狗（600s） | **只覆盖「从头就没输出」** | `FIRST_OUTPUT_TIMEOUT_MS=600_000`（`src/runner.ts:74-77`），计时器 `src/runner.ts:523-540`；一旦 `gotOutput` 就解除（`src/runner.ts:609-611`）。opencode 启动即吐 `step_start`，所以正常情况开局就会解除。 | 若首行都没有：`failed`，错误 `worker produced no output for 600s (round 1) …`，约 600s + 8s（`TIMEOUT_FINALIZE_GRACE_MS`，`src/runner.ts:49`）。 |
| 全局超时 | **是（最终兜底）** | `src/runner.ts:505-521` 用 `task.timeout_sec*1000`；终态 `src/runner.ts:714-719`。 | `failed`，错误 `timeout after <timeout_sec>s (round N)`，约 `timeout_sec`（默认 3600s）+ 最多 8s 宽限。 |
| **进程退出码（补充路径）** | **是，但只在它退出时** | `child.on("close")` 收 `code`（`src/runner.ts:646-660`）；非 0 或 `code===0` 但无最终文本都落 `failed`（`src/runner.ts:735-737`）。 | 立即 `failed`，错误 `agent exited with code N` 或 stderr 尾巴。若 `code===0` 且有最终文本则落 `completed`（见 R2）。 |

⇒ R1 的真实缺口是**「2.x 说了一段话（retry/step）后静默挂住、且不退出、也不吐 stdout error」**：
此时看门狗已被首行解除、watcher 不认 2.x 日志，只能等 `timeout_sec`（默认 3600s）+ 8s。
用户看到的是 `timeout after 3600s (round 1)`，不是配额原文。描述与 §12.1 R1 一致。

> 注：若 2.x 配额耗尽最终让进程**非 0 退出**，close 路径会立即判 `failed`（不必等超时）；
> 这一条 §12.1 R1 没点名，但属于「不走 stdout error 也能发现」的路径，补充在此。

## 2. R2：2.x `run` 在后台子代理仍改文件时退出，任务会被判成什么？

- 终态判据只看 `close` 的退出码与已收到的最终文本：`src/runner.ts:733-734`
  （`o.code === 0 && finalText` ⇒ `completed`）。`run` 先退出时，后台子代理此后的写盘不再产生 stdout，
  runner 无从得知。
- `files_changed` 只在收到 `tool_use` 事件时增量累加：`src/runner.ts:624-630`（具体 `:627-629`）。
  主 `run` 退出后没有新事件 ⇒ 清单**只含退出前看到的写入**，后台子代理之后改的文件**不会进清单**。
- 通知：`completed` 卡片的 detail 取最终文本（`src/runner.ts:747`、`:764-769`），会向用户宣告「已完成」，
  而磁盘可能仍在变。`detachAgent()` 在 close 时执行（`src/runner.ts:653`），不会等待后台代理。
- 结论与 §12.1 R2 一致：**报 `completed` + `files_changed` 不全 + 通知乐观**，代码侧无缓解。
  **unverified (no 2.x binary)**：2.x 是否真会提前退出无法本机复现，只能确认「一旦发生，代码就是这个判据」。

## 3. R3：`isTransientError` 与 2.x `ECONNREFUSED` / 配额文案

- `isTransientError`（`src/runner.ts:105-120`）的模式表：`429/529/50[234]/token plan/用量上限/集群负载/
  request rejected/rate.?limit/econnreset|etimedout|socket hang up|fetch failed|connection reset|
  upstream connect error/try again|稍后重试`。
- **不含 `econnrefused`** ⇒ 2.x transport 样本 `ECONNREFUSED: Unable to connect.` 不命中。
- **不含 `usage limit`** ⇒ 配额文案 `Free usage limit reached.` 不命中；该文案只在
  `isQuotaSignal`（`src/executors/quota.ts:14-21` 的 `/usage limit/i`）里，用于推告警卡，不用于重试。
- 重试闸门在 `src/runner.ts:691-699`：仅当 `resultIsError || code!==0` 且 `isTransientError(errText)`
  才重试，`errText = stderrTail || finalText`。

**判断：可接受，且方向正确。** 理由：

1. 2.x 自己已做 11 次退避（约 86s）才吐终态；runner 再重试会把**整段 prompt 重跑**，可能重复副作用
   （改文件），并把可见失败时间从 ~86s 拉长到 ~86s×3+退避。
2. 配额是账号级共享的，重试只会再白等一轮（这正是 `quota.ts` 顶部注释与 `armExternalError` 的意图）。
3. `ECONNREFUSED` 确实是瞬时错误，但 2.x 的内部退避已经覆盖了「服务没起来」的窗口；即便 runner 不重试，
   失败仍带厂商原文（`parseEvent` 的 `type:"error"` → `result.isError`），可诊断。
4. 唯一代价：若将来 2.x 的 transport 文案变成会命中 `isTransientError`（如 `fetch failed`），
   runner 会开始重试——这是行为漂移风险，不是当前缺陷。

⇒ §12.1 R3 的「巧合而非设计」描述与代码一致。

---

## 4. R1–R5：描述是否与代码一致

| # | 文档描述 | 代码证据 | 判定 |
| :-- | :-- | :-- | :-- |
| R1 | 真实配额耗尽未实测；不走 stdout error 时「首轮 600s 看门狗、运行中途全局超时」 | `src/runner.ts:74-77`、`:523-540`、`:609-611`、`:505-521`；watcher 见 `src/executors/opencode.ts:148-152` | **一致**（补充：进程非 0 退出会走 close 判 failed，见 §1） |
| R2 | 无代码侧缓解；提前退出会 completed + files_changed 不全 | `src/runner.ts:733-734`、`:624-630`、`:653` | **一致** |
| R3 | 2.x 内建 11 次退避；`ECONNREFUSED`/配额文案不在重试列表；巧合 | `src/runner.ts:105-120`、`:691-699`；`src/executors/quota.ts:14-21` | **一致** |
| R4 | 「runner 是每任务一进程 ⇒ auto 下每任务付一次探测」 | 探测每次 `main()` 一次（`src/runner.ts:354-403`）；但续跑 `needs_input` 会**新起 runner**（`src/tools/submit.ts:240-246`） | **措辞不准**：是**每轮**一次，不是每任务一次。多轮任务付 N 次。见 F5 |
| R5 | `OPENCODE_CALIBRATED` 含 `2.4.4` 但无 src 消费点 | `src/opencode-runtime.ts:41`；`grep` 仅 `tests/bootstrap.test.ts:9,64` 消费 | **一致** |

---

## 5. Q4：仍与现状矛盾的旧口径（文件:行）

只列真正与当前代码/结论冲突的；用户文档（README ×2、`docs/user-guide/`）已与新结论一致。

| # | 文件:行 | 旧口径 | 与现状的冲突 |
| :-- | :-- | :-- | :-- |
| D1 | `docs/research/2026-12-03-opencode-2.0-impact.md:401` | `parseErrorLogLine`「兼容 `session.id=` / `sessionID=`；v1 `stream error` + v2 保守消息集合；文案兼容 `cause=` / `error.error*`」 | 代码只认 `stream error` + `session.id` + `error.error*`（`src/executors/opencode.ts:148-160`），且 §2.3/§12 已决定**不适配** 2.x 日志。该行把被否决的方案写成了设计。 |
| D2 | `docs/research/2026-12-03-opencode-2.0-impact.md:264` | 免费额度耗尽「只能等全局超时（默认 3600s）」 | 同文件 `:291` 与 spec §12.1 R1 都说「首轮无输出退到 600s 首步看门狗」；`src/runner.ts:74-77` 确有此闸门。两处自相矛盾。 |
| D3 | `docs/research/2026-12-03-opencode-2.0-impact.md:406` | `doctor.ts`「对『配置的 opencode bin 是 2.x 但未校准』加 finding」 | R5 与同文件 `:452` 明确「❌ 未实现 / 无 src 消费点」；doctor 当前无此 finding。 |
| D4 | `docs/user-guide/state-machine.md:75-87` | 「opencode 免费档额度耗尽就是这种（只写日志）」+ 解析只认 `stream error`/`session.id` | 这是 **1.x** 的行为；2.x 上 watcher 有意不匹配。用户文档其余处（README、configuration.md）已写清 2.x 不适用，这里缺 2.x 限定，读者会以为 2.x 配额也被 180s 闸门兜住。 |

关键词扫描结果（供核对）：`静默挂死` 命中 `docs/research/2026-12-03-opencode-2.0-impact.md:23,777` 与
`tests/integration.test.ts:355`，均为 1.x 语境或已标注「已推翻」，不算矛盾；`watcher 适配` 命中
`impact:489`、`spec:767,777`，均已按新结论标注；`已推翻` 命中 `impact:23,359,363,367,428`，均正确；
`未校准` 命中 `impact:406,449,452,456`、`spec:771,798`，其中仅 `impact:406` 与 R5 冲突（见 D3）。

---

## 6. Q5：12 个提交 diff 里 §12.1 未登记的新缺陷

只报能用 `文件:行` 指出的。

### F5（P3）— R4 的「每任务一次」实为「每轮一次」

`src/tools/submit.ts:240-246`：`needs_input` 续跑把 `rounds+1` 后 `spawnRunnerWithAsyncErrorCapture` 新起 runner；
而探测在 `main()` 开头只跑一次（`src/runner.ts:354-403`）。⇒ 多轮任务每轮各付一次 `run --help`（≤5s）。
§12.1 R4 写「每任务一次」会低估多轮任务的探测成本。验证方式：读代码（`submit.ts` + `runner.ts`）。
**unverified (no 2.x binary)** 不适用（这是 1.x/2.x 共有的调度路径）。

### F6（P3）— `tailFile` 的轮转检测只按「文件变小」判断

`src/executors/log-tail.ts:47-50`：只有 `size < offset` 才重置到 0。若日志被 rename+新建，而新文件在
一次 1s 轮询内长到 ≥ 旧 `offset`，则 `size < offset` 为假 ⇒ 从新文件的旧偏移继续读：
① 跳过新文件前 `offset` 字节；② 首行是半行残片。后果是漏掉新写入的 `ERROR` 行（观测面失效，非任务失败）。
现有 watcher 测试（`tests/executors-opencode.test.ts:256,308`）只覆盖「从末尾开始 / 新追加」，未覆盖轮转。
验证方式：读代码（`log-tail.ts`）；跑 `tests/executors-opencode.test.ts` 全绿但不覆盖此分支。

### F7（P3）— `tailFile` 停止时不 flush 最后半行

`src/executors/log-tail.ts:68-69` 把 `split("\n")` 的尾巴留在 `pending`；`:85-88` 的 stop 只 `clearInterval`，
不 flush。若厂商在退出前写了一条**不带换行**的终态错误，它永远不会进回调。实际 opencode 日志行带换行，
风险低。验证方式：读代码；无测试覆盖。

### F8（P3）— 外部错误证据在 `close` 时被丢弃，可能把「日志报错 + exit 0 + 有文本」判成 completed

`src/runner.ts:646-651` 在 close 时 `disarmExternalError()`（清 `externalError` 与计时器），
但 `stalled` 未置位；随后 `src/runner.ts:733-734` 只要 `code===0 && finalText` 就判 `completed`。
若 1.x 某类失败只写日志（watcher 已 armed）却以 0 退出且留有部分 `text`，会漏判为成功。
文档记录的配额形态是「挂住不退出」，因此这是理论缺口、无样本；标 **unverified (no 2.x binary)** 且
1.x 亦无样本。验证方式：读代码；无测试覆盖。建议（非本轮改动）：close 时若 `externalError` 非空且
无 `result` 事件，应落 `failed` 而非 `completed`。

> 说明：F6/F7/F8 都在「可观测性只能做加法」的边界内，最坏后果是漏报/误报，不会让任务卡 `running`；
> 因此统一 P3，不阻断发布。

---

## 7. Findings 汇总

| id | 级别 | 一句话 | 文件:行 | 验证 |
| :-- | :-- | :-- | :-- | :-- |
| F1 | P2 | impact 文档把被否决的 2.x `parseErrorLogLine` 适配写成设计 | `docs/research/2026-12-03-opencode-2.0-impact.md:401` | 读代码 + 读文档 |
| F2 | P3 | impact §2.3「只能等全局超时」漏掉 600s 首步看门狗，与同文件 `:291` 冲突 | `docs/research/2026-12-03-opencode-2.0-impact.md:264` | 读代码 + 读文档 |
| F3 | P3 | impact §3.3 称 doctor 会报「2.x 未校准」，R5 说未实现 | `docs/research/2026-12-03-opencode-2.0-impact.md:406` | 读代码（`src/opencode-runtime.ts:41`）+ grep |
| F4 | P3 | state-machine 把 1.x 日志 watcher 写成 opencode 通用行为，缺 2.x 限定 | `docs/user-guide/state-machine.md:75-87` | 读代码 + 读文档 |
| F5 | P3 | R4「每任务一次」实为「每轮一次」（续跑新起 runner） | `src/tools/submit.ts:240-246`、`src/runner.ts:354-403` | 读代码 |
| F6 | P3 | `tailFile` 轮转只按文件变小检测，新文件更大时会跳字节/读半行 | `src/executors/log-tail.ts:47-50` | 读代码；测试未覆盖 |
| F7 | P3 | `tailFile` stop 不 flush 最后半行 | `src/executors/log-tail.ts:68-69,85-88` | 读代码；测试未覆盖 |
| F8 | P3 | close 时丢弃外部错误证据，`exit 0 + 文本` 可能误判 completed | `src/runner.ts:646-651,733-734` | 读代码；无样本（unverified） |

P0/P1：无。

---

## 8. Verification log

| 命令 | 结果 |
| :-- | :-- |
| `npx vitest run tests/opencode-compat.test.ts` | 37 passed |
| `npx vitest run tests/executors-opencode.test.ts` | 49 passed |
| `npx vitest run tests/integration.test.ts -t "opencode compat"` | 18 passed / 22 skipped |
| `npx vitest run tests/doctor.test.ts` | 83 passed |
| `git log --oneline origin/main..HEAD` / `git diff --stat` | 12 commits，42 files，+5107/−70 |
| 读代码 | `src/opencode-compat.ts`、`src/runner.ts`、`src/doctor.ts`、`src/executors/opencode.ts`、`src/executors/log-tail.ts`、`src/executors/types.ts`、`src/executors/quota.ts`、`src/model-check.ts`、`src/config.ts`、`src/config-cmd.ts`、`src/opencode-runtime.ts`、`src/tools/submit.ts` |
| 读文档 | spec §4.2–§12.1、impact §2.3/§3.3/§4、1x-vs-2x §4–§5、review-5 |

未做：`npm install` / `npm run build`（按约束，避免覆盖在用 `dist/`）；真实 2.x 运行。

## 9. Coverage gaps

- 无 2.x 二进制 ⇒ R1/R2/F8 的运行时形态全部是代码推断，未实测。
- `tailFile` 的轮转 / 无换行分支无测试；F6/F7 只能靠读代码确认。
- R2 的「后台子代理」是否真的在 2.x 默认发生，取决于 2.x 的 Code Mode 行为（调研标 ❓），本机无法验证。
- 未跑全量 `npm test`（约束只允许单文件）；本轮 4 个相关套件全绿。
