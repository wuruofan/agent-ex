/**
 * 从**已经跑过的任务日志**里，找 opencode 事件格式漂移的实证。
 *
 * 为什么不是「看版本号」：版本只说明「这个版本我们没拿真样本比对过」，说不出「现在真的坏了」。
 * 而日志里存着原始事件行，可以拿生产用的同一个 `parseEvent` 回放 —— 如果某次工具调用
 * 明明带着绝对路径参数、解析器却一个字都没取到，那就是漂移，且**它的表现仅仅是报告里
 * 少几行工具明细**（`parseEvent` 遇到不认识的结构返回 null，不报错、不失败）。
 *
 * 所以 doctor 里两条检查是互补的：版本号覆盖「刚升级、还没跑过任务」这段空窗，
 * 日志审计覆盖「已经跑过、且真的解析不出来」这种有实证的情况。
 *
 * 边界（别把它当成万能检测）：
 * - 只审计 **opencode** executor 的日志（按 `_runner` 的 spawn argv[0] 判断）；
 * - 只认「参数里有绝对路径、但我们没读」这一种漂移 —— 字段改名是最典型的形态
 *   （1.x `filePath` → 2.x `input.path` 就是这么坏的），但纯文本格式变化、事件类型改名都抓不到；
 * - shell 类工具的 `workdir` / `command` 天然是路径样字符串，必须排除，否则全是误报
 *   （2026-12-11 用本机 176 个日志 / 6531 个 tool_use 事件实测过：不排除会报 1566 条假阳性）。
 *
 * 纯文本进、统计出：不碰 fs、不起子进程。文件遍历在 `scanTaskLogs`（只用 fs），
 * 由 doctor 调用 —— doctor 的静态依赖链里不能多出 `child_process`。
 */
import { openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { opencodeExecutor } from "./executors/opencode.js";

/**
 * 本来就不产出「被改动的文件」的工具。它们参数里的路径样字符串是工作目录或命令行，
 * 不是文件 ⇒ 解析器取不到 file 是**正确行为**，不能算漂移。
 *
 * 名单按实测补齐（本机日志里出现过 bash / shell / execute 三种写法）。
 */
const SHELL_TOOLS: ReadonlySet<string> = new Set([
  "shell", "bash", "sh", "zsh", "terminal", "exec", "execute", "spawn",
]);

/** 目录类参数名：即使出现在别的工具上，也不代表「这个文件被改了」。 */
const CWD_FIELDS: ReadonlySet<string> = new Set(["workdir", "cwd", "dir", "directory", "chdir"]);

/** 「像绝对路径」：以 `/` 或 `~/` 开头。相对路径不判 —— 信息量太低，误报率高。 */
const PATH_LIKE = /^(?:\/|~\/)/;

/** 一条漂移的聚合样本。 */
export interface DriftSample {
  /** 工具名，如 `read` */
  tool: string;
  /** 参数里那个像绝对路径、但解析器没读的字段名，如 `filePath` */
  field: string;
  /** 该组合出现的次数 */
  count: number;
  /** 产出这条日志的 bin（spawn 的 argv[0]）；认不出来时为空串 */
  bin: string;
}

export interface LogAudit {
  /** 实际审计过的 opencode 日志数 */
  logs: number;
  /** 因为不是 opencode executor 而跳过的日志数 */
  skippedLogs: number;
  /** 看到的 tool_use 事件总数 */
  toolUseEvents: number;
  /** 成功取到文件路径的 tool_use 事件数 */
  resolvedFiles: number;
  /** 疑似漂移，按 (tool, field, bin) 聚合、按次数降序 */
  drifts: DriftSample[];
  /** 这些日志分别来自哪些 bin（去重、保持出现顺序） */
  bins: string[];
}

export function emptyAudit(): LogAudit {
  return { logs: 0, skippedLogs: 0, toolUseEvents: 0, resolvedFiles: 0, drifts: [], bins: [] };
}

/** 从一轮日志里翻出 spawn 的 bin（多轮任务取第一轮的；认不出返回 null）。 */
function detectBin(lines: string[]): string | null {
  for (const line of lines) {
    // 便宜的前置过滤：绝大多数行不含这个子串，省掉 JSON.parse
    if (!line.includes("_runner")) continue;
    let d: unknown;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const o = d as { type?: unknown; event?: unknown; argv?: unknown };
    if (o?.type !== "_runner" || o.event !== "spawn") continue;
    if (Array.isArray(o.argv) && typeof o.argv[0] === "string" && o.argv[0] !== "") return o.argv[0];
  }
  return null;
}

/** `…/node_modules/.bin/opencode` → true；`…/claude` → false。 */
export function isOpencodeBin(bin: string): boolean {
  const base = bin.split(/[/\\]/).pop() ?? "";
  return /^opencode(\.exe|\.cmd)?$/.test(base);
}

/** 把一条日志并入统计（同一个 acc 可反复喂，便于流式读大文件）。 */
export function auditLogText(text: string, acc: LogAudit = emptyAudit()): LogAudit {
  const lines = text.split("\n");
  const bin = detectBin(lines);
  if (bin === null || !isOpencodeBin(bin)) {
    acc.skippedLogs++;
    return acc;
  }
  acc.logs++;
  if (!acc.bins.includes(bin)) acc.bins.push(bin);

  const byKey = new Map<string, DriftSample>();
  for (const d of acc.drifts) byKey.set(`${d.tool}\u0000${d.field}\u0000${d.bin}`, d);

  for (const line of lines) {
    if (!line.includes('"tool_use"')) continue;
    let raw: { type?: unknown; part?: Record<string, unknown> };
    try {
      raw = JSON.parse(line) as typeof raw;
    } catch {
      continue;
    }
    if (raw?.type !== "tool_use") continue;
    acc.toolUseEvents++;

    const ev = opencodeExecutor.parseEvent(line);
    if (!ev?.toolUse) continue; // 解析不出工具名 = 另一种漂移，本模块不判（见文件头边界）
    if (ev.toolUse.file !== null) {
      acc.resolvedFiles++;
      continue;
    }
    const tool = ev.toolUse.name;
    if (SHELL_TOOLS.has(tool)) continue;

    const state = raw.part?.state as Record<string, unknown> | undefined;
    const input = (state?.input ?? raw.part?.input ?? (raw as { input?: unknown }).input) as
      | Record<string, unknown>
      | undefined;
    if (!input || typeof input !== "object") continue;
    const hit = Object.entries(input).find(
      ([k, v]) => !CWD_FIELDS.has(k) && typeof v === "string" && PATH_LIKE.test(v),
    );
    if (!hit) continue; // 没有路径可提取 ⇒ 不是漂移（如 todowrite / webfetch）

    const key = `${tool}\u0000${hit[0]}\u0000${bin}`;
    const cur = byKey.get(key);
    if (cur) cur.count++;
    else {
      const sample: DriftSample = { tool, field: hit[0], count: 1, bin };
      byKey.set(key, sample);
      acc.drifts.push(sample);
    }
  }

  acc.drifts.sort((a, b) => b.count - a.count);
  return acc;
}

/**
 * 读最近的 N 个任务日志。
 *
 * 只读文件头：单个日志上限 `maxBytesPerLog`（默认 1 MiB）。日志是逐行追加的，
 * 截断只会切断最后一行（解析失败即跳过），不影响前面的统计。
 */
export function readRecentTaskLogs(
  dir: string,
  opts: { maxLogs?: number; maxBytesPerLog?: number } = {},
): string[] {
  const maxLogs = opts.maxLogs ?? 20;
  const maxBytes = opts.maxBytesPerLog ?? 1024 * 1024;
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return []; // 还没跑过任务 / 目录不存在
  }
  const stats = names
    .map((n) => {
      const full = join(dir, n);
      try {
        return { full, mtime: statSync(full).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((x): x is { full: string; mtime: number } => x !== null)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxLogs);

  const out: string[] = [];
  for (const s of stats) {
    try {
      const fd = openSync(s.full, "r");
      try {
        const buf = Buffer.alloc(maxBytes);
        const n = readSync(fd, buf, 0, maxBytes, 0);
        out.push(buf.subarray(0, n).toString("utf8"));
      } finally {
        closeSync(fd);
      }
    } catch {
      // 单个日志读不了不该让整次体检失败
    }
  }
  return out;
}

/** 遍历 + 审计（doctor 的入口）。 */
export function scanTaskLogs(
  dir: string,
  opts: { maxLogs?: number; maxBytesPerLog?: number } = {},
): LogAudit {
  const acc = emptyAudit();
  for (const text of readRecentTaskLogs(dir, opts)) auditLogText(text, acc);
  return acc;
}
