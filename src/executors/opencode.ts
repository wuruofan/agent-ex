import type { AgentEvent, Executor } from "./types.js";
import { isQuotaSignal } from "./quota.js";
import { tailFile } from "./log-tail.js";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * opencode executor (https://opencode.ai/docs/cli)
 *
 * 2026-10-08 用**真实样本**校准（opencode v1.18.33，`opencode run --format json --auto`）；
 * 样本即 tests/fixtures/opencode-events.jsonl（由真实 stdout 裁剪，字段结构原样保留）。
 *
 * 与 claude 的关键差异：
 * - 命令不同：opencode 用 `run`。**prompt 走 stdin**（run.ts：`const piped = !process.stdin.isTTY
 *   ? await Bun.stdin.text() : undefined`）——`run` **没有** `--prompt` 参数（那是 TUI 的），
 *   传了会直接打 help 并以 1 退出。
 * - 权限开关是 `--auto`（`--dangerously-skip-permissions` 在 v1.18.33 仍被解析，但未见于
 *   `run --help`，属未文档化兼容，不要依赖）。
 * - 输出**不是增量 token 流，而是「已完成 part」的快照**：`tool_use` 出现时已带
 *   `state.status="completed"` + 完整 output；`text` 是一整段（实测单 part 338 字符），
 *   无 pending/running 中间态。
 * - 一次 run 含**多个 step**（每个 LLM 回合一个）：`step_start → (tool_use|text)* → step_finish`；
 *   只有最后一个 step 的 `part.reason === "stop"`。
 * - **没有终态 result 对象**（claude 有）：最终结果 = 最后一段 text。
 * - 字段命名：`sessionID`（驼峰）出现在**每一行**顶层；工具入参在 `part.state.input`，
 *   文件路径字段 1.x 是 `filePath`、2.x 是 `path`（见下方 tool_use 分支）。
 * - 错误：`error.name` + `error.data.{message,statusCode,isRetryable,responseBody,metadata}`。
 *   实测样本（minimax 配额耗尽）：`{"type":"error","error":{"name":"APIError","data":{"message":
 *   "当前已达到 Token Plan 用量上限。… (2067)","statusCode":429,"isRetryable":true,…}}}` ——
 *   `statusCode` 是 **number**（不是字符串），`message` 是含平台错误码的完整长句。
 *
 * ⚠️ **不是所有错误都会走到 stdout。** 免费档额度耗尽（`Free usage limit reached.`）只写进
 * opencode 自己的日志，stdout 一行都没有、进程也不退出 ⇒ `parseEvent` 永远看不到它。
 * 这条路要另开一个观测面，见下面的 `watchExternalErrors`。
 */
export const opencodeExecutor: Executor = {
  name: "opencode",
  buildCommand(bin, extraFlags, resumeSessionId) {
    return [
      bin, "run",
      ...(resumeSessionId ? ["--session", resumeSessionId] : []),
      "--format", "json",
      ...extraFlags,
      // prompt 由 runner 写入 stdin（opencode 在 stdin 非 TTY 时读取它），不进 argv。
    ];
  },
  buildModelListCommand(bin) {
    // `opencode models`（无参）：每行一个完整 `provider/model`，无表头，exit 0。
    // ⚠️ 不要传 provider：1.x 支持、2.x 不认（2026-12-04 实测 2.4.4 上 `models <provider>` 直接失败），
    // 而两版无参输出同构（378 / 376 行，同一个 id 1:1 命中）⇒ 传参只省几行，代价是 2.x 上
    // 整条探测判成 unknown，doctor 误报「模型存活无法验证」。
    return [bin, "models"];
  },
  parseEvent(line) {
    let j: unknown;
    try { j = JSON.parse(line); } catch { return null; }
    if (typeof j !== "object" || j === null) return null;
    const o = j as Record<string, unknown>;
    const part = o.part as Record<string, unknown> | undefined;
    // sessionID 在每行顶层，也常冗余出现在 part 内；两处都取，尽早让 runner 落库。
    const sessionId = typeof o.sessionID === "string" ? o.sessionID
      : typeof part?.sessionID === "string" ? (part.sessionID as string) : undefined;
    const withSession = (ev: AgentEvent): AgentEvent => (sessionId ? { ...ev, sessionId } : ev);

    if (o.type === "text") {
      // 实测是整段快照（非增量），runner 的覆盖式 `lastAssistantText = ev.assistantText` 语义正确。
      const text = typeof part?.text === "string" ? part.text : typeof o.text === "string" ? o.text : "";
      return text ? withSession({ assistantText: text }) : (sessionId ? { sessionId } : null);
    }

    if (o.type === "tool_use") {
      const toolName = typeof part?.tool === "string" ? part.tool : typeof o.tool === "string" ? o.tool : undefined;
      if (!toolName) return sessionId ? { sessionId } : null;
      // 真实入参在 part.state.input（旧实现读 part.input，导致 file 恒为 null、files_changed 永远为空）。
      const state = part?.state as Record<string, unknown> | undefined;
      const input = (state?.input ?? part?.input ?? o.input) as Record<string, unknown> | undefined;
      // 路径字段随版本变形：1.x 是 `filePath`，2.x 把工具参数拍平成 `path`
      // （2026-12-04 实测 2.4.4：`part.state.input.path`）。只读工具的 `path` 也可能命中，
      // 但 files_changed 还有 isFileMutatingTool 一道过滤，不会把「读过的目录」写进清单。
      const file = typeof input?.filePath === "string" ? input.filePath
        : typeof input?.file_path === "string" ? input.file_path
          : typeof input?.path === "string" ? input.path
            : null;
      return withSession({ toolUse: { name: toolName, file } });
    }

    if (o.type === "error") {
      const err = o.error as Record<string, unknown> | undefined;
      const data = err?.data as Record<string, unknown> | undefined;
      const message = typeof data?.message === "string" ? data.message
        : typeof err?.message === "string" ? err.message
          : typeof o.message === "string" ? o.message : "";
      // 状态码三处都可能有：claude 系在 `error.data.statusCode`；opencode 2.x 实测是
      // **扁平的 `error.status`**（2026-12-09 free 额度耗尽样本：`"error":{"type":"provider.free-limit",
      // "status":429,…}`）⇒ 只读 data.* 会漏掉，配额识别就只能靠措辞兜底。
      const status = typeof data?.statusCode === "number" ? data.statusCode
        : typeof data?.status === "number" ? data.status
          : typeof err?.status === "number" ? err.status : undefined;
      // 2.x 的 error 是结构化的：`type`（如 `provider.free-limit`）说明「哪一类额度」，
      // `retryAfterMs` 说明「多久后恢复」（2026-12-09 免费池耗尽样本 ≈ 13.2 h）。
      // 两者都可能缺失（1.x / 非配额错误）⇒ 只在真的是数字时才带，别用 0 或 NaN 兜底。
      const kind = typeof err?.type === "string" ? err.type : undefined;
      const retryRaw = typeof err?.retryAfterMs === "number" ? err.retryAfterMs
        : typeof data?.retryAfterMs === "number" ? (data.retryAfterMs as number) : undefined;
      const retryAfterMs = typeof retryRaw === "number" && Number.isFinite(retryRaw) && retryRaw > 0 ? retryRaw : undefined;
      const ev = withSession({ result: { text: message, isError: true, subtype: "error" } });
      // 识别规则见 executors/quota.ts（claude / opencode 共用一份）。
      // ⚠️ opencode 免费档额度耗尽时的措辞是 "Free usage limit reached."（usage limit / reached），
      //    旧正则只认 "rate limit"/"exceeded" ⇒ 匹配不上 ⇒ 连告警卡都不推。
      if (isQuotaSignal(status, message)) {
        ev.quotaWarning = { status, message: message.slice(0, 400), kind, retryAfterMs };
      }
      return ev;
    }

    // step_start / step_finish / reasoning：对 runner 无有用载荷，只回传 sessionId。
    // ⚠️ step_finish **绝不能**产出 result——真实 step_finish 没有 text 字段，一旦产出
    //    `result.text = ""`，runner 的 `resultText ?? lastAssistantText` 会被空串短路
    //    （`"" ?? x === ""`），把成功任务判成 failed。判定交给「最后一段 text + exit code」。
    return sessionId ? { sessionId } : null;
  },
  // 免费档额度耗尽时 opencode 只写自己的日志（见文件头 ⚠️）。这里只负责把那行错误捞出来，
  // 不判断终态——「错误之后还有没有 stdout」由 runner 定（它看得见 stdout，我们看不见）。
  watchExternalErrors({ sessionId, onError, env }) {
    return tailFile(opencodeLogPath(env), (line) => {
      const message = parseErrorLogLine(line, sessionId);
      if (message) onError(message);
    });
  },
};

/**
 * opencode 的日志文件路径（`Global.Path.data` = `$XDG_DATA_HOME || ~/.local/share`，再加 `/opencode/log`）。
 *
 * `env` 必须是 **worker 实际拿到的环境**：profile 可以给 worker 单独设 `XDG_DATA_HOME`，
 * 那时 CLI 写的目录与 runner 自己的默认目录不同（见 Executor.watchExternalErrors 的契约）。
 */
export function opencodeLogPath(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = env.XDG_DATA_HOME || join(env.HOME || homedir(), ".local", "share");
  return join(dataHome, "opencode", "log", "opencode.log");
}

/**
 * 从 opencode 日志的一行里取出**本任务**的终态错误；不相关返回 null。
 *
 * 为什么按字段判而**不按措辞**：这套措辞换过，而且换得毫无预告——
 *  - 2026-08：`Error from provider (Console): Rate limit exceeded. Please try again later.`（8 次）
 *  - 2026-11 起：`Free usage limit reached. Free models work in OpenCode…`（19 次）
 *  - 期间还有 `The inference service is overloaded.` / `ECONNRESET` / `Endpoint is unavailable.`
 * 而且日志里同一类事件的**字段编码**也换过（2026-08 起出现结构化写法，与扁平字符串并存）：
 *  - 扁平：`error.error="AI_APICallError: Free usage limit reached…"`
 *  - 结构化：`error.error.message="Streaming response failed: [502] …" error.error.type=server_error`
 * ⇒ 只认「level=ERROR + message="stream error" + session.id 命中」，文案原样带回。
 * 措辞只在推卡片时用来判断「像不像配额」（quota.ts），绝不能拿它决定要不要报错。
 *
 * 为什么必须按 `session.id` 过滤：这份日志是**全局共享**的，并发任务的错误会交错写在同一个文件里；
 * 不按 session 过滤就会把别人的错误算到这个任务头上（跨任务污染）。
 */
export function parseErrorLogLine(line: string, sessionId: string): string | null {
  if (!line.includes("level=ERROR")) return null;
  if (!line.includes('message="stream error"')) return null;
  const sessionPattern = new RegExp(`\\bsession\\.id=${sessionId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`);
  if (!sessionPattern.test(line)) return null;

  const field = /error\.error\.message="((?:[^"\\]|\\.)*)"/.exec(line)
    ?? /error\.error="((?:[^"\\]|\\.)*)"/.exec(line);
  const raw = field?.[1]?.replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
  // 有错误事件但捞不到文案（字段编码再变一次就会这样）：仍然要报——宁可文案粗糙，
  // 也不能退回「什么都不说、等到超时」。这是本模块唯一的兜底，别删。
  return raw || "stream error (opencode log carried no error message)";
}

// ── compat 的 argv 落点（spec §6.4）────────────────────────────────────────────
// 纯函数、零 child_process：决策只经由 extra_flags 这一个既有通道进 argv，
// `Executor.buildCommand` 的签名不变。**不要**从这里 import 探测模块（它持子进程，
// 结构守卫钉住，见 tests/opencode-compat.test.ts）。

/** compat 的取值；这里**故意不 import** 探测模块的类型，避免把 child_process 拖进 executor 依赖链。 */
type CompatMode = "auto" | "v1" | "v2";

export interface ResolvedExtraFlags {
  flags: string[];
  /** 决策要加 --standalone，但 extra_flags 里已有 --server（2.x 实测两者互斥）⇒ 没加 */
  suppressedByServer: boolean;
}

const isStandaloneFlag = (f: string): boolean => f === "--standalone" || f.startsWith("--standalone=");
const isServerFlag = (f: string): boolean => f === "--server" || f.startsWith("--server=");

/**
 * 有效 extra flags：先**剔除**用户手写的 `--standalone` / `--standalone=*`（1.x 不认任何形式，
 * 留着必然 exit 1），再按决策最多追加一次。
 *
 * `--server` 例外：2.x 实测 `--server` 与 `--standalone` **互斥**（`cannot be combined`），
 * 所以 extra_flags 里已经指定 server 时不追加 —— 否则 compat 一落地，配了 `--server` 的用户
 * 会每个任务硬失败（这是引入 compat 造成的回归，必须在第一版挡住）。
 */
export function resolveExtraFlags(extraFlags: string[], standalone: boolean): ResolvedExtraFlags {
  const flags = extraFlags.filter((f) => !isStandaloneFlag(f));
  if (!standalone) return { flags, suppressedByServer: false };
  if (extraFlags.some(isServerFlag)) return { flags, suppressedByServer: true };
  return { flags: [...flags, "--standalone"], suppressedByServer: false };
}

/**
 * **判定式只有这一份**（spec §6.4）：compat → 要不要追加 `--standalone`。
 *
 * 为什么提成独立函数（而不是只写在 `buildResolvedArgv` 里）：
 * 生产路径（`runner.ts`）与测试用的 `buildResolvedArgv` 都必须用**同一个**表达式。
 * 之前规范表达式住在 `buildResolvedArgv` 内部、而生产路径另写了一份 `verdict === "v2"`
 * ⇒ 规范那份成了生产死代码，测试钉住的是死代码（改它测试会红但运行时不变；改运行时测试不会红）。
 * 这条函数是唯一的真相源，`tests/executors-opencode.test.ts` 用结构守卫钉住「只出现一次」。
 */
export function decideStandalone(compat: CompatMode, probed: "v1" | "v2" | null): boolean {
  return compat === "v2" ? true : compat === "v1" ? false : probed === "v2";
}

/**
 * opencode 的最终 argv（= `buildCommand(bin, resolveExtraFlags(...), sessionId)`）。
 *
 * 判定式见 `decideStandalone`（只有这一份）：显式值不看探测结果（§5.2 的逃生舱语义）；
 * `auto` 才用探测。
 */
export function buildResolvedArgv(input: {
  bin: string;
  compat: CompatMode;
  probed: "v1" | "v2" | null;
  extraFlags: string[];
  resumeSessionId?: string;
}): string[] {
  const standalone = decideStandalone(input.compat, input.probed);
  return opencodeExecutor.buildCommand(input.bin, resolveExtraFlags(input.extraFlags, standalone).flags, input.resumeSessionId);
}
