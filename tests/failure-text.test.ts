import { describe, expect, it } from "vitest";
import { terminalFailureText, withStandaloneContext } from "../src/failure-text.js";

/** 2026-12-09 18:52 真实样本（task_mxg0dvru_5ee6f0）的 stdout error 事件文案。 */
const FREE_LIMIT =
  "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.";

describe("终态失败文案", () => {
  it("worker 给了结构化 error（free 额度耗尽实样）⇒ 原样带出，不提 1.x / --standalone", () => {
    // 真实事件：{"type":"error","error":{"type":"provider.free-limit","status":429,…,"message":"…"}}
    // 旧实现额外套了一层 compat 提示，把额度问题写成「这个 bin 可能是 1.x」。
    const text = terminalFailureText(
      { resultIsError: true, code: 1, stderrTail: "", resultText: FREE_LIMIT, lastAssistantText: "" },
      true,
    );
    expect(text).toBe(FREE_LIMIT);
    expect(text).not.toContain("1.x");
    expect(text).not.toContain("--standalone");
  });

  it("配额信号会补一句恢复时刻（原文只说用完了，不说多久后能再试）", () => {
    const now = Date.parse("2026-12-09T10:52:00Z");
    const text = terminalFailureText(
      {
        resultIsError: true, code: 1, stderrTail: "", resultText: FREE_LIMIT, lastAssistantText: "",
        quota: { status: 429, kind: "provider.free-limit", message: FREE_LIMIT, retryAfterMs: 47_599_000, observedAt: now },
      },
      true,
      now,
    );
    expect(text.startsWith(FREE_LIMIT)).toBe(true);
    expect(text).toContain("[agent-ex] quota signal: provider.free-limit, status 429, resets in ~13.2h");
  });

  it("没有配额信号 ⇒ 一个字都不加（老路径文案保持不变）", () => {
    const text = terminalFailureText(
      { resultIsError: true, code: 1, stderrTail: "", resultText: FREE_LIMIT, lastAssistantText: "" },
      true,
      1_700_000_000_000,
    );
    expect(text).toBe(FREE_LIMIT);
  });

  it("没有结构化 error、退出非 0、且 --standalone 被追加 ⇒ 仍给 compat 提示（1.x 场景）", () => {
    // 1.x 拒绝旗标时打的是帮助文本（非 JSON）⇒ resultIsError 为 false，提示必须留着。
    const text = terminalFailureText(
      { resultIsError: false, code: 1, stderrTail: "  --port port to listen on", resultText: null, lastAssistantText: "" },
      true,
    );
    expect(text).toContain('after "--standalone" was appended');
    expect(text).toContain("--port port to listen on");
  });

  it("没追加旗标（或退出码为 0）⇒ 只回原文，不加戏", () => {
    expect(withStandaloneContext(false, 1, "boom")).toBe("boom");
    expect(withStandaloneContext(true, 0, "boom")).toBe("boom");
  });

  it("结构化 error 但文本为空 ⇒ 兜底文案（error 字段不落空串）", () => {
    const text = terminalFailureText(
      { resultIsError: true, code: 1, stderrTail: "", resultText: null, lastAssistantText: "" },
      true,
    );
    expect(text).toBe("agent reported error");
  });

  it("没有 stderr 也没有结构化文案 ⇒ 带上退出码，便于事后归因", () => {
    const text = terminalFailureText(
      { resultIsError: false, code: 137, stderrTail: "", resultText: null, lastAssistantText: "" },
      false,
    );
    expect(text).toBe("agent exited with code 137");
  });
});
