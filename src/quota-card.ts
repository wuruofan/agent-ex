/**
 * 配额/限流信号的**文案层**：即时告警卡正文、终态 error 附注共用一份。
 *
 * 为什么单独成模块：`runner.ts` 一被 import 就跑 `main()`，卡片正文没法单测；
 * 而这段文案出过一次**事实性**错误 —— 2026-12-09 免费池耗尽那张卡写着「正在重试」，
 * 实际上 runner 一次都没重试（`isTransientError` 认的是 `\b429\b` / `rate limit`，
 * 而这条错误的文本是 "Free usage limit reached."，状态码在结构化字段里、不在正文里）。
 * 同一时刻厂商已经给了 `retryAfterMs ≈ 13.2 h`，卡片却一个字没提。
 *
 * 分工：**这里只排版**，「要不要告警」在 runner 的 `quotaWarned` 去重，
 * 「算不算配额」在 `executors/quota.ts`。
 */

/** 一次运行里观察到的配额信号（`AgentEvent.quotaWarning` + runner 补的观察时刻）。 */
export interface QuotaSignal {
  status?: number;
  message: string;
  /** CLI 自己的重试序号（claude 的 `api_retry` 带；opencode 的终态 error 不带）。 */
  attempt?: number;
  /** 结构化错误种类（opencode 2.x 的 `error.type`，如 `provider.free-limit`）——比状态码更具体。 */
  kind?: string;
  /** 厂商建议的等待时长（ms）。**只有厂商真的给了**才有值，别自己编。 */
  retryAfterMs?: number;
  /**
   * 观察到该信号的本机时刻（ms，epoch）。绝对恢复时刻 = `observedAt + retryAfterMs`。
   *
   * 为什么不让文案函数自己取 `Date.now()`：终态 error 可能比告警卡晚几秒到几分钟才组装，
   * 各自取「现在」会让同一条信号在卡片和 error 里给出两个不同的恢复时刻。
   */
  observedAt?: number;
}

type Lang = "zh" | "en";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const UNITS: Record<Lang, { s: string; m: string; h: string; d: string }> = {
  zh: { s: "秒", m: "分钟", h: "小时", d: "天" },
  en: { s: "s", m: "m", h: "h", d: "d" },
};

/**
 * 时长的人话。四档：< 90s 用秒、< 90min 用分钟、< 48h 用小时、再长用天。
 *
 * 90 而不是 60：`formatWait(89 * MINUTE)` 说「89 分钟」比说「1.5 小时」好读，
 * 而「1.1 小时」这种就明显不如「66 分钟」。
 */
export function formatWait(ms: number, lang: Lang = "zh"): string {
  const u = UNITS[lang];
  const sep = lang === "zh" ? " " : "";
  const total = Math.max(0, ms);
  if (total < 90 * SECOND) return `${Math.round(total / SECOND)}${sep}${u.s}`;
  if (total < 90 * MINUTE) return `${Math.round(total / MINUTE)}${sep}${u.m}`;
  if (total < 48 * HOUR) return `${(total / HOUR).toFixed(1)}${sep}${u.h}`;
  return `${(total / DAY).toFixed(1)}${sep}${u.d}`;
}

/** 本机时区的 `MM-DD HH:MM`。跨年信息不补年份：配额冷却最长也就一天量级。 */
function clock(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 厂商给出的恢复时刻（epoch ms）；没有 `retryAfterMs` 或已经过期则返回 null。
 *
 * 过期返回 null 而不是给个负数：卡片上写「约 -3 分钟」比不写更糟。
 */
export function quotaResetsAt(q: QuotaSignal, now: number): number | null {
  if (typeof q.retryAfterMs !== "number" || q.retryAfterMs <= 0) return null;
  const at = (q.observedAt ?? now) + q.retryAfterMs;
  return at > now ? at : null;
}

/**
 * 即时告警卡的正文（`buildFeishuCard` 的 `detail`）。
 *
 * 字段顺序按「排查时先看哪个」排：种类 > 状态码 > 冷却。`attempt` 放最后，
 * 因为它是 CLI 的内部节奏，不是用户能采取行动的东西。
 *
 * 摘要句按**已知信息**分叉，不做无据断言：只有 CLI 真报了重试序号才说「正在重试」，
 * 只有厂商给了冷却期才说「冷却期内重试无效」——这句是 `retryAfterMs` 的定义本身。
 */
export function quotaWarningDetail(q: QuotaSignal, now: number): string {
  const parts: string[] = [];
  if (q.kind) parts.push(`**错误类型**：\`${q.kind}\``);
  if (typeof q.status === "number") parts.push(`**状态码**：\`${q.status}\``);
  const resetsAt = quotaResetsAt(q, now);
  if (resetsAt !== null) {
    parts.push(`**冷却**：约 ${formatWait(resetsAt - now)} — 到 \`${clock(resetsAt)}\` 之后才可能恢复`);
  }
  if (typeof q.attempt === "number") parts.push(`**CLI 重试**：第 ${q.attempt} 次`);

  if (typeof q.attempt === "number") {
    parts.push("worker 触发配额/限流信号，CLI 正在重试；持续下去任务大概率失败，会自动推送终态卡片。");
  } else if (resetsAt !== null) {
    parts.push("worker 触发配额/限流信号，冷却期内重试无效；持续下去任务大概率失败，会自动推送终态卡片。");
  } else {
    parts.push("worker 触发配额/限流信号；持续下去任务大概率失败，会自动推送终态卡片。");
  }

  // 原文单独一段（`join` 已经给空行，别再自带一个 `\n`——那会渲染出两倍行距）。
  if (q.message) parts.push(`> ${q.message}`);
  return parts.join("\n\n");
}

/**
 * 终态 error 的附注：worker 的原文通常只说「额度用完了」，不说「多久之后能再试」。
 *
 * 用英文是因为它拼在 worker 的英文原文后面（error 字段整体是英文）；
 * 单位也跟着用 `13.2h` 这种紧凑写法，避免中英混排。
 * 没有任何可说的信息时返回空串（调用方直接拼，不必判空）。
 */
export function quotaErrorNote(q: QuotaSignal | undefined, now: number): string {
  if (!q) return "";
  const bits: string[] = [];
  if (q.kind) bits.push(q.kind);
  if (typeof q.status === "number") bits.push(`status ${q.status}`);
  const resetsAt = quotaResetsAt(q, now);
  if (resetsAt !== null) bits.push(`resets in ~${formatWait(resetsAt - now, "en")} (after ${clock(resetsAt)})`);
  if (!bits.length) return "";
  return `\n\n[agent-ex] quota signal: ${bits.join(", ")}`;
}
