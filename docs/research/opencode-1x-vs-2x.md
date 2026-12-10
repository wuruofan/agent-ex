# opencode 1.x ↔ 2.x 差异清单（集成方视角）

- 最后实测：2026-12-09（2.x 真机跑任务；2026-12-03 为基线对照）
- 实测版本：**1.19.6**（npm `opencode-ai`，该包已停更）· **2.4.4**（npm `@opencode/cli`，
  `npm view @opencode/cli version` 于 2026-12-03 即为 2.4.4）
- 用途：上游差异的**单一事实来源**。本文不绑定任何具体集成方；agent-ex 的落点见
  [`2026-12-03-opencode-2.0-impact.md`](./2026-12-03-opencode-2.0-impact.md)。
- 标记：✅ 本机实测 · 📄 官方 help/文档口径 · ❓ 未验证（不要当事实用）
- 复现环境（含 2.x 的临时安装目录 `oc2`）：见文末**附录 A**

> 维护约定：这是「随上游版本更新而维护」的对照表，不加日期前缀。每次实测新版本，改版本号与对应行。
> 只写**上游事实**；「我们因此要改什么」写进集成方的 impact / spec，不写这里。

## 0. 一句话结论

2.0 是架构级重写（**包名、进程模型、日志、事件字段、CLI 面**都变了），但 `run` 主链路仍在。
集成方真正会踩的只有 6 个点：

1. 包名与 `--version` 输出格式变了 → 版本判断失效；
2. 默认从「每次拉起本地 server」变成「连用户级共享 service」→ env / cancel 语义失效；
3. `tool_use` 路径字段 `filePath` → `path`；
4. `models` 不再接受 provider 位置参数；
5. 日志 `session.id=` → `sessionID=`，错误措辞换了一套；
6. **新增 `execute` 工具（Code Mode 运行时）**：入参只有 `code`，能在 `run` 之外起后台脚本、
   能 `fetch` 出网、能调宿主给的 `tools.*`。它的事件里带 `toolCalls`（可审计），但按顶层
   `input.path` 提取文件清单的实现会在「目录里有写工具 / 开启 full 模式」时漏（见 §4.2）。

## 1. 身份与安装

| | 1.x（实测 1.19.6） | 2.x（实测 2.4.4） |
| :-- | :-- | :-- |
| npm 包名 | `opencode-ai` | **`@opencode/cli`** |
| 仓库 | 未在 npm 元数据里声明 | **`anomalyco/opencode`**（package.json 实测） |
| 声明的 bin | `opencode` | `opencode` + `opencode2` |
| `--version` 输出 | `1.19.6` | **`opencode v2.4.4`** |
| 安装体积 | ~174 MB | **~231 MB**（原生二进制 + 12 个平台 optionalDependencies） |
| postinstall | 无 | **有**（`node ./postinstall.mjs`） |

**要点**：`opencode-ai` 停在 1.19.6（不再跟进）；2.x 是另一个包名。
`--version` 多了 `opencode v` 前缀 ⇒ 任何「精确字符串比较」都必须先归一化（正则取第一个 `\d+\.\d+\.\d+`）。
`.version` 之类的版本戳只该存**裸版本号**。

## 2. 进程模型（最容易被低估的一节）

| | 1.x | 2.x |
| :-- | :-- | :-- |
| 默认 server | 每次 `run` 拉起本地 server，`--port` 默认随机 | **发现或自动启动用户级共享 service** |
| 连已有 server | `--attach <url>`（+ `--password` / `--username`） | `--server <url>` |
| 强制私有 | 默认即私有 | **`--standalone`** |
| server 生命周期 | 随 client 结束 | service 常驻，client 退出不影响它 |
| env 继承 | 同进程，天然继承 | 共享 service **不继承 client env**（需 `service set env`）；`--standalone` 才继承 |

### 2.1 实测证据（2026-12-03，2.4.4 / macOS arm64）

- ✅ `--standalone` 下进程树为 `opencode run …` → `opencode.exe serve --stdio --port 0`（子进程）。
  `SIGTERM` 掉 client 后，子进程**一并消失** ⇒ 杀进程树即可取消任务。
- ✅ 共享 service 是独立进程 `opencode.exe serve --service`，**client 被杀它仍存活**。
- ✅ **`opencode models`（无参）会拉起这个共享 service**：把 opencode 进程全杀干净后只跑一次
  `models`，`serve --service` 立刻重新出现且不退出（2026-12-04 实测 2.4.4；1.x 不会）。
  ⇒ 「列模型做存活预检」**不是无副作用的只读操作**，它会在用户机器上留下一个常驻后台服务。
  任务侧仍然安全（`--standalone` 走私有 server），但集成方不该把预检当「只读」来用，
  也不该在预检后顺手 kill 这个 service —— 它可能是用户的 TUI 正在用的那个。
- ⚠️ **残留 service 存在时，非 standalone 的 `run` 直接 `exit 137`、stdout 全空**；
  杀掉该 service 后同一命令立即正常。这是**静默死**：调用方只能看到「零输出 + 异常退出码」，
  无法自诊断。⇒ 依赖默认行为是不可靠的。
- ✅ `--standalone` **不隔离数据目录**：写入的仍是同一个
  `~/.local/share/opencode/opencode.db`（实测 WAL 1.86 MB → 2.19 MB；该库已 3.35 GB）。
  它是「私有 server + 共享 DB」，不是沙箱。
- ✅ 私有 server 仍**继承 `HOME`** ⇒ 全局 `~/.config/opencode/` 的配置与插件照旧加载
  （每次 `run` 3 条 `Plugin must export a default` WARN）。「私有」≠「干净环境」。
- ✅ 3 个并发 `--standalone` 任务全部 exit 0，无 `database is locked`（规模有限，别外推）。
- ✅ 端到端耗时 2.8–4.0 s（含一次免费模型调用）⇒ 私有 server 启动税可接受。

> 结论（给集成方）：**要确定性，就显式加 `--standalone`**。想真正隔离，得同时管 env 与数据目录；
> 而数据目录里放着凭据（`~/.local/share/opencode/auth.json` 实测存在），不能随手改 `XDG_DATA_HOME`。

## 3. CLI 面

### 3.1 `run` 的 flag 对照

| flag | 1.x | 2.x | 说明 |
| :-- | :-- | :-- | :-- |
| `--session` / `-s` | ✅ | ✅ | 语义一致 |
| `--continue` / `-c` | ✅ | ✅ | |
| `--fork` | ✅ | ✅ | |
| `--model` / `-m` | ✅ `provider/model` | ✅ `provider/model#variant` | **variant 并进 `-m`**，`--variant` 被移除 |
| `--agent` | ✅ | ✅ | |
| `--format` | ✅ `default\|json` | ✅ `default\|json` | 主链路未变 |
| `--file` / `-f` | ✅ **array** | ✅ **单值 string** | 多文件要重复传 |
| `--title` | ✅ | ✅ | |
| `--thinking` | ✅ | ✅ | |
| `--auto` | ✅ | ✅ | |
| `--archived` | ✗ | ✅ | 2.x 新增：脚本任务不进 session 列表 |
| `--worktree` / `-w` | ✗ | ✅ | 2.x 新增 |
| `--standalone` | ✗（传了 **exit 1**） | ✅ | 唯一的**必须区分**的差异 |
| `--server <url>` | ✗（对应 1.x `--attach`） | ✅ | 全局 flag |
| `--pure` | ✅ 不带外部插件 | **✗** | 见 §6 插件 |
| `--command` | ✅ | ✗ | |
| `--attach` / `--password` / `--username` | ✅ | ✗（→ `--server`） | |
| `--port` | ✅ 本地 server 端口 | ✗（→ `service` / `--standalone`） | |
| `--dir` | ✅ | ✗（→ 顶层的 `[<directory>]` 位置参数） | |
| `--interactive` / `-i` | ✅ | ✗ | |
| `--print-logs` / `--log-level` | `run` 的局部 flag | **全局 flag** | 位置变了；`--log-level` 的 choices 也不同（1.x `DEBUG\|INFO\|WARN\|ERROR`，2.x `all\|trace\|debug\|info\|warn\|warning\|error\|fatal\|none`） |

**坏参数的行为**：✅ 1.x 收到 `--standalone` → 打印 `run` 帮助并 **exit 1**（响亮失败，可诊断）。
❓ 2.x 收到 1.x 专有 flag（如 `--port`）时的行为未逐一实测。

### 3.2 子命令增删

- 1.x 有、2.x 未见：`attach`、`web`、`export`、`import`、`github`、`pr`、`db`、`completion`；`providers` → 改名 `auth`。
- 2.x 新增：`api`、`service`（管理常驻 server）、`reload`、`machine`、`pair`、`mini`；`serve` 改为「v2 API + web server」。
- ✅ `models`：1.x 是 `models [provider]`（provider **可选**）；2.x **不接受任何位置参数**
  （`opencode models opencode` → `Unexpected positional argument` + exit 1）。
  ⇒ `[bin, "models"]` 在两版都成立；带 provider 只在 1.x 成立。

### 3.3 `--help` 的输出流向两版相反（✅ 实测，探测场景的坑）

| | stdout | stderr | exit | 含 `--standalone` |
| :-- | :-- | :-- | :-- | :-- |
| 1.19.6 `opencode --help` | **0 字节** | 4278 字节 | 0 | 否 |
| 2.4.4 `opencode --help` | 2367 字节 | 0 字节 | 0 | 是（2 处） |

- 1.x（Bun 单文件 CLI）把 help 写 stderr；2.x 写 stdout。**只读 stdout 的探测在 1.x 上拿到空串。**
- `run` 层的错误也走 stderr：1.x `opencode run --standalone ...` → stdout 0 字节、
  stderr 2952 字节（首行 `opencode run [message..]`）、exit 1。所以「参数错误」不会污染 stdout 事件流。
- 耗时：1.x ≈ 0.25–0.29s、2.x ≈ 0.05s（❓ 是否联网/写状态未做隔离验证）。

## 4. stdout 事件契约（`--format json`）

顶层结构未变：`{type, sessionID, part}`。差异在**内层字段**：

| 项 | 1.x | 2.x |
| :-- | :-- | :-- |
| `text` 事件 | 整段快照 | ✅ 仍是整段快照 |
| `step_finish` | 无 `text` | ✅ 仍无 `text`（只有 `reason` / `tokens` / `cost`） |
| `tool_use` 路径 | `part.state.input.filePath` | ✅ **`part.state.input.path`**（read/write/edit 一致） |
| 工具名 | `bash` | ✅ **`shell`**；`read`/`write`/`edit` 未变；**新增 `execute`**（Code Mode，1.x 不注册，见 §4.2） |
| part 标识 | `part.id` = `prt_*`，`part.callID` = `call_*` | ⚠️ 部分事件新增 `partID` = `prt_*`，而 `part.id` 变成 **call id**（单样本） |
| 错误事件 | `error.data.{message,statusCode,isRetryable}` | ✅ **`error.{type,message}`**（如 `provider.no-route`），`statusCode` 可能缺失 |

> 解析建议：**字段兼容读取，不要按版本分支**。`input.path ?? input.filePath ?? input.file_path`
> 的降级顺序对两版都成立，且对未来版本更宽容。

### 4.1 错误通道：2.x 把「只能看日志」变成了「stdout 会说话」（✅ 实测）

这是两版之间**最影响上层设计**的一条，单看事件字段表看不出来：

| | 1.x | 2.x |
| :-- | :-- | :-- |
| 额度耗尽 / 请求失败 | stdout **一个字都没有**，只写自己的日志 | ✅ stdout 先连续 `type:"retry"`，最后一条 `type:"error"` |
| 错误载荷 | —（读日志） | `error.{type,message}`，`type` 如 `provider.transport` |
| 进程退出码 | 可能挂在请求里不退出 | ✅ 实测 `exit 1` |

实测样本（2026-12-05，2.4.4，把模型指向一个不通的 endpoint）：

```jsonl
{"type":"step_start","sessionID":"ses_…","part":{…}}
{"type":"retry","sessionID":"ses_…","attempt":2,"nextRetryAt":…,"error":{"type":"provider.transport","message":"ECONNREFUSED: Unable to connect. …"}}
…（retry 共 11 次，attempt 2→11）
{"type":"error","sessionID":"ses_…","error":{"type":"provider.transport","message":"ECONNREFUSED: Unable to connect. …"}}
```

两条派生事实，集成方都要吃：

1. **2.x 自己有内建退避重试**：11 次 attempt 共耗 **86 s** 才吐终态 error。所以「失败要多快知道」
   在 2.x 上是 86 s 起，不是立即——超时预算要覆盖它，否则会在 CLI 还在退避时被上层杀掉。
2. **`retry` 事件必须忽略**。它带 `error` 字段但**不是终态**；把任何带 error 的事件就当失败，
   会在第 1 次 attempt 就误判。判据只能是 `type === "error"`。

> 结论：**2.x 下不要用日志判断终态**。日志通道在 2.x 上三重不匹配（见 §5），而 stdout 是完整、
> 结构化、带退出码的。日志只在 1.x 下才是唯一通道。

#### 4.1.1 真实配额耗尽（免费池）：`status` 在 `error.status`，不是 `error.data`（✅ 实测 2026-12-09）

之前一直缺的样本补上了。`task_mxg0dvru_5ee6f0`（2026-12-09 18:52，`opencode-zen-free`，2.4.4）：
worker 正常跑了 **14 分钟**（约 200 次工具调用）后，免费池耗尽，stdout 立刻给了终态事件、`exit 1`：

```json
{"type":"error","sessionID":"ses_da591490effer6fcw0zUdnNtDO",
 "error":{"type":"provider.free-limit",
          "message":"Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
          "status":429,
          "response":{"body":"{\"type\":\"error\",\"error\":{\"type\":\"FreeUsageLimitError\",…}}"},
          "retryAfterMs":47599000}}
```

同一秒厂商日志里也有一条 `level=ERROR message="Failed to drain Session" cause="AI.Error: Free usage limit reached … AI.Error.QuotaExceeded"`，
`sessionID` 相同。两条通道都有，但**日志那条 agent-ex 的 watcher 不认**（`parseErrorLogLine` 只认
`message="stream error"`）——无所谓，stdout 已经够了，这也是 §4.1 结论的又一次印证。

三条对集成方有用的细节：

1. **状态码位置变了**：1.x / claude 系是 `error.data.statusCode`，2.x 这里是**扁平的 `error.status`**。
   agent-ex 旧实现只读 `data.*` ⇒ 状态码取不到，配额识别退化成靠措辞 `/usage limit/i` 兜底
   （2026-12-09 已改成三处都读，`tests/executors-opencode.test.ts` 用这条真实事件钉住）。
2. **`retryAfterMs` 给出了明确的冷却时长**：这次是 47 599 000 ms ≈ **13.2 小时**。所以「429 就等 30 s
   重试」在这条路径上是错的——免费池是按天锁的。runner 当时没有重试（`isTransientError` 不认这句文案），
   结果符合预期，但**仍是巧合而非设计**（与 §12.1 R3 同一条）。
   2026-12-10 起这条信息已 surface：`error.type` + `status` + `retryAfterMs` 进 `quotaWarning`，
   告警卡多出「错误类型 / 状态码 / 冷却（约 13.2 小时，到 `12-10 08:05` 之后才可能恢复）」三行，
   终态 error 追加 `[agent-ex] quota signal: provider.free-limit, status 429, resets in ~13.2h`。
   文案层在 `src/quota-card.ts`（纯函数，`tests/quota-card.test.ts` 用上面这条真实事件钉住）。
   ⚠️ 顺带修掉一条事实性错误：旧卡片写「正在重试」，而这条路径 runner 一次都没重试。
3. **失败来得晚、且没有降级**：跑了 14 分钟的工作量在撞限那一刻直接终止，任务落 `failed`，
   `files_changed` 只留已落盘的部分（本例是只读任务，为空）。

### 4.2 `execute`：Code Mode 运行时（1.x 从不暴露，2.x 会主动调用；✅ 实测 2026-12-09）

这是两版工具面上**唯一新增的能力**（`bash`→`shell` 只是改名，`read`/`write`/`edit` 未变），
也是唯一自带「执行任意代码」的入口。它容易被漏掉，因为顶层 `tool_use` 事件长得和其他工具一样。

**形态**。2.4.4 会调用一个 1.x 从不暴露的工具 `execute`，入参**只有 `code`**（裸 JS，无代码围栏、
无 JSON 包装）：

```json
{"type":"tool_use","part":{"tool":"execute","state":{"status":"completed",
  "input":{"code":"const r = await tools.bash ? null : null; return \"noop\""},
  "output":"noop",
  "metadata":{"metadata":{"toolCalls":[],"truncated":false}, "rawInput":"{\"code\":\"…\"}"}}}}
```

二进制里的自述（`strings` 提取，2.4.4）：`@opencode/CodeModeTool/Run`，描述为
「Run JavaScript in a confined Code Mode runtime to work with files and data, script tool calls
and HTTP requests, and compose their results.」几条硬约束也写在描述里：

- 每次调用是**独立程序**，不共享状态；没有 `setTimeout`；
- `fetch` 可用（即**沙箱内能发网络请求**）；
- 「All other external access goes through `tools`」——除 `fetch` 与（可选）`Bun` 之外，一切都要经
  `tools.<ns>.<tool>()`；
- 「Scripts still running after their timeout **move to the background and keep running**. Background
  scripts return a job ID immediately」⇒ 描述意义上的「活过工具调用」确实存在（`shell` 实测到了，
  见 §4.3）；但**不等于「`run` 提前退出」**——实测 `run` 会发 `background_wait` 等后台命令做完。

**1.x 到底有没有？** 二进制里**有** CodeModeTool 模块（能提到 `tools.$codemode.search`、
`Tool namespace '…' is reserved for CodeMode discovery tools`），但**没有注册 `execute` 工具**：
2.4.4 的那句描述文本在 1.19.6 里搜不到，且本机 **163 个历史任务日志中 0 次**出现
`"tool":"execute"`（同样的用法在 2.4.4 上第一次跑就出现了）。注意两版的目录发现语法也不同：
1.x `tools.$codemode.search` / 2.x 顶层 `search`。⇒ 结论按**行为**说：1.x 不暴露，2.x 暴露。

**关键：它不是黑盒，`toolCalls` 是可审计的。** 这个工具的事件里带着它内部调用过什么：

```
part.state.metadata.metadata.toolCalls = [{ tool, status, input }, …]
part.state.metadata.metadata.truncated = boolean
```

实测样本（让模型用 `execute` 去写文件，它先用 `search` 探目录）：

```json
{"toolCalls":[{"tool":"search","status":"completed","input":{"query":"write file","limit":20}}],
 "truncated":false}
```

⇒ 想从 `execute` 里捞路径，**不需要正则去啃 `code` 字符串**，读 `toolCalls[*].input` 即可。
`truncated: true` 时才有信息丢失，此时应把清单标为不完整。

**`tools` 里有什么，取决于宿主的 Code Mode 目录**，且是动态的（二进制原文：「No Code Mode tools are
currently available. **Later Code Mode catalog updates may add or remove tools.**」）。在 agent-ex 的
`run --standalone --auto` 下实测，目录**正好 16 个，没有任何文件读写 / shell 工具**：

```
tools.automation.{create,delete,list,pause,resume}
tools.generate_image, tools.generate_video
tools.opencode.{list_mcp_events,list_mcp_resources,models,read_mcp_resource,
                session.move,session.rename,worktree_create,worktree_list,worktree_remove}
```

`tools.write(...)` 的真实返回是 **`Unknown tool 'write'.`**；同一次任务里 `typeof Bun === "undefined"`、
`typeof process === "undefined"` ⇒ 二进制描述里提到的「full 模式（`Bun.file` / `Bun.write` / `Bun.Glob`
+ `path` 全局）」在这套配置下**没有开启**，因此也没有绕过 `tools` 直写文件系统的路径。

**对集成方（尤其按 `tool_use.input.path` 提取文件清单的实现）意味着什么**：

1. 裸 `execute` **不会**让文件清单失真——它在本配置下根本写不了文件（实测：强制要求用 `execute` 写，
   结果是 `Unknown tool 'write'.`，磁盘 0 文件）。「模型用 `execute` 包 `tools.write`」不是凭空可能，
   而是**要求宿主目录里先有写工具**。
2. 但目录是**动态**的：宿主一旦把 `write` 放进 Code Mode 目录、或开启 full 模式（`Bun.write`），
   文件变更就只出现在 `toolCalls` 里（或连 `toolCalls` 都不出现），顶层的 `tool_use` 路径提取会漏。
   ⇒ 正确姿势是「**顶层 `path` + `execute.toolCalls[].input` 双读**」，并在 `truncated` 时降级。
3. `fetch` 可用 ⇒ Code Mode 是一条**独立的出网通道**。若集成方靠「清空 env / 无网络」来隔离 worker，
   这层不受影响，需要单独考虑。
4. 目录里出现 `generate_image` / `automation.*` 这类**用户全局 MCP 工具**⇒ 与「私有 server 继承 HOME
   与全局插件」同源：agent 的 hermetic env 不覆盖 Code Mode 目录。

### 4.3 工具超时：`execute` 抛异常、`shell` 转后台，而 `run` 会**等**它（✅ 实测 2026-12-09）

两个工具到点后做的事完全不同，实测环境同附录 A（`run --standalone --auto`）：

| 工具 | 超时 | 到点发生什么 | 事件侧表现 |
| :-- | :-- | :-- | :-- |
| `execute` 里的 `fetch` | **30 s** | 抛 `The operation timed out.` 进脚本；脚本能 catch，然后正常 `return` | `output` 是脚本返回值；`metadata.toolCalls[0] = {tool:"fetch",status:"error"}`；**没有任何 job ID** |
| `shell` | **120 s** | 命令**转后台**，返回 `Command moved to the background (shell ID: sh_…). PID: … Output is streaming to: …/shell/…/sh_….out` | 新事件 `{"type":"background_wait"}`；`run` **不退出**，等命令做完再开新 step |

实测时间轴（`task_mxfrb1zw_b42d60`，命令是 `sleep 200; echo LATE2 > late2.txt`）：

```
06:38:09  step_start
06:40:09  tool_use shell      ← 120.1 s 后返回 "moved to the background, PID 37977"
06:40:14  background_wait     ← run 挂在这里，stdout 静默（这一条就是全部输出）
06:41:29  （命令醒来，late2.txt 落盘）
06:41:31  step_start          ← 被唤醒，继续同一个 session
06:41:32  text + step_finish
```

本轮墙钟 **203 s**，任务 `completed`，结束后 0 残留进程、文件不再变化。

三个结论：

1. **「`run` 提前退出、后台继续改文件」在 `shell` 路径上不成立**——是反过来的：`run` 阻塞在
   `background_wait` 等它做完。所以「假 `completed` + `files_changed` 不全」在这条路径上没有发生。
2. **代价换到了另一边**：后台命令**静默延长本轮墙钟**（120 s 的命令 ⇒ 本轮 203 s），而
   `background_wait` 期间 stdout 只有那一条事件、零输出。命令时长逼近 `timeout_sec` 时会撞本轮超时
   ⇒ `killTree` 连后台命令一起杀掉 ⇒ 任务失败且文件半改（连坐一节见 §4.4）。
3. `execute` 那 30 s 是**单次操作**（`fetch`）的超时，不是脚本级超时；工具描述里那句「script 超时转后台」
   在这次实验里**没走到**（`fetch` 先超时，脚本拿到异常后自己 return 了）。

### 4.4 取消/超时能不能连坐后台命令？（cancel 路径 ✅ 实测 2026-12-09）

§4.3 留下的「后台命令会不会在任务结束后继续改文件」有两面：正常收尾（已验，无残留）和
**被 cancel / 超时打断**。后者才是真风险——任务报 `cancelled`，后台 `sleep` 却还活着，几十秒后
继续写文件，`files_changed` 与磁盘就说了两套话。

实验 5（`task_mxfrk3ff_d54918`）：`shell` 跑 `sleep 240; echo LATE3 > /tmp/oc2-cancel/late3.txt`，
在 `background_wait`（run 正挂着等）阶段调 `agent_ex_cancel`：

```
06:45:09  step_start（sleep 开始）
06:47:09  tool_use      ← 120 s 到点，转后台，PID 43603
06:47:16  background_wait
06:47:38  agent_ex_cancel → 任务 cancelled（本轮 148 s）
06:49:09  （命令若活着，此刻该写出 late3.txt）→ 没有
06:51:02  再确认一次 → 仍然没有
```

三条独立证据都指向「连坐成功」：

- **文件缺席**：`late3.txt` 到 06:51 都不存在，而同样的写法在 §4.3 里成功落过盘（`late2.txt`）。
- **opencode 自己的收尾报告**（runner 日志的 `stderr` 事件）：
  `received SIGTERM again during shutdown; exiting. Still pending: 147.5s child 43571 running: …/opencode.exe serve --stdio --port 0`
  ⇒ 第一次 SIGTERM 并没清干净（私有 server 还挂着），是 `killTree` 3 s 后那次 SIGKILL 收的尾。
- **shell 输出文件 0 字节**（`~/.local/share/opencode/shell/<hash>/sh_….out`）：命令在产出任何输出前
  就被杀掉了。

边界要说清楚：

- **cancel 路径已验证**：`killTree` 的 ppid 快照能打到 `opencode.exe serve` 以及它下面的后台 shell
  —— 后台命令**没有**另开 session / 进程组逃逸。
- **timeout 路径是推断**：它走 `killTree(child.pid)`（同一套子树逻辑，`src/runner.ts:509`），
  但没有单独跑「命令时长 > `timeout_sec`、自然撞超时」的样本；本次为省时间用 cancel 等价验证。
- **本沙箱里 `ps` 直接 EPERM**（`operation not permitted: ps`），进程存活只能间接判。所以上面用的是
  「文件缺席 + opencode 自己的 shutdown 报告 + 输出文件大小」三条，而不是「`ps` 没输出 ⇒ 没进程」
  这种会假通过的判据。

## 5. 日志

| 项 | 1.x | 2.x |
| :-- | :-- | :-- |
| 路径 | `$XDG_DATA_HOME/opencode/log/opencode.log`（默认 `~/.local/share/...`） | ✅ 同一路径 |
| session 字段 | `session.id=ses_…` | ✅ 部分行为 **`sessionID=ses_…`**（无点、驼峰）；INFO 行常**不带** session 字段，session 也可能只出现在 `http.url=/api/…/session/ses_…` |
| 角色字段 | 无 | 新增 `role=cli` / `role=server` |
| HTTP 观测 | 无 | 新增 `http.span` / `http.method` / `http.url` / `http.status` |
| 启动行 | 无固定形态 | ✅ **`message="cli starting" version=2.4.4 … args="[…]"`**（2.x 独有，可作为版本指纹） |
| 终态错误措辞 | `message="stream error"` | `message="Failed to drain Session"`（❓ taxonomy 未采全），文案落在 **`cause=`** 而不是 `error.error=` |
| 终态错误行的 session 字段 | 必有 `session.id=ses_…` | ⚠️ **可能整行都没有 session 字段**（实测 `Failed to drain Session` 那行只有 `run=…`） |

### 5.1 同一条 2.x 错误行，三重不匹配（✅ 实测）

2026-12-05 一次真实失败，同一行在三个维度上都不符合 1.x 的判据：

```
timestamp=2026-12-05T07:21:31.629Z level=ERROR run=abbc9347 message="Failed to drain Session"
  cause="AI.Error: ECONNREFUSED: Unable to connect. …"
```

| 判据 | 1.x 形态 | 这条 2.x 行 | 命中 |
| :-- | :-- | :-- | :-- |
| 消息模板 | `message="stream error"` | `message="Failed to drain Session"` | ❌ |
| session 过滤 | `session.id=ses_…` | 没有 session 字段 | ❌ |
| 文案字段 | `error.error=` / `error.error.message=` | `cause=` | ❌ |

> 结论（分版本给，别给一条通用规则）：
> - **1.x**：日志是唯一通道，必须读；判据按「`level=ERROR` + `message="stream error"` + `session.id` 命中」收窄。
> - **2.x**：改读 **stdout 的 `type:"error"` 事件**（见 §4.1），**不要**试图兼容它的日志行——
>   字段和措辞都变了，而且 stdout 已经把话说全了。
> - 无论哪版，**绝不要**把日志匹配放宽成「任意 `level=ERROR`」：1.x 日志里有大量无害错误
>   （实测某台机器 163 条 `message="Failed to fetch models.dev"`，全是 `level=ERROR`），
>   放宽后它们会被当成任务失败。

## 6. 配置与环境变量

- 配置文件：`opencode.json(c)` 两版都读；2.x 把 V1 配置「读入并在内存归一化」📄。
- `OPENCODE_CONFIG_CONTENT`：两版都支持；✅ 实测在 2.x `--standalone` 下**确实生效**
  （只靠它指定 model 即可跑通，无需 `-m`）。
- `OPENCODE_SERVER_USERNAME`：2.x 移除 📄（与 `--username` 消失一致）。
- **插件开关是能力回退**：1.x 有 `--pure` 与 `OPENCODE_DISABLE_DEFAULT_PLUGINS`；
  2.x 的 `--help` 与二进制里都**找不到**等价物（❓ 可能改由 config 的 plugin 列表控制）。
- env 差集（⚠️ 用 `strings` 提取，只能证明「存在」；「消失」列需配合 help 佐证，不要单独引用）：

| 仅 2.x | 仅 1.x（疑似移除，❓） |
| :-- | :-- |
| `OPENCODE_CLI_CONFIG_CONTENT`、`OPENCODE_FLAGS`、`OPENCODE_LOG_LEVEL`、`OPENCODE_DISABLE_FREE_MODELS`、`OPENCODE_DISABLE_GZIP`、`OPENCODE_MODELS_PATH`、`OPENCODE_MODELS_URL`、`OPENCODE_SESSION_ID`、`OPENCODE_SIMULATE`、`OPENCODE_WORKTREE_*`、`OPENCODE_PTY_*` | `OPENCODE_PURE`、`OPENCODE_DISABLE_DEFAULT_PLUGINS`、`OPENCODE_AUTH_CONTENT`、`OPENCODE_PERMISSION`、`OPENCODE_CONSOLE_TOKEN`、`OPENCODE_AUTO_SHARE`、全部 `OPENCODE_EXPERIMENTAL_*`（background subagents / code mode / plan mode / websockets …） |

> 其中 `OPENCODE_PERMISSION` 与 `OPENCODE_AUTH_CONTENT` 的消失影响最大（权限与凭据注入方式变了），
> 但尚未验证新的替代路径 —— 有依赖的话必须先实测。

## 7. 行为 / 语义变化（都需要单独 e2e，不要靠推断）

- **权限**：2.x `external_directory` 默认 allow（1.x 会 ask）📄。`--auto` 两版都在，但安全边界口径变了。
- **指令发现**：2.x 按目录逐级发现 `AGENTS.md`，`CLAUDE.md` 回退也按目录；1.x 是全局首个命中 📄。
- **后台子代理 / Code Mode**：2.x 子代理默认后台执行、MCP 默认走 Code Mode 📄 ⇒ 可能改变
  「`run` 何时退出」与「`tool_use` 是否逐个出现」。已实测的落点：`execute` 工具真的会出现、
  内部调用可在 `toolCalls` 里看到（§4.2）；`shell` 超 120 s 会转后台，但 `run` 用 `background_wait`
  等它做完（§4.3）⇒ **不提前退出**，代价是墙钟被悄悄拉长；被打断时后台命令确实被连坐杀掉（§4.4）。
- **配置归一化**：V1 配置里的 `small_model` 映射到 title agent 📄。

## 8. 集成方检查清单

- [ ] 版本字符串归一化（正则取 `\d+\.\d+\.\d+`），版本戳只存裸版本
- [ ] 包名按 major 映射：`>=2 → @opencode/cli`，否则 `opencode-ai`
- [ ] **2.x 的 `run` 必须带 `--standalone`**（否则挂共享 service，静默出错），且参数错误/探测失败时必须**响亮失败**（不要退化成「成功但无输出」）
- [ ] 若用 `--help` 探测能力：**合并 stdout + stderr**（1.x 的 help 全在 stderr、2.x 全在 stdout，✅ 实测；只读 stdout 会在 1.x 上拿到空串）
- [ ] `tool_use` 路径按 `path → filePath → file_path` 兼容读取
- [ ] 若用文件清单：**同时读 `execute` 的 `part.state.metadata.metadata.toolCalls[*].input`**，
      并在 `metadata.truncated === true` 时把清单标为不完整（别去正则啃 `code`，见 §4.2）
- [ ] 若靠「清空 env / 无网络」隔离 worker：注意 2.x Code Mode 自带 `fetch`，且 `tools` 目录来自
      用户全局 MCP 配置（实测出现 `generate_image` / `automation.*`），env 隔离覆盖不到这一层
- [ ] 别假设 Code Mode 目录是静态的（上游原话：catalog updates **may add or remove** tools）
- [ ] `models` 不带位置参数
- [ ] 别把「列模型」当只读预检：2.x 会顺带拉起常驻 `serve --service`（✅ 实测），
      别在预检后 kill 它 —— 可能是用户 TUI 正在用的那个
- [ ] 日志同时认 `session.id=` 与 `sessionID=`（**仅 1.x 需要**；2.x 改读 stdout，见 §4.1）
- [ ] 错误事件同时认 `error.data.message` 与 `error.message`
- [ ] **`type:"retry"` 不是终态**：只有 `type:"error"` 才判失败（2.x 内建 11 次退避，共约 86 s）
- [ ] 2.x 的失败判定不要依赖日志（字段与措辞三重不匹配，见 §5.1）
- [ ] 不把「stdout 为空」当作唯一存活判据（2.x 有 137 静默死）
- [ ] 若依赖凭据/权限注入，先确认 2.x 的替代路径（`OPENCODE_AUTH_CONTENT` / `OPENCODE_PERMISSION` 已消失）

## 9. 未验证清单（别当事实用）

1. ~~**2.x 真的把免费额度耗尽**时的端到端形态~~ ✅ **2026-12-09 实测**（`task_mxg0dvru_5ee6f0`）：
   stdout 给 `type:"error"` + `error.type="provider.free-limit"` + `status:429` + `retryAfterMs≈13.2h`，
   `exit 1`，**没有**先退避 11 次（那条退避只属于 `provider.transport`）。剩下的只有「不同厂商/不同
   档位的配额文案是否同形」这类长尾，见 §4.1.1。
2. 共享 service 是否存在「client env 透传」机制（文档口径：没有）。
3. 2.x `--standalone` 下 DB 并发写的规模上限（只压到 3 并发）。
4. 2.x 是否还能关闭插件（`--pure` / `OPENCODE_DISABLE_DEFAULT_PLUGINS` 的替代）。
5. `@opencode/cli` 的 postinstall 在各 npm `allowScripts` 策略下是否被拦。
6. 1.x 专有 flag 传给 2.x 时的具体报错形态。
7. 后台子代理 / Code Mode 对退出时机与 `tool_use` 粒度的影响。—— 2026-12-09 部分实测：正常完成后
   **无残留进程、无延迟写入**（三次样本：只读 17s / 写 23s / 强制 execute 27s；写任务在完成 45s 后做
   二次 mtime 快照，无任何变化）。`execute` 工具存在、`toolCalls` 可读、本配置下目录无文件工具、
   `Bun`/`process` 均未暴露（均 ✅，见 §4.2）。仍**未验证**的是：① 目录里出现写工具、或开启 full 模式
   （`Bun.write`）时，文件清单究竟漏多少；② `execute` 脚本**自身**超时（而非单次 `fetch` 超时）会不会
   转后台——`fetch` 的 30 s 超时先触发，所以这一层没走到（见 §4.3；`shell` 的转后台路径已实测，
   且 `run` 会 `background_wait` 等它，不提前退出）。

## 附录 A：复现环境

| | 版本 | bin | `--version` 输出 |
| :-- | :-- | :-- | :-- |
| 1.x | `1.19.6` | `~/.opencode/bin/opencode` | `1.19.6` |
| 2.x | `2.4.4` | `$TMP/node_modules/.bin/opencode`（2026-12-03 基线）；`~/.local/opencode2/node_modules/.bin/opencode`（2026-12-09 那些 ✅ 来源） | `opencode v2.4.4` |

2.x 的**装机目录**用的是 `$TMP/oc2`（临时、会被系统清理），后续真机验证改用稳定目录
`~/.local/opencode2`（`cp -c` 备份过 `~/.local/share/opencode/opencode.db`，schema 指纹在两版运行前后
一致）。两者都是同一套 `npm install --prefix` 装法：

```bash
# 临时（2026-12-03 基线用的）
TMP=/var/folders/ls/bl6x1sd16rg8fmj9qb36n3c80000gn/T/opencode/oc2
# 稳定（2026-12-09 起，agent-ex 的 executors.opencode.bin 指向这里）
TMP=~/.local/opencode2

npm install --prefix "$TMP" --no-save --no-audit --no-fund \
  @opencode/cli@2.4.4 --registry https://registry.npmmirror.com

"$TMP/node_modules/.bin/opencode" --version   # → opencode v2.4.4
```

注意：

- `--prefix "$TMP"` 只建 `node_modules/` 与 `.package-lock.json`，**不生成 `package.json`**；
  删目录即卸载，不写全局 PATH、不动系统里已有的 `opencode`。
- 该路径在 macOS 的 per-user temp（`/var/folders/.../T/`）下，**会被系统清理**。
  需要复现时重跑上面那条 `npm install`；引用它时请连版本号一起写（`oc2` = 2.4.4）。
- 安装时 npm 报 `install scripts not yet covered by allowScripts` 警告，macOS arm64 仍装出可用的
  原生二进制（包内自带 + 平台 optionalDependencies）。**Linux x64 同样如此**（2026-12-10 实证：
  ubuntu-latest / node 24，裸 `npm install --prefix` 装 `opencode-ai@1.19.6` 与 `@opencode/cli@2.4.4`，
  两版二进制都能应答 `run --help`，`--version` 分别是 `1.19.6` / `opencode v2.4.4`
  ⇒ 每个 CI run 都在验，见 `.github/workflows/ci.yml` 的 `opencode-contract` job）。
- **「临时安装」≠「隔离运行」**：2.x 仍读写 `~/.local/share/opencode/`（DB、`auth.json`、日志），
  与 1.x 共用 —— 所以 §2 的结论（共用 DB、继承 `HOME`、残留 service 静默 137）都是在
  「同一台机器的真实环境」里测出来的，不是干净容器。
- 2.x 的 `serve --service` 可能被系统/上游留在后台。复现「非 standalone 静默 137」时需要它；
  不需要时用 `$TMP/node_modules/.bin/opencode service status` 查看、`kill` 对应 pid 清掉。
