/**
 * `agent-ex doctor` —— 体检：把"通知到底通不通"这个问题的证据聚合成一句结论。
 *
 * 为什么需要它：2026-10-13 → 10-15 连续 23 个任务零通知，而**证据早就存在**，
 * 只是散在三个地方没人看：
 *   - `tasks.db` 的 `notify_failed`：布尔值，只知道"失败了"，分不清是关键词拒收还是网络不通；
 *   - runner 日志 `logs/runner-*.log`：`[notifier] feishu rejected: code=19024` —— 唯一能定位病因的证据面，
 *     但要手工翻 N 个文件；
 *   - `config.json` 的 `notify.dry_run`：最常见的原因，一眼可见但没人去看。
 *
 * doctor 的价值就在"聚合"：一次调用给出结论 + 病因 + 修复命令。
 *
 * ⚠️ 关键词闸门匹配的是**整张卡片**（不是那行小字），所以 worker 报告正文里偶然出现产品名
 * 就能过闸 —— 配置错了也可能长期"看起来正常"。因此验证必须用正文干净的自检卡（--send）。
 */
import { readdirSync, readFileSync, writeFileSync, existsSync, chmodSync, statSync } from "node:fs";
import { join, dirname, sep } from "node:path";
import { homedir } from "node:os";
import { agentExHome, logsDir } from "./paths.js";
import { BRAND } from "./brand.js";
import {
  resolveEnvPlaceholders,
  resolveBinPath,
  validateConfig,
  collectConfigIssues,
  isStructurallyFree,
  type Config,
  type ConfigIssueCode,
} from "./config.js";
import { buildFeishuCard, sendFeishuCard } from "./notifier.js";
import { extractModelRef, checkModelLiveness, type RunImpl } from "./model-check.js";
import { collectSkillIssues } from "./skill.js";
import { workerPathDirs, which, TOOLCHAIN_BINS, buildAgentEnv } from "./agent-env.js";
import {
  OPENCODE_VERSION,
  OPENCODE_CALIBRATED,
  opencodeRuntimeDir,
  opencodeBinPath,
  readOpencodeRuntimeVersion,
} from "./opencode-runtime.js";
// 纯文本审计（不持 child_process）。文件遍历只用 fs，doctor 的静态依赖链可以承担。
import { scanTaskLogs } from "./opencode-audit.js";

export type Severity = "error" | "warn" | "info" | "ok";

export interface Finding {
  severity: Severity;
  /** 短标题，如 "通知不会投递"。 */
  title: string;
  /** 具体证据（配置值、错误码、日志片段）。 */
  detail: string;
  /** 可执行的修复命令（给用户 copy-paste）。 */
  fix?: string;
  /** --fix 能否自动修（true 时 doctor --fix 会尝试）。 */
  fixable?: boolean;
}

export interface DoctorReport {
  ok: boolean;
  /** 一句话结论。 */
  summary: string;
  findings: Finding[];
  /** 扫到的通知失败统计（来自 runner 日志）。 */
  notify_failures?: NotifyFailureStats;
}

/**
 * 从 runner 日志里聚合通知失败证据。
 *
 * ⚠️ **两个桶，两种口径**（2026-11-17 修）：
 * - **任务级**（`logs_with_rejects` / `by_code` / `recent`）：**终态卡**被拒收。
 *   DB 里这些任务会被标 `notify_failed` ⇒ 这一桶与 DB 同口径。
 * - **提示级**（`advisory_logs` / `advisory_by_code`）：**配额告警卡**被拒收。
 *   那张卡不写 `notify_failed`（它是早期提示信号，不是"任务已终态"的账）
 *   ⇒ 混进任务级就是 doctor 与 DB 互相打脸。
 *
 * 分桶靠日志行末尾的 `card=<label>`（见 notifier.ts 的 NotifyOptions.label）。
 * **老日志没有标签 ⇒ 一律算任务级**（保守：宁可多报，也不把没标过的证据悄悄降级）。
 */
export interface NotifyFailureStats {
  /** 含**任务级** reject 记录的 runner 日志数（终态卡被拒收）。只统计近 `NOTIFY_HISTORY_DAYS` 天。 */
  logs_with_rejects: number;
  /** 任务级：按 code 聚合的次数。 */
  by_code: Record<string, number>;
  /** 任务级：最近的失败样本（task id + code + msg）。 */
  recent: Array<{ task_id: string; code: string; msg: string }>;
  /** 含**提示级** reject 记录的 runner 日志数（配额告警卡被拒收）。只统计近 `NOTIFY_HISTORY_DAYS` 天。 */
  advisory_logs: number;
  /** 提示级：按 code 聚合的次数。 */
  advisory_by_code: Record<string, number>;
}

/**
 * 飞书 webhook 错误的含义与处置。
 *
 * ⚠️ `19001` 是 2026-10-16 扫真实 runner 日志时发现的（README 此前没有这张码）：
 * "incoming webhook access token invalid" —— webhook 地址本身失效了（机器人被删/重建/地址轮换）。
 * 它与 `19024`（关键词不匹配）的修法**完全不同**：19024 改关键词，19001 必须换 webhook 地址。
 * 混为一谈会导致"改了关键词还是不通"，白折腾。
 */
export const FEISHU_ERRORS: Record<string, { meaning: string; fix: string }> = {
  "19024": { meaning: "keyword check failed (the card does not contain the keyword registered on the bot)", fix: 'make notify.keyword match the bot\'s "Security settings -> Custom keywords"' },
  "19021": { meaning: 'signature check failed (the bot has "signature verification" enabled, and this tool sends no timestamp/sign)', fix: 'uncheck "signature verification" in the bot\'s security settings' },
  "19022": { meaning: 'IP check failed (the bot has an "IP allowlist")', fix: "uncheck the IP allowlist, or add your egress IP to it" },
  "19001": { meaning: "webhook token invalid (the URL no longer works: bot deleted/recreated, address rotated)", fix: "copy the webhook URL again from the bot console and update FEISHU_WEBHOOK_URL in .env" },
  "9499": { meaning: "request body malformed", fix: "check whether the card JSON exceeds 20 KB" },
  "11232": { meaning: "rate limited", fix: "avoid bursty dispatching (100/min, 5/s per bot)" },
};

/**
 * 本工具改名前用过的产品名（改名史，见 git: agent-flow → agent-flow-ex → agent-ex）。
 *
 * 只有这些名字能被判定为"客观上错了"：它们只可能来自本仓库自己的改名，
 * 留在 config 里就是没跟着改的遗留——2026-10-13→10-15 的 23 个任务零通知
 * 就是 live config 里留着 `agent-flow-ex` 造成的（机器人登记的是新名 `agent-ex`）。
 *
 * ⚠️ 不在名单里的自定义词（用户自己登记的）**不算错**：机器人登记了什么词，
 * 本地无从得知，那是用户的界面（见 brand.ts："用户显式写 keyword 仍然优先"）。
 */
const STALE_BRANDS = new Set(["agent-flow", "agent-flow-ex"]);

/** notify.keyword 的四种状态——doctor 的判定与 --fix 的动作共用这一份分类，避免两处规则漂移。 */
export type KeywordState = "unset" | "empty" | "brand" | "stale" | "custom";

/**
 * 判定 notify.keyword 处于哪种状态。
 *
 * - `unset`：字段缺失 ⇒ 运行时由 `loadConfig` 填 BRAND（config.ts 的 `??= BRAND`），
 *   卡片**是带关键词元素**的 ⇒ 不是缺陷，更不能把 BRAND 写死进 config
 *   （写死等于冻结默认值，下次改名又变成"陈旧值"，正是 brand.ts 要防的漂移）。
 * - `empty`：显式空串 ⇒ `??=` 不会替换它（空串不是 null/undefined）⇒ 卡片里
 *   **没有关键词元素**（notifier.ts 的 `if (keyword)`）⇒ 只要机器人开了关键词闸门
 *   就必然被拒（19024）。这是唯一能证明"投递不了"的配置态。
 * - `stale`：本工具的旧产品名 ⇒ 客观上的遗留，可自动修。
 * - `custom`：用户自定义词 ⇒ 合法，不判错、不自动改。
 */
export function classifyKeyword(keyword: string | undefined): KeywordState {
  if (keyword === undefined) return "unset";
  if (keyword.trim() === "") return "empty";
  if (keyword === BRAND) return "brand";
  if (STALE_BRANDS.has(keyword)) return "stale";
  return "custom";
}

/**
 * `--fix` 的能力表：doctor 的 `fixable` 标记与 `applyFixes` 的实现**共用这一份**。
 *
 * 以前 `fixable` 是手写的，于是出现过两处"标了能修、实际不修"：
 *  - 默认 profile 不存在标 `fixable: true`，但 applyFixes 没有这个分支
 *    ⇒ `--fix` 打印"没有可自动修复的问题"（MCP 侧 agent 会照着调，白跑一趟）；
 *  - 明文 webhook 标 `fixable: true`，但 applyFixes 只处理 `^https://` 开头
 *    ⇒ `{env:bad_lower}` 这种形状不合规的占位符被报成"明文凭证泄露"，
 *      而 `--fix` 静默不动、连 skipped 都不留。
 *
 * 现在能修的种类写在这张表里：doctor 只对表内的 kind 标 fixable，applyFixes 也只实现
 * 表内的 kind。新增一种自动修复 = 表里加一行 + applyFixes 加分支，两处不可能再漂。
 */
export type FixKind = "keyword.empty" | "keyword.stale" | "webhook.plaintext";
export const FIXABLE_KINDS: readonly FixKind[] = ["keyword.empty", "keyword.stale", "webhook.plaintext"];

/**
 * notify.feishu_webhook_url 的四种状态——doctor 的判定与 --fix 的动作共用这一份。
 *
 * `placeholder` 与 `malformed` 必须分开：前者是正常形态（只需确认变量有没有设），
 * 后者是"形状就不对"（比如 `{env:bad_lower}`，小写变量名解析不了）。把后者混进
 * "明文凭证泄露"是错的——它不是凭证泄露，而是一个必然失败的占位符。
 */
export type WebhookState = "empty" | "placeholder" | "plaintext" | "malformed";

export function classifyWebhook(url: string | undefined): WebhookState {
  const u = url ?? "";
  if (u === "") return "empty";
  if (/^\{env:[A-Z0-9_]+\}$/.test(u)) return "placeholder";
  if (/^https?:\/\//i.test(u)) return "plaintext";
  return "malformed";
}

/**
 * 「历史拒收证据」的回看窗口（天）。
 *
 * 为什么必须有窗口：这些证据来自**过去**的 runner 日志，一旦产生就永不消失。没有窗口时，
 * 2026-10-13 那次事故会被当成永久 warn —— 用户修好配置、之后每张卡都送达，doctor 依然红着，
 * 久而久之就学会无视体检（与「severity 用 warn 而不是 error」同一条理由）。
 * 7 天：覆盖「周末/假期没跑任务」的间隔；更早的证据仍留在日志里，需要时自己 grep。
 */
export const NOTIFY_HISTORY_DAYS = 7;

/**
 * 从 task id 还原创建时间。id 形如 `task_<base36 毫秒时间戳>_<hex>`（tools/submit.ts），
 * 所以不需要 stat，id 本身就是时间戳。解析不出（老日志/手写文件名）返回 null，由调用方退回 mtime。
 */
export function taskIdTimeMs(id: string): number | null {
  const m = /^task_([0-9a-z]+)_[0-9a-f]+$/.exec(id);
  if (!m) return null;
  const ms = parseInt(m[1], 36);
  // 下界 1e12 ≈ 2001-09，上界 4e12 ≈ 2096：挡掉「不是时间戳、但恰好是 base36」的怪 id
  return Number.isSafeInteger(ms) && ms >= 1e12 && ms <= 4e12 ? ms : null;
}

/** 从 runner 日志里聚合通知失败证据（只回看 `NOTIFY_HISTORY_DAYS` 天）。 */
export function scanNotifyFailures(home: string = agentExHome(), now: number = Date.now()): NotifyFailureStats {
  const dir = join(home, "logs");
  const stats: NotifyFailureStats = {
    logs_with_rejects: 0, by_code: {}, recent: [], advisory_logs: 0, advisory_by_code: {},
  };
  if (!existsSync(dir)) return stats;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.startsWith("runner-") && f.endsWith(".log"));
  } catch {
    return stats;
  }
  const cutoff = now - NOTIFY_HISTORY_DAYS * 24 * 3600 * 1000;
  for (const f of files) {
    const id = f.replace(/^runner-/, "").replace(/\.log$/, "");
    // 文件名解析不出来就退回 mtime（日志最后一次写入 ≈ 任务收尾，足够近似）
    let at = taskIdTimeMs(id);
    if (at === null) {
      try {
        at = statSync(join(dir, f)).mtimeMs;
      } catch {
        continue;
      }
    }
    if (at < cutoff) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, f), "utf8");
    } catch {
      continue;
    }
    // 末尾的 `card=<label>` 是**可选**的：老日志没有它 ⇒ 归任务级（保守，见 NotifyFailureStats）。
    // 标签与 `)` 之间只允许空格/制表符：若用 \s 会跨行匹配到下一行的 card=，把别的日志串进来。
    const re = /feishu rejected: HTTP (\d+) code=(-?\d+) msg=(.*?)\s*\(attempt[^)]*\)(?:[ \t]+card=(\S+))?/g;
    let m: RegExpExecArray | null;
    const codesHere: Array<{ code: string; msg: string; advisory: boolean }> = [];
    while ((m = re.exec(text)) !== null) {
      codesHere.push({ code: m[2], msg: m[3], advisory: m[4] === "quota_warning" });
    }
    if (codesHere.length === 0) continue;
    // 同一个 runner 日志里可能两类卡都有（配额卡先到、终态卡后到）⇒ 两桶各算各的，
    // 但每个桶里「一个日志 = 一个受影响任务」。
    const taskLevel = codesHere.filter((c) => !c.advisory);
    const advisory = codesHere.filter((c) => c.advisory);
    if (taskLevel.length > 0) {
      stats.logs_with_rejects += 1;
      for (const c of taskLevel) {
        stats.by_code[c.code] = (stats.by_code[c.code] ?? 0) + 1;
      }
      // 每个日志只记一条（同一任务重试 3 次算一次失败，但计数保留全部尝试数）
      const first = taskLevel[0];
      stats.recent.push({ task_id: id, code: first.code, msg: first.msg });
    }
    if (advisory.length > 0) {
      stats.advisory_logs += 1;
      for (const c of advisory) {
        stats.advisory_by_code[c.code] = (stats.advisory_by_code[c.code] ?? 0) + 1;
      }
    }
  }
  // 「Most recent」要真的是最近的：按 task id 倒序（id 里的 base36 时间戳定序）。
  // 比较器必须满足 sort 契约：相等返回 0，不是 -1（否则同毫秒的两个任务顺序未定义）。
  stats.recent.sort((a, b) => (a.task_id < b.task_id ? 1 : a.task_id > b.task_id ? -1 : 0));
  return stats;
}

/** 读现有 config（宽容：坏 config 也要能体检）。 */
function readConfigLoose(home: string): { cfg: Config | null; error: string | null } {
  const p = join(home, "config.json");
  if (!existsSync(p)) return { cfg: null, error: "config.json does not exist" };
  try {
    return { cfg: JSON.parse(readFileSync(p, "utf8")) as Config, error: null };
  } catch (e) {
    return { cfg: null, error: `config.json failed to parse: ${(e as Error).message}` };
  }
}

/**
 * `--fix`：只修**确定性缺陷**，不碰用户偏好。
 *
 * 分界线的理由：doctor 若自动把 `dry_run` 改成 false，等于替用户决定"要往群里发真消息"——
 * 那是有后果的偏好，不是缺陷。所以 dry_run 只报不改。
 *
 * 可以自动修的，都是"客观上错了"的状态：
 *   - notify.keyword 显式空串 → 写 BRAND（空串让卡片不带关键词 ⇒ 必然 19024）；
 *   - notify.keyword 是本工具的旧产品名 → 改回 BRAND（改名遗留，2026-10-13 零通知的根因）；
 *   - 明文 webhook 落在 config.json → 挪进 .env、config 留占位符（凭证卫生）。
 *
 * 刻意**不修**的：
 *   - keyword 缺失 → 运行时派生 BRAND；写死等于冻结默认值，重新引入改名漂移；
 *   - keyword 是自定义值 → 机器人登记什么词是用户的界面（见 brand.ts）。
 */
export interface FixResult {
  applied: string[];
  skipped: string[];
  /** 需要用户知情的提示（如自动改了 keyword 后怎么改回去）。 */
  notes: string[];
}

export function applyFixes(home: string): FixResult {
  const applied: string[] = [];
  const skipped: string[] = [];
  const notes: string[] = [];
  const c = readConfigLoose(home).cfg;
  if (!c) return { applied, skipped: ["config.json is unusable; nothing was changed"], notes };

  // 先在内存里改完、校验完，再动任何文件。
  //
  // 为什么不能边改边写：validateConfig 校验的是**整份**配置，而 --fix 修的只是其中一两项。
  // 2026-10-23 实测：一个坏 executor + 一个空 keyword 的配置，--fix 把异常从 validateConfig
  // 一路抛到 CLI，用户看到的是 Node 栈、什么 finding 都没有，且那次修的一个字节都没落盘。
  // doctor 的存在前提就是"一次聚合多个问题"，所以"可修项与不可修项并存"是主路径而非边角。
  // 现在校验失败时把改动记为 skipped/notes 并原样返回——文件不动，但话说明白。
  let changed = false;
  /** 待落盘的改动说明：写盘成功后才搬进 applied，避免"报修了却没写进去"。 */
  const pending: string[] = [];
  /** 待写入 .env 的行（延后到校验通过再写，避免 config 没改而凭证先被复制）。 */
  let envLine: string | null = null;
  /**
   * "改回去"的提示：**只在真的落盘后**才告诉用户。
   *
   * 之前它在改内存时就被 push 进 notes ⇒ 校验失败、什么都没写的时候，
   * 用户仍被告知"若你的机器人登记的就是旧名，请改回去"——可压根没改过，
   * 没什么可改回。与 applied 的 pending/applied 分档同理：报告必须与事实一致。
   */
  let revertHint: string | null = null;

  // keyword：只修"客观上错了"的两种——显式空串、可证明的改名遗留。
  // 缺失与自定义值一律不动（理由见上方注释）。
  const kw = c.notify?.keyword;
  const kwState = classifyKeyword(kw);
  if (kwState === "empty" || kwState === "stale") {
    const before = kw === undefined ? "(unset)" : JSON.stringify(kw);
    c.notify.keyword = BRAND;
    changed = true;
    pending.push(`notify.keyword: ${before} -> ${BRAND}`);
    if (kwState === "stale") {
      revertHint = `If the keyword registered on your bot really is the old name "${kw}", change it back: agent-ex config set notify.keyword "${kw}"`;
    }
  }

  // 明文 webhook → 挪进 .env。
  // 只处理 plaintext（http(s):// 开头）：placeholder 是正常形态，malformed（形状不对）
  // 也不是凭证——两者都不该被"自动修复"成 .env 条目。
  const url = c.notify?.feishu_webhook_url ?? "";
  if (classifyWebhook(url) === "plaintext") {
    const envPath = join(home, ".env");
    const envText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
    if (!/^FEISHU_WEBHOOK_URL=/m.test(envText)) {
      envLine = `${envText ? envText.replace(/\n*$/, "\n") : ""}FEISHU_WEBHOOK_URL=${url}\n`;
      c.notify.feishu_webhook_url = "{env:FEISHU_WEBHOOK_URL}";
      changed = true;
      pending.push("notify.feishu_webhook_url: plaintext -> {env:FEISHU_WEBHOOK_URL} (original value moved to .env, mode 600)");
    } else {
      skipped.push("FEISHU_WEBHOOK_URL already exists in .env; not overwritten (verify by hand that it matches config)");
    }
  }

  if (!changed) return { applied, skipped, notes };

  try {
    validateConfig(c);
  } catch (e) {
    skipped.push(`config.json not written: validation of the whole config failed (${(e as Error).message})`);
    notes.push(`These changes were NOT written: ${pending.join("; ")}. The broken field above cannot be fixed automatically (--fix does not know what it should become); fix it first, then re-run --fix.`);
    return { applied, skipped, notes };
  }

  if (envLine !== null) {
    const envPath = join(home, ".env");
    writeFileSync(envPath, envLine, { mode: 0o600 });
    // mode 只在**创建**文件时生效；.env 在 init 之后几乎总是已存在（沿用旧权限），
    // 必须显式 chmod，否则凭证从 644 的 config.json 挪进 644 的 .env，防护强度没变
    // （与 init.ts 的 writeEnvFile 同一写法）。
    chmodSync(envPath, 0o600);
  }
  writeFileSync(join(home, "config.json"), JSON.stringify(c, null, 2) + "\n");
  applied.push(...pending);
  // 落盘成功了，"改回去"这条提示才有意义（没改过就没什么可改回）
  if (revertHint) notes.push(revertHint);
  return { applied, skipped, notes };
}

/**
 * `compatProbe`：opencode compat 探测的注入点（缺省 = 动态 import 探测模块真跑一次 `run --help`）。
 * 结构类型刻意手写：**不能**在这里静态 import 探测模块的类型 —— 它持 `child_process`，
 * 而 doctor 被 server.ts 静态依赖（AGENTS.md 硬约束 7：顶层 import 必须每个分支都用且便宜）。
 */
export interface CompatProbeResultLike {
  verdict: "v1" | "v2" | null;
  stderr: string;
  reason?: string;
}

/**
 * `versionProbe`：执行器 `bin --version` 的注入点（缺省 = 动态 import 探测模块真跑一次）。
 * 手写结构类型的原因同 `CompatProbeResultLike`：探测实现持 `child_process`，不进静态依赖链。
 */
export interface VersionProbeResultLike {
  version: string | null;
  reason?: string;
  stderr?: string;
}

export async function doctor(opts: { home?: string; userHome?: string; send?: boolean; fetchImpl?: typeof fetch; delays?: number[]; probeImpl?: RunImpl; which?: (name: string) => string | null; resolveInPath?: (name: string, path: string) => string | null; compatProbe?: (input: { bin: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<CompatProbeResultLike>; versionProbe?: (bin: string, timeoutMs: number) => Promise<VersionProbeResultLike> } = {}): Promise<DoctorReport> {
  /**
   * 体检（只读，不改任何东西）。
   *
   * `send` 为真时额外发一张**正文不含产品名**的自检卡，并把飞书返回的 code 纳入结论。
   *
   * 两个探测口，**别接反**（接反了 WorkBuddy 那个误报就回来了）：
   * - `which`：在**调用进程自己的** PATH 里找命令（=「用户 shell 里那份」）。
   *   找不到 ⇒ 用户的工具链压根不在 PATH 里，无从谈起缺口。
   * - `resolveInPath`：在**指定的** PATH 里找命令——这里传的是 worker 的 PATH，
   *   问的是「worker 跑不跑得动」。
   */
  const home = opts.home ?? agentExHome();
  const findings: Finding[] = [];

  /**
   * 一屏里最该被一眼抓到的是 error。按级别排序，否则 warn（比如 dry_run）会把
   * 真正的病灶挤到屏幕外——用户扫完前两行就以为"只是没开投递"。
   *
   * ⚠️ 两条出口（config 坏掉的早退、正常收尾）都要排序 ⇒ 定义提到函数开头共用。
   */
  const RANK: Record<string, number> = { error: 0, warn: 1, info: 2, ok: 3 };
  const sortFindings = (): void => {
    findings.sort((a, b) => (RANK[a.severity] ?? 9) - (RANK[b.severity] ?? 9));
  };

  // ---- 0. dispatch skill（**可选件**：最高只到 warn，绝不影响 ok / exit code）----
  //
  // ⚠️ 这里刻意**不**用 collectConfigIssues()：那是 config.json 的真相源，
  // skill 状态不是 config（AGENTS.md 硬约束 6 的边界）。skill.ts 里的
  // collectSkillIssues() 与它**平行**，installer 与 doctor 同源消费。
  //
  // ⚠️ `userHome`（~/.agents/skills 在这底下）与 `home`（$AGENT_EX_HOME，配置在这）
  // 是**两个不同的目录**：混用会让 doctor 去看 ~/.agent-ex/.agents/skills（不存在）。
  // `userHome` 可注入 ⇒ 测试用临时目录，不会读到开发机真实的 ~/.agents。
  //
  // ⚠️ 这一段刻意放在 **config 读取之前**：config.json 坏了也要能报 skill 状态
  // ——skill 的体检项与 config 无关，早退会把它一起吞掉（2026-11-10 评审 P2-5）。
  for (const si of collectSkillIssues({ userHome: opts.userHome ?? homedir() })) {
    findings.push({ severity: si.severity, title: si.title, detail: si.detail, fix: si.fix });
  }

  // ---- 1. config 本身 ----
  const { cfg, error } = readConfigLoose(home);
  if (error) {
    findings.push({
      severity: "error",
      title: "config.json is unusable",
      detail: error,
      fix: "agent-ex init (rebuilds the config; the broken file is backed up first)",
    });
    sortFindings();
    // ⚠️ 文案不能说"其余都没查"：skill 段在早退**之前**已经跑完了。
    // 准确的说法是"依赖 config 的检查跳过了"。
    return {
      ok: false,
      summary: "config.json is unusable — config-dependent checks were skipped",
      findings,
    };
  }
  const c = cfg!;

  /**
   * 去重键集合：记录"本次已经产出过更详细 finding"的 (code, subject)。
   *
   * ⚠️ 必须是**动态记录**，不能用静态跳过名单：静态名单本身就是第二份真相，
   * 2026-10-23 实测 `defaults: {}` 时 doctor 报"一切正常"——自有检查是
   * `if (defProfile && …)`（字段缺失就不触发），而 `defaults.profile` 又在跳过名单里，
   * 两边都不报。现在规则来自 collectConfigIssues，doctor 只补充**更详细**的文案。
   */
  const emitted = new Set<string>();
  const emitKey = (code: ConfigIssueCode, subject?: string) => `${code}#${subject ?? ""}`;

  // ---- 2. dry_run：最常见的原因，但不是缺陷，所以是 warn 不是 error ----
  const dryRun = c.notify?.dry_run ?? true;
  if (dryRun) {
    findings.push({
      severity: "warn",
      title: "Notifications are in dry-run mode — nothing is delivered",
      detail: "notify.dry_run = true -> terminal cards only go to stderr; the chat never receives them.",
      fix: "agent-ex config set notify.dry_run false",
    });
  } else {
    findings.push({ severity: "ok", title: "Notifications are actually delivered", detail: "notify.dry_run = false" });
  }

  // ---- 3. 关键词 ----
  // 事实边界（先说清楚 doctor 能判什么、不能判什么）：
  // 飞书机器人"登记了什么词"本地无从得知。所以 doctor 只能判**配置自身是否自洽**
  // 与**是否可证明投递不了**；"与登记词是否一致"只有 `doctor --send` 能判定——
  // 闸门匹配的是整张卡片，必须用正文干净的探针卡（见 §3.3 的实测教训）。
  const keyword = c.notify?.keyword;
  const kwState = classifyKeyword(keyword);
  if (kwState === "empty") {
    findings.push({
      severity: "error",
      title: "Keyword is explicitly empty",
      detail: 'notify.keyword = "" -> the card carries no keyword element (notifier.ts: if (keyword)) -> as long as the bot has the "custom keyword" gate enabled, every card is rejected (19024).',
      fix: `agent-ex config set notify.keyword ${BRAND}`,
      fixable: FIXABLE_KINDS.includes("keyword.empty"),
    });
  } else if (kwState === "unset") {
    findings.push({
      severity: "info",
      title: "Keyword not set explicitly (the product name is used at runtime)",
      detail: `notify.keyword is unset -> runtime fills in "${BRAND}" (config.ts: ??= BRAND, so it follows product renames); the card does carry a keyword element. If the bot registered a different word under "Security settings -> Custom keywords", set it explicitly.`,
    });
  } else if (kwState === "stale") {
    findings.push({
      severity: "error",
      title: "Keyword is a pre-rename product name",
      detail: `notify.keyword = "${keyword}", an old name of this tool (current: "${BRAND}"). If the bot registered "${BRAND}", every card is rejected (19024) — this is exactly what caused 23 tasks with zero notifications on 2026-10-13..15.`,
      fix: `agent-ex config set notify.keyword ${BRAND}`,
      fixable: FIXABLE_KINDS.includes("keyword.stale"),
    });
  } else if (kwState === "custom") {
    findings.push({
      severity: "warn",
      title: "Keyword is a custom value (not changed for you, but it must match the bot)",
      detail: `notify.keyword = "${keyword}", which differs from the product name "${BRAND}". If the bot registered "${keyword}", this is correct — ignore this item. If it registered "${BRAND}", cards are rejected (19024).`,
      fix: "agent-ex doctor --send (a self-check card tells you whether the registered word matches)",
    });
  } else {
    findings.push({
      severity: "ok",
      title: "Keyword matches the product name",
      detail: `notify.keyword = "${keyword}". Whether it matches the word registered on the bot can only be verified by a self-check card: agent-ex doctor --send`,
    });
  }

  // ---- 4. webhook 是否配了 ----
  // 四态（classifyWebhook）：empty / placeholder（正常形态）/ plaintext（凭证泄露，可修）/ malformed（形状不对，不可修）
  const webhookState = classifyWebhook(c.notify?.feishu_webhook_url);
  if (webhookState === "empty") {
    findings.push({
      severity: "error",
      title: "No webhook URL configured",
      detail: "notify.feishu_webhook_url is empty",
      fix: "agent-ex init (rebuilds the config; the broken file is backed up first)",
    });
    emitted.add(emitKey("notify.webhook"));
  } else if (webhookState === "plaintext") {
    // 明文凭证落在 config.json 里：config 会被提交/同步/贴到 issue 时就泄露了
    findings.push({
      severity: "error",
      title: "Webhook stored in plaintext in config.json (credential leak risk)",
      detail: "notify.feishu_webhook_url is not an {env:VAR} placeholder. config.json may be committed or synced, and the webhook URL is itself a credential.",
      fix: "agent-ex doctor --fix (moves the URL into .env and rewrites it as {env:FEISHU_WEBHOOK_URL})",
      fixable: FIXABLE_KINDS.includes("webhook.plaintext"),
    });
  } else if (webhookState === "malformed") {
    // 形状不合规的占位符（如 {env:bad_lower}）：不是凭证泄露，是必然失败的配置
    findings.push({
      severity: "error",
      title: "Webhook placeholder has the wrong shape",
      detail: `notify.feishu_webhook_url = "${c.notify?.feishu_webhook_url}", which is neither {env:UPPER_CASE_VAR} nor an http(s) URL. The resolver only accepts {env:[A-Z0-9_]+}, so this value can never be resolved.`,
      fix: "agent-ex config set (change notify.feishu_webhook_url in config.json to {env:FEISHU_WEBHOOK_URL} and put the secret in .env)",
    });
  } else {
    const varName = /^\{env:([A-Z0-9_]+)\}$/.exec(c.notify!.feishu_webhook_url)![1];
    const envFile = join(home, ".env");
    const hasInEnv = existsSync(envFile) && new RegExp(`^${varName}=.+$`, "m").test(readFileSync(envFile, "utf8"));
    const hasInProcess = Boolean(process.env[varName]);
    if (hasInEnv || hasInProcess) {
      findings.push({ severity: "ok", title: "Webhook URL is configured", detail: `${varName} is in ${hasInEnv ? ".env" : "the process environment"}` });
    } else {
      findings.push({
        severity: "error",
        title: "Webhook URL is not set",
        detail: `${varName} is in neither .env nor the process environment -> a real send will throw "env placeholder not found".`,
        fix: `add ${varName}=<webhook URL> to ${join(home, ".env")}`,
      });
    }
  }

  // ---- 5. 默认 profile 指向 ----
  // 缺失与"指向不存在的 profile"是两种病，但都归 defaults.profile 这一个 code。
  const defProfile = c.defaults?.profile;
  if (!defProfile) {
    findings.push({
      severity: "error",
      title: "No default profile set",
      detail: "defaults.profile is missing -> dispatching has no default profile (unknown profile); the server will not start.",
      fix: "agent-ex profile use <existing profile>",
    });
    emitted.add(emitKey("defaults.profile", "undefined"));
  } else if (!c.profiles?.[defProfile]) {
    findings.push({
      severity: "error",
      title: "Default profile does not exist",
      detail: `defaults.profile = "${defProfile}", but profiles has no such entry -> every dispatch fails (unknown profile).`,
      fix: "agent-ex profile use <existing profile>",
      // ⚠️ 不可自动修：不知道该指向哪个（"哪个都可能是"）。以前这里标 fixable: true，
      // 但 applyFixes 没有这个分支 ⇒ MCP 侧 agent 照着调 --fix 只会得到
      // "没有可自动修复的问题"，白跑一趟。fixable 由能力表派生，不手写。
      fixable: false,
    });
    emitted.add(emitKey("defaults.profile", defProfile));
  }

  // ---- 6. executor 的 bin 是否可执行 ----
  for (const [name, e] of Object.entries(c.executors ?? {})) {
    // ⚠️ bin 字段可能整个缺失（手改 config 的常见后果）：此时 resolveBinPath(undefined)
    // 会抛 "Cannot read properties of undefined" ⇒ doctor 崩掉、什么都报不出来。
    // 体检工具在配置坏了的时候**最不能崩**——那正是它该出结论的时刻。
    const bin = (e as { bin?: unknown } | undefined)?.bin;
    if (typeof bin !== "string" || bin === "") {
      findings.push({
        severity: "error",
        title: `Executor "${name}" has no bin`,
        detail: `executors.${name}.bin is missing or not a string -> the agent cannot be spawned for dispatch.`,
        fix: `agent-ex config set executors.${name}.bin <absolute path>`,
      });
      emitted.add(emitKey("executor.bin", name));
      continue;
    }
    if (resolveBinPath(bin) === null) {
      findings.push({
        severity: "error",
        title: `Executor "${name}" bin is unusable`,
        detail: `${bin} does not exist or is not executable`,
        // 定点修复：不是"跑 init 重配一遍"（那是重武器），而是改这一个字段。
        fix: `agent-ex config set executors.${name}.bin <absolute path>`,
      });
      emitted.add(emitKey("executor.bin", name));
    }
  }

  // ---- 6b. 兜底：把 validateConfig 的规则补进来 ----
  //
  // 上面几段是 doctor 自己的**具名**检查（文案更具体）；但它们覆盖不全——
  // 2026-10-23 实测两处假阴性：doctor 报"一切正常"、exit 0，而同一份配置
  // loadConfig 直接抛错、server 起不来（timeout_sec 是字符串、defaults 整块缺失）。
  // 规则只写一份（config.ts 的 collectConfigIssues），这里把**没被具名检查覆盖**的
  // 那些补成 finding。
  //
  // ⚠️ 严重级别读 issue.severity（config.ts 是真相源）：info 的文案必须另写一套——
  // 复用 error 那句"这会让 server 起不来"就是谎报严重性（info 不阻断启动）。
  // report.ok 只看有没有 error（见本函数末尾），所以 info 不会把体检变成红灯。
  for (const issue of collectConfigIssues(c)) {
    const key = emitKey(issue.code, issue.subject);
    if (emitted.has(key)) continue;
    emitted.add(key);
    const isInfo = issue.severity === "info";
    findings.push({
      severity: isInfo ? "info" : "error",
      title: isInfo ? `Config note: ${issue.message}` : `Config problem: ${issue.message}`,
      detail: isInfo
        ? "Informational only — it does not block startup; it means switching to that profile (instead of the one currently configured) needs an explicit cost authorization."
        : "This comes from the shared validation rules in config.ts (the same ones loadConfig throws on at startup) — the same config would keep the server from starting.",
      fix: issue.fix,
    });
  }

  // ---- 6b-2. 声明 free 但结构化判定不是 free（D7 兜底）----
  //
  // 声明优先（D2）：profile 写 cost:"free" 就按 free 处理——哪怕结构化判据说它不是免费档。
  // 但「声明」只是文件里的一个词，系统**无法独立验证**（有 shell 的 agent 能伪造它，
  // 任何留痕也区分不出来）⇒ 这里只报 warn 请用户复核。
  //
  // ⚠️ **不自动改判**：改写声明 = 替用户表态，与 doctor --fix 的宪章冲突
  // （FIXABLE_KINDS 也不加 cost）。severity 是 warn 不是 info：info 既不阻断也不显眼，
  // 而这是一处**不一致**（声明与判定打架）。
  for (const [name, raw] of Object.entries(c.profiles ?? {})) {
    const p = (raw ?? {}) as { executor?: unknown; env?: unknown; cost?: unknown };
    if (p.cost !== "free") continue;
    const executor = typeof p.executor === "string" ? p.executor : "";
    const env = (p.env && typeof p.env === "object" && !Array.isArray(p.env)
      ? (p.env as Record<string, string>)
      : {});
    if (isStructurallyFree(executor, env)) continue;
    findings.push({
      severity: "warn",
      title: `Profile "${name}" declares cost "free" but the system cannot verify it`,
      detail: "It declared free, but the structured check does not confirm it (the executor is not opencode, or the model/small_model fields are not both the {model:zen-free} placeholder) — please confirm this profile really costs nothing.",
      fix: `agent-ex profile set ${name} cost metered`,
    });
  }

  // ---- 6b-3. 自举 runtime 的版本戳（**只读文件，不起子进程**）----
  //
  // 为什么不去问 `<bin> --version`：这段判据要能被所有场景复用，而 `collectConfigIssues`
  // 是同步纯函数、零 I/O（所有写盘路径都消费它）——版本校准一旦写进那里，每次 loadConfig
  // 都会起一个子进程。这里读 `.version` 就够了：bootstrap 装成功后写的**就是** `--version`
  // 的实际输出，同一个事实不必再问一遍。
  //
  // 只判**自举产出的**那一个：用户自己装的 opencode 版本我们无从静态得知，而它也不受本版
  // agent-ex 的安装策略约束（`parseEvent` 对未知事件返回 null，只会降级，不会崩）。
  const rtDir = opencodeRuntimeDir(home);
  const bootstrappedBins = Object.values(c.executors ?? {})
    .map((e) => (e as { bin?: unknown } | undefined)?.bin)
    .filter((b): b is string => typeof b === "string" && b.startsWith(rtDir + sep));

  if (bootstrappedBins.length > 0) {
    const stamp = readOpencodeRuntimeVersion(home);
    const binPath = opencodeBinPath(home);
    const binExists = existsSync(binPath);
    // 修复命令必须是**交互式** init：`--yes` 会连带重写整份 config（用户手写的
    // 多个 profile 全没、notify.dry_run 被改回 true），而 doctor 只发现了 opencode
    // 这一个问题 —— 让人为了改一处而丢掉全部配置是不可接受的（硬约束 5 的原意：
    // 改单个字段走 `config set`，整体重建必须本人确认）。
    // `--download-opencode` 保留：用户已经照着 doctor 的指令跑了，下载这一步不必再问一次；
    // 但写盘前的 diff + "Apply these changes?" 仍然会拦一道。
    const reinstall = "agent-ex init --download-opencode (reinstalls the pinned opencode; shows the config diff and asks before writing)";

    if (!binExists) {
      findings.push({
        severity: "warn",
        title: "The bootstrapped opencode binary is gone",
        detail: `${binPath} does not exist, but config.json still points an executor at it — every task on that executor will fail to spawn.`,
        fix: reinstall,
      });
    } else if (stamp === null) {
      findings.push({
        severity: "warn",
        title: "The bootstrapped opencode has no version stamp",
        detail: `Found ${binPath} but no readable .version next to it, so this build cannot tell whether the installed opencode matches the one its event parser was calibrated against.`,
        fix: reinstall,
      });
    } else if (stamp !== OPENCODE_VERSION) {
      findings.push({
        severity: "warn",
        title: `The bootstrapped opencode is ${stamp}, but this agent-ex build expects ${OPENCODE_VERSION}`,
        detail:
          "The parser for `opencode run --format json` is calibrated against a specific version; an uncalibrated one usually still works, but unknown events are dropped silently — task reports can lose tool details without any error.",
        fix: reinstall,
      });
    } else {
      findings.push({
        severity: "ok",
        title: `The bootstrapped opencode matches this agent-ex build (${OPENCODE_VERSION})`,
        detail: `${binPath}`,
      });
    }
  }

  // ---- 6c. 模型存活预检（动态证据，不进 collectConfigIssues）----
  // collectConfigIssues 是同步纯函数、零 I/O（所有 config 写盘路径都消费它），
  // 所以「模型 id 是否还在线上清单里」这类需要起子进程的判定只能放在这里，
  // 且解析/探测的**唯一实现**在 model-check.ts（AGENTS.md 硬约束 #6）。
  for (const [name, raw] of Object.entries(c.profiles ?? {})) {
    const p = (raw ?? {}) as { executor?: unknown; env?: unknown };
    const executor = typeof p.executor === "string" ? p.executor : "";
    const env = (p.env && typeof p.env === "object" && !Array.isArray(p.env)
      ? (p.env as Record<string, string>)
      : {});
    const ref = extractModelRef(executor, env);
    if (!ref) continue;
    const bin = c.executors?.[executor]?.bin;
    if (typeof bin !== "string" || bin === "") continue;
    const liveness = await checkModelLiveness(ref, { bin, executor, runImpl: opts.probeImpl });
    if (liveness === "missing") {
      findings.push({
        severity: "error",
        title: `Profile "${name}" points at a model that is not available`,
        detail: `model "${ref.model}" is not in the output of "${bin} models". opencode fails such tasks within a second with a bare "Unexpected server error", so dispatch is refused before it starts.`,
        // fix 必须是**可复制执行**的命令（仓库惯例：doctor 的每条 finding 都给得出下一步）。
        // profile set 会校验 JSON 与 model 字段，天然是这里的正确入口。
        fix: `agent-ex profile set ${name} OPENCODE_CONFIG_CONTENT '{"model":"${ref.provider}/<a-model-that-exists>"}'`,
      });
    } else if (liveness === "unknown") {
      findings.push({
        severity: "warn",
        title: `Model liveness for profile "${name}" could not be verified`,
        detail: `Could not list models via "${bin} models" (command failed, timed out, or returned nothing). model "${ref.model}" may or may not still exist; dispatch is not blocked.`,
      });
    }
  }

  // ---- 6c-2. opencode compat 探测**能不能跑**（spec §6.3-7）----
  //
  // 为什么前置到体检：探测失败今天要等**第一个任务**失败才暴露；用户升级 opencode 之后
  // 立刻跑一次 doctor 就能知道，而不是等一批任务全红。
  //
  // ⚠️ 这条只看「探测能不能跑」，**不据此推断版本**（spec §9.4）：探到 v1 / v2 的两次体检
  //    findings 必须逐字相同 —— 报「你装的是 1.x」不是体检该下的结论（显式 compat 场景下
  //    根本没有冲突可报，见 §5.4）。
  // ⚠️ 只有**真的有 profile 用 opencode** 时才探：executor 配了但没人用 ⇒ 不会有任务失败，
  //    报「任务会全部失败」就是谎报。
  const ocExec = c.executors?.opencode as { bin?: unknown; compat?: unknown } | undefined;
  const ocBin = ocExec?.bin;
  const ocUsed = Object.values(c.profiles ?? {}).some(
    (p) => (p as { executor?: unknown } | undefined)?.executor === "opencode",
  );
  if (ocUsed && typeof ocBin === "string" && ocBin !== "" && resolveBinPath(ocBin) !== null) {
    // 动态 import：探测模块持 child_process，不能进 doctor 的静态依赖链（硬约束 7）。
    const compat = await import("./opencode-compat.js");
    const setting = compat.readCompatSetting({ env: process.env, configValue: ocExec?.compat });
    if (!setting.ok) {
      // ⚠️ 只报 **env** 来源的非法值：config 里的非法值已经由 collectConfigIssues 报过
      //（6b 段消费同一条规则）⇒ 两边都报 = 同一个问题两条 error，用户以为有两个病灶。
      // env 不在 config 里 ⇒ collectConfigIssues 看不见它，只能在这儿报。
      if (setting.source === "env") {
        findings.push({
          severity: "error",
          title: `opencode compat setting is invalid (AGENT_EX_OPENCODE_COMPAT)`,
          detail: `${setting.message} — every task fails fast on this (the runner refuses to guess which mode you meant).`,
          // env 优先于 config（spec §6.1）⇒ 改 config 对它**无效**，只能改 env 本身。
          fix: `set AGENT_EX_OPENCODE_COMPAT=auto in $AGENT_EX_HOME/.env (it wins over the config value)`,
        });
      }
    } else if (setting.compat !== "auto") {
      findings.push({
        severity: "info",
        title: `opencode compat is pinned to ${setting.compat} (${setting.source}); probing is skipped`,
        detail: `agent-ex will not run \`${ocBin} run --help\` for this executor, so it cannot notice a mismatch with the installed opencode — see docs/user-guide/configuration.md.`,
      });
    } else {
      const timeoutMs = compat.probeTimeoutMs(process.env);
      // 探测必须用**worker 的环境**（runner 就是这么探的）：PATH 由 buildAgentEnv 自建、不继承 shell ⇒
      // 用 process.env 探可能与 runner 探到不同的东西（裸命令名 bin 解析到不同二进制）。
      // cwd 不传（doctor 没有任务上下文，只能在自身 cwd 下 spawn）：`run --help` 实测不读项目配置
      // ⇒ help 文本与 cwd 无关；相对 bin 又只在「按 server cwd 能解析」时才过得了 config 校验
      //（spec §4.3）⇒ 这里缺 cwd 不构成新的误判面。
      //
      // profile 也要选**任务实际会用的那个**：runner 按 `task.profile` 构造 env，而任务缺省用
      // `defaults.profile`。所以优先取默认档，只有它不是 opencode 时才退回第一个 opencode profile。
      // （旧实现取「配置顺序里第一个 opencode profile」⇒ 可能既不是默认档、也不是任何任务用的档。）
      //
      // zen-free 占位符**不解析**：`run --help` 实测不读配置（见 runner.ts 探测段注释），
      // 在这里多付一次最长 5s 的模型列表请求没有任何收益。
      const isOcProfile = (n: string) =>
        (c.profiles?.[n] as { executor?: unknown } | undefined)?.executor === "opencode";
      const defaultProfile = c.defaults?.profile ?? "";
      const ocProfileName = isOcProfile(defaultProfile)
        ? defaultProfile
        : Object.keys(c.profiles ?? {}).find(isOcProfile);
      const ocProfile = ocProfileName
        ? (c.profiles[ocProfileName] as { env?: Record<string, string>; path_dirs?: string[] })
        : undefined;
      let probeEnv: NodeJS.ProcessEnv | null = null;
      try {
        probeEnv = buildAgentEnv(ocBin, ocProfile?.env ?? {}, ocProfile?.path_dirs);
      } catch (e) {
        // 不能静默退回 process.env：占位符解析不了时，**任务也会**在同一处失败（runner 现在落 failed）。
        // 体检该报这个真病灶，而不是用一个不同的环境探出一个「探测正常」的假绿。
        findings.push({
          severity: "error",
          title: `Profile "${ocProfileName}" cannot build a worker environment`,
          detail: `agent-ex could not resolve this profile's env placeholders (${(e as Error).message}), so every task using it fails before the agent starts. The compat probe was not run with a different environment, because that would hide the real problem.`,
          fix: `agent-ex profile set ${ocProfileName} <KEY> <value>  # or put the missing variable in $AGENT_EX_HOME/.env`,
        });
      }
      const probe = probeEnv === null ? null : await (opts.compatProbe ?? ((input: { bin: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => compat.probeCompat(input)))({
        bin: ocBin,
        env: probeEnv,
        timeoutMs,
      });
      if (probe === null) {
        // 已在上面报过（占位符问题）；这里不再叠一条「探测失败」，否则同一病灶两条 error。
      } else if (probe.verdict === null) {
        const tail = probe.stderr.trim() ? `: ${probe.stderr.trim().slice(0, 300)}` : "";
        findings.push({
          severity: "error",
          title: `opencode bin "${ocBin}" does not answer \`run --help\``,
          detail: `Tasks using profile "${ocProfileName}" will fail: agent-ex probes "${ocBin} run --help" to decide whether to pass --standalone, and that probe failed${tail}. Other opencode profiles may pass their own env/path_dirs and were not probed.`,
          fix: `AGENT_EX_OPENCODE_COMPAT=v1 (or v2) in $AGENT_EX_HOME/.env, or agent-ex config set executors.opencode.compat v1`,
        });
      } else {
        findings.push({
          severity: "ok",
          title: "opencode compat probe works",
          detail: `"${ocBin} run --help" responded for profile "${ocProfileName}"; each task probes it once at start (this check does not infer a version).`,
        });
      }
    }

    // ---- 6c-2. 版本校准：执行器 bin 的版本是否在册 ----
    //
    // 与上面那条分工明确：上面回答「探测跑不跑得起来」，这条回答「这个版本的事件流验过没有」。
    // 两者都不足以单独定性 —— 真正硬的是 6c-3 的日志审计（有实证）。
    //
    // ⚠️ 不据此推断 v1/v2（spec §9.4）：`--version` 只用来比名单，适配模式仍由 `run --help` 决定。
    // env 用 process.env：版本字符串与 worker 的 PATH/env 无关，而 `--version` 不读配置；
    // 走 worker env 只会多一处可能失败的构造（那一步的失败已由上面的探测段报过）。
    //
    // 自举装的 bin **跳过**：6b 那条已经拿 `.version` 戳与 `OPENCODE_VERSION` 比对过，
    // 而且戳能发现「装了 A、戳成 B」这种 spawn 看不出来的情况 ⇒ 再 spawn 一次只会多一条重复结论。
    const isBootstrappedBin = ocBin.startsWith(opencodeRuntimeDir(home) + sep);
    const vp = isBootstrappedBin
      ? null
      : await (
          opts.versionProbe ??
          ((bin: string, timeoutMs: number) => compat.probeVersion({ bin, timeoutMs, env: process.env }))
        )(ocBin, compat.probeTimeoutMs(process.env));
    if (vp !== null) {
      if (vp.version === null) {
        findings.push({
          severity: "warn",
          title: `"${ocBin} --version" did not answer`,
          detail: `The bin answered \`run --help\` but did not report a version (${vp.reason ?? "unknown"}${vp.stderr ? `: ${vp.stderr.slice(0, 200)}` : ""}), so this build cannot tell whether its event parser matches the installed opencode. Tasks still run.`,
          fix: `run "${ocBin} --version" in a shell; if the bin is a wrapper that swallows it, point executors.opencode.bin at the real binary`,
        });
      } else if (OPENCODE_CALIBRATED.includes(vp.version)) {
        findings.push({
          severity: "ok",
          title: `opencode ${vp.version} is in the calibrated set`,
          detail: `Event shapes for ${vp.version} were verified against real samples (calibrated: ${OPENCODE_CALIBRATED.join(", ")}).`,
        });
      } else {
        findings.push({
          severity: "warn",
          title: `opencode ${vp.version} has not been calibrated`,
          detail: `Installed: ${vp.version}. Calibrated versions: ${OPENCODE_CALIBRATED.join(", ")}. A version outside that list usually still works, but unknown events are dropped silently — task reports can lose tool details without any error. The log audit below is the hard evidence for whether it actually happens here.`,
          fix: `run one task, then "agent-ex doctor" again: if the log audit reports unread tool calls, point executors.opencode.bin back at a calibrated build`,
        });
      }
    }

    // ---- 6c-3. 历史任务日志的漂移审计（实证，不是版本推测）----
    //
    // 只扫最近的日志（默认 20 个、单个最多 1 MiB），拿生产同一个 `parseEvent` 回放：
    // 工具调用明明带了绝对路径、解析器却没取到 ⇒ 真的解析不全。它的表现只是报告里少几行
    // 明细（不报错、不失败），所以只能靠回放发现。误报面与边界见 opencode-audit.ts 文件头。
    const audit = scanTaskLogs(join(home, "logs"));
    if (audit.logs > 0) {
      if (audit.drifts.length > 0) {
        const samples = audit.drifts
          .slice(0, 3)
          .map((d) => `tool "${d.tool}" passed a path in "${d.field}" (${d.count}x, bin: ${d.bin || "unknown"})`)
          .join("; ");
        findings.push({
          severity: "warn",
          title: "Task logs contain tool calls the event parser cannot read",
          detail: `Scanned ${audit.logs} recent opencode task log(s) covering ${audit.toolUseEvents} tool calls: ${samples}. Those tasks still finished, but their file paths were dropped — files_changed and the tool details in those reports are incomplete.`,
          fix: `this build's parser does not recognise that event shape; pin executors.opencode.bin to a calibrated build, and report the field name above so the parser can learn it`,
        });
      } else {
        findings.push({
          severity: "ok",
          title: `Recent task logs parsed cleanly (${audit.logs} logs, ${audit.toolUseEvents} tool calls)`,
          detail: `Scanned the most recent opencode logs under ${join(home, "logs")}: every tool call that carried a file path had it extracted.`,
        });
      }
    }
  }

  // ---- 6d. worker PATH 的工具链缺口 ----
  //
  // worker 的 PATH 由 buildAgentEnv 自建（dirname(bin) → path_dirs → 系统目录），**不继承 shell**。
  // 从旧版本升级上来的 config 没有 path_dirs，于是 node/npm/bun/git 全不在 worker 的 PATH 里
  // —— 任务要到第一次 shell 出去调用它们时才以 "command not found" 的形式炸出来。
  //
  // 判据是**能不能跑**（在 worker PATH 下解析这个裸命令），而不是「shell 里那个目录有没有被 worker
  // PATH 覆盖」。两者不等价：同一个命令常有多个提供者（nvm 与 WorkBuddy 各装一份 node），
  // worker 能解析到任一份就够用；按目录比会把「另一个提供者的目录没被收录」误报成缺口
  // （2026-11-25 实测：WorkBuddy 里跑的 doctor 把 ~/.workbuddy/binaries/node/... 报成缺口，
  // 而 worker 的 path_dirs 里已经有 nvm 那份 node）。
  //
  // 显式 `[]` 是"不要额外目录"的表态，不报（见循环里的 continue）。
  //
  // ⚠️ 这条判据的**边界**：它回答的是「worker 跑不跑得动」，不是「跑的是不是你**现在**用的那一份」。
  // worker 钉在 nvm v22、你 `nvm use 24` 了 —— worker 照样跑得动 v22 ⇒ 这里不报。
  // 这不是漏检，是**判据本身到不了**：nvm v22/v24 与「WorkBuddy 自带的 node vs nvm 的 node」
  // 在路径层面结构完全相同（都是"worker 能解析到一份、但不是你 shell 里那份"），
  // 靠路径区分不开；要区分只能去比版本号/内容，那是启发式、且必然把误报引回来。
  // 旧判据（按目录覆盖）之所以"能"报这个case，只是因为它把两件事混在同一个错标签下。
  // ⇒ 换版本后请自己更新 path_dirs（见 docs/user-guide/configuration.md §4）。
  //
  // 探测要起子进程，所以放在这里、不进 collectConfigIssues（那是同步纯函数、零 I/O，所有写盘
  // 路径都消费它 —— AGENTS.md 硬约束 6）。探测实现与 init 共用 agent-env.ts。
  const whichFn = opts.which ?? which;
  const shellBins: Array<[string, string]> = [];
  for (const tool of TOOLCHAIN_BINS) {
    const found = whichFn(tool);
    // 没装 / 不在 shell PATH：跳过。相对路径（含相对项的 PATH）补不进 worker PATH，同样跳过。
    if (!found || !found.startsWith("/")) continue;
    shellBins.push([tool, found]);
  }
  if (shellBins.length > 0) {
    // 「在 worker 的 PATH 下跑 `command -v`」——用真实的解析行为当判据，不猜。
    // resolveInPath：把命令名放进**指定的** PATH 里解析（不传就用调用进程自己的环境）。
    const resolveInPath = opts.resolveInPath ?? ((name: string, path: string) => which(name, { PATH: path }));
    for (const [name, raw] of Object.entries(c.profiles ?? {})) {
      const p = (raw ?? {}) as { executor?: unknown; path_dirs?: unknown };
      const executor = typeof p.executor === "string" ? p.executor : "";
      const bin = c.executors?.[executor]?.bin;
      // bin 缺失 / 不可执行已经由上面两段报过：再报一次 PATH 缺口只会稀释真正的病灶
      if (typeof bin !== "string" || bin === "" || resolveBinPath(bin) === null) continue;
      // 显式 [] = 用户已经表态「这个 profile 的 worker 只要 bin 目录 + 系统目录」，
      // 是 `profile set path_dirs ""` 写出来的形状。键缺失才是「从未配过」，仍要提示。
      // 这是唯一可用的信号：手动删键与从未配置在文件里无法区分，所以只能靠"显式空"表态。
      if (Array.isArray(p.path_dirs) && p.path_dirs.length === 0) continue;
      const declared = Array.isArray(p.path_dirs)
        ? p.path_dirs.filter((x): x is string => typeof x === "string")
        : [];
      const workerDirs = workerPathDirs(bin, declared);
      const workerPath = workerDirs.join(":");
      // 按目录分组（dir → 该目录里跑不了的那些命令）。
      //
      // 为什么分组而不是「每个命令一条」：nvm 下 node 与 npm 同目录，两个都跑不了时**都得点名**，
      // 少了 npm 报告就在说谎（它其实同样 command not found）。去重只发生在生成 fix 命令时——
      // 那条命令按目录追加，重复列同一个目录没有意义。
      const missing = new Map<string, string[]>();
      for (const [tool, shellBin] of shellBins) {
        const dir = dirname(shellBin);
        // 已声明（或恰好在 dirname(bin) / 系统目录）⇒ 必然可解析，省一次探测
        if (workerDirs.includes(dir)) continue;
        // worker 能从这里解析到同一命令（另一个提供者）⇒ 跑得了，不是缺口
        if (resolveInPath(tool, workerPath)) continue;
        const group = missing.get(dir);
        if (group) group.push(tool);
        else missing.set(dir, [tool]);
      }
      if (missing.size === 0) continue;
      const missingDirs = [...missing.keys()];
      // 工具与目录**成对**说出：拆成「命令清单」+「目录清单」两张表会被读成笛卡尔积
      // （"node/bun from /a, /b" 读起来像两个命令都来自两个目录）。
      const pairs = [...missing.entries()].map(([dir, tools]) => `${tools.join("/")} from ${dir}`);
      findings.push({
        severity: "warn",
        title: `Profile "${name}" worker PATH is missing the local toolchain`,
        detail: `A worker's PATH is dirname(bin) + path_dirs + system dirs only (it does not inherit the shell), so it cannot run ${pairs.join(", ")}. Tasks that shell out to those commands fail with "command not found".`,
        // 命令必须能直接复制执行：已有 path_dirs 保留在前，缺的追加在后（顺序即优先级）
        fix: `agent-ex profile set ${name} path_dirs ${[...declared, ...missingDirs].join(",")}`,
      });
    }
  }

  // ---- 7. 历史失败证据（runner 日志，只回看 NOTIFY_HISTORY_DAYS 天）----
  // 注意 severity 是 **warn 而不是 error**：这是**过去**发生的失败，不是当前配置的问题。
  // 2026-10-13→10-15 的 23 个零通知正是"历史早已在日志里、但没人看"——
  // 若把它算成 error，doctor 会永远红着，而修好配置后它依然红着（历史不会消失），
  // 久而久之用户就学会无视 doctor 的报错 ⇒ 体检工具本身失效。
  // 同理，warn 也必须有时间窗（见 NOTIFY_HISTORY_DAYS）：否则同一次旧事故会让 doctor
  // 永久黄着。窗口外的旧证据仍留在日志里，需要时自己 grep。
  // 它要表达的是"最近这里有线索"，而不是"现在坏了"。
  const stats = scanNotifyFailures(home);
  if (stats.logs_with_rejects > 0) {
    // 两个单位不能混着说：logs_with_rejects 是**受影响的任务数**（一个 runner 日志 = 一个任务），
    // by_code 里的数字是**拒收尝试次数**（每次失败重试 3 次都会各留一行）。
    const attempts = Object.values(stats.by_code).reduce((a, b) => a + b, 0);
    const parts = Object.entries(stats.by_code)
      .map(([code, n]) => `code=${code} ×${n} attempt(s)${FEISHU_ERRORS[code] ? ` (${FEISHU_ERRORS[code].meaning})` : ""}`)
      .join("; ");
    // 每个码的修法互斥（19024 改关键词、19001 必须换地址）⇒ 全部列出，
    // 只给"次数最多"的那个会把人引到无效动作上。
    const fixes = Object.keys(stats.by_code)
      .map((code) => FEISHU_ERRORS[code]?.fix)
      .filter((f): f is string => Boolean(f));
    findings.push({
      severity: "warn",
      title: `${stats.logs_with_rejects} task(s) had notifications rejected in the last ${NOTIFY_HISTORY_DAYS} days (${attempts} attempt(s) total)`,
      detail: `${parts}. Most recent: ${stats.recent[0]?.task_id}.`,
      fix: fixes.length > 0 ? fixes.join("; ") : undefined,
    });
  }

  // 提示级（配额告警卡）：**与 notify_failed 无关**，必须单独一条。
  // 把它混进上面那条，doctor 就会说「N 个任务的通知被拒收」，而 DB 里那些任务的
  // notify_failed 仍是 0（配额卡本来就不写它）⇒ 两处口径矛盾，人不知道该信谁。
  if (stats.advisory_logs > 0) {
    const attempts = Object.values(stats.advisory_by_code).reduce((a, b) => a + b, 0);
    const parts = Object.entries(stats.advisory_by_code)
      .map(([code, n]) => `code=${code} ×${n} attempt(s)${FEISHU_ERRORS[code] ? ` (${FEISHU_ERRORS[code].meaning})` : ""}`)
      .join("; ");
    const fixes = Object.keys(stats.advisory_by_code)
      .map((code) => FEISHU_ERRORS[code]?.fix)
      .filter((f): f is string => Boolean(f));
    findings.push({
      severity: "warn",
      title: `${stats.advisory_logs} task(s) had quota warning cards rejected in the last ${NOTIFY_HISTORY_DAYS} days (${attempts} attempt(s) total)`,
      detail: `${parts}. These are advisory quota-warning cards: the task still reached a terminal state, and notify_failed is NOT affected — it only tracks the terminal card. The same cause usually hits the terminal card too; the task-level entry above says whether it did.`,
      fix: fixes.length > 0 ? fixes.join("; ") : undefined,
    });
  }

  // ---- 8. 可选：实发一张自检卡 ----
  if (opts.send) {
    try {
      const url = resolveEnvPlaceholders({ url: c.notify.feishu_webhook_url }).url;
      // 探针卡必须与真实投递用**同一个词**：缺 keyword 时运行时填 BRAND（config.ts 的 ??=），
      // 这里若用原始的 undefined，卡片就不带关键词元素 → 明明能投递却报"被拒收"。
      const effectiveKeyword = c.notify.keyword ?? BRAND;
      // 正文刻意不含产品名：闸门匹配整卡，用真实报告当探针会假通过
      const card = buildFeishuCard("completed", "task_selfcheck", "self-check card: body contains no product name", effectiveKeyword);
      const res = await sendFeishuCard(url, card, { dryRun: false, fetchImpl: opts.fetchImpl, delays: opts.delays });
      if (res.ok) {
        findings.push({ severity: "ok", title: "Self-check card delivered", detail: "Feishu returned code=0" });
      } else {
        const known = res.code !== null ? FEISHU_ERRORS[String(res.code)] : undefined;
        findings.push({
          severity: "error",
          title: "Self-check card was rejected",
          // code 必须进结论：它是"改关键词"（19024）与"换地址"（19001）的唯一判据，
          // MCP 侧拿不到 stderr（MCP 侧此前只能看到一个布尔值）
          detail: `Feishu returned code=${res.code ?? "no response"} msg=${res.msg || "(empty)"}${known ? ` (${known.meaning})` : ""}.`,
          fix: known?.fix,
        });
      }
    } catch (e) {
      const msg = (e as Error).message;
      findings.push({
        severity: "error",
        title: "Failed to send the self-check card",
        detail: msg,
        // 别把人引到没坏的东西上：placeholder 报错是"变量没进进程环境"，不是"地址失效"
        fix: /env placeholder/.test(msg)
          ? `add the variable to ${join(home, ".env")} (or export it into the process env), then retry`
          : "check whether FEISHU_WEBHOOK_URL is valid",
      });
    }
  }

  sortFindings();
  const hasError = findings.some((f) => f.severity === "error");
  const summary = hasError
    ? `${findings.filter((f) => f.severity === "error").length} problem(s) found — the notification path is broken`
    : findings.some((f) => f.severity === "warn")
      ? "Config is usable, but one item needs attention"
      : "All good";
  return { ok: !hasError, summary, findings, notify_failures: stats };
}
