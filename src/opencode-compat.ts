/**
 * opencode 适配模式（compat）的**探测层**。
 *
 * 为什么单独一个模块：探测要起子进程（`child_process`），而 `opencode-runtime.ts` 被 doctor 静态依赖、
 * 必须零 `child_process`（AGENTS.md Project layout + `tests/bootstrap.test.ts` 的结构守卫钉住）；
 * `server.ts` 的顶层 import 也必须「每个分支都用且便宜」（硬约束 7）。
 * ⇒ 本模块**只能被动态 import**（runner 的任务分支、doctor 的体检分支）。
 *
 * 判定方式（spec §4）：探**能力**而不是版本号 —— 跑 `bin run --help`，在**合并后的 stdout + stderr**
 * 里找 `--standalone` 这个 flag 词元。1.x 的 help 全在 stderr、2.x 全在 stdout，只读一路必错。
 */
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
// 合法取值与形状判断的唯一真相源在 config.ts（校验层与决策层必须认同一套值）。
// 反向不成立：config.ts **不能** import 本模块（本模块持 child_process，见文件头）。
import { COMPAT_VALUES, isExecutorCompat, type ExecutorCompat } from "./config.js";

export type Compat = ExecutorCompat;
export { COMPAT_VALUES };

export const COMPAT_ENV_KEY = "AGENT_EX_OPENCODE_COMPAT";
export const PROBE_TIMEOUT_ENV_KEY = "AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS";
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;

/**
 * 纯函数：help 文本 → 能力判定。
 *
 * 三态是契约的一部分（spec §4.2）：
 * - 空串 / 纯空白 → `null`（什么都没拿到 ⇒ 不知道，不能猜）；
 * - 含 `--standalone` 词元 → `"v2"`；
 * - 非空但不含 → `"v1"`（「垃圾字符串」与「合法的 1.x help」在文本层面无法区分，不能要求第三态）。
 *
 * 匹配按 **token 边界**（`=` / 空白 / `,` / 行尾）而非空白边界：`--standalone, -S`、
 * `--standalone=<bool>` 这类写法在旧正则下会假阴性，而假阴性的方向是「2.x 认成 1.x」= 最危险方向。
 * 句号结尾的叙述式写法（`Use --standalone.`）仍不匹配 —— 那种形态不会出现在 help 的 FLAGS 段；
 * 反向（叙述里出现该 flag 被当成命中）只会把 1.x 认成 v2 ⇒ 1.x 响亮失败，方向可接受。
 */
export function detectStandaloneSupport(helpText: string): "v2" | "v1" | null {
  if (helpText.trim() === "") return null;
  return /(^|\s)--standalone(?:[=\s,]|$)/m.test(helpText) ? "v2" : "v1";
}

/** 一次探测的原始结果（注入点：测试用它替代真实 spawn）。 */
export interface ProbeOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  /** 超时被杀（code 也是 null，但原因不同 —— 文案要分开报，spec §5.3） */
  timedOut?: boolean;
  /** spawn 本身失败（ENOENT / EACCES…） */
  spawnError?: string;
}

export interface ProbeRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export type ProbeRun = (bin: string, args: string[], opts: ProbeRunOptions) => Promise<ProbeOutcome>;

/** 探测结论。`verdict: null` = 探测失败（不猜）；`reason` 让 runner 能分开报三种失败。 */
export interface CompatProbeResult {
  verdict: "v1" | "v2" | null;
  /** stderr 尾巴（截到 2KB）。1.x 的 help 全在 stderr，所以成功时也非空。 */
  stderr: string;
  reason?: "spawn" | "timeout" | "exit" | "empty";
}

export interface CompatProbeInput {
  bin: string;
  /** 必须与真正 spawn 的 cwd 相同（相对 bin 按它解析，spec §4.3） */
  cwd?: string;
  /** 必须与真正 spawn 的 env 相同（PATH 决定裸命令名解析到哪个二进制） */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  run?: ProbeRun;
  /** 缓存容器；缺省用模块级 Map。成功判定才进缓存（偶发失败不该被钉死）。 */
  cache?: Map<string, CompatProbeResult>;
}

const moduleCache = new Map<string, CompatProbeResult>();

/** 探测超时（毫秒）：`AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS` 可覆盖，非法值回落默认。 */
export function probeTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const v = Number(env[PROBE_TIMEOUT_ENV_KEY]);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_PROBE_TIMEOUT_MS;
}

/**
 * 默认探测实现：**与真正 spawn 同构** —— 同一个 bin 字符串、同一个 cwd、同一份 env。
 * 这样「探到的那个」与「将被 spawn 的那个」必然是同一个二进制，不依赖额外的 PATH 预解析。
 */
const defaultProbeRun: ProbeRun = (bin, args, opts) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (out: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      resolve(out);
    };
    let child;
    try {
      child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      finish({ code: null, stdout, stderr: (e as Error).message, spawnError: (e as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, opts.timeoutMs);
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      finish({ code: null, stdout, stderr: stderr + e.message, spawnError: e.message });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      finish({ code, stdout, stderr });
    });
  });

/**
 * 缓存键：尽量用 realpath（不同软链指向同一二进制时不重复探测）；
 * 解析不到（裸命令名 / 不存在的路径）就用 `cwd::bin` 原样做键 —— 探测本身是同构 spawn，
 * 预解析失败不该被当成「探测失败」。
 *
 * 键**不含 env**：同一个 bin 在不同 profile env 下理论上可能给不同的 help（wrapper），
 * 但生产上 runner 是每任务一进程、doctor 只探一个 bin ⇒ 缓存天然按任务隔离，不会跨任务生效。
 * 若将来出现「长驻进程里用不同 env 反复探同一个 bin」的消费者，必须把 env 纳入键。
 */
function cacheKeyFor(bin: string, cwd?: string): string {
  const candidate = bin.includes("/") && !isAbsolute(bin) ? resolvePath(cwd ?? process.cwd(), bin) : bin;
  try {
    if (existsSync(candidate)) return realpathSync(candidate);
  } catch { /* 权限 / 悬空软链：回落原样 */ }
  return `${cwd ?? ""}::${bin}`;
}

/** 跑一次 `bin run --help`，判定这个 bin 认不认 `--standalone`。 */
export async function probeCompat(input: CompatProbeInput): Promise<CompatProbeResult> {
  const cache = input.cache ?? moduleCache;
  const key = cacheKeyFor(input.bin, input.cwd);
  const cached = cache.get(key);
  if (cached) return cached;

  const run = input.run ?? defaultProbeRun;
  const outcome = await run(input.bin, ["run", "--help"], {
    cwd: input.cwd,
    env: input.env,
    timeoutMs: input.timeoutMs ?? probeTimeoutMs(input.env),
  });

  const stderr = outcome.stderr.slice(-2048);
  let result: CompatProbeResult;
  if (outcome.spawnError) {
    result = { verdict: null, stderr, reason: "spawn" };
  } else if (outcome.timedOut || outcome.code === null) {
    // 注入的 run 不给标志时 code=null 一律按超时处理（spec §7 的 stub 就是这个形状）
    result = { verdict: null, stderr, reason: "timeout" };
  } else if (outcome.code !== 0) {
    result = { verdict: null, stderr, reason: "exit" };
  } else {
    const verdict = detectStandaloneSupport(`${outcome.stdout}\n${outcome.stderr}`);
    result = verdict === null ? { verdict: null, stderr, reason: "empty" } : { verdict, stderr };
  }

  if (result.verdict !== null) cache.set(key, result);
  return result;
}

export interface CompatDecision {
  /** 最终判定；null = 探测失败（compat=auto 且探不出来） */
  verdict: "v1" | "v2" | null;
  /** 决策来源，写进 `_runner` 事件便于事后归因 */
  source: "auto" | "env" | "config";
  /** compat=auto 时带回探测的完整结果：失败文案要用它的 stderr / reason */
  probe?: CompatProbeResult;
}

/**
 * 决策（spec §5.2）：**只有 `auto` 才探测**。显式 `v1` / `v2` 原样采用、不 spawn、不校验 ——
 * 它是探测失灵时的逃生舱，若探测失败能把它拦下来，它就不再是逃生舱。
 */
export async function resolveCompat(input: {
  compat: Compat;
  source: "auto" | "env" | "config";
  probe: () => Promise<CompatProbeResult>;
}): Promise<CompatDecision> {
  if (input.compat !== "auto") return { verdict: input.compat, source: input.source };
  const probe = await input.probe();
  return { verdict: probe.verdict, source: "auto", probe };
}

/** `opencode --version` 的输出解析：1.x 是裸 `1.19.6`，2.x 是 `opencode v2.5.1`。 */
export function parseVersionOutput(out: string): string | null {
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(out);
  return m ? m[1] : null;
}

export interface VersionProbeResult {
  /** 规范化后的版本号（如 `2.5.1`）；探不出来为 null */
  version: string | null;
  /** 失败原因，文案要分开报 */
  reason?: "spawn" | "timeout" | "exit" | "empty";
  /** stderr 尾巴（截 2KB），失败时用来解释 */
  stderr: string;
}

/**
 * 跑一次 `bin --version`，用于与 `OPENCODE_CALIBRATED` 比对。
 *
 * 与 `probeCompat` 的区别：这里**不推断适配模式**，只取版本字符串 ——
 * 能力探测（`run --help` 有没有 `--standalone`）才是判断 v1/v2 的依据（spec §9.4）。
 * 两者都不缓存失败：doctor 每次体检重探，失败可能只是暂时的。
 *
 * `run` 是注入点；缺省用与 compat 探测同一个 spawn 实现（同 bin / 同 timeout 语义）。
 */
export async function probeVersion(input: {
  bin: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  timeoutMs?: number;
  run?: ProbeRun;
}): Promise<VersionProbeResult> {
  const run = input.run ?? defaultProbeRun;
  const out = await run(input.bin, ["--version"], {
    cwd: input.cwd ?? process.cwd(),
    env: input.env ?? process.env,
    timeoutMs: input.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
  });
  const stderr = out.stderr.trim().slice(0, 2000);
  if (out.spawnError !== undefined) return { version: null, reason: "spawn", stderr };
  if (out.timedOut) return { version: null, reason: "timeout", stderr };
  if (out.code !== 0) return { version: null, reason: "exit", stderr };
  const version = parseVersionOutput(out.stdout);
  return version === null ? { version: null, reason: "empty", stderr } : { version, stderr };
}

export type CompatSetting =
  | { ok: true; compat: Compat; source: "auto" | "env" | "config" }
  | { ok: false; source: "env" | "config"; value: string; message: string };

/**
 * 读 compat 设置：**env 优先于 config**，都没配则 `auto`。
 * 非法值不静默兜底 —— 用户会以为自己配生效了（spec §6.1）。
 */
export function readCompatSetting(input: { env?: NodeJS.ProcessEnv; configValue?: unknown }): CompatSetting {
  const env = input.env ?? process.env;
  const raw = env[COMPAT_ENV_KEY];
  if (raw !== undefined) {
    if (isExecutorCompat(raw)) return { ok: true, compat: raw, source: "env" };
    return {
      ok: false,
      source: "env",
      value: raw,
      message: `${COMPAT_ENV_KEY} must be one of ${COMPAT_VALUES.join(" | ")}, got ${JSON.stringify(raw)}`,
    };
  }
  if (input.configValue === undefined || input.configValue === null) {
    return { ok: true, compat: "auto", source: "auto" };
  }
  if (isExecutorCompat(input.configValue)) return { ok: true, compat: input.configValue, source: "config" };
  return {
    ok: false,
    source: "config",
    value: String(input.configValue),
    message: `executors.opencode.compat must be one of ${COMPAT_VALUES.join(" | ")}, got ${JSON.stringify(input.configValue)}`,
  };
}
