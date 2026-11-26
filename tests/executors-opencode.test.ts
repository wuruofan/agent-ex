import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getExecutor } from "../src/executors/types.js";

const here = join(fileURLToPath(import.meta.url), "..");
// fixture = opencode v1.18.33 `opencode run --format json --auto` 的真实 stdout 裁剪（2026-10-08）。
const lines = readFileSync(join(here, "fixtures/opencode-events.jsonl"), "utf8").split("\n").filter(Boolean);

describe("opencode executor", () => {
  const ex = getExecutor("opencode");

  it("extracts sessionID from step_start", () => {
    expect(ex.parseEvent(lines[0])?.sessionId).toBe("ses_sample0000001");
  });

  it("extracts text (整段快照) as assistantText", () => {
    const ev = ex.parseEvent(lines[3]);
    expect(ev?.assistantText).toBe("DONEPONG");
    expect(ev?.sessionId).toBe("ses_sample0000001");
  });

  it("extracts tool name from part.tool; file 为 null（bash 无 filePath）", () => {
    expect(ex.parseEvent(lines[1])?.toolUse).toEqual({ name: "bash", file: null });
  });

  it("extracts tool filePath from part.state.input（真实路径）", () => {
    expect(ex.parseEvent(lines[7])?.toolUse).toEqual({ name: "write", file: "/tmp/x.ts" });
  });

  it("step_finish 不产出 result（真实事件无 text；产出空 result 会把成功任务判成 failed）", () => {
    for (const i of [2, 4]) {
      const ev = ex.parseEvent(lines[i]);
      expect(ev?.result).toBeUndefined();
      expect(ev?.sessionId).toBe("ses_sample0000001");
    }
  });

  it("error 从 error.data.message 取文案，isError=true", () => {
    const ev = ex.parseEvent(lines[5]);
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.result?.subtype).toBe("error");
    expect(ev?.result?.text).toBe("Unexpected server error. Check server logs for details.");
    expect(ev?.quotaWarning).toBeUndefined();
  });

  it("error 带 statusCode=429 时映射 quotaWarning（真实捕获的 minimax 配额耗尽事件）", () => {
    const ev = ex.parseEvent(lines[6]);
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.quotaWarning?.status).toBe(429);
    expect(ev?.quotaWarning?.message).toContain("Token Plan 用量上限");
    // 真实 message 是完整长句（带平台错误码），飞书告警直接用它，不能被截断成关键词。
    expect(ev?.result?.text).toContain("(2067)");
    expect(ev?.sessionId).toBe("ses_sample0000003");
  });

  it("ignores non-json line", () => {
    expect(ex.parseEvent("not-json-line")).toBeNull();
  });

  // 2026-11-24 回归：opencode 免费档额度耗尽时的真实措辞是
  // `AI_APICallError: Free usage limit reached.`——旧正则只认 "rate limit"/"exceeded" ⇒ 匹配不上
  // ⇒ 连配额告警卡都不推（见 src/executors/quota.ts）。
  it("opencode 免费档额度耗尽的措辞（usage limit / reached）也映射 quotaWarning", () => {
    const ev = ex.parseEvent(JSON.stringify({
      type: "error",
      error: {
        name: "AI_APICallError",
        data: { message: "AI_APICallError: Free usage limit reached. Free models work in OpenCode" },
      },
    }));
    expect(ev?.result?.isError).toBe(true);
    expect(ev?.quotaWarning?.message).toContain("Free usage limit reached");
  });

  it("builds first-run command: opencode run --format json + extra flags，且不含 --prompt", () => {
    const cmd = ex.buildCommand("/usr/local/bin/opencode", ["--auto"]);
    expect(cmd[0]).toBe("/usr/local/bin/opencode");
    expect(cmd[1]).toBe("run");
    expect(cmd).toContain("--format");
    expect(cmd).toContain("json");
    expect(cmd).toContain("--auto");
    // prompt 走 stdin；`--prompt` 不是 run 的合法参数（传了会打 help 并 exit 1）。
    expect(cmd).not.toContain("--prompt");
  });

  it("builds resume command with --session sid (not -c latest)", () => {
    const cmd = ex.buildCommand("/usr/local/bin/opencode", [], "ses_abc");
    expect(cmd).toContain("--session");
    expect(cmd).toContain("ses_abc");
  });

  // 2026-10-08 e2e 回归：spawn 会补一个 argv[0]=bin 并把本数组接在后面，bin 于是被夹带成
  // `run` 的第一个位置参数（= message），opencode 直接打 help、exit 1。runner 靠 slice(1) 规避，
  // 这里锁死「[0] 是 bin、[1] 是 run」这个前提。
  it("argv 恰为 [bin, run, ...]：bin 只在 [0]，不会重复", () => {
    const bin = "/usr/local/bin/opencode";
    expect(ex.buildCommand(bin, ["--auto"])).toEqual([bin, "run", "--format", "json", "--auto"]);
    expect(ex.buildCommand(bin, ["--auto"], "ses_abc")).toEqual([bin, "run", "--session", "ses_abc", "--format", "json", "--auto"]);
  });
});

/**
 * v1.19.6 校准样本（2026-11-26 实测）。
 *
 * 为什么单独钉一份：`parseEvent` 原本只按 v1.18.33 校准（上面那份 fixture），而自举装的
 * 是 1.19.6（`src/opencode-runtime.ts` 的 `OPENCODE_VERSION`）——事件字段若漂移，表现是
 * **任务报告静默缺工具明细**（解析返回 null，不报错）。
 *
 * 这份样本是「一次真写文件的 run」的原始 stdout 裁剪：step_start → tool_use(write) →
 * step_finish → step_start → text → step_finish。逐行比对过 1.18.33：顶层字段
 * （part/sessionID/timestamp/type）与 part 内层字段同构，只多出解析器忽略的 `snapshot`。
 */
describe("opencode executor — v1.19.6 校准样本", () => {
  const ex = getExecutor("opencode");
  const l191 = readFileSync(join(here, "fixtures/opencode-events-1.19.6.jsonl"), "utf8").split("\n").filter(Boolean);

  it("样本非空且覆盖 step_start / tool_use / text / step_finish", () => {
    const types = l191.map((l) => JSON.parse(l).type);
    expect(types).toEqual(["step_start", "tool_use", "step_finish", "step_start", "text", "step_finish"]);
  });

  it("step_start 仍带 sessionID", () => {
    expect(ex.parseEvent(l191[0])?.sessionId).toBe("ses_sample0000001");
  });

  it("tool_use 的 filePath 仍从 part.state.input 取到（1.19.6 同构）", () => {
    expect(ex.parseEvent(l191[1])?.toolUse).toEqual({ name: "write", file: "/tmp/probe.txt" });
  });

  it("text 仍是整段快照，作 assistantText", () => {
    const ev = ex.parseEvent(l191[4]);
    expect(ev?.assistantText).toBe("Done.");
    expect(ev?.sessionId).toBe("ses_sample0000001");
  });

  it("step_finish 不产出 result（否则成功任务会被判成 failed）", () => {
    for (const i of [2, 5]) {
      const ev = ex.parseEvent(l191[i]);
      expect(ev?.result).toBeUndefined();
      expect(ev?.sessionId).toBe("ses_sample0000001");
    }
  });
});
