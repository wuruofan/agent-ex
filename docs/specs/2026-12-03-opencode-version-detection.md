# Spec: opencode 版本适配模式（compat）的判定

- 状态：已评审（第一轮 [`../reviews/2026-12-03-opencode-version-detection-review.md`](../reviews/2026-12-03-opencode-version-detection-review.md)，4 条 P0 已并入本文；
  第二轮 [`../reviews/2026-12-03-opencode-compat-review-2.md`](../reviews/2026-12-03-opencode-compat-review-2.md)，2 条 P0 + 3 条 P1 + 3 条 P2 已并入本文；
  第三轮（盲点清扫）[`../reviews/2026-12-03-opencode-compat-review-3.md`](../reviews/2026-12-03-opencode-compat-review-3.md)，3 条实测修正 + 7 条设计盲点已并入本文）
- 日期：2026-12-03
- 关联：上游差异清单 [`../research/opencode-1x-vs-2x.md`](../research/opencode-1x-vs-2x.md) ·
  agent-ex 落点 [`../research/2026-12-03-opencode-2.0-impact.md`](../research/2026-12-03-opencode-2.0-impact.md)
- 一句话：**参数要加，但不要加「版本号」，要加「适配模式」；默认探测，探的是能力不是版本。**

## 1. 问题

同一份代码要同时驱动 opencode 1.x 与 2.x。逐条比对上游差异后，会发现：

- **唯一必须按版本区分的行为**只有一条 —— 2.x 需要 `--standalone`，1.x 不接受它（实测 exit 1）；
- 其余差异（`input.path`、`models` 无参、`error.message`、`sessionID=`）都能用「字段兼容读取」消化，
  不需要任何分支。

所以要回答的其实只有一个问题：**这条 argv 该不该带 `--standalone`**。本 spec 只解决它，
不解决 DB 隔离 / 插件隔离（另议，见 [`../research/opencode-1x-vs-2x.md`](../research/opencode-1x-vs-2x.md) §2）。

## 2. 验证环境（本文结论的实测基线）

| | 版本 | bin | 备注 |
| :-- | :-- | :-- | :-- |
| 1.x | `1.19.6` | `~/.opencode/bin/opencode` | `--version` 输出裸版本号 |
| 2.x | `2.4.4` | `$TMP/node_modules/.bin/opencode` | `--version` 输出 `opencode v2.4.4` |

2.x 的临时安装位置（实测用，**不污染全局**）：

```bash
TMP=/var/folders/ls/bl6x1sd16rg8fmj9qb36n3c80000gn/T/opencode/oc2
npm install --prefix "$TMP" --no-save --no-audit --no-fund \
  @opencode/cli@2.4.4 --registry https://registry.npmmirror.com

"$TMP/node_modules/.bin/opencode" --version    # → opencode v2.4.4
```

注意事项（都实测过）：

- `--prefix "$TMP"` 只建 `node_modules/`，不生成 `package.json`；**删目录即卸载**，不碰全局 PATH。
- 该目录在 macOS 的 per-user temp 下（`/var/folders/.../T/`），**系统会清理**，不要当长期环境引用；
  需要复用就重新跑上面那条 `npm install`。文档里引用它时请连同版本号一起写（`oc2` = 2.4.4）。
- 装的时候 npm 会报 `install scripts not yet covered by allowScripts` 警告，但 macOS arm64 仍能装出
  可用的原生二进制（包内自带 + 平台 optionalDependencies）。
- **「临时安装」≠「隔离运行」**：2.x 仍然读写 `~/.local/share/opencode/`（DB、`auth.json`、日志），
  与 1.x 共用。详见差异清单 §2。
- 探测的单元测试不要依赖这个目录：把两版 `run --help` 输出各存一份 fixture
  （`tests/fixtures/opencode-help-1.19.6.txt` / `opencode-help-2.4.4.txt`），单测只喂字符串。
  真实 bin 只用于集成测试，用环境变量指向，缺省跳过。

## 3. 决策

| 编号 | 决策 | 理由 |
| :-- | :-- | :-- |
| **D1** | 探**能力**，不探版本 | 需求本身就是能力；版本→能力的映射会腐化 |
| **D2** | 显式覆盖优先级最高；**不 spawn、不校验**（冲突告警的取舍见 §5.4） | 它是探测失灵时的**逃生舱**，不是校验器 |
| **D3** | 探测失败 → **报错**，不猜 | 猜错的两个方向都是灾难（见 §5） |
| **D4** | 不暴露 `standalone=false` | 那是把最危险的选项做成合法配置 |

### 3.1 为什么探能力，而不是探版本号

- **需求本身就是能力**：我们要知道的不是「这是几版」，而是「这个 bin 认不认 `--standalone`」。
- **映射表会腐化**：写死「major ≥ 2 就加」，等于假设 2.x 全系、以及未来 3.x 都保留这个 flag。
  上游是架构级重写过一次的项目，这个假设不值得下注。
- **能力探测能自证**：`bin --help` 的 FLAGS 段里有没有 `--standalone` —— 实测 1.19.6 没有、2.4.4 有，
  两版 `--help` 都 exit 0、耗时 < 0.3s。⚠️ 但两版的**输出流向相反**（1.x 全在 stderr、2.x 全在 stdout），
  探测必须合并两路，见 §4。
  （「无网络」只验到退出码/耗时，未做网络隔离验证，措辞不宜写死。）
- **省掉一份行为开关**：`OPENCODE_CALIBRATED` 这种版本清单只留给 doctor 做「未校准，可能解析不全」
  的**诊断提示**，不再参与行为决策。诊断与行为解耦，改清单不会改执行路径。

### 3.2 为什么不做成「指定 1.x / 2.x」的参数

原始想法是「加一个命令参数，指明是 1.x 还是 2.x」。不建议按这个形状做：

1. **把版本知识外包给调用方**：用户得先知道自己的 bin 属于哪个大版本，而你还要在文档里维护
   「2.4.4 属于 2.x」这种映射 —— 上游连包名都换过一次（`opencode-ai` → `@opencode/cli`），
   这种映射迟早写错。
2. **参数会撒谎**：`--opencode-version=2` 表达的是「我以为」，无法表达「这个 wrapper 到底认不认
   这个 flag」。而包装脚本（wrapper / shim）恰恰是探测最容易失灵的场合，也正是最需要覆盖的场合。
3. **维度不够**：一旦 2.x 内部再分叉（比如某个 2.5 又改了默认进程模型），「1 还是 2」这个维度
   立刻不够用，还得再加一个参数。

⇒ 参数表达**决策**（按 1.x 语义 / 按 2.x 语义 / 自动），不表达**版本号**：

```
compat: auto | v1 | v2      # 默认 auto
```

- `auto`：探测（§4）。
- `v1`：不加 `--standalone`。
- `v2`：加 `--standalone`。

（不要叫 `--standalone=auto|true|false`：那等于允许用户关掉私有 server，正是 2.x 上
「静默烧 token / cancel 失效」的那条路。把危险选项藏起来，只暴露「按哪版协议适配」。）

## 4. 探测实现

> **实现后的实际形态（2026-12-03 已落地，代码即真相）** —— 与初稿的差异都记在这里：
> ① `probeCompat` 收**对象**入参（要带 `cwd` / `env` 才能与 spawn 同构，见 §4.3）；
> ② `CompatProbeResult` 增 `reason`（§5.3 要求三种失败分开报）；
> ③ `resolveCompat` 增 `source` 入参、回传 `probe`（失败文案要用它的 stderr / reason）；
> ④ 合法取值与形状判断的**唯一真相源在 `src/config.ts`**（`COMPAT_VALUES` / `isExecutorCompat` /
> `ExecutorCompat`），`opencode-compat.ts` 从那里 import —— 校验层与决策层认同一套值；
> ⑤ **不做**「先 `run --help`、失败再试顶层 `--help`」的两级兜底（见 §4 末尾的理由）。

```ts
// src/config.ts —— 合法值的唯一真相源（校验层与决策层共用）
export type ExecutorCompat = "auto" | "v1" | "v2";
export const COMPAT_VALUES: readonly ExecutorCompat[] = ["auto", "v1", "v2"];
export function isExecutorCompat(v: unknown): v is ExecutorCompat;

// src/opencode-compat.ts —— 纯函数，便于单测；不 spawn
export function detectStandaloneSupport(helpText: string): "v2" | "v1" | null;

// 有副作用；必须缓存。
// ⚠️ 返回值必须带 stderr：探测失败时的错误文案要带 stderr 尾巴（§5.3）。
//    只回 "v1" | "v2" | null 会把 stderr 丢掉，文案只能写成空壳。
export interface CompatProbeResult {
  /** null = 探测失败（spawn 失败 / 超时 / 非 0 / 空输出）；失败路径见 §5.3 */
  verdict: "v1" | "v2" | null;
  /** stderr 尾巴（截到 2KB）。1.x 的 help 全在 stderr（§4.1），所以成功时也非空。 */
  stderr: string;
  /** 失败原因（§5.3 的三种要分开报）；成功时缺省。 */
  reason?: "spawn" | "timeout" | "exit" | "empty";
}

/** 探测的注入点：测试用它替代真实 spawn（形状与 `model-check.ts` 的 RunImpl 同族）。 */
export type ProbeRun = (
  bin: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; spawnError?: string }>;

export function probeCompat(input: {
  bin: string;
  /** 必须与真正 spawn 的 cwd 相同（相对 bin 按它解析，§4.3） */
  cwd?: string;
  /** 必须与真正 spawn 的 env 相同（PATH 决定裸命令名解析到哪个二进制） */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  run?: ProbeRun;
  /** 缓存容器；缺省用模块级 Map。**只有成功判定进缓存**（偶发超时不钉死后续探测）。 */
  cache?: Map<string, CompatProbeResult>;
}): Promise<CompatProbeResult>;

// 决策层（§5.2）：显式 compat 直接采用、不 spawn；只有 auto 才探。
export interface CompatDecision {
  /** 最终判定；null = 探测失败（auto 且探不出来） */
  verdict: "v1" | "v2" | null;
  /** 决策来源，写进 _runner 事件便于事后归因（§9.3） */
  source: "auto" | "env" | "config";
  /** compat=auto 时带回探测的完整结果：失败文案要用它的 stderr / reason */
  probe?: CompatProbeResult;
}
export function resolveCompat(input: {
  compat: "auto" | "v1" | "v2";
  source: "auto" | "env" | "config";
  probe: () => Promise<CompatProbeResult>;
}): Promise<CompatDecision>;

/** 读设置：env 优先于 config；非法值**不静默兜底**（§6.1）。 */
export function readCompatSetting(input: { env?: NodeJS.ProcessEnv; configValue?: unknown }):
  | { ok: true; compat: "auto" | "v1" | "v2"; source: "auto" | "env" | "config" }
  | { ok: false; source: "env" | "config"; value: string; message: string };

/** 探测超时（毫秒）：`AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS` 可覆盖，非法值回落默认 5000。 */
export function probeTimeoutMs(env?: NodeJS.ProcessEnv): number;

// argv 层（§6.4）：决策落成 argv 的唯一出处，别在别处再写一份判定式。
// 纯函数，落 src/executors/opencode.ts（零 child_process）。
/** 有效 extra flags：剔除用户手写的 --standalone / --standalone=*，再按决策最多追加一次。 */
export function resolveExtraFlags(extraFlags: string[], standalone: boolean): ResolvedExtraFlags;

/** opencode 的最终 argv（= buildCommand(bin, resolveExtraFlags(...), sessionId)）。供单测断言 argv 逐字不变。 */
export function buildResolvedArgv(input: {
  bin: string;
  compat: "auto" | "v1" | "v2";
  probed: "v1" | "v2" | null;   // compat=auto 时的探测结果
  extraFlags: string[];
  resumeSessionId?: string;
}): string[];
```

探测方式：跑 **`bin run --help`**（超时默认 5s，`AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS` 可覆盖），
在**合并后的 stdout + stderr** 里找 `--standalone` 这个 flag 词元。

> 为什么探 `run --help` 而不是顶层 `--help`（第三轮实测修正）：我们真正要构造的是 `run` 的 argv，
> 而 `run --help` 在两版都存在、且都列全了全局 flag（见 §4.1 第二张表）。
> 顶层 help 只是「碰巧也列了全局 flag」—— 一旦上游把全局 flag 从顶层 help 挪走，
> 顶层探测就会**假阴性**（2.x 认成 1.x = 最危险方向）。探 `run --help` 与被测对象同构，没有这层耦合。
> **实现不做两级兜底**（初稿允许）：只探 `run --help` 一次。两级兜底会让「探测失败」变成
> 「探了两次」，失败原因混杂（第一次的 stderr 会被第二次覆盖），而 §5.3 要求三种失败分开报；
> 且两版 `run --help` 实测都可用，兜底只会掩盖 wrapper 这类真实配置错误。

### 4.1 必须合并两路输出（实测，2026-12-03）

两版 help 的流向**相反**，`--help` 与 `run --help` 都是：

| | stdout | stderr | exit | 含 `--standalone` |
| :-- | :-- | :-- | :-- | :-- |
| 1.19.6 `--help` | **0 字节** | 4278 字节 | 0 | 否 |
| 2.4.4 `--help` | 2367 字节 | **0 字节** | 0 | 是（2 处） |
| 1.19.6 `run --help` | **0 字节** | 2952 字节 | 0 | 否 |
| 2.4.4 `run --help` | 1999 字节 | **0 字节** | 0 | 是 |

（1.x `run --help` 的 2952 字节，正是 §5.5 里「撞未知 flag」时打的那份帮助 —— 同一个文本。）

⇒ 只读 stdout（例如直接用 `execFileSync(bin, ["--help"])` 的返回值）在 1.x 上拿到空串。
后果分两种读法，**至少坏一种**：

- 按 §7「空串 → `null`」⇒ `auto` 判定失败 ⇒ **今天所有 1.x 用户升级后默认失败**，正好违反 §7 最后一条回归承诺；
- 按下面这行「非命中 → `v1`」⇒ 这次侥幸对了（v1 恰是正确答案），但下一个把 help 挪到 stderr 的 2.x
  会被认成 1.x ⇒ 不加 `--standalone` ⇒ 静默烧 token（§5.1 自己认定的最危险方向）。

所以合并不是「稳妥起见」，是**两种读法各自都会坏**的唯一交叠解。

```ts
const merged = `${stdout}\n${stderr}`;
```

### 4.2 纯函数：三态契约要能真的返回 `null`

```ts
export function detectStandaloneSupport(helpText: string): "v2" | "v1" | null {
  if (helpText.trim() === "") return null;                     // 没拿到任何 help ⇒ 不知道
  return /(^|\s)--standalone(?:[=\s,]|$)/m.test(helpText) ? "v2" : "v1";
}
```

三条约束：

- **空串/纯空白 → `null`**，不能被 `? :` 吞成 `"v1"`（否则 `null` 这个返回态永远不可达，§7 的用例恒红）。
- **非空但不含该 flag → `v1`**。「垃圾字符串」与「合法的 1.x help」在文本层面无法区分，不能要求
  「垃圾 → null」—— 那是给不出来的一态。
- 匹配按 **token 边界**而非空白边界：`(?:[=\s,]|$)`。原写法 `(\s|$)` 对 `--standalone, -S`、
  `--standalone=<bool>`、`--standalone=false` 全部假阴性（实测），而假阴性的方向是「2.x 认成 1.x」= 最坏方向。
  仍不覆盖叙述式写法（`Use --standalone.` 句号结尾），但那种形态不会出现在 help 的 FLAGS 段。

### 4.3 其它约束

- 只看 help，**不执行任务**，无 stdout 污染。
- ⚠️ **但探测不是零副作用**（第三轮实测）：2.x 的 `--help` / `run --help` 会往**全局共享日志**
  `~/.local/share/opencode/log/opencode.log` 追加一行
  `message="cli starting" version=2.4.4 args="[\"run\",\"--help\"]" role=cli`（实测 +752B / 3 次调用）。
  已核：**不碰 DB**（mtime 不变）、**不拉起共享 service**（`service status`=stopped、无残留进程），
  且这行是 INFO、**不含 session** ⇒ 不会误触 `watchExternalErrors`（它要 `level=ERROR` +
  `message="stream error"` + session 命中，三条都不匹配）。
  ⇒ 文档措辞不要写「无副作用」；要说「不碰 DB、不起 service，但会往 opencode 全局日志写一行」。
- **只在 executor=opencode 时探测**：profile 用 claude 时不该去探 opencode 的 bin
  （既浪费一次进程启动，也可能探到一个不存在的路径而误判失败）。
- 成本：一次进程启动（实测 1.x ≈ 0.25–0.29s、2.x ≈ 0.05s）。相对一次真实 run（2.8–4.0 s）可忽略，但**必须缓存**。
- 缓存键：`realpath(bin)` —— 不同软链指向同一二进制时不重复探测。
  ⚠️ **裸命令名 / 相对路径必须按 spawn 的同一套条件解析，否则探到的不是将被 spawn 的那个**（第三轮实测）：
  `runner.ts:361` 是 `spawn(executorCfg.bin, argv, { cwd: task.project_path, env: agentEnv })` ——
  **相对路径 bin 按 `task.project_path` 解析**（实测：`spawn("./x.sh", [], {cwd:"/tmp/v3b"})` 执行的是
  `/tmp/v3b/x.sh`），而 `resolveBinPath`（`src/config.ts:323-333`）按 **runner 自己的 cwd + `process.env.PATH`** 解析。
  两者可能指向不同文件，甚至「探得到、spawn 不到」。
  ⇒ **探测与 spawn 必须同构**：用**同一个 bin 字符串**、`cwd: task.project_path`、`env: agentEnv`
  去 spawn `run --help`；缓存键取这样解析出来的 `realpath`。
  ⚠️ **但 env 里的模型占位符不必解析**（2026-12-04 实测）：`run --help` 不读配置 —— 1.19.6 与 2.4.4
  在三种 `OPENCODE_CONFIG_CONTENT`（正常 / `{model:zen-free}` / 不存在的 `{env:VAR}`）下，
  help 输出逐字节相同、exit 0。而 `resolveZenFreeEnv` **无缓存**（每次都是一次最长 5s 的网络往返）
  ⇒ 探测前解析它纯属白付。同构的真实内容只有 **bin / cwd / PATH**（PATH 决定裸命令名解析到哪个二进制）。
  `{env:VAR}` 缺失仍会让 `buildAgentEnv` 抛 —— 那是配置错误，runner 必须**落任务终态**（`failed`）
  而不是冒泡到 `main().catch` 的 `process.exit(1)`（否则任务停在 `running`，评审 F5）。
  **实现不做 bin 预解析**（初稿写的是「解析失败即视为探测失败」）：同构 spawn 已经保证
  「探到的就是将被 spawn 的」，预解析只会引入第二种失败态（`resolveBinPath` 与 spawn 的解析条件
  本来就不一致）。缓存键 = `realpath(按 cwd 解析后的 bin)`，解析不到就回落 `cwd::bin` 原样做键。
  ⚠️ **2026-12-03 实测补记**：相对路径 bin 在今天**过不了 config 校验**
  （`collectConfigIssues` → `resolveBinPath` 按进程 cwd 判，`bin/opencode` 在 server cwd 下不存在即 error），
  所以「相对 bin 的同构」暂时是不可达分支；同构改由「探测 cwd = `task.project_path`」这条判据守住
  （集成测试：bin 只在 cwd 有标记文件时才报 2.x）。是否直接拒相对路径 bin 仍见 §9.6。
- 失效：进程内缓存即可（agent-ex 每个任务一个新 runner 进程，天然重探 ⇔ 升级后自动生效）。
  **决策发生在 runner，MCP server 不构造 argv 也不调用 `probeCompat`** ⇒ 不需要 mtime 失效
  （将来若把决策前移到 server 再补）。
- 模块归属：探测**持子进程**，不能并入 `opencode-runtime.ts` ——
  doctor 静态依赖它，而 `AGENTS.md` 的 Project layout 段（`AGENTS.md:40`）要求那里零 `child_process`，
  且有测试钉住（`tests/bootstrap.test.ts` 的「opencode-runtime.ts 不碰 child_process」）。
  （AGENTS.md **硬约束 7** 管的是另一件事：`server.ts` 顶层 import 必须「每个分支都用且便宜」——
  别把这条当「零 child_process」的出处引。）
  落点建议：独立 `src/opencode-compat.ts`，只在 `runner.ts` 动态 import；`doctor.ts` 若要用，同样动态 import。
- **纯函数与持进程模块要分开**：§4 的 `resolveExtraFlags` / `buildResolvedArgv`（argv 落点，见 §6.4）
  必须落在 `src/executors/opencode.ts`（纯函数、零 `child_process`），
  **不要**放进 `src/opencode-compat.ts` —— 那个模块持子进程，被 executor 静态 import 会把
  `child_process` 拖进 executor 的依赖链。
- Windows：`bin` 可能是 `.cmd`，`spawn("opencode.cmd", ...)` 会 ENOENT/EINVAL，
  需按 `bootstrap.ts` 的 `resolveNpm` 同法用 `ComSpec /d /s /c` 包装（未实测，标 ❓）。


## 5. 判定矩阵与失败语义

前提：**只有 `compat=auto` 才探测**。`v1` / `v2` 是用户的显式决策，直接采用、跳过探测
（因此不存在「显式 + 探测失败」这一态——见 §5.2）。

| `compat` | 探测结果 | 实际版本 | 行为 |
| :-- | :-- | :-- | :-- |
| `auto` | v2 能力 | 2.x | 加 `--standalone` ✅ |
| `auto` | v1 能力 | 1.x | 不加 ✅ |
| `auto` | **失败**（spawn 失败/超时/非 0/空输出） | ? | **任务落 `failed`**，错误带 bin 路径与 stderr 尾部（§5.3） |
| `auto` | v1 能力（**误判**） | 2.x | 不加 ⇒ 挂共享 service ⇒ **静默烧 token / cancel 失效**（最坏；靠 §4.2 的 token 匹配把概率压到最低） |
| `auto` | v2 能力（**误判**） | 1.x | 加 ⇒ 1.x exit 1 ⇒ 响亮失败（可接受；错误文案**自带旗标上下文** `--standalone`，不是 CLI 原文——见 §5.5.1） |
| `v1` | （不探测） | 1.x | 不加 ✅ |
| `v1` | （不探测） | 2.x | 不加。**没有版本冲突告警**（没探测就没有冲突可报，§5.4）⇒ 这一格**没有任何保护**，风险只能靠文档与默认 `auto` 兜底 |
| `v2` | （不探测） | 2.x | 加 `--standalone` ✅ |
| `v2` | （不探测） | 1.x | 加 ⇒ 1.x exit 1 → 响亮失败（错误自带旗标上下文，实测见 §5.5 / §5.5.1） |

后两行的「实际版本」不会被校验——显式 `compat` 的意义就是不校验。所以 `v2` 那格的保护
来自「失败要响亮」，而 `v1` 那格**没有保护**（§5.4 解释了为什么不能既「不探测」又「报冲突」）。

### 5.1 探测失败为什么不能「按 v2 处理」

上一版调研曾建议「探测失败按 v2 处理，因为把 v1 当 v2 是响亮失败」。
这个论证只在「探测一定能区分」时成立；而探测失败恰恰意味着我们**不知道**自己面对的是谁：

- 猜 v1（不加 flag）：若实际是 2.x ⇒ 挂共享 service、env 不生效、cancel 杀不掉 —— **静默烧 token**；
- 猜 v2（加 flag）：若实际是 1.x ⇒ exit 1 —— 响亮，但任务白跑。

两个方向都不好，而 `bin --help` 都跑不出来**本身就是配置错误**（bin 不存在的软链、权限、损坏）。
正确做法是把不确定性冒泡给用户：fail fast，别替他押注。

### 5.2 显式 `compat` 不探测

`v1` / `v2` 是用户的决策，不该被一个 `--help` 的成败否决——它存在的意义就是「探测失灵时的逃生舱」，
如果探测失败能把它拦下来，它就不再是逃生舱。所以：

```ts
// resolveCompat 内部（§4）
if (compat !== "auto") return { verdict: compat, source };   // 显式值原样采用，不 spawn、不校验
const r = await probeCompat(bin);
return { verdict: r.verdict, source: "auto" };
```

即使 `v2` 指向的是 1.x，也不在探测阶段拦（§5 矩阵最后一行：靠 exit 1 响亮失败）。
这样矩阵闭合，且「显式 + 探测失败」这一格在语义上不存在。

### 5.3 探测失败必须落任务终态，不能 `process.exit`

`runner.ts` 是先认领再工作：`claimToRunning`（:299）在 `buildCommand`（:356）之前，
而顶层兜底是 `main().catch(... => { await terminateAgentTree(); process.exit(1); })`（:745-749），
**不调用 `finalize`**。所以「抛错 / 直接退」会让任务永远停在 `running` ——
正是仓库反复修的「没人知道它没了」故障形态。

失败路径必须写成任务级失败：

```ts
// probeCompat 返回 { verdict: null, stderr } —— stderr 就在返回里（§4），不要另找
finalize(store, task, "failed", {
  error:
    `opencode compat probe failed for bin "${bin}": ${probe.stderr.trim() || "(no stderr)"}` +
    ` — 无法判断这个 bin 是否支持 --standalone。` +
    ` 若它确实不支持，显式指定可跳过探测：` +
    ` AGENT_EX_OPENCODE_COMPAT=v1（或 v2），或 agent-ex config set executors.opencode.compat v1`,
}, cfg);
void exitAfterNotify(store, task);   // 等终态卡落地再退
return;                              // 不进入 spawn
```

⚠️ 这也是 D3「fail fast」的真实代价：它把「配置坏了」变成「任务失败」，
所以文案必须带 **bin 路径 + stderr 尾部 + 逃生口令**，否则用户只会看到一条没有指向的失败。

⚠️ 探测发生在 spawn **之前**、重试循环**之外**：探测失败**不重试**（重试只会再失败一次），
直接落 `failed`。这一条要写进实现：别把 probe 塞进 `runAgent` 的 attempt 循环里。

⚠️ **三种失败要分开报**（第三轮补）—— 用户的下一步动作完全不同，别合成一句「probe failed」：

| 失败 | 含义 | 文案要给的线索 |
| :-- | :-- | :-- |
| spawn 失败（ENOENT / EACCES） | bin 根本跑不起来 | bin 路径 + 原始 errno（多半是配置问题，去 `config set executors.opencode.bin`） |
| 超时 | bin 能起但太慢（冷启动 / 慢盘 / 网络盘 / 182MB 二进制首次 mmap） | 实际超时值 + `AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS` 可调 |
| 非 0 退出 / 输出为空 | 跑起来了但不认 `run --help`（wrapper 只转发 `run`、损坏、被 shim 吞掉） | stderr 尾部 + 逃生口令（显式 `v1`/`v2` 可跳过探测） |

### 5.4 显式 `compat` 的「版本冲突告警」：本文**不做** —— 理由与替代

原设想（第一轮评审 P1-5）：`v1` 撞 2.x 是 §5.1 认定的最危险方向，
所以要发一条用户可见的 warning（写进任务 `result` 摘要，或走 `pushQuotaWarning` 同款飞书卡）。

但 §5.2 定了「显式 compat 不 spawn、不校验」。**不探测 ⇒ 没有冲突可报**：
要报「你的 v1 其实撞上了 2.x」，就得探一次；而那次探测一旦失败，逃生舱名存实亡
（§5.2 的立论）。两条路只能选一条，本 spec 选「不探测」——**逃生舱必须永远可用**。

⇒ 落点：

| 方向 | 保护 | 落点 |
| :-- | :-- | :-- |
| `compat=v2` 撞 1.x | 响亮失败 | CLI exit 1 + 错误自带旗标上下文（§5.5.1） |
| `compat=v1` 撞 2.x | **没有保护** | 只能靠：① 默认值是 `auto`（会探测，不会撞）；② 文档写清三条后果 |

⚠️ 所以「`compat=v1` 在 2.x 上会发生什么」必须**逐条写进用户文档**
（`docs/user-guide/configuration.md` 的字段表 + README×2 的 compat 说明）：
挂共享 server、worker env 不生效、cancel/timeout 杀不掉任务。
这不是「代码能兜住」的东西，是用户显式选择的后果，必须写明。

若将来确实要这类告警，正确做法是**另开一条 best-effort 告警通道**
（探测只用于告警、失败不阻断、不影响行为），而不是把 §5.2 改成「显式也探测」。本版不做。

### 5.5 「1.x 加 `--standalone` → 响亮失败」的实测依据

```text
$ opencode run --standalone --format json </dev/null >out 2>err; echo $?
exit=1   stdout 0 字节   stderr 2952 字节
stderr 首行: "opencode run [message..]"
```

走 stderr、非 0 退出 ⇒ `runner.ts` 收进 `stderrTail`（:529-533）、`close` 拿 `code=1`（:535-548）、
非瞬时错误直接 break（:572-580）→ `failed`（:612-618；本例落在 :617 的 `code!==0` 分支）。
**不是**「成功但无输出」。

#### 5.5.1 ⚠️ 但「响亮」不等于「可诊断」：stderrTail 会把关键信息截掉

`stderrTail` 只留**末 2048 字节**（:531），而这份帮助有 2952 字节 ⇒ **首行被截掉**。实测：

```text
stderr 全文 2952B，首行 = "opencode run [message..]"
取末 2048B 后：
  含 "opencode run" ?  false
  含 "Usage"          ?  false
  新首行 = "   session id to continue    [string]"
  新内容 = --fork / --model / --agent / --format / --file / --title / --attach / --port / --thinking / --auto …
```

⇒ 落进任务 `error` 的那段，是**选项列表的中段残片**，既没有 "opencode run"，也没有任何
"unknown option / invalid argument" 字样 —— 因为 **1.x 的 stderr 全文里根本没有这类措辞**
（它只是打帮助 + exit 1）。

两个直接后果：

1. **§7 的断言不能写「error 含 `opencode run`」** —— 那是被截掉的那一头，按真实行为必红。
2. **可诊断性只能由 runner 自己提供**：runner 知道「我刚追加了 `--standalone`」，
   所以错误文案要**自带旗标上下文**：

```ts
// compat=v2（或 auto 探到 v2）撞 1.x：CLI 打帮助 + exit 1，stderrTail 只剩末 2048B（首行已截）
finalize(store, task, "failed", {
  error:
    `opencode exited ${code} after "--standalone" was appended — this bin may be 1.x, which rejects it` +
    ` (set AGENT_EX_OPENCODE_COMPAT=v1 / agent-ex config set executors.opencode.compat v1 to skip probing)` +
    `: ${stderrTail}`,
}, cfg);
```

⇒ 断言改成「`error` 含 `--standalone`」（runner 自带的那段），**不要**断言 CLI 原文。

> 完整的 CLI 原文（含被截掉的首行 `opencode run [message..]`）**在任务日志里**：
> `runner.ts:532` 把 stderr 逐块全量写进 `task.log_path`（不截断）。要更多细节，让用户看任务日志；
> 失败卡上只给「旗标 + 逃生口令 + 尾部」这三样就够。

## 6. 接口落点

| 层 | 形态 | 读取方 | 优先级 |
| :-- | :-- | :-- | :-- |
| env | `AGENT_EX_OPENCODE_COMPAT` | **runner 自己的 env** | 高 |
| config | `executors.opencode.compat` | 持久化 | 中 |
| ~~CLI~~ | ~~`--opencode-compat`~~ | — | **删掉，无落点**（见 §6.2） |

### 6.1 env 通道成立（已核对代码路径）

`spawn-runner.ts:52` 用 `env: { ...process.env }` 拉起 runner；server 启动时 `loadEnvFile()`
把 `$AGENT_EX_HOME/.env` 灌进 `process.env`（`server.ts:35`、`env-file.ts:33-39`）。
⇒ `AGENT_EX_OPENCODE_COMPAT` 放 `.env` 或宿主给 server 的环境里，runner 都能读到。
**不能用 profile env**：那是 `buildAgentEnv` 只注入 worker 的，runner 看不到（「配了不生效」）。
⚠️ 宿主如何把环境传给 MCP server 取决于宿主配置，未逐宿主验证。

⚠️ **env 的非法值必须 fail fast**（第三轮补）：`AGENT_EX_OPENCODE_COMPAT=1` / `V2` / `true` / 空串
都不能「静默当 auto」—— 用户会以为生效了，实际跑的是探测结果。
与 D3 一致：读到非法值 ⇒ 任务 `failed`，文案列出合法值（`auto` / `v1` / `v2`）与来源（env）。
（config 侧的非法值由 `collectConfigIssues` 报 error，见 §6.3-2。）

### 6.2 CLI 参数没有落点，删掉

runner 由 `spawnDetachedRunner` 以 `args(taskId)` 拉起（`spawn-runner.ts:9-23`），
只有 `process.argv[2]`（`runner.ts:284-286`）；MCP server 又是宿主按 stdio 起的长驻进程，
用户不会在命令行给它传 flag。要支持就得改 `runnerCommand` / `spawnDetachedRunner` / `submit`
三处透传——超出「改一个开关」的范围，不做。

### 6.3 config 字段的完整连带清单

不全会各自坏在不同地方：

1. `src/config.ts:7-10` `ExecutorConfig` 增 `compat?: "auto" | "v1" | "v2"`
   （不加类型，读 `executorCfg.compat` 直接 TS 报错）。
2. `src/config.ts` `collectConfigIssues`（:168-291）增一条：非法值 → error，fix 指向 `config set`。
   **现状它不校验未知字段**，不加这条 `compat: "v3"` 会被静默接受。
3. `src/config-cmd.ts:33-37` `WRITABLE` 增 `"executors.<name>.compat"`（照 `EXECUTOR_BIN_KEY`
   的形状加一个 `EXECUTOR_COMPAT_KEY`），`setConfigValue` 增分支只接受 `auto|v1|v2`，
   `listConfig().executors`（:125-129）回显 `compat`（缺省展示 `auto`）。
4. `tests/config-cmd.test.ts:126` 有 `Object.keys(WRITABLE).sort()` 的**精确相等**断言，必红，要同步。
5. **逐字列白名单的用户可见文本 —— 漏一处就少教用户一个入口**（都在 `config` 子命令里，
   `AGENTS.md` 的「改动连带」表要求 CLI 文案与 README 同步）：

   | 位置 | 现在印的是 |
   | :-- | :-- |
   | `src/cli.ts:109` | `config list` 末行 `Writable keys: …, executors.<name>.bin` |
   | `src/cli.ts:118` | `config set` 用法错误行的 `keys: …` |
   | `src/config-cmd.ts:171` | `Unknown key "…" — writable keys: …` 的清单 |
   | `docs/user-guide/configuration.md:78` | 「走这些命令（`WRITABLE` + `executors.<name>.bin`）」 |

   四处都要补上 `executors.<name>.compat`。
6. 文档：`config.example.json`、`docs/user-guide/configuration.md` 字段表（`executors.*` 那一段，
   :64-65 附近）、`README.md:191` 与 `docs/README.zh-CN.md:180` 的白名单逐字列表。
7. **doctor 加一条 compat 体检**（第三轮补）：doctor 动态 import 探测模块，对配置的 opencode bin
   跑一次 `probeCompat`；失败就报「你的 opencode bin 无法响应 `run --help`，任务会全部失败 ——
   设 `AGENT_EX_OPENCODE_COMPAT=v1`（或 `v2`）可跳过探测」。
   理由：探测失败今天要等**第一个任务**失败才暴露；前置到体检，用户升级后立刻知道。
   ⚠️ 这条只看「探测能不能跑」，**不要**据此推断版本（§9.4）。
8. **重跑 `init` 会丢 `compat`**（第三轮实测）：`src/init.ts:260` 直接重建
   `executors: { [name]: { bin, extra_flags } }`（硬约束 5：init 全量覆盖式）。
   ⇒ 要么让 init 保留 executor 的未知字段，要么在 configuration.md / README 的 init 说明里写明
   「重跑 init 会清掉 `compat`，需重新 `config set`」。**第一版先写文档**，别顺手改 init 的覆盖语义。

### 6.4 compat 怎么进 `buildCommand`

`Executor.buildCommand(bin, extraFlags, resumeSessionId)`（`executors/types.ts:20`）没有 compat 入参。
首选**不改签名**：决策（`standalone: boolean`）只经由 `extra_flags` 这一个既有通道进 argv ——
runner 先把 `extra_flags` 里的 `--standalone` / `--standalone=*` **剔除**，再按决策最多追加一次，
然后把结果交给 `buildCommand`。否则用户手写过 `--standalone` 时，`compat=v2` 会重复、
`compat=v1` 会被用户 flag 顶掉（1.x 仍 exit 1）。

判定式只有这一份（别在别处再写一遍）：

```ts
const standalone = compat === "v2" ? true : compat === "v1" ? false : probed === "v2";
```

> **2026-12-04 实现修订**：规范表达式原本住在 `buildResolvedArgv` 内部，而生产路径（`runner.ts`）
> 另写了一份 `decision.verdict === "v2"` ⇒ 规范那份成了**生产死代码**，测试钉住的是死代码
> （改它测试红但运行时不变，改运行时测试不红）。已改为导出纯函数
> `decideStandalone(compat, probed)`（`src/executors/opencode.ts`），
> **`buildResolvedArgv` 与 `runner.ts` 都调它**，并用结构守卫钉住「规范表达式在 `src/` 里只出现一次」。

调用链（每层只干一件事，避免 runner 与 executor 各写一份 argv）：

| 层 | 职责 | 落点 |
| :-- | :-- | :-- |
| runner | 读 compat（env → config → `auto`）· 调 `resolveCompat` · 得 `verdict` | `src/runner.ts` |
| runner | 算 `standalone`，调 `resolveExtraFlags(extraFlags, standalone)` | 见下 |
| executor | `buildCommand(bin, effectiveFlags, sessionId)` —— **签名不变** | `src/executors/opencode.ts` |
| 测试 | `buildResolvedArgv({ compat, probed, extraFlags })` 断言 argv 逐字不变 | `src/executors/opencode.ts` 导出 |

⚠️ `resolveExtraFlags` / `buildResolvedArgv` 是**纯函数**，必须落在 `src/executors/opencode.ts`
（零 `child_process`）；**不要**放进持子进程的 `src/opencode-compat.ts`（见 §4.3 的模块归属）。
非 opencode executor 传 `standalone=false`，argv 里不会出现 `--standalone`。

⚠️ **`extra_flags` 里已有 `--server` 时不能追加 `--standalone`**（第三轮实测）：2.x 两者**互斥**，
两种顺序都直接 exit 1 + stdout 错误事件：

```json
{"type":"error","error":{"type":"unknown","message":"--server and --standalone cannot be combined"}}
```

⇒ `resolveExtraFlags` 在追加前必须检查 `--server` / `--server=*`：命中就**不加** `--standalone`，
并写一条 `_runner` 事件 + 任务日志说明（「compat 判定为 v2，但 `extra_flags` 指定了 `--server`，
按用户指定的 server 跑」）。否则 compat 一落地，**所有配了 `--server` 的用户会每个任务硬失败** ——
这是引入 compat 造成的回归，必须在第一版就挡住。

同理，用户手写的 1.x 专有 flag（`--port` / `--dir` / `--attach` / `--pure` / `--command`）撞 2.x
会响亮失败 —— 不在 compat 管辖内，文档里点一句即可。

### 6.5 三条落地约束

1. ⚠️ **env 必须是 runner 侧可见**（见 §6.1）。决策发生在「构造 argv」的地方，
   override 就必须出现在同一个进程里。
2. ⚠️ **写入口是白名单**（`src/config-cmd.ts` 的 `WRITABLE` + `executors.<name>.bin`）。加
   `executors.opencode.compat` 属于接口变更，要一起改白名单并单独评审（AGENTS.md 硬约束 2）。
   不要顺手加通用点路径写入。
3. ⚠️ 探测模块不要进 `server.ts` / `opencode-runtime.ts` 顶层 import（硬约束 7：
   `server.ts` 顶层 import 必须「每个分支都用且便宜」）：只在 runner / doctor 的分支里动态 import。

## 7. 测试

原则：宁可写成会红的断言，也不要写成恒真。下面每条都标了「什么情况下会红」。

- **纯函数三态**（会红：若实现用 `? :` 吞掉 `null`）
  ```ts
  expect(detectStandaloneSupport("")).toBeNull();
  expect(detectStandaloneSupport("   \n\t")).toBeNull();
  expect(detectStandaloneSupport("no flags here")).toBe("v1");
  ```
- **正则形态表驱动**（会红：若退回 `(\s|$)` 边界）
  ```ts
  for (const s of [
    "  --standalone            Run ...",   // 2.4.4 现状
    "--standalone\nRun ...",
    "  --standalone, -S ...",              // 逗号别名
    "  --standalone=<bool> ...",           // 等号取值
    "  --standalone=false ...",            // 等号布尔
  ]) expect(detectStandaloneSupport(s)).toBe("v2");
  ```
- **探测必须合并 stderr**（会红：若只读 stdout —— 这是最该红的一条）
  ```ts
  const oc1Help = readFileSync("tests/fixtures/opencode-help-1.19.6.txt", "utf8"); // 从 stderr 导出
  const oc2Help = readFileSync("tests/fixtures/opencode-help-2.4.4.txt", "utf8"); // 从 stdout 导出
  expect(oc1Help.length).toBeGreaterThan(1000);   // 防止 fixture 导出命令写错、静默变空文件
  expect(oc2Help.length).toBeGreaterThan(1000);

  // probeCompat 返回 { verdict, stderr }（§4）—— stderr 必须在返回值里，失败文案要用它
  await expect(probeCompat({ bin: "/x", run: async () => ({ code: 0, stdout: "",  stderr: oc1Help }) }))
    .resolves.toMatchObject({ verdict: "v1" });
  await expect(probeCompat({ bin: "/y", run: async () => ({ code: 0, stdout: oc2Help, stderr: "" }) }))
    .resolves.toMatchObject({ verdict: "v2" });
  await expect(probeCompat({ bin: "/z", run: async () => ({ code: 1, stdout: "",  stderr: "boom" }) }))
    .resolves.toMatchObject({ verdict: null, stderr: "boom", reason: "exit" });   // ← stderr 不能丢
  await expect(probeCompat({ bin: "/t", run: async () => ({ code: null, stdout: "", stderr: "" }) }))
    .resolves.toMatchObject({ verdict: null, reason: "timeout" });                // 超时
  ```
  `probeCompat` 必须接受 `RunImpl` 注入（复用 `model-check.ts` 的 `defaultRunImpl` 类型），否则只能起真进程。
- **fixture 导出命令**（写进 fixture 顶部注释；**探的是 `run --help`**，§4）
  ```bash
  opencode run --help >/dev/null 2>tests/fixtures/opencode-help-1.19.6.txt   # 1.x 取 stderr（2952B）
  opencode run --help >tests/fixtures/opencode-help-2.4.4.txt 2>/dev/null   # 2.x 取 stdout（1999B）
  ```
  命名沿用现有 `opencode-events-<version>.jsonl` 的风格。
- **矩阵逐行 + 事件次数**（会红：若事件重复写、或显式 compat 也去探）
  用 `vi.fn()` 注入 logger / 写日志器，断言 `compat_probe` 事件**恰好一次**（`toHaveBeenCalledTimes(1)`），
  不是「至少一次」。显式 compat 时事件仍要写，但 `source` 是 `env` / `config`、**不得**触发任何 spawn。
- **显式 compat 不探测**（会红：若实现无条件探测）
  ```ts
  const run = vi.fn(async () => ({ verdict: "v1" as const, stderr: "" }));
  await expect(resolveCompat({ compat: "v2", source: "env", probe: run })).resolves.toMatchObject({ verdict: "v2", source: "env" });
  expect(run).not.toHaveBeenCalled();
  ```
  `resolveCompat` 的 `probe` 只在 `compat=auto` 时被调用；显式值原样采用、`source` 记 `env` / `config`。
- **缓存**：同一 realpath 只 spawn 一次、不同 realpath 各一次（注入计数 `RunImpl` 断言调用次数）。
- **回归：`auto` + 1.x 的 argv 必须逐字不变**（会红：若多加 `--standalone`）
  ```ts
  expect(buildResolvedArgv({ compat: "auto", probed: "v1", extraFlags: ["--auto"] }))
    .toEqual([bin, "run", "--format", "json", "--auto"]);
  expect(buildResolvedArgv({ compat: "auto", probed: "v1", extraFlags: ["--auto"], resumeSessionId: "ses_1" }))
    .toEqual([bin, "run", "--session", "ses_1", "--format", "json", "--auto"]);
  ```
  用 `toEqual` 而非 `toContain` —— 后者对「多加了一个 flag」不会红。
- **`compat=v2` / 探到 v2 ⇒ 恰好一个 `--standalone`**（会红：若重复追加，或没追加）
  ```ts
  expect(buildResolvedArgv({ compat: "v2", probed: "v2", extraFlags: ["--auto"] }))
    .toEqual([bin, "run", "--format", "json", "--auto", "--standalone"]);
  // 用户手写过 --standalone ⇒ 剔除后再追加，仍只有一个
  expect(buildResolvedArgv({ compat: "v2", probed: "v2", extraFlags: ["--auto", "--standalone"] }))
    .toEqual([bin, "run", "--format", "json", "--auto", "--standalone"]);
  // compat=v1 ⇒ 用户写的 --standalone 也必须被剔除（否则 1.x 仍 exit 1）
  expect(buildResolvedArgv({ compat: "v1", probed: null, extraFlags: ["--auto", "--standalone"] }))
    .toEqual([bin, "run", "--format", "json", "--auto"]);
  ```
- **失败落终态**（会红：若实现 `process.exit`）：`compat=auto` + 探测失败 ⇒ 任务状态是 `failed`、
  `error` 含 bin 路径**与逃生口令**（`AGENT_EX_OPENCODE_COMPAT=v1` / `config set executors.opencode.compat v1`），
  且**不是** `running`；探测失败**不重试**。
- **`extra_flags` 里有 `--server` ⇒ 不追加 `--standalone`**（会红：若照旧追加 —— 2.x 两者互斥，会让配了
  `--server` 的用户每个任务硬失败）
  ```ts
  expect(buildResolvedArgv({ compat: "auto", probed: "v2", extraFlags: ["--auto", "--server", "http://x"] }))
    .toEqual([bin, "run", "--format", "json", "--auto", "--server", "http://x"]);   // 没有 --standalone
  ```
- **探测与 spawn 同构**（会红：若探测的 cwd 不是 `task.project_path`）：
  bin 只在 **cwd 里存在标记文件**时才报 2.x（`help-v2.marker` 只写在项目目录），断言探到 v2
  且探测进程记录的 cwd = 项目目录。（原方案用相对 bin `bin/opencode`，实测被 config 校验直接拒 ——
  `resolveBinPath` 按进程 cwd 判 —— 见 §4.3 的实测补记。）
- **非法 env 值 fail fast**（会红：若静默当 auto）：`AGENT_EX_OPENCODE_COMPAT=V2` ⇒ 任务 `failed`，
  `error` 列出合法值 `auto` / `v1` / `v2`。
- **doctor 的 compat 体检**：`doctor` 对一个 `--help` 跑不出来的 bin 报「哪些任务会失败 + 逃生口令」，
  且**不**据此推断版本（§9.4）—— 实现用「v1 / v2 两次体检的 findings 逐字相同」钉住这一点。
  实现细节：**只有真的有 profile 用 opencode 时才探**（executor 配了但没人用 ⇒ 不会有任务失败，
  报 error 是谎报）；显式 compat 时不探、只留一条 info；`compatProbe` 可注入（doctor 不能静态
  import 探测模块，类型手写成结构类型）。
  ⚠️ **文案不能说「任务会全部失败」**（评审 F3）：doctor 只探**一个** profile 的环境
  （优先 `defaults.profile`，不是「配置顺序里第一个 opencode profile」），其它 profile 的
  `env` / `path_dirs` 不同、没探过 ⇒ 必须点名受影响的 profile，并明确「其余 profile 未探」。
  `buildAgentEnv` 抛错（`{env:VAR}` 缺失）时**不许**退回 `process.env` 探出假绿 —— 那正是任务
  失败的那个病灶，要直接报占位符问题。
- **探测的副作用边界**（集成，env-gated）：探测前后 `service status` 仍为 `stopped`、
  `opencode.db` 的 mtime 不变；`opencode.log` 允许新增 `cli starting` 行（§4.3 已核它不会误触 watcher）。
- **`compat=v2` 撞 1.x**：任务 `failed`，且
  - `error` 含 `--standalone`（**runner 自带的旗标上下文**，不是 CLI 原文 —— 见 §5.5.1：
    CLI 的首行 `opencode run [message..]` 被 `stderrTail` 的末 2048B 截掉了，**断言它必红**）；
  - 任务日志（`task.log_path`，stderr 全量逐块写入，`runner.ts:532`）里能看到 `opencode run [message..]`。
- **只在 opencode executor 下探测**（会红：若实现无条件探测）：claude profile 的任务不 spawn 任何探测进程。
- **profile 的 `{env:VAR}` 缺失 ⇒ 任务落 `failed`，不卡 `running`，且一次探测都不跑**（评审 F5）：
  `buildAgentEnv` 抛错原先会冒泡到 `main().catch` 的 `process.exit(1)`，那条路径**不 finalize**
  ⇒ 任务永远停在 `running`。两条调用点（探测前、每次 attempt 前）都走 `buildEnvOrError`：
  错误文案带缺失的变量名，探测探针日志为空，没有 `spawn` 事件。
- **结构守卫**（对齐 `tests/bootstrap.test.ts:214-243`）：`opencode-runtime.ts` / `config.ts` /
  `server.ts` 没有对探测模块的静态 import（防止 `--help` 都把 `child_process` 拖进 doctor 依赖链）；
  另外加一条：`src/executors/opencode.ts` 没有对 `src/opencode-compat.ts` 的**静态** import
  （纯函数与持进程模块必须分开，见 §4.3）。
  ⚠️ **「判定式只有一份」的守卫必须扫全 `src/`、剥注释、变量名无关**（评审 F1）：旧写法只读
  `executors/opencode.ts`、且用字面量正则匹配缩进 ⇒ 在 `runner.ts` / `doctor.ts` 里抄一份、
  或把变量名改成 `probe.verdict`，都照样绿。判据改成「除 `executors/opencode.ts` 外，`src/` 里
  不得出现 `(compat|probed|verdict) (===|!==) "v1"|"v2"`」，违规时报出**文件名**。
- **集成**：真实 1.19.6 与 2.4.4 各跑一次 read + write，断言 `files_changed` 非空
  （顺带覆盖 `input.path` 兼容）；bin 用环境变量指向，缺省跳过（`oc2` 在 temp 里会被清）。
- **cancel 后私有 server 必须消失**（集成，2.x；会红：若只靠组杀 —— 私有 server **自成进程组**
  （实测 `pgid = 自身 pid`，不在 runner 的组里），`process.kill(-rootPid, …)` 打不到它；
  今天靠 ps 快照逐点杀 + client 死后 stdio 管道断开让它自己退）：
  断言 cancel / timeout / runner 崩溃三条路径之后都不残留 `opencode.exe serve --stdio`；
  另加一条「ps 快照不可用」的降级用例（`proc-tree.ts:19` 记录过：此时只能组播，逃逸子进程会漏杀）。
  ⚠️ 这条是 compat 的**核心收益**（「加了 `--standalone` 就可 cancel」）的唯一实证，
  上线前必须跑通 —— 如果哪天上游的 serve 不再因 stdio EOF 退出，cancel 会静默失效。
- **回归（缺省环境）**：`compat=auto` 只有 1.x 时行为与今天完全一致 —— 不能因为引入探测让老用户多一次失败。
  ⚠️ 这条承诺的边界要写进发版说明：**它覆盖「标准 1.x bin」，不覆盖 wrapper** ——
  只转发 `run`、不支持 `--help` 的包装脚本会从「能跑」变成「每个任务 failed」。
  这是 D3 的既定代价，缓解手段只有两个：错误文案给逃生口令（§5.3）、发版说明点出这条行为变化。

## 8. 备选方案与否决理由

| 方案 | 否决理由 |
| :-- | :-- |
| A. 纯显式（不要探测） | 默认体验必须是「装什么都能跑」，不能要求用户先声明 |
| B. 纯探测（不加参数） | 探测失灵时无逃生舱；用户已明确要求可覆盖 |
| C. 参数写成版本号 `--opencode-version=1\|2` | 见 §3.2：维度错、会撒谎、要维护映射 |
| D. 只支持 2.x | 1.x 有存量；且 1.x 兼容的增量只是几处字段回退，成本远低于切换代价 |
| E. `--standalone=auto\|true\|false` | 把「关掉私有 server」暴露成合法配置，等于给静默故障开正门 |

## 9. 待决

1. 参数要不要也进 MCP 工具的入参（`submit`）？倾向**不进**：这是部署期/进程级属性，不是单任务属性，
   每个任务都传一遍只会让调用方多一处可能写错的地方。
2. `compat=v1` 时要不要顺带屏蔽 2.x 新 flag（`--archived` / `--worktree`）？倾向**不引入这些 flag**，
   问题自然消失（少一个需要分支的维度）。
3. 探测结果是否落进任务日志便于事后归因？**已定**：写 `_runner` 事件
   `{event:"compat_probe", bin, result, source:"auto|env|config"}` 一行，不进 DB（server 不消费它）。
   显式 compat 时同样写一行（`result` = 显式值、`source` = `env`/`config`），但**不发生任何探测**。
4. 探测结果与 `OPENCODE_CALIBRATED` / `.version` 不一致怎么办？**已定**：两者独立。
   compat 只看 `--help` 能力；`.version` / `OPENCODE_CALIBRATED` 只用来报「事件解析未校准」。
   doctor 不要互相推断（`probe` 说 v2、`.version` 是 1.19.6 不是矛盾，是「版本戳过期」或「bin 换了」）。
5. bootstrap 自举 2.x 与用户自装 1.x 并存？**已定**：按 `executors.opencode.bin` 探测，与自举版本戳无关
   （`doctor.ts:669-715` 只判以 `opencodeRuntimeDir` 开头的 bin，用户自装的 1.x 不受影响）。
6. 相对路径 bin 要不要直接在 `collectConfigIssues` 拒掉？**倾向先不拒**（可能打断现有用户），
   第一版只保证「探测与 spawn 同构」（§4.3），让探测不会探错对象；
   若要根治，拒相对路径 bin 属于**配置校验的接口变更**，要单独评审（硬约束 6）。
7. **探测结果要不要持久化缓存**（第三轮补，**第一版不做**）：把上次成功的判定按
   `realpath + mtime` 存到 `$AGENT_EX_HOME`，偶发探测失败（慢盘 / 网络盘 / 冷启动超 5s）时沿用，
   可避免「一次偶发失败 = 任务全挂」。
   不做的理由：① 引入一个新的状态文件与失效逻辑（mtime 被保留的升级场景会读到旧判定）；
   ② 与 D3「探测失败就报错、不押注」的直觉相冲突 —— 沿用旧判定本质上是在用过期证据；
   ③ 第一版已有三层缓解：超时可配（`AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS`）、三种失败分开报（§5.3）、
   doctor 体检前置（§6.3-7）。
   若上线后「偶发探测失败」真的成为高频故障，再回来做。

## 10. 没有覆盖的（明确不做）

- 2.x 的 DB 是否隔离（`XDG_DATA_HOME` 指到 `$AGENT_EX_HOME`）——`auth.json` 就在 data dir 里，
  隔离会丢凭据，需先验证 2.x 凭据存储位置。
- 全局 opencode 配置/插件是否隔离（1.x 也没隔离，等有插件真影响任务的证据再动）。
- `--archived` / `--worktree` / Code Mode 专项 / 双 executor。
- Windows 下 `.cmd` 探测（§4.3 已给做法，未实测，标 ❓）。
- **显式 compat 的版本冲突告警**（§5.4 已定不做；若将来要做，走独立的 best-effort 通道）。

## 11. 发版说明必须写进去的行为变化

用户可见的行为变化：

1. **默认行为多了一次能力探测**：opencode executor 的任务启动前会跑一次 `bin run --help`
   （约 0.05–0.29s）。探测失败 ⇒ **任务直接失败**（D3），错误里带 bin 路径、失败类型与逃生口令。
2. **新开关 `compat`（默认 `auto`）**：显式设 `v1` / `v2` 可跳过探测；
   `v1` 在 2.x 上会挂共享 server（env 不生效、cancel 杀不掉），`v2` 在 1.x 上会 exit 1
   —— 两个都是用户显式选择的后果（§5.4）。
3. **探测会往 opencode 自己的全局日志写一行**（`cli starting args=["run","--help"]`，§4.3）——
   不碰 DB、不起 service，但日志会变长一行/任务。
4. **重跑 `init` 会清掉 `compat`**（§6.3-8），需要重新 `config set`。
5. ⚠️ 特别点名一类人：**用 wrapper 包装 opencode 的用户**（只转发 `run`、不支持 `--help`）。
   他们在升级后会从「能跑」变成「每个任务 failed」。发版说明要给出解法：
   `AGENT_EX_OPENCODE_COMPAT=v1`（或 `agent-ex config set executors.opencode.compat v1`）。
6. `extra_flags` 里配了 `--server` 的用户**不受影响**（compat 检测到 `--server` 就不追加
   `--standalone`，§6.4）—— 这条要写进说明，否则他们会担心自己的配置被改坏。

## 12. 上线门槛（compat 落地 / 自举切 2.x 之前必须跑通）

compat 只解决 argv。**它单独落地会打开一条「半校准」的 2.x 路径**：任务能跑，但观测面还没跟上。
下面三条是当初列的门槛，现状各不相同（1 已完成 / 2 ✅ 2026-12-09 已用真实样本补齐 / 3 已否决）；
原先挡在 Phase 2 前的 R1、R2 两项实证也都已落地（R1 ✅ 全验、R2 ① ✅ 实测否定、② 当前不可达）：

1. **2.x 事件解析校准**：存 `tests/fixtures/opencode-events-2.4.4.jsonl` 并把 `2.4.4` 加进
   `OPENCODE_CALIBRATED`（按 `opencode-runtime.ts` 头注释的 bump 三步）。
   否则 doctor 会一直报「未校准」，而用户已经真的在跑 2.x 了。
2. **配额 / 错误识别复核** ✅ **2026-12-09 真实样本已验**：`task_mxg0dvru_5ee6f0`（免费池耗尽，跑满
   14 分钟后撞上）的 stdout 是 `{"type":"error","error":{"type":"provider.free-limit","status":429,
   "retryAfterMs":47599000,…}}`，`exit 1`、**无** 11 次退避（那条退避只属于 `provider.transport`）。
   ⚠️ 同时挖出一个解析缺陷：2.x 的状态码是**扁平的 `error.status`**，旧实现只读 `error.data.statusCode`
   ⇒ 只能靠措辞 `/usage limit/i` 兜底；已改成三处都读，并用这条真实事件加测试钉住。
   详见 [`../research/opencode-1x-vs-2x.md`](../research/opencode-1x-vs-2x.md) §4.1.1。
3. **~~外部日志 watcher 适配 2.x~~ 已否决（范围限定于已采样的失败类型）**：原判「2.x 静默挂死」在
   transport / model 不存在两类样本上不成立——2.x 的失败直接走 stdout 的 `type:"error"` 事件（`exit 1`），
   `parseEvent` 已能识别，watcher 在 2.x 上失效即可。兼容 2.x 的日志行属于重复 stdout 已有的信息，
   违反减熵。改为「用测试钉住 2.x 错误路径 + 钉住 2.x 日志行返回 null（防止有人放宽成任意
   `level=ERROR` 而误伤 1.x 的 163 条无害 ERROR）」。

另有一项**已验**、一项**部分验**：

- ~~`--standalone` 下 `--session` 续跑能否读到同一 DB~~ ✅ **已验证**（2026-12-04 真机）：
  round 2 的 argv 含 `--session ses_…`，worker 主动引用了上一轮的问题 ⇒ 上下文真的接上了。
- ~~2.x 后台脚本是否让 `run` 提前退出~~ ⚠️ **2026-12-09 实测：不提前退出**。`shell` 命令超 120 s 会转后台
  （返回 shell ID + PID + 输出文件），但 `run` 会发 `background_wait` 事件**挂在那里等**，命令做完再开新
  step（`sleep 200` 样本：本轮墙钟 203 s、`completed`、0 残留、文件写于收尾前 3 s）。代价换到了另一边
  ——**后台命令静默延长本轮墙钟，期间 stdout 零输出**，见 §12.1 R2 ①。
  2026-12-09 另三次样本：正常完成后 **无残留进程、事后 mtime 无变化**（只读 / 写 / 强制 execute）；
  `execute` 工具确实会出现在正常任务里，但**本机目录里没有写工具**（`tools.write` → `Unknown tool 'write'.`，
  `Bun`/`process` 未暴露）⇒ 它今天改不了文件，R2 的第 ② 条成因**当前不可达**，只作为「目录将来变化」的预警。

### 12.1 残留风险（风险清单 / 发版说明里保持「开着」，不要写成已关闭）

| # | 风险 | 现状与缓解 |
|---|---|---|
| R1 | ~~**2.x 真实配额耗尽未实测**~~ ✅ **2026-12-09 已取证** | 真实样本（`task_mxg0dvru_5ee6f0`）：免费池耗尽后 stdout 直接给 `type:"error"` + `error.type="provider.free-limit"` + `status:429` + `retryAfterMs≈13.2h`，`exit 1`。⇒ **观测面成立**，不需要 watcher 兜底；「首轮无输出退到 600s 看门狗」那条担忧在这条路径上不适用（失败发生在运行中，stdout 一路有输出）。遗留：① 解析器曾漏读扁平的 `error.status`（已修 + 测试钉住）；② ~~`retryAfterMs` 只到日志~~ ✅ 2026-12-10 已 surface（告警卡加「错误类型 / 状态码 / 冷却」，终态 error 追加 `[agent-ex] quota signal: …`，见 `src/quota-card.ts`）。 |
| R2 | **2.x 的 `files_changed` 可能偏小，两条独立成因** | ① ~~`run` 在后台脚本还在写时退出~~ **2026-12-09 实测否定**：`shell` 超过 120 s 会转后台（返回 shell ID + PID），但 `run` **不退出**，而是发一条 `background_wait` 事件挂在那里等，命令做完再开新 step；样本 `task_mxfrb1zw_b42d60`（`sleep 200`）本轮墙钟 203 s、`completed`、0 残留、文件写于收尾前 3 s。⇒ 真实代价反过来了：**后台命令悄悄延长本轮墙钟，且 `background_wait` 期间 stdout 零输出**，命令逼近 `timeout_sec` 时会撞本轮超时被 `killTree` 连坐（cancel 路径 2026-12-09 实测连坐成功——`late3.txt` 始终未出现、opencode 自己的 shutdown 报告 `Still pending: … opencode.exe serve`、shell 输出文件 0 字节；timeout 走同一套 `killTree(child.pid)` 但未单独跑样本，见 [`../research/opencode-1x-vs-2x.md`](../research/opencode-1x-vs-2x.md) §4.4）。② 新增的 `execute` 工具（`input.code`，见 [`../research/opencode-1x-vs-2x.md`](../research/opencode-1x-vs-2x.md) §4.2）。⚠️ **2026-12-09 实测把 ② 的严重性降级**：`execute` 的事件里带 `state.metadata.metadata.toolCalls[]`（内部 `tools.*` 调用可读，不是黑盒），且本机 Code Mode 目录 16 个工具里**没有任何读写/shell 工具**，`tools.write` 返回 `Unknown tool 'write'.`，`Bun`/`process` 均未暴露 ⇒ **今天它写不了文件，`files_changed` 不会因此失真**。暴露面仅是「上游将来把写工具放进目录 / 开启 full 模式」。届时正确修法是读 `toolCalls[*].input` 并在 `truncated` 时降级，**不是**用正则啃 `code`（早先那条「正则必假阳性」的推断已作废）。 |
| R3 | **2.x 失败时延与重试语义和 1.x 不同** | 2.x 内建 11 次退避 ≈86s 才吐终态 error；`isTransientError` 不含 `ECONNREFUSED` ⇒ 2.x 的 transport 失败不触发 runner 的 3 次重试；配额文案也不在重试列表。结果符合「额度不重试」的意图，但是**巧合而非设计**。 |
| R4 | **每轮一次探测子进程** | 缓存只在进程内有效，runner 是**每轮一进程**（续跑 `needs_input` 会新起 runner，`src/tools/submit.ts:240-246`）⇒ `auto` 下每轮付一次 `bin run --help`（超时上限 5s），多轮任务付 N 次。可接受；wrapper 用户会从「能跑」变成「每轮 failed」，需 `compat=v1`，README 与 §11 已写。 |
| R5 | **`OPENCODE_CALIBRATED` 含 `2.4.4` 但没有 src 消费点** | `opencode-runtime.ts` 已注明「doctor 提示未校准尚未实现」。它**不是**已有行为，别当成 2.x 已被 doctor 认出来。 |
| R6 | **观测面三个实现缺口（与 2.x 无关，1.x 同样存在）** | ① `log-tail.ts` 轮转只按「文件变小」判断：rename + 新建且新文件在一次轮询内 ≥ 旧 offset 时会跳字节、读半行 ⇒ 漏一条 ERROR；② `stop` 不 flush 最后半行（无换行的终态错误会丢）；③ `runner.ts` close 时 `disarmExternalError` 丢弃证据，`exit 0 + 无 result 事件 + 有 stream error` 理论上会判 `completed`。三者最坏是漏报/误报，**不会卡 `running`**，故不阻断发布；详见 [`../reviews/2026-12-09-opencode-compat-review-6.md`](../reviews/2026-12-09-opencode-compat-review-6.md) F6–F8。 |
