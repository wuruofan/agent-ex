/**
 * opencode 自举：`init` 检测不到任何 agent CLI 时，可选地把 opencode 装进用户自己的数据目录。
 *
 * 边界（与 `docs/specs/2026-11-26-executor-bootstrap.md` 一致）：
 * - **只在 init 里跑**，不在 MCP server 里跑 —— 174MB 远超平台建议的 30s/请求，且托管 Node
 *   不一定带 npm。
 * - **不碰全局** —— 装到 `$AGENT_EX_HOME/runtime/opencode/`，不写 `npm -g`、不写 `~/.opencode`。
 * - **版本固定** —— 装 `OPENCODE_VERSION`（本版校准过的那个），不是 `@latest`。
 * - **必须可重入** —— 半成品先清、并发用 `.installing` 锁、失败不留脏状态。
 *
 * 本模块被 `init.ts` **动态** import（决策 E）：`config.ts` / `server.ts` 一旦静态引用它，
 * `child_process` 就会被拖进所有 CLI 路径，违反硬约束 7。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { which as defaultWhich } from "./agent-env.js";
import {
  OPENCODE_VERSION,
  opencodeBinPath,
  opencodeRuntimeDir,
  opencodeVersionFile,
  readOpencodeRuntimeVersion,
} from "./opencode-runtime.js";
import { killTree } from "./proc-tree.js";

export interface RunOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 跑一个外部命令。注入点：测试里替换成 stub，**不联网、不落 174MB**。 */
export type RunFn = (argv: string[], timeoutMs: number) => Promise<RunOutcome>;

export interface EnsureOpencodeOptions {
  /** 数据目录（显式传入，不用读环境变量 —— 测试与 init 都要能指定）。 */
  home: string;
  which?: (name: string) => string | null;
  run?: RunFn;
  /** 进度回调：init 用它往终端打「正在从哪个源下」。 */
  onProgress?: (message: string) => void;
  /** 单次 npm install 的超时；默认 300s（174MB，慢网真的要等）。 */
  installTimeoutMs?: number;
  /** 测试用：作为推导 `npm-cli.js` 的起点，默认 `process.execPath`。 */
  nodeExecPath?: string;
}

export type BootstrapResult =
  | { ok: true; bin: string; version: string; reused: boolean }
  | {
      ok: false;
      code: "no_npm" | "locked" | "install_failed" | "version_mismatch";
      detail: string;
      /** 每个源的失败尾部，按尝试顺序；`no_npm` / `locked` 为空。 */
      attempts: { registry: string; tail: string }[];
    };

/**
 * 镜像顺序：先国内，再官方。
 *
 * 174MB 走官方源在真实网络下大概率超时（spec §5.2）。两次都失败才算失败，而不是一失败就报错。
 */
const MIRRORS = ["https://registry.npmmirror.com", "https://registry.npmjs.org"] as const;

const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
/** 锁超过这个时长视为「上次装到一半被打断」，允许接管。 */
const LOCK_STALE_MS = 30 * 60_000;

/** `npm install` 会在 prefix 下写这些；装之前必须清掉，否则半成品会污染这次安装。 */
const STALE_ENTRIES = ["node_modules", "package.json", "package-lock.json", ".version"] as const;

function tail(text: string, max = 1200): string {
  const t = text.trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

/** 组杀 + 树杀：npm 的 postinstall 会派生子进程，只 kill 直接子进程会留下下载器。 */
function killInstallTree(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    // detached:true ⇒ 子进程是组 leader，负 pid 覆盖整组（含 postinstall）
    process.kill(-pid, "SIGKILL");
  } catch {
    /* 已退出 */
  }
  killTree(pid, { graceMs: 0 });
}

/** 默认 run：spawn、收 stdout/stderr、超时杀整棵树。 */
function defaultRun(argv: string[], timeoutMs: number): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (out: RunOutcome) => {
      if (settled) return;
      settled = true;
      resolve(out);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0], argv.slice(1), {
        // stdin 必须是 ignore：postinstall 若弹 [y/N]，读到的第一个结果是 EOF，
        // 提问方立刻走默认分支 —— 这才是「安装不会卡在提问上」的真机制。
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        // npm_config_yes 只覆盖 npm 自己的确认（"Ok to proceed? (y)"），不影响子脚本。
        // 它和上面的 stdin=ignore 是两道不同层面的保险，别以为删掉它没事。
        env: { ...process.env, npm_config_yes: "true" },
      });
    } catch (e) {
      finish({ code: null, stdout, stderr: (e as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      killInstallTree(child.pid);
      finish({
        code: null,
        stdout,
        stderr: `${stderr}\n[timed out after ${Math.round(timeoutMs / 1000)}s]`,
      });
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (e: Error) => {
      clearTimeout(timer);
      finish({ code: null, stdout, stderr: `${stderr}${e.message}` });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      finish({ code, stdout, stderr });
    });
  });
}

/**
 * 定位 npm 可执行文件。
 *
 * 顺序：PATH 里的 `npm` → 从 `process.execPath` 推导 `npm-cli.js`。
 * 第二条不是多余：用户可能用 nvm / 独立 node 装，`npx agent-ex-mcp init` 时 PATH 有 npm，
 * 但若用户直接 `node dist/server.js init`，PATH 未必有；而跑在当前 node 上的 npm-cli.js
 * 一定存在（Node 安装包自带）。
 *
 * Windows 下 `npm` 是 `.cmd`，Node 的 spawn 不能直接执行，需要 `cmd.exe /d /s /c` 包装。
 */
function resolveNpm(whichFn: (name: string) => string | null, nodeExecPath: string): string[] | null {
  const isWin = process.platform === "win32";
  const npm = whichFn("npm");
  if (npm) return isWin && /\.(cmd|bat)$/i.test(npm) ? [process.env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", npm] : [npm];
  const guess = join(dirname(dirname(nodeExecPath)), "lib", "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(guess)) return [nodeExecPath, guess];
  return null;
}

/**
 * 保证 `$AGENT_EX_HOME/runtime/opencode/` 里有一个可用的 opencode，返回其绝对路径。
 *
 * 复用判据是 `.version` **精确等于** OPENCODE_VERSION 且 bin 存在：只比 bin 存在会把
 * 「用户自己升级过 runtime」当成可用，而那正是我们要避免的漂移。
 */
export async function ensureOpencode(opts: EnsureOpencodeOptions): Promise<BootstrapResult> {
  const { home } = opts;
  const whichFn = opts.which ?? ((n: string) => defaultWhich(n));
  const run = opts.run ?? defaultRun;
  const timeout = opts.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;

  const dir = opencodeRuntimeDir(home);
  const bin = opencodeBinPath(home);
  const versionFile = opencodeVersionFile(home);

  // 1. 复用：版本戳精确匹配且 bin 在
  const recorded = readOpencodeRuntimeVersion(home);
  if (recorded === OPENCODE_VERSION && existsSync(bin)) {
    return { ok: true, bin, version: recorded, reused: true };
  }

  mkdirSync(dir, { recursive: true });

  // 2. 并发锁：两次 init 同时下 174MB 会互相踩掉对方装了一半的 node_modules
  const lock = `${dir}/.installing`;
  if (existsSync(lock)) {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age < LOCK_STALE_MS) {
      return {
        ok: false,
        code: "locked",
        detail: `another install is in progress (${Math.round(age / 1000)}s ago). If that run is gone, delete ${lock}`,
        attempts: [],
      };
    }
    rmSync(lock, { force: true }); // 陈旧锁：上次被打断（断电 / kill -9）
  }
  writeFileSync(lock, String(process.pid));

  const attempts: { registry: string; tail: string }[] = [];
  const fail = (code: "no_npm" | "install_failed" | "version_mismatch", detail: string): BootstrapResult => ({
    ok: false,
    code,
    detail,
    attempts,
  });

  try {
    // 3. npm
    const npmArgv = resolveNpm(whichFn, opts.nodeExecPath ?? process.execPath);
    if (!npmArgv) {
      return fail("no_npm", "npm not found — install Node.js (which ships npm) or choose option 2");
    }

    // 4. 清半成品：上次被打断留下的 node_modules 会让 npm 误判「已装好」
    for (const name of STALE_ENTRIES) {
      rmSync(`${dir}/${name}`, { recursive: true, force: true });
    }

    // 5. 逐镜像安装
    for (const registry of MIRRORS) {
      opts.onProgress?.(`Downloading opencode ${OPENCODE_VERSION} from ${registry} (~174 MB) …`);
      const out = await run(
        [
          ...npmArgv,
          "install",
          "--prefix",
          dir,
          "--no-save",
          "--no-audit",
          "--no-fund",
          `opencode-ai@${OPENCODE_VERSION}`,
          "--registry",
          registry,
        ],
        timeout,
      );
      if (out.code !== 0 || !existsSync(bin)) {
        attempts.push({ registry, tail: tail(out.stderr || out.stdout) });
        continue;
      }

      // 6. 校验：装到的不一定是请求的版本（镜像可能滞后）
      opts.onProgress?.(`Verifying opencode ${OPENCODE_VERSION} …`);
      const probe = await run([bin, "--version"], 60_000);
      const actual = probe.stdout.trim();
      if (actual !== OPENCODE_VERSION) {
        attempts.push({
          registry,
          tail: tail(`expected ${OPENCODE_VERSION}, got ${actual || "(empty)"}\n${probe.stderr}`),
        });
        // 版本不对的安装包留着只会让 doctor 看起来「有 runtime」，清掉
        for (const name of STALE_ENTRIES) rmSync(`${dir}/${name}`, { recursive: true, force: true });
        // 这里**不再试下一个源**（不是漏写 continue）：同一个版本号在两个源上是同一个
        // tarball（npm 的版本号即内容标识），换源只会再等一次 174MB 拿到同样的结果。
        return fail("version_mismatch", `installed opencode reports ${actual || "(empty)"}, expected ${OPENCODE_VERSION}`);
      }

      writeFileSync(versionFile, `${actual}\n`);
      return { ok: true, bin, version: actual, reused: false };
    }

    // 7. 双失败：清干净，不留「半个 runtime」
    for (const name of STALE_ENTRIES) rmSync(`${dir}/${name}`, { recursive: true, force: true });
    return fail("install_failed", `could not install opencode ${OPENCODE_VERSION} from any registry`);
  } finally {
    rmSync(lock, { force: true });
  }
}
