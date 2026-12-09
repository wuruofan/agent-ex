/**
 * `agent-ex init` —— 交互式 onboarding。
 * 自动探测 agent CLI 绝对路径、引导填写 profile 与密钥，生成：
 *   $AGENT_EX_HOME/config.json   —— 只含 {env:VAR} 占位符，零明文密钥
 *   $AGENT_EX_HOME/.env          —— 真实密钥，chmod 600，本地文件不提交不同步
 * 完成后用 loadConfig() 自校验，并提示可编辑 config.json 调整模型别名/默认 env。
 *
 * 密钥处理策略：
 *   - preset（minimax/deepseek）：检测对应环境变量 → 掩码展示 → 问 "Use this value? (Y/n)"（Enter=Y）；
 *     拒绝后粘贴新值或 Enter=skip。config 占位符沿用预设的 token_var。
 *   - custom：只粘贴（无标准变量名可检测）；占位符变量名从 profile 名派生（apiKeyVarFor）。
 *   - 检测到/粘贴到的值写入 .env（幂等）；config.json 始终是 {env:VAR}。
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { join, dirname, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentExHome, ensureRuntimeDirs } from "./paths.js";
import { loadConfig, validateConfig, type Config, type ProfileCost } from "./config.js";
import { packageVersion } from "./pkg-version.js";
import { BRAND, HOME_DIR_NAME } from "./brand.js";
import { BUILTIN_PROFILES, ZEN_FREE_PROFILE_NAME } from "./config-cmd.js";
import { diffConfigs, renderChangeWarning } from "./init-changes.js";
import { ansi } from "./ansi.js";
import { MARK } from "./marks.js";
// 工具链探测与 worker PATH 是同一件事的两面（agent-env.ts 是唯一真相源），
// doctor 也消费它 —— 不在本文件里复制第二份。
import { detectToolchainDirs, which } from "./agent-env.js";
// 只取版本常量（零 child_process）—— `bootstrap.js` 才是那个必须动态 import 的模块
import { OPENCODE_VERSION } from "./opencode-runtime.js";

type RL = ReturnType<typeof createInterface>;

/** 本工具支持的 agent CLI（名字 = config 里的 executor 名）。 */
export const AGENT_CLIS = ["claude", "opencode"] as const;

export interface DetectedCli {
  name: string;
  /** 绝对路径（`command -v` 的结果）。 */
  bin: string;
}

/**
 * 探测可用的 agent CLI。
 *
 * `whichFn` 可注入：测试不能依赖开发机装了什么（§9 的"PATH 巧合"同款问题）。
 */
export function detectAgentClis(whichFn: (name: string) => string | null = which): DetectedCli[] {
  const out: DetectedCli[] = [];
  for (const name of AGENT_CLIS) {
    const bin = whichFn(name);
    if (bin) out.push({ name, bin });
  }
  return out;
}

/**
 * 探测结果的展示。
 *
 * 原先是 `detected: claude=(not found)  opencode=/path` —— 给机器看的：
 * "没找到"与"找到了"平铺在同一行，用户得自己分辨哪个可用。
 *
 * 现在两个候选**都列出来**，用颜色区分（找到=绿、没找到=暗）：
 * 只列找到的那个会让人看不出"另一个到底是没有、还是压根不支持"。
 */
export function renderDetectedClis(found: DetectedCli[]): string {
  const lines = AGENT_CLIS.map((name) => {
    const hit = found.find((f) => f.name === name);
    return hit
      ? `  ${ansi.green(MARK.ok)} ${name.padEnd(9)} ${hit.bin}`
      : `  ${ansi.dim(MARK.error)} ${ansi.dim(name.padEnd(9) + "not found on PATH")}`;
  });
  const header = found.length === 0
    ? ansi.yellow("No agent CLI found on PATH")
    : ansi.bold("Agent CLIs on PATH");
  return `${header}\n${lines.join("\n")}`;
}

async function ask(rl: RL, prompt: string, def?: string): Promise<string> {
  // 默认值用暗色：它是"回车即可"的提示，不该和正题一样抢注意力
  const suffix = def !== undefined ? ` ${ansi.dim(`[${def}]`)}` : "";
  return (await rl.question(`${ansi.cyan(prompt)}${suffix}${ansi.dim(":")} `)).trim();
}

/**
 * yes/no 型提问。
 *
 * 为什么不用普通 `ask` + `[Y/n]` 后缀：
 *  - `[N]` 只说"默认值是 N"，没说还能按什么。Unix 惯例是 `(y/N)`——
 *    **小写=可选的答案，大写=回车即取的默认值**，一眼看出"按 N 就是不"。
 *  - 返回值直接是 boolean，调用方不会各写一遍大小写/空串的归一化（漏一处就是 bug）。
 *
 * 非法输入不重问而是按默认值处理：重问意味着在 readline 里循环，
 * 一旦输入流已经 EOF（管道/脚本场景），第二次 question() 会抛 "readline was closed"。
 */
async function askYesNo(rl: RL, prompt: string, defaultYes: boolean): Promise<boolean> {
  const hint = defaultYes ? "(Y/n)" : "(y/N)";
  const answer = (await rl.question(`${ansi.cyan(prompt)} ${ansi.dim(hint)}${ansi.dim(":")} `)).trim().toLowerCase();
  if (answer === "") return defaultYes;
  if (answer === "y" || answer === "yes") return true;
  if (answer === "n" || answer === "no") return false;
  console.log(ansi.dim(`  (please answer y or n — treating it as "${defaultYes ? "yes" : "no"}")`));
  return defaultYes;
}

/** 通用 claude 环境变量默认值：自动并入每个 claude profile，用户可事后编辑 config.json 调整。 */
export const DEFAULT_CLAUDE_ENV: Record<string, string> = {
  API_TIMEOUT_MS: "3000000",
};

interface Preset {
  base_url: string;
  model: string;
  small?: string;
  opus?: string;
  haiku?: string;
  /** 该 provider 密钥的标准环境变量名（init 据此检测环境里的值）。 */
  token_var: string;
  extra?: Record<string, string>;
}

/** provider 预设 = base_url + 默认模型 + 密钥变量名；未来加 provider 只需加一条（数据驱动，不碰逻辑）。 */
const PRESETS: Record<string, Preset> = {
  minimax: {
    base_url: "https://api.minimaxi.com/anthropic",
    model: "MiniMax-M3[1m]",
    small: "MiniMax-M3[1m]", opus: "MiniMax-M3[1m]", haiku: "MiniMax-M3[1m]",
    token_var: "MINIMAX_API_KEY",
    extra: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "384000" },
  },
  deepseek: {
    base_url: "https://api.deepseek.com/anthropic",
    model: "deepseek-v4-pro[1m]",
    small: "deepseek-v4-pro[1m]", opus: "deepseek-v4-pro[1m]", haiku: "deepseek-v4-flash[1m]",
    token_var: "DEEPSEEK_API_KEY",
  },
};

/** custom 时密钥的 .env 变量名：从 profile 名派生（myprov → MYPROV_API_KEY），多 custom profile 互不冲突。 */
export function apiKeyVarFor(profile: string): string {
  const base = profile.trim().toUpperCase().replace(/[^A-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "DEFAULT";
  return `${base}_API_KEY`;
}

/** provider preset → claude executor 所需的 profile.env（密钥为 {env:VAR} 占位符 + 通用默认 env）。 */
export function presetEnv(presetName: string, tokenVar: string): Record<string, string> {
  if (presetName === "custom") return {};
  const p = PRESETS[presetName] ?? PRESETS.minimax;
  return {
    ...DEFAULT_CLAUDE_ENV,
    ANTHROPIC_BASE_URL: p.base_url,
    ANTHROPIC_AUTH_TOKEN: `{env:${tokenVar}}`,
    ANTHROPIC_MODEL: p.model,
    ANTHROPIC_SMALL_FAST_MODEL: p.small ?? p.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: p.small ?? p.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: p.opus ?? p.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: p.haiku ?? p.model,
    ...(p.extra ?? {}),
  };
}

/** 掩码展示密钥：sk-abc…wxyz（前 3 后 4），确认用对账号又不泄露。 */
function maskSecret(v: string): string {
  return v.length > 8 ? `${v.slice(0, 3)}…${v.slice(-4)}` : "***";
}

/**
 * 密钥/URL 采集（两步语义各自自洽）：
 *   detect=true 且环境里有值 → 掩码展示，问 "Use this value? (Y/n)"（Enter=Y，符合默认值惯例）；
 *     拒绝（n）才进入下一步 → 粘贴新值，或 Enter=skip。
 *   detect=false（custom）→ 直接粘贴或跳过。
 * 返回解析到的真实值；undefined 表示跳过（保留占位符，不写 .env）。
 */
async function collectSecret(
  rl: RL | undefined,
  opts: { label: string; varName: string; detect: boolean },
): Promise<string | undefined> {
  // 非交互（--yes）下不采集任何密钥：留占位符 + 末尾的提醒，比把空串写进 .env 更好
  // （空串会让运行时拿到一个"已配置但为空"的变量，报错点离真正原因更远）。
  if (!rl) return undefined;
  const detected = opts.detect ? process.env[opts.varName] : undefined;
  if (detected) {
    // "Detected X = sk-abc…wxyz" 单独一行，问题另起一行 ⇒ 两件事都看得清
    console.log(`Detected ${opts.varName} = ${maskSecret(detected)}`);
    if (await askYesNo(rl, "Use this value?", true)) return detected;
  }
  const b = (await ask(rl, `Paste ${opts.label} (or Enter to skip)`)).trim();
  return b || undefined;
}

/** 读 .env（保留出现顺序，跳过空行/注释；同 key 只取首个）。 */
function readEnv(envPath: string): { keys: string[]; map: Map<string, string> } {
  const keys: string[] = [];
  const map = new Map<string, string>();
  if (!existsSync(envPath)) return { keys, map };
  for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw || raw.startsWith("#")) continue;
    const eq = raw.indexOf("=");
    if (eq <= 0) continue;
    const k = raw.slice(0, eq).trim();
    const v = raw.slice(eq + 1).trim();
    if (k && !map.has(k)) { map.set(k, v); keys.push(k); }
  }
  return { keys, map };
}

/**
 * 把 entries 合并进 $home/.env（chmod 600）。幂等：与已有值相同则不重写。
 * 返回本次实际写入的 key 列表。
 */
export function writeEnvFile(home: string, entries: Record<string, string>): string[] {
  const envPath = join(home, ".env");
  const { keys, map } = readEnv(envPath);
  const written: string[] = [];
  for (const [k, v] of Object.entries(entries)) {
    if (map.get(k) === v) continue;
    if (!map.has(k)) keys.push(k);
    map.set(k, v);
    written.push(k);
  }
  if (written.length === 0) return written;
  const body = keys.map((k) => `${k}=${map.get(k)}`).join("\n") + "\n";
  writeFileSync(envPath, body, { mode: 0o600 });
  chmodSync(envPath, 0o600);
  return written;
}

export interface InitAnswers {
  executor: string;
  bin: string;
  profile: string;
  env: Record<string, string>;
  /**
   * 成本档。**必填**（不是可选）：init 是"从零生成"一份新配置，
   * 来源决定档位（zen free ⇒ free；自带 key / claude ⇒ metered），没有"没想好"这一态。
   */
  cost: ProfileCost;
  notify: { feishu_webhook_url: string; dry_run?: boolean; keyword?: string };
  timeout_sec: number;
  /** 探测到的工具链目录（进 worker PATH；空/缺省时不写这个键）。 */
  path_dirs?: string[];
}

/**
 * 各 executor 的默认「无人值守」权限开关（语义相同、参数名不同）：
 * - claude：`--dangerously-skip-permissions`
 * - opencode：`--auto`（v1.18.33 的文档化开关；`--dangerously-skip-permissions` 虽仍被解析，
 *   但未见于 `opencode run --help`，属未文档化兼容，不作为默认值）
 */
export const DEFAULT_EXTRA_FLAGS: Record<string, string[]> = {
  claude: ["--dangerously-skip-permissions"],
  opencode: ["--auto"],
};

/** 纯函数：答案 → config 对象。脱离 readline，便于单测与自校验复用。 */
export function buildConfig(a: InitAnswers) {
  return {
    executors: { [a.executor]: { bin: a.bin, extra_flags: DEFAULT_EXTRA_FLAGS[a.executor] ?? [] } },
    profiles: {
      [a.profile]: {
        executor: a.executor,
        env: a.env,
        cost: a.cost,
        ...(a.path_dirs && a.path_dirs.length ? { path_dirs: a.path_dirs } : {}),
      },
    },
    notify: a.notify,
    defaults: { profile: a.profile, timeout_sec: a.timeout_sec },
  };
}

/**
 * 纯函数：配置引用了、但 .env 里没有的密钥变量名（没有则 undefined）。
 *
 * 只有配置**真的引用了** `{env:VAR}` 占位符时才谈得上"缺密钥"。
 * opencode 的 zen free 是零密钥的，profile env 里根本没有 `{env:...}`——
 * 2026-10-26 实测：原先这里兜底成 `{env:MINIMAX_API_KEY}`，导致 opencode + zen free
 * 跑完 init 必出"去设 MINIMAX_API_KEY，否则任务会失败"的假警报。
 */
export function missingTokenKey(env: Record<string, string>, envKeys: ReadonlySet<string>): string | undefined {
  const m = /^\{env:(.+)\}$/.exec(env.ANTHROPIC_AUTH_TOKEN ?? "");
  if (!m) return undefined;
  return envKeys.has(m[1]) ? undefined : m[1];
}

/**
 * 纯函数：opencode 分支的问答结果 → profile 名与 env。
 *
 * 关键不变量：**zen free 时，名字与 env 都取内置 preset 那一份**。
 * 于是 `agent-ex init` 产出的 profile 与 `agent-ex profile create opencode-zen-free`
 * 完全一致（同名、同 env）——用户后面再跑 profile create 会得到"已存在"，
 * 而不是多出一个同义但名字不同的 profile（init 原先把它叫 "default"，
 * 且漏掉 ZEN_FREE_PREFER，于是两套配置各说各话）。
 *
 * 名字仍可由用户覆盖（nameAnswer 非空即生效）；env 不随改名变——
 * 它描述的是"用哪套模型配置"，不是"叫什么"。
 */
export function planOpencodeProfile(
  zen: boolean,
  nameAnswer: string,
): { profile: string; env: Record<string, string>; cost: ProfileCost } {
  // 非 zen（自带 key 的 opencode）走计费档；zen free 确定免费。
  if (!zen) return { profile: nameAnswer.trim() || "default", env: {}, cost: "metered" };
  const builtin = BUILTIN_PROFILES[ZEN_FREE_PROFILE_NAME];
  // 深拷贝：直接挂 builtin.env 会让后续的 `profile set` 原地改到**进程内的常量**上
  return { profile: nameAnswer.trim() || ZEN_FREE_PROFILE_NAME, env: { ...builtin.env }, cost: "free" };
}

/**
 * 解析当前运行 init 的 node 解释器绝对路径（用于 MCP 配置里）。
 * 刻意不用 process.execPath 之外的手段：execPath 就是真实解释器，天然带 shebang 的
 * `#!/usr/bin/env node` 之外的绝对路径，避免 MCP 客户端 spawn 时依赖 PATH。
 */
export function nodeExecPath(): string {
  return process.execPath;
}

/**
 * 生成可直接粘贴进宿主 MCP 配置的片段。
 * **为什么必须用绝对路径**：MCP 客户端 spawn 子进程时不继承用户 shell 的 PATH——
 * `node_modules/.bin` 只有 npm 脚本执行时才临时注入。所以 `{command:"agent-ex"}`
 * 这类裸命令名在 IDE（GUI 应用不读 .zshrc，尤其 nvm 用户）里会直接 command not found。
 * 2026-10-10 实测：同一台机器 PATH 不含 .bin 时裸命令名失败、绝对路径正常。
 *
 * @param serverEntry server 入口的绝对路径
 * @param home        数据目录；**非默认路径时**把 `AGENT_EX_HOME` 写进片段的 `env`
 *                    （MCP client 拉起的 server 进程需要它，否则会落到默认 `~/.agent-ex`）
 */
export function mcpServerSnippet(serverEntry: string, home?: string): string {
  const entry: Record<string, unknown> = {
    command: nodeExecPath(),
    args: [serverEntry],
  };
  const h = home ?? agentExHome();
  if (h !== join(homedir(), HOME_DIR_NAME)) {
    entry.env = { AGENT_EX_HOME: h };
  }
  return JSON.stringify({ mcpServers: { [BRAND]: entry } }, null, 2);
}

/** TOML 基本字符串：反斜杠与双引号必须转义（Windows 路径会踩到）。 */
function tomlString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Codex（ChatGPT 桌面 app / `codex` CLI）的等价片段 —— 它读 TOML，不吃 JSON，
 * 上面那份 `mcpServers` 直接拷过去是不认的。
 *
 * `default_tools_approval_mode = "approve"` 是刻意写进默认片段的：不加的话
 * **每次 MCP 工具调用都会停一次 allow 询问**；`codex exec` 下更糟 —— 非交互模式弹不出
 * 询问框，调用直接报 `interactive approval is unavailable in exec mode`。
 * 取值 auto(默认)/prompt/writes/approve，其中 `writes` 只对「服务端标了只读」的工具放行，
 * 而 agent-ex 一个只读标记都没打 ⇒ 在这里等同 `prompt`。
 */
export function codexMcpServerSnippet(serverEntry: string, home?: string): string {
  const out = [
    `[mcp_servers.${BRAND}]`,
    `command = ${tomlString(nodeExecPath())}`,
    `args = [${tomlString(serverEntry)}]`,
    `default_tools_approval_mode = "approve"`,
  ];
  const h = home ?? agentExHome();
  if (h !== join(homedir(), HOME_DIR_NAME)) {
    out.push("", `[mcp_servers.${BRAND}.env]`, `AGENT_EX_HOME = ${tomlString(h)}`);
  }
  return out.join("\n");
}

/**
 * 本机是否装了 Codex —— 决定要不要打印那份 TOML（没装的人不该看到噪音）。
 *
 * 判据刻意是**配置目录/文件是否存在**，不是 PATH 上有没有 `codex`：ChatGPT 桌面 app
 * 自带的 CLI 并不在 PATH 上（2026-12-09 实测它在 app bundle 里），但 `~/.codex/config.toml`
 * 是 CLI 与桌面 app 共用的一份。`CODEX_HOME` 优先，与 codex 自身的解析顺序一致。
 */
export function codexConfigPresent(): boolean {
  const dir = process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
  return existsSync(join(dir, "config.toml")) || existsSync(dir);
}

/**
 * init 结束后打印"下一步"，含飞书通知的自检提示。
 *
 * 为什么要专门提示 dry_run：init 写出的 config 一律 `dry_run: true`（安全默认），
 * 于是"配好了却没收到通知"是最常见的第一手困惑 —— 卡片只打到 stderr。
 * 这里把这一句和它的修复命令直接摆出来。
 *
 * ⚠️ `AGENT_EX_HOME` 的 export **只在非默认路径时保留**：MCP 片段里的 `env` 只影响
 * MCP client 拉起的 server 进程；用户随后手敲的 `agent-ex config set …` / `doctor --send`
 * 仍在没有该变量的 shell 里 ⇒ 会读写默认 `~/.agent-ex`。删掉这一步 = "静默打错目录"。
 *
 * `opts.codex` 由调用方（探测到本机装了 Codex）传入，而不是在这里读文件系统：
 * 这个函数是纯的，输出可被测试钉住；探测放在 `codexConfigPresent()` 里单独测。
 */
export function nextSteps(home: string, serverEntry: string, opts: { codex?: boolean } = {}): string {
  const customHome = home !== join(homedir(), HOME_DIR_NAME);
  const out: string[] = [];
  if (customHome) {
    out.push(
      `Set the data dir for this shell first (every agent-ex command below needs it):`,
      `  export AGENT_EX_HOME=${home}`,
      "",
    );
  }
  out.push(
    "Next steps:",
    "",
    "1) Register the MCP server in your client (Trae: TRAE SOLO CN/User/mcp.json,",
    "   WorkBuddy: ~/.workbuddy/mcp.json):",
    indentBlock(mcpServerSnippet(serverEntry, home)),
    "   Use absolute paths — MCP clients don't inherit your shell PATH.",
  );
  if (opts.codex) {
    out.push(
      "   Codex (ChatGPT app / `codex` CLI, ~/.codex/config.toml) reads TOML instead:",
      indentBlock(codexMcpServerSnippet(serverEntry, home)),
      "   Keep default_tools_approval_mode, or every Codex tool call stops for approval.",
    );
  }
  out.push(
    "",
    "2) Install the dispatch skill (recommended):",
    "     agent-ex skill install",
    "",
    "3) Feishu notifications are in dry-run mode — nothing is delivered yet:",
    "     agent-ex config set notify.dry_run false",
    "     agent-ex doctor --send",
    "",
    "Tune later: agent-ex config set <key> <value> | agent-ex profile set <profile> <KEY> <value>",
  );
  return out.join("\n");
}

/** 给多行文本每行加五个空格缩进（与下面的命令块对齐）。 */
function indentBlock(text: string): string {
  return text
    .split("\n")
    .map((l) => `     ${l}`)
    .join("\n");
}

/**
 * 读既有 config（宽容解析）。
 *
 * 宽容是刻意的：config 可能已经坏了（手改出错 / 迁移写坏），而 init 的职责是**修复**它，
 * 不能因为 JSON 解析失败就崩在门口——那种情况下用户看到的是"init 报了个语法错误"，
 * 而不是"你的 config 坏了，init 会重写它"。因此解析失败按 null 处理（=当成没有旧 config），
 * 但把警告留给变更预告那一段去说。
 */
function readExistingConfig(cfgPath: string): Config | null {
  if (!existsSync(cfgPath)) return null;
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as Config;
    return cfg && typeof cfg === "object" ? cfg : null;
  } catch {
    return null;
  }
}

/** 备份文件后缀：20261016-142530（本地时间，排序友好）。 */
function timestampSuffix(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 自举结果的最小结构。
 *
 * 刻意不 import `bootstrap.js` 的类型：那是一个**只允许动态 import** 的模块（决策 E），
 * 这里只声明 init 用得到的字段。结构兼容，不需要类型耦合。
 */
export type InstallOutcome =
  | { ok: true; bin: string; version: string; reused: boolean }
  | { ok: false; code: string; detail: string; attempts: { registry: string; tail: string }[] };

export type InstallerFn = (opts: { home: string; onProgress?: (message: string) => void }) => Promise<InstallOutcome>;

export interface InitOptions {
  /**
   * 探测 agent CLI 的实现（默认走 `command -v`）。
   *
   * 可注入是为了让测试**不依赖开发机装了什么**：init 的问答流程会随
   * "探测到几个 CLI"变化（只找到一个就不再问"用哪个"），若探测结果依赖
   * 开发机环境，测试就会变成"这台机器恰好装了 X"的巧合。
   */
  which?: (name: string) => string | null;
  /**
   * 自举实现（默认动态 import `bootstrap.js`）。注入是为了让测试**不联网、不落 174MB**。
   */
  installer?: InstallerFn;
  /**
   * 非交互模式（`--yes`）：所有选择取默认值、所有确认按 yes，不读 stdin。
   *
   * 唯一的例外是「要不要下载 opencode」——那必须由 `downloadOpencode` 显式开启，
   * `--yes` 单独跑**不会**联网拉 174MB（见 spec D6）。
   */
  yes?: boolean;
  /** 探测不到任何 CLI 时允许下载 opencode。 */
  downloadOpencode?: boolean;
}

/**
 * 零 CLI 时的兜底（spec §5.1）：问「要不要我们下 opencode」，成功则返回它的绝对路径。
 *
 * 返回 null = 走老路（用户自己装、手动输路径）。
 *
 * 三条硬边界：
 *  - `--yes` 单独跑**不下载**：174MB 必须是显式决定（D6）；没有 `--download-opencode` 就
 *    exit 2 并给出可复制的那条命令，而不是悄悄联网。
 *  - 下载前必问一次 y/N，默认 **N**：这是用户可感知的外部动作（下载 + 之后执行第三方二进制）。
 *  - 失败时打印每个源的 stderr 尾部：只说"失败了"等于让用户自己猜是网络、镜像还是权限。
 */
async function resolveMissingCli(d: {
  askQ: (prompt: string, def?: string) => Promise<string>;
  askYN: (prompt: string, defaultYes: boolean) => Promise<boolean>;
  opts: InitOptions;
  home: string;
}): Promise<string | null> {
  // 钉当前包版本（与 `agent_ex_submit` 的 next_command 同一口径）：npx 拉 latest
  // 可能装到比这个进程新的版本，而新版本写出的 config 这份代码未必认识。
  const installCommand = `npx agent-ex-mcp@${packageVersion()} init --yes --download-opencode`;

  if (d.opts.yes && !d.opts.downloadOpencode) {
    console.error(`${ansi.red(MARK.error)} No coding-agent CLI found (claude / opencode).`);
    console.error(`  Install one, or let ${BRAND} download opencode ${OPENCODE_VERSION}:`);
    console.error(`  ${ansi.cyan(installCommand)}`);
    process.exit(2);
  }

  let proceed = d.opts.downloadOpencode === true;
  if (!proceed) {
    console.log(
      [
        "",
        `No coding-agent CLI found (claude / opencode). ${BRAND} needs one to run tasks.`,
        "",
        `  1) Download opencode ${OPENCODE_VERSION} from npm (~174 MB, MIT licence) — free models, no API key  [default]`,
        "  2) I'll install one myself — I'll enter its absolute path",
        "  3) Quit",
        "",
      ].join("\n"),
    );
    const choice = (await d.askQ("Which?", "1")).trim();
    if (choice === "3" || choice.toLowerCase() === "q") {
      console.log("Aborted.");
      process.exit(1);
    }
    if (choice !== "1") return null;
    proceed = await d.askYN(
      `Download opencode ${OPENCODE_VERSION} from npm (~174 MB, MIT licence, free models, no API key)?`,
      false,
    );
    if (!proceed) return null;
  }

  // 默认实现才 import bootstrap —— 注入了 installer 的测试完全不会走这条链
  const install: InstallerFn = d.opts.installer ?? (async (o) => (await import("./bootstrap.js")).ensureOpencode(o));
  const res = await install({
    home: d.home,
    onProgress: (m) => console.log(`${ansi.dim(MARK.info)} ${m}`),
  });

  if (res.ok) {
    const note = res.reused ? " (already installed)" : "";
    console.log(`${ansi.green(MARK.ok)} opencode ${res.version}${note} at ${ansi.bold(res.bin)}\n`);
    return res.bin;
  }

  console.error(`${ansi.red(MARK.error)} Could not install opencode: ${res.detail}`);
  for (const a of res.attempts) {
    console.error(`  ${ansi.dim(a.registry)}`);
    if (a.tail) console.error(ansi.dim(a.tail.split("\n").map((l) => `    ${l}`).join("\n")));
  }
  console.error(`  ${ansi.dim("Retry:")} ${ansi.cyan(installCommand)}`);
  process.exit(1);
}

export async function runInit(input: NodeJS.ReadableStream = process.stdin, opts: InitOptions = {}): Promise<void> {
  const home = agentExHome();
  ensureRuntimeDirs();
  const cfgPath = join(home, "config.json");
  // 非交互（--yes）下**不建** readline：stdio 被管道接管时，一个活着的 Interface 会让进程
  // 等一个永远不会来的 EOF。问答全部走下面的 askQ / askYN（它们直接返回默认值）。
  const rl = opts.yes ? undefined : createInterface({ input, output: process.stdout });
  const askQ = async (prompt: string, def?: string): Promise<string> => (rl ? ask(rl, prompt, def) : (def ?? ""));
  // `--yes` 声称"对一切确认回答 yes"：若这里返回 def，`Continue? [N]` 会让非交互重跑直接
  // abort，与 flag 的字面语义矛盾。
  const askYN = async (prompt: string, defaultYes: boolean): Promise<boolean> =>
    rl ? askYesNo(rl, prompt, defaultYes) : true;

  try {
    if (existsSync(cfgPath)) {
      // 这里只做"廉价退出"，不做"知情同意"：此刻还不知道新 config 长什么样（问答还没开始），
      // 所以问"要不要覆盖"是在让用户对一个未知后果点头。知情同意放在写盘前那一刻
      // （那时新旧两份都在手上，能逐项列出差异）。
      //
      // 提示分三行：一行长文本会顶满终端宽度、还把问题挤在末尾。
      console.log(`${ansi.yellow(MARK.warn)} ${ansi.bold(cfgPath)} already exists.`);
      console.log(ansi.dim("  Re-running init REWRITES it — you will see exactly what changes before anything is written."));
      if (!(await askYN("Continue?", false))) { console.log("Aborted."); return; }
    }

    // ---- 探测可用的 agent CLI ----
    // 只列真正找到的；**只找到一个时不再问"用哪个"**（答案已经唯一），
    // 找到多个才问。
    const found = detectAgentClis(opts.which);
    console.log(renderDetectedClis(found));

    // ---- 探测工具链目录（给 worker 的 PATH 补料）----
    // 自动的、不问问题：用户不必知道自己的 node/npm/bun 装在哪。
    // 空数组不报警 —— 机器上本来就没有 node 也不是 init 该管的。
    const toolchainDirs = detectToolchainDirs(opts.which);
    if (toolchainDirs.length > 0) {
      console.log(
        `${ansi.dim(MARK.info)} Adding toolchain dirs to the worker PATH (editable in config.json): ${toolchainDirs.join(", ")}`,
      );
    }

    let executor: string;
    let detected: string | null = null;
    let bin = "";
    // 自举已经拿到了确切路径 ⇒ 不再问"绝对路径"（问一遍等于让用户抄一次刚打印出来的东西）。
    // ⚠️ 刻意只影响这一档：前两档（找到 1 个 / 找到 2 个）的询问与文案一字不动。
    let skipBinPrompt = false;
    if (found.length === 1) {
      // 只有一个可用项 ⇒ 问"claude 还是 opencode"是白问（默认还是 claude 的话更糟：
      // 用户直接回车就会配出一个**根本没装**的 executor，还得再手打一遍它的路径）。
      executor = found[0].name;
      detected = found[0].bin;
      // 说清"为什么是它"：用户得知道这是**唯一**可用的，而不是我们随便挑的
      const missing = AGENT_CLIS.filter((n) => n !== executor).join(", ");
      console.log(`${ansi.green(MARK.ok)} Using ${ansi.bold(executor)} ${ansi.dim(`(${detected}) — the only one installed; ${missing} not found`)}\n`);
    } else if (found.length > 1) {
      const names = found.map((f) => f.name);
      const answer = (await askQ(`Which agent CLI to use? (${names.join("/")})`, found[0].name)).toLowerCase();
      const chosen = found.find((f) => f.name === answer);
      if (!chosen) {
        console.log(`${ansi.yellow(MARK.warn)} Unknown agent CLI "${answer}" — using ${found[0].name}`);
      }
      executor = (chosen ?? found[0]).name;
      detected = (chosen ?? found[0]).bin;
    } else {
      // 一个都没找到：先给「我们帮你装一个」的出路（spec §5.1），再退回「问用户要路径」。
      // 顺序很重要——先问路径的话，新机器用户（最需要这条出路的那个）第一眼就看到
      // 一个他答不上来的问题。
      const bootstrapped = await resolveMissingCli({ askQ, askYN, opts, home });
      if (bootstrapped) {
        executor = "opencode";
        bin = bootstrapped;
        skipBinPrompt = true;
        // 与"恰好一个 CLI"那条路径说同一句话，避免两条路径的措辞分叉
        console.log(`${ansi.green(MARK.ok)} Using ${ansi.bold("opencode")} ${ansi.dim(`(${bootstrapped}) — downloaded by ${BRAND}; free models, no API key`)}\n`);
      } else {
        executor = (await askQ("Agent CLI to configure (claude/opencode)", "claude")).toLowerCase() || "claude";
        if (executor !== "claude" && executor !== "opencode") {
          console.log(`${ansi.yellow(MARK.warn)} Unknown agent CLI "${executor}", falling back to claude`);
          executor = "claude";
        }
      }
    }

    if (!skipBinPrompt) {
      bin = (await askQ(`Absolute path to ${executor} binary`, detected ?? "")).trim();
      if (!bin && detected) bin = detected;
      if (!bin) { console.error(`${ansi.red(MARK.error)} No binary path provided; aborting.`); process.exit(1); }
    }

    const envUpdates: Record<string, string> = {};
    let env: Record<string, string> = {};
    let profile: string;
    let cost: ProfileCost;

    if (executor === "claude") {
      // claude 分支里 profile 名必须**先**问：custom 的密钥变量名由它派生
      profile = (await askQ("Profile name", "default")).trim() || "default";
      const presetName = (await askQ("Provider preset (minimax/deepseek/custom)", "minimax")).toLowerCase() || "minimax";
      let tokenVar: string;
      if (presetName === "custom") {
        const base = (await askQ("ANTHROPIC_BASE_URL")).trim();
        const model = (await askQ("ANTHROPIC_MODEL")).trim();
        tokenVar = apiKeyVarFor(profile);
        env = { ...DEFAULT_CLAUDE_ENV, ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: `{env:${tokenVar}}`, ANTHROPIC_MODEL: model };
      } else {
        const p = PRESETS[presetName] ?? PRESETS.minimax;
        tokenVar = p.token_var;
        env = presetEnv(presetName, tokenVar);
      }
      // custom 无标准变量名可检测 → 只粘贴
      const secret = await collectSecret(rl, { label: "API key", varName: tokenVar, detect: presetName !== "custom" });
      if (secret) envUpdates[tokenVar] = secret;
      // claude（任何 provider）都是计费档
      cost = "metered";
    } else {
      console.log(`${ansi.dim(MARK.info)} opencode: the provider is managed by opencode itself (opencode auth login / opencode.json); agent-ex only launches it. For extra env vars, add them to the profile's env later.`);
      // zen free：零密钥、模型集会轮换 → 用 {model:zen-free} 占位符让 runner 每次 spawn 时动态解析。
      const zen = await askYN("Use opencode zen free model (auto-resolving, no key needed)", true);
      // profile 名在 zen **之后**问：zen 决定默认名（内置 preset 名）与 env
      const nameAnswer = await askQ("Profile name", zen ? ZEN_FREE_PROFILE_NAME : "default");
      const plan = planOpencodeProfile(zen, nameAnswer);
      profile = plan.profile;
      env = plan.env;
      cost = plan.cost;
      if (zen) {
        console.log(
          `${ansi.dim(MARK.info)} Using built-in profile "${ZEN_FREE_PROFILE_NAME}" — ` +
            `same config as "agent-ex profile create ${ZEN_FREE_PROFILE_NAME}".`,
        );
      }
    }

    const feishuSecret = await collectSecret(rl, { label: "Feishu webhook URL", varName: "FEISHU_WEBHOOK_URL", detect: true });
    if (feishuSecret) envUpdates.FEISHU_WEBHOOK_URL = feishuSecret;
    const notify = { feishu_webhook_url: "{env:FEISHU_WEBHOOK_URL}", dry_run: true, keyword: BRAND };

    const timeoutRaw = (await askQ("Default timeout (seconds)", "3600")).trim();
    const timeout = Number.parseInt(timeoutRaw, 10) || 3600;

    const config = buildConfig({ executor, bin, profile, env, cost, notify, timeout_sec: timeout, path_dirs: toolchainDirs });

    // ---- 覆盖前的变更预告：让用户知道"要放弃什么"再决定 ----
    // 位置在这里（而不是流程开头）是因为"要变成什么"必须等问答结束才知道；
    // 而"现在有什么"在读旧 config 时就有了。两份信息齐了才谈得上预告。
    const oldCfg = readExistingConfig(cfgPath);
    const changes = diffConfigs(oldCfg, config as Config);
    if (changes.length > 0) {
      console.log(renderChangeWarning(changes));
      const proceed = await askYN("Apply these changes?", false);
      if (!proceed) { console.log("Aborted."); return; }
    }

    // ---- 先校验、后落盘 ----
    // 原先是"先写盘再校验"，校验失败时坏 config 已落盘、旧 config 已被覆盖且无法恢复
    // （实测：bin 路径不存在 → "config written but self-check failed" + exit 1，
    //   用户手里只剩一个坏文件）。改成写前校验，失败则旧 config 原封不动。
    try {
      validateConfig(config as Config);
    } catch (e) {
      console.error(`${ansi.red(MARK.error)} Config is invalid, nothing written: ${(e as Error).message}`);
      process.exit(1);
    }

    // 备份旧 config（覆盖是不可逆的，留一份回退路径）
    if (oldCfg) {
      const bak = `${cfgPath}.bak.${timestampSuffix()}`;
      try {
        writeFileSync(bak, readFileSync(cfgPath));
        console.log(`${ansi.dim(MARK.info)} Backed up existing config -> ${bak}`);
      } catch (e) {
        console.error(`${ansi.red(MARK.error)} Could not back up existing config: ${(e as Error).message}`);
      }
    }

    writeFileSync(cfgPath, JSON.stringify(config, null, 2) + "\n");
    console.log(`\n${ansi.dim(MARK.info)} Wrote ${cfgPath}`);

    const written = writeEnvFile(home, envUpdates);
    if (written.length > 0) {
      console.log(`${ansi.dim(MARK.info)} Wrote ${join(home, ".env")} (chmod 600): ${written.join(", ")}`);
    } else {
      console.log(`${ansi.dim(MARK.info)} .env unchanged (no new secrets written)`);
    }

    try {
      loadConfig(home);
      console.log(`${ansi.green(MARK.ok)} Config valid`);
    } catch (e) {
      console.error(`${ansi.red(MARK.error)} Config written but self-check failed: ${(e as Error).message}`);
      process.exit(1);
    }

    // 提示：占位符对应变量不在 .env（也没被采集到）→ 提醒运行时必须有值，否则任务失败
    //
    // ⚠️ 只在配置**真的引用了** {env:VAR} 密钥占位符时才提醒。
    // 原先这里有个兜底 `?? "{env:MINIMAX_API_KEY}"`，于是**没有密钥的 opencode 分支**
    // （zen free 零密钥）也会被提醒"去设 MINIMAX_API_KEY，否则任务会失败"——
    // 2026-10-26 实测：opencode + zen free 跑完 init 必出这条假警报。
    // 假警报比不提醒更坏：它把一个根本不需要密钥的配置说成"缺东西跑不起来"。
    const tokenKey = missingTokenKey(env, new Set(readEnv(join(home, ".env")).map.keys()));
    if (tokenKey) {
      console.log(`\n${ansi.yellow(MARK.warn)} ${tokenKey} not set — add it to ${join(home, ".env")} (or export it) before running the server, otherwise tasks will fail.`);
    }

    console.log(nextSteps(home, resolveServerEntry(), { codex: codexConfigPresent() }));
  } finally {
    rl?.close();
  }
}

/**
 * MCP 注册要指向的 server 入口绝对路径。
 * init 自己就在这个文件里（dist/init.js），server 入口是同目录的 dist/server.js——
 * 由当前文件位置推导，不依赖 cwd，也不需要用户自己拼。
 */
export function resolveServerEntry(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "server.js");
}

// 直接运行时自动启动：tsx src/init.ts / node dist/init.js。
// 被 server.ts import（argv[1] 是 server）时不自动跑，避免与 server 的 init 分支重复执行。
const invokedDirectly = !!process.argv[1] && fileURLToPath(import.meta.url) === pathResolve(process.argv[1]);
if (invokedDirectly) {
  runInit().catch((e) => { console.error("[agent-ex] init failed:", e); process.exit(1); });
}
