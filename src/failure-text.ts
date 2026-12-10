/**
 * 终态失败文案的组装 —— 单独成模块只为一个理由：`runner.ts` 一被 import 就跑 `main()`，
 * 没法和单测共处；而这段判断值得钉住（踩过一次把原因带偏）。
 */

import { quotaErrorNote, type QuotaSignal } from "./quota-card.js";

export interface FailureFacts {
  /** worker 是否在 stdout 上给出了**结构化的 error 事件**（即它自己说了原因）。 */
  resultIsError: boolean;
  code: number | null;
  stderrTail: string;
  /** 结构化 error 的文本（`{"type":"error"}` 事件里那条 message）。 */
  resultText: string | null;
  /** 最后一版助手文本，error 事件缺失时的兜底。 */
  lastAssistantText: string;
  /**
   * 本次运行认出的配额信号（第一条）。只用来给 error 补一句「多久后恢复」——
   * worker 的原文通常只说「额度用完了」，派发方据此判断要不要立刻重试。
   */
  quota?: QuotaSignal;
}

/**
 * compat 追加了 `--standalone` 之后的非 0 退出：文案**自带旗标上下文**（spec §5.5.1）。
 *
 * 为什么不能靠 CLI 原文：1.x 拒绝该 flag 时只是「打帮助 + exit 1」，而 `stderrTail` 只留末 2048B
 * ⇒ 帮助的首行（`opencode run [message..]`）被截掉，落进 error 的是选项列表的中段残片，
 * 既没有 "opencode run" 也没有 "unknown option" 字样（1.x 全文里根本没有这类措辞）。
 */
export function withStandaloneContext(standaloneAppended: boolean, code: number | null, tail: string): string {
  if (!standaloneAppended || code === 0) return tail;
  return (
    `opencode exited ${code ?? "?"} after "--standalone" was appended — this bin may be 1.x, which rejects it ` +
    `(set AGENT_EX_OPENCODE_COMPAT=v1 / agent-ex config set executors.opencode.compat v1 to skip probing): ${tail}`
  );
}

/**
 * 任务失败时落库的那段 error 文本。
 *
 * **worker 自己说了原因时，绝不套 compat 提示。** 2026-12-09 实测踩到：opencode 2.x 免费额度耗尽时
 * 在 stdout 上给了 `{"type":"error","error":{"type":"provider.free-limit","status":429,…}}`，
 * 但终态文案被写成「这个 bin 可能是 1.x，拒绝 --standalone」——把人往 compat 配置上带，
 * 而真实原因是额度，跟旗标毫无关系。
 *
 * 判据是 `resultIsError`：结构化 error 事件只可能来自「能正常解析 JSON 的 2.x」，
 * 而 1.x 拒绝旗标时打的是帮助文本（非 JSON）⇒ 那时 resultIsError 为 false，提示照旧给。
 *
 * 配额信号额外补一句恢复时刻（`[agent-ex] quota signal: …`）：原文只说「额度用完了」，
 * 而 2.x 的 `retryAfterMs` 已经告诉我们 13 小时内重试都是白费——这句话决定了派发方下一步动作。
 */
export function terminalFailureText(f: FailureFacts, standaloneAppended: boolean, now = Date.now()): string {
  const parsed = (f.stderrTail || f.resultText || f.lastAssistantText || "").trim();
  if (f.resultIsError) {
    return (parsed || "agent reported error") + quotaErrorNote(f.quota, now);
  }
  return withStandaloneContext(
    standaloneAppended,
    f.code,
    f.stderrTail || `agent exited with code ${f.code ?? "?"}`,
  );
}
