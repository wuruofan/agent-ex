// opencode 适配模式（compat）探测层：纯函数三态 + 探测（合并两路输出）+ 决策 + 设置读取。
// 判据来自 docs/specs/2026-12-03-opencode-version-detection.md §4 / §5。
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectStandaloneSupport,
  probeCompat,
  readCompatSetting,
  resolveCompat,
  type ProbeOutcome,
} from "../src/opencode-compat.js";

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, "..", "src");
const oc1Help = readFileSync(join(here, "fixtures", "opencode-help-1.19.6.txt"), "utf8");
const oc2Help = readFileSync(join(here, "fixtures", "opencode-help-2.4.4.txt"), "utf8");

/** 只留可能被编译进依赖图的代码行（整行注释与块注释行去掉）。 */
const codeOnly = (src: string): string =>
  src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");

describe("detectStandaloneSupport：纯函数三态", () => {
  it("空串 / 纯空白 → null（不知道），不能被 ?: 吞成 v1", () => {
    expect(detectStandaloneSupport("")).toBeNull();
    expect(detectStandaloneSupport("   \n\t")).toBeNull();
  });

  it("非空但不含该 flag → v1", () => {
    expect(detectStandaloneSupport("no flags here")).toBe("v1");
  });

  it("按 token 边界匹配，而不是空白边界（假阴性的方向最危险）", () => {
    for (const s of [
      "  --standalone            Run with a private server", // 2.4.4 现状
      "--standalone\nRun ...",
      "  --standalone, -S ...", // 逗号别名
      "  --standalone=<bool> ...",
      "  --standalone=false ...",
    ]) {
      expect(detectStandaloneSupport(s), s).toBe("v2");
    }
  });

  it("句号结尾的叙述式写法不匹配（help 的 FLAGS 段不会出现这种形态）", () => {
    expect(detectStandaloneSupport("Use --standalone. It is private.")).toBe("v1");
  });

  it("真实 fixture：1.19.6 → v1、2.4.4 → v2", () => {
    // 守住 fixture 本身：导出命令写错会静默变成空文件 / 注释里出现 flag 字面量会被误判
    expect(oc1Help.length).toBeGreaterThan(1000);
    expect(oc2Help.length).toBeGreaterThan(1000);
    expect(detectStandaloneSupport(oc1Help)).toBe("v1");
    expect(detectStandaloneSupport(oc2Help)).toBe("v2");
  });
});

describe("probeCompat：探测", () => {
  it("必须合并 stdout + stderr —— 只读 stdout 会把 1.x 判成空串", async () => {
    const r = await probeCompat({
      bin: "/fake/oc-merge",
      run: async () => ({ code: 0, stdout: "", stderr: oc1Help }),
    });
    expect(r.verdict).toBe("v1");
  });

  it("2.x 的 help 在 stdout", async () => {
    const r = await probeCompat({
      bin: "/fake/oc-stdout",
      run: async () => ({ code: 0, stdout: oc2Help, stderr: "" }),
    });
    expect(r.verdict).toBe("v2");
  });

  it("探的是 `run --help`，且 cwd / env 原样透传（与真正 spawn 同构）", async () => {
    const run = vi.fn(async (): Promise<ProbeOutcome> => ({ code: 0, stdout: oc2Help, stderr: "" }));
    const env = { PATH: "/x", HOME: "/h" };
    await probeCompat({ bin: "/fake/oc-args", cwd: "/proj", env, run });
    expect(run).toHaveBeenCalledTimes(1);
    const [bin, args, opts] = run.mock.calls[0] as unknown as [string, string[], { cwd?: string; env?: unknown }];
    expect(bin).toBe("/fake/oc-args");
    expect(args).toEqual(["run", "--help"]);
    expect(opts.cwd).toBe("/proj");
    expect(opts.env).toBe(env);
  });

  it("非 0 退出 → 探测失败，且 stderr 必须留在返回值里（错误文案要用）", async () => {
    const r = await probeCompat({
      bin: "/fake/oc-exit",
      run: async () => ({ code: 1, stdout: "", stderr: "boom" }),
    });
    expect(r.verdict).toBeNull();
    expect(r.reason).toBe("exit");
    expect(r.stderr).toContain("boom");
  });

  it("超时 → 探测失败，reason 区分得出来", async () => {
    const r = await probeCompat({
      bin: "/fake/oc-timeout",
      run: async () => ({ code: null, stdout: "", stderr: "", timedOut: true }),
    });
    expect(r.verdict).toBeNull();
    expect(r.reason).toBe("timeout");
  });

  it("注入的 run 不给标志时，code=null 按超时处理", async () => {
    const r = await probeCompat({
      bin: "/fake/oc-null",
      run: async () => ({ code: null, stdout: "", stderr: "" }),
    });
    expect(r.verdict).toBeNull();
    expect(r.reason).toBe("timeout");
  });

  it("spawn 失败 → reason=spawn", async () => {
    const r = await probeCompat({
      bin: "/fake/oc-spawn",
      run: async () => ({ code: null, stdout: "", stderr: "spawn /fake/oc-spawn ENOENT", spawnError: "ENOENT" }),
    });
    expect(r.verdict).toBeNull();
    expect(r.reason).toBe("spawn");
  });

  it("exit 0 但两路都空 → reason=empty（不知道，不猜）", async () => {
    const r = await probeCompat({
      bin: "/fake/oc-empty",
      run: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    expect(r.verdict).toBeNull();
    expect(r.reason).toBe("empty");
  });

  it("同一 bin 只探一次（缓存），不同 bin 各探一次", async () => {
    const run = vi.fn(async (): Promise<ProbeOutcome> => ({ code: 0, stdout: oc2Help, stderr: "" }));
    const cache = new Map<string, unknown>();
    await probeCompat({ bin: "/fake/oc-cache", run, cache });
    await probeCompat({ bin: "/fake/oc-cache", run, cache });
    expect(run).toHaveBeenCalledTimes(1);
    await probeCompat({ bin: "/fake/oc-cache-2", run, cache });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("失败不进缓存：偶发超时不该把后续探测钉死", async () => {
    const run = vi.fn(async (): Promise<ProbeOutcome> => ({ code: null, stdout: "", stderr: "", timedOut: true }));
    const cache = new Map<string, unknown>();
    await probeCompat({ bin: "/fake/oc-nocache", run, cache });
    await probeCompat({ bin: "/fake/oc-nocache", run, cache });
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("resolveCompat：决策", () => {
  it("显式值直接采用，不 spawn（逃生舱不能被探测失败否决）", async () => {
    const probe = vi.fn(async () => ({ verdict: "v1" as const, stderr: "" }));
    const d = await resolveCompat({ compat: "v2", source: "env", probe });
    expect(d.verdict).toBe("v2");
    expect(d.source).toBe("env");
    expect(probe).not.toHaveBeenCalled();
  });

  it("auto 才探测，且决策里带回探测的完整结果（失败文案要用 stderr / reason）", async () => {
    const probe = vi.fn(async () => ({ verdict: null, stderr: "boom", reason: "exit" as const }));
    const d = await resolveCompat({ compat: "auto", source: "auto", probe });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(d.verdict).toBeNull();
    expect(d.source).toBe("auto");
    expect(d.probe?.stderr).toBe("boom");
    expect(d.probe?.reason).toBe("exit");
  });
});

describe("readCompatSetting：env 优先于 config，非法值不静默兜底", () => {
  it("都没配 → auto", () => {
    expect(readCompatSetting({ env: {}, configValue: undefined })).toEqual({ ok: true, compat: "auto", source: "auto" });
  });

  it("env 覆盖 config", () => {
    expect(readCompatSetting({ env: { AGENT_EX_OPENCODE_COMPAT: "v1" }, configValue: "v2" }))
      .toEqual({ ok: true, compat: "v1", source: "env" });
  });

  it("只有 config → source=config", () => {
    expect(readCompatSetting({ env: {}, configValue: "v2" })).toEqual({ ok: true, compat: "v2", source: "config" });
  });

  it("非法 env 值 → 不 ok，且 message 列出合法值（静默当 auto 会让用户以为生效了）", () => {
    for (const bad of ["V2", "1", "true", ""]) {
      const r = readCompatSetting({ env: { AGENT_EX_OPENCODE_COMPAT: bad }, configValue: undefined });
      expect(r.ok, bad).toBe(false);
      if (!r.ok) {
        expect(r.source).toBe("env");
        expect(r.message).toContain("auto");
        expect(r.message).toContain("v1");
        expect(r.message).toContain("v2");
      }
    }
  });

  it("非法 config 值（校验层漏了时的兜底）→ 不 ok", () => {
    const r = readCompatSetting({ env: {}, configValue: "v3" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.source).toBe("config");
  });
});

describe("结构守卫：探测模块（持 child_process）不能被静态 import 到便宜模块里", () => {
  for (const file of [
    "opencode-runtime.ts", "config.ts", "config-cmd.ts", "server.ts", "runner.ts", "doctor.ts",
    "executors/opencode.ts", "executors/types.ts", "executors/claude.ts",
    "executors/fake.ts", "executors/quota.ts", "executors/file-tools.ts",
    "agent-env.ts", "zen-free.ts",
  ]) {
    it(`${file} 没有对 opencode-compat 的静态 import`, () => {
      const src = codeOnly(readFileSync(join(srcDir, file), "utf8"));
      expect(src).not.toMatch(/from\s+["'][^"']*opencode-compat(\.js)?["']/);
      expect(src).not.toMatch(/^\s*import\s+["'][^"']*opencode-compat/m);
      expect(src).not.toMatch(/require\(\s*["'][^"']*opencode-compat/);
    });
  }

  it("opencode-compat.ts 确实持有 child_process（否则上一条是空断言）", () => {
    const src = codeOnly(readFileSync(join(srcDir, "opencode-compat.ts"), "utf8"));
    expect(src).toMatch(/node:child_process/);
  });
});
