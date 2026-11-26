import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureOpencode, type RunFn } from "../src/bootstrap.js";
import {
  OPENCODE_CALIBRATED,
  OPENCODE_VERSION,
  opencodeBinPath,
  opencodeRuntimeDir,
  opencodeVersionFile,
} from "../src/opencode-runtime.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "afex-bootstrap-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** 从未真实安装过的假 npm：记录 argv，按顺序返回预设结果。 */
function fakeRun(plan: { installs: Array<{ code: number; stderr?: string }>; probe?: string }) {
  const calls: string[][] = [];
  let installIndex = 0;
  const run: RunFn = async (argv) => {
    calls.push(argv);
    if (argv[0] === opencodeBinPath(home)) {
      return { code: 0, stdout: plan.probe ?? `${OPENCODE_VERSION}\n`, stderr: "" };
    }
    const step = plan.installs[installIndex++] ?? { code: 1, stderr: "unexpected extra install" };
    if (step.code === 0) {
      // 模拟 npm 的产物：.bin 入口（真实环境下是指向 opencode-ai/bin 的软链）
      const bin = opencodeBinPath(home);
      mkdirSync(dirname(bin), { recursive: true });
      writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    }
    return { code: step.code, stdout: step.code === 0 ? "added 3 packages" : "", stderr: step.stderr ?? "" };
  };
  const installs = () => calls.filter((c) => c.includes("install"));
  return { run, calls, installs };
}

const baseOpts = () => ({
  home,
  which: (name: string) => (name === "npm" ? "/usr/local/bin/npm" : null),
  // 指向不存在的 node，避免测试机真的存在 lib/node_modules/npm 而让 no_npm 用例假绿
  nodeExecPath: join(home, "no-such-node", "bin", "node"),
});

function seedRuntime(version: string | null) {
  const bin = opencodeBinPath(home);
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  if (version !== null) writeFileSync(opencodeVersionFile(home), `${version}\n`);
}

describe("opencode version constants", () => {
  it("keeps the installed pin inside the calibrated set", () => {
    // 两个常量必须同源：否则会出现「装的 A、判据的 B」
    expect(OPENCODE_CALIBRATED).toContain(OPENCODE_VERSION);
  });

  it("ships the calibration fixture for the pinned version", () => {
    // AGENTS.md 的 bump 三步：跑实测 → 存 fixture → 再改常量。少存 fixture 就等于
    // 「没校准过」，而事件漂移的表现是任务报告静默缺工具明细（不报错）。
    const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", `opencode-events-${OPENCODE_VERSION}.jsonl`);
    expect(existsSync(fixture)).toBe(true);
  });
});

describe("ensureOpencode", () => {
  it("reuses an existing runtime when the version stamp matches exactly", async () => {
    seedRuntime(OPENCODE_VERSION);
    const { run, calls } = fakeRun({ installs: [] });

    const res = await ensureOpencode({ ...baseOpts(), run });

    expect(res).toMatchObject({ ok: true, reused: true, version: OPENCODE_VERSION });
    expect(calls).toHaveLength(0); // 完全不起子进程
  });

  it("reinstalls when the stamp is a different version, and pins the package version", async () => {
    seedRuntime("1.0.0");
    const { run, installs } = fakeRun({ installs: [{ code: 0 }] });

    const res = await ensureOpencode({ ...baseOpts(), run });

    expect(res).toMatchObject({ ok: true, reused: false, version: OPENCODE_VERSION });
    const argv = installs()[0];
    expect(argv).toContain(`opencode-ai@${OPENCODE_VERSION}`);
    // 关键：不允许把安装目标写成 latest（会让自举成为唯一漂移的路径）
    expect(argv.join(" ")).not.toContain("@latest");
    expect(readFileSync(opencodeVersionFile(home), "utf8").trim()).toBe(OPENCODE_VERSION);
  });

  it("falls back to the official registry when the mirror fails", async () => {
    const { run, installs } = fakeRun({ installs: [{ code: 1, stderr: "ECONNRESET" }, { code: 0 }] });

    const res = await ensureOpencode({ ...baseOpts(), run });

    expect(res.ok).toBe(true);
    const seen = installs().map((argv) => argv[argv.indexOf("--registry") + 1]);
    expect(seen).toEqual(["https://registry.npmmirror.com", "https://registry.npmjs.org"]);
  });

  it("reports both registry failures and leaves no half-installed runtime", async () => {
    const { run } = fakeRun({ installs: [{ code: 1, stderr: "EAI_AGAIN" }, { code: 1, stderr: "ETIMEDOUT" }] });

    const res = await ensureOpencode({ ...baseOpts(), run });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("install_failed");
    expect(res.attempts.map((a) => a.registry)).toEqual(["https://registry.npmmirror.com", "https://registry.npmjs.org"]);
    expect(res.attempts[1].tail).toContain("ETIMEDOUT");
    expect(existsSync(opencodeVersionFile(home))).toBe(false);
  });

  it("fails fast with no_npm when neither PATH nor the node install has npm", async () => {
    const { run, calls } = fakeRun({ installs: [] });

    const res = await ensureOpencode({ ...baseOpts(), which: () => null, run });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("no_npm");
    expect(calls).toHaveLength(0);
  });

  it("rejects an install whose --version does not equal the pin", async () => {
    const { run } = fakeRun({ installs: [{ code: 0 }], probe: "1.18.33\n" });

    const res = await ensureOpencode({ ...baseOpts(), run });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("version_mismatch");
    expect(res.detail).toContain("1.18.33");
    // 版本不匹配的安装留着会让 doctor 误以为「有 runtime」
    expect(existsSync(opencodeBinPath(home))).toBe(false);
    expect(existsSync(opencodeVersionFile(home))).toBe(false);
  });

  it("refuses to run concurrently with a fresh lock", async () => {
    mkdirSync(opencodeRuntimeDir(home), { recursive: true });
    writeFileSync(join(opencodeRuntimeDir(home), ".installing"), "99999");
    const { run, calls } = fakeRun({ installs: [{ code: 0 }] });

    const res = await ensureOpencode({ ...baseOpts(), run });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("locked");
    expect(calls).toHaveLength(0);
  });

  it("takes over a stale lock left by an interrupted install", async () => {
    mkdirSync(opencodeRuntimeDir(home), { recursive: true });
    const lock = join(opencodeRuntimeDir(home), ".installing");
    writeFileSync(lock, "99999");
    const old = new Date(Date.now() - 60 * 60_000);
    utimesSync(lock, old, old);
    const { run } = fakeRun({ installs: [{ code: 0 }] });

    const res = await ensureOpencode({ ...baseOpts(), run });

    expect(res.ok).toBe(true);
    expect(existsSync(lock)).toBe(false); // 无论成败都释放
  });

  it("cleans a half-installed node_modules before installing", async () => {
    const junk = join(opencodeRuntimeDir(home), "node_modules", "opencode-ai", "package.json");
    mkdirSync(dirname(junk), { recursive: true });
    writeFileSync(junk, "{}");

    const seenBeforeInstall: boolean[] = [];
    const { run: baseRun } = fakeRun({ installs: [{ code: 0 }] });
    const probingRun: RunFn = async (argv, timeout) => {
      if (argv.includes("install")) seenBeforeInstall.push(existsSync(junk));
      return baseRun(argv, timeout);
    };

    const res = await ensureOpencode({ ...baseOpts(), run: probingRun });

    expect(res.ok).toBe(true);
    expect(seenBeforeInstall).toEqual([false]);
  });

  it("reports progress per registry so init can print something during 174 MB", async () => {
    const messages: string[] = [];
    const { run } = fakeRun({ installs: [{ code: 1 }, { code: 0 }] });

    await ensureOpencode({ ...baseOpts(), run, onProgress: (m) => messages.push(m) });

    expect(messages.some((m) => m.includes("npmmirror"))).toBe(true);
    expect(messages.some((m) => m.includes("Verifying"))).toBe(true);
  });
});

/**
 * 结构守卫（AGENTS.md 硬约束 7）：`bootstrap.ts` 只允许**动态** import。
 *
 * 理由不是洁癖：bootstrap 持有 `node:child_process` 和「下载 174 MB」这条逻辑。
 * 一旦被静态 import 进 `config.ts`（所有写盘路径都消费它）或 `server.ts`（每次 MCP 启动
 * 都跑它），每个只想知道"profile 叫什么"的命令都会连带加载这些。
 *
 * ⚠️ 判据必须剥掉注释再匹配：这三处的**注释**里都写着 "bootstrap.js"，直接对原文
 * 匹配会恒 fail（并把"解释为什么不能静态 import"的那句话判成违规）。
 */
describe("结构守卫：bootstrap 只允许动态 import", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

  /** 去掉整行注释与块注释行 —— 只留可能被编译进依赖图的代码行。 */
  const codeOnly = (src: string): string =>
    src
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l))
      .join("\n");

  for (const file of ["config.ts", "server.ts", "init.ts"]) {
    it(`${file} 没有对 bootstrap 的静态 import`, () => {
      const src = codeOnly(readFileSync(join(SRC, file), "utf8"));
      // 静态 import 的三种写法：`from "…bootstrap…"`、`import "…bootstrap…"`、`require(…)`
      expect(src).not.toMatch(/from\s+["'][^"']*bootstrap(\.js)?["']/);
      expect(src).not.toMatch(/^\s*import\s+["'][^"']*bootstrap/m);
      expect(src).not.toMatch(/require\(\s*["'][^"']*bootstrap/);
    });
  }

  it("init.ts 确实是动态 import 的（否则上一条是空断言，守了个寂寞）", () => {
    const src = codeOnly(readFileSync(join(SRC, "init.ts"), "utf8"));
    expect(src).toMatch(/import\(\s*["']\.\/bootstrap\.js["']\s*\)/);
  });

  it("opencode-runtime.ts 不碰 child_process（doctor 要静态读版本戳）", () => {
    const src = codeOnly(readFileSync(join(SRC, "opencode-runtime.ts"), "utf8"));
    expect(src).not.toMatch(/node:child_process|child_process/);
    expect(src).not.toMatch(/\b(execSync|spawnSync|spawn)\s*\(/);
  });
});
