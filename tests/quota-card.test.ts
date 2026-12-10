import { describe, expect, it } from "vitest";
import {
  formatWait,
  quotaErrorNote,
  quotaResetsAt,
  quotaWarningDetail,
  type QuotaSignal,
} from "../src/quota-card.js";

/** 2026-12-09 18:52 真实样本（task_mxg0dvru_5ee6f0）：免费池耗尽。 */
const OBSERVED_AT = Date.parse("2026-12-09T10:52:00Z");
const FREE_LIMIT: QuotaSignal = {
  status: 429,
  kind: "provider.free-limit",
  retryAfterMs: 47_599_000, // ≈ 13.2 h
  message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
  observedAt: OBSERVED_AT,
};

/** 本机时区的 `MM-DD HH:MM`——时钟断言必须跟着跑测试的时区走，不能写死。 */
function clockOf(epochMs: number): string {
  const d = new Date(epochMs);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

describe("时长排版", () => {
  it("四档：秒 / 分钟 / 小时 / 天", () => {
    expect(formatWait(45_000)).toBe("45 秒");
    expect(formatWait(89_000)).toBe("89 秒");
    expect(formatWait(90_000)).toBe("2 分钟");
    expect(formatWait(89 * 60_000)).toBe("89 分钟");
    expect(formatWait(13.22 * 3_600_000)).toBe("13.2 小时");
    expect(formatWait(47 * 3_600_000)).toBe("47.0 小时");
    expect(formatWait(3.1 * 86_400_000)).toBe("3.1 天");
  });

  it("英文形态是紧凑后缀（拼在英文 error 后面用）", () => {
    expect(formatWait(45_000, "en")).toBe("45s");
    expect(formatWait(12 * 60_000, "en")).toBe("12m");
    expect(formatWait(47_599_000, "en")).toBe("13.2h");
    expect(formatWait(3.1 * 86_400_000, "en")).toBe("3.1d");
  });

  it("负数不写成 -3 分钟（已过期的冷却期交给调用方丢弃）", () => {
    expect(formatWait(-1000)).toBe("0 秒");
  });
});

describe("恢复时刻", () => {
  it("observedAt + retryAfterMs；缺 retryAfterMs 时为 null", () => {
    expect(quotaResetsAt(FREE_LIMIT, OBSERVED_AT)).toBe(OBSERVED_AT + 47_599_000);
    expect(quotaResetsAt({ message: "x" }, OBSERVED_AT)).toBeNull();
    expect(quotaResetsAt({ message: "x", retryAfterMs: 0 }, OBSERVED_AT)).toBeNull();
  });

  it("已经过期（now 越过恢复点）⇒ null，不写「约 -3 分钟」", () => {
    expect(quotaResetsAt(FREE_LIMIT, OBSERVED_AT + 48_000_000)).toBeNull();
  });

  it("观察时刻缺失时以 now 为基准（不读 Date.now，保持纯函数）", () => {
    const { observedAt: _omit, ...withoutObservedAt } = FREE_LIMIT;
    const now = OBSERVED_AT;
    expect(quotaResetsAt(withoutObservedAt, now)).toBe(now + 47_599_000);
  });
});

describe("配额告警卡正文", () => {
  it("free 额度实样：种类 + 状态码 + 冷却倒计时 + 原文", () => {
    const detail = quotaWarningDetail(FREE_LIMIT, OBSERVED_AT);
    expect(detail).toContain("**错误类型**：`provider.free-limit`");
    expect(detail).toContain("**状态码**：`429`");
    expect(detail).toContain("**冷却**：约 13.2 小时");
    expect(detail).toContain(`到 \`${clockOf(OBSERVED_AT + 47_599_000)}\` 之后才可能恢复`);
    expect(detail).toContain("冷却期内重试无效");
    expect(detail).toContain("> Free usage limit reached.");
  });

  it("没报重试序号就不说「正在重试」（2026-12-09 那张卡的事实性错误）", () => {
    expect(quotaWarningDetail(FREE_LIMIT, OBSERVED_AT)).not.toContain("正在重试");
  });

  it("claude 形态（status + attempt，无冷却）⇒ 提重试序号，不提冷却", () => {
    const detail = quotaWarningDetail(
      { status: 429, message: "Rate limit reached", attempt: 3, observedAt: OBSERVED_AT },
      OBSERVED_AT,
    );
    expect(detail).toContain("**CLI 重试**：第 3 次");
    expect(detail).toContain("CLI 正在重试");
    expect(detail).not.toContain("冷却");
  });

  it("只有原文（厂商日志路径，无结构化字段）⇒ 只剩摘要 + 引用，不编造状态码", () => {
    const detail = quotaWarningDetail({ message: "AI_APICallError: Free usage limit reached." }, OBSERVED_AT);
    expect(detail).not.toContain("**状态码**");
    expect(detail).not.toContain("冷却");
    expect(detail).not.toContain("正在重试");
    expect(detail).toContain("> AI_APICallError: Free usage limit reached.");
  });

  it("卡片晚发（如外部错误路径等满宽限期）时倒计时按「现在」走，恢复时刻仍是同一个", () => {
    const later = OBSERVED_AT + 30 * 60_000; // 晚 30 分钟
    const detail = quotaWarningDetail(FREE_LIMIT, later);
    expect(detail).toContain("**冷却**：约 12.7 小时"); // 13.22h 减去晚发的 30min
    expect(detail).toContain(`到 \`${clockOf(OBSERVED_AT + 47_599_000)}\` 之后才可能恢复`);
  });
});

describe("终态 error 的配额附注", () => {
  it("带种类、状态码、恢复时长", () => {
    const note = quotaErrorNote(FREE_LIMIT, OBSERVED_AT);
    expect(note).toContain("[agent-ex] quota signal: provider.free-limit, status 429, resets in ~13.2h");
    expect(note).toContain(`after ${clockOf(OBSERVED_AT + 47_599_000)}`);
  });

  it("没有 retryAfterMs 就只有种类/状态码", () => {
    expect(quotaErrorNote({ message: "x", kind: "provider.rate-limit", status: 429 }, OBSERVED_AT))
      .toBe("\n\n[agent-ex] quota signal: provider.rate-limit, status 429");
  });

  it("什么都不知道时返回空串（不产出「quota signal: 」这种半句话）", () => {
    expect(quotaErrorNote({ message: "Token Plan 用量上限" }, OBSERVED_AT)).toBe("");
    expect(quotaErrorNote(undefined, OBSERVED_AT)).toBe("");
  });
});
