export interface AgentEvent {
  sessionId?: string;
  toolUse?: { name: string; file: string | null };
  assistantText?: string;
  result?: { text: string; isError: boolean; subtype: string };
  /**
   * agent 命中可识别的硬配额/限流信号（如 429 / "Token Plan 用量上限"）；runner 据此触发飞书即时告警。
   *
   * 字段形状见 `quota-card.ts` 的 `QuotaSignal`（文案层与这里共用一套）：
   * `kind` / `retryAfterMs` 是 opencode 2.x 结构化 error 才有的，能给出「哪一类额度」与「多久后恢复」；
   * claude 的 `api_retry` 只有 `status` + `attempt`。缺的字段一律不填，文案层按「知不知道」分叉。
   */
  quotaWarning?: { status?: number; message: string; attempt?: number; kind?: string; retryAfterMs?: number };
}

export interface Executor {
  name: string;
  /**
   * 返回**完整 argv（含 bin 作为第 0 位）**。prompt 一律由 runner 写入 stdin，不在 argv 中。
   *
   * ⚠️ 这是给 runner / 测试 / 日志看的「完整命令」，**不要**原样传给 `spawn(bin, argv)`：
   *    Node 的 spawn 会**自己补**一个 argv[0]（= bin）并把传入数组原样接在后面，child 实际收到
   *    `[0]=bin [1]=bin [2]=子命令…` —— bin 被夹带成子命令的第一个**位置参数**，被 CLI 当 prompt 吞掉。
   *    runner 会先 `slice(1)` 再 spawn。2026-10-08 opencode e2e 实测踩过这个坑。
   */
  buildCommand(bin: string, extraFlags: string[], resumeSessionId?: string): string[];
  /**
   * 可选：构造「列出可用模型」的完整 argv（含 bin 作为第 0 位）。
   * 不实现 = 该 executor 没有模型列举能力 ⇒ 模型存活探测视为 unsupported（放行）。
   * 同样**不要**原样传给 spawn(bin, argv)，调用方需 slice(1)。
   *
   * ⚠️ 只允许**无参**列举：把筛选条件交给调用方在返回值里比对。
   * 传 provider 这类过滤参数是版本相关的（opencode 1.x 认 `models <provider>`、2.x 不认），
   * 而两版的无参输出格式一致 ⇒ 传参只省几行，却让新版本整条探测判成 unknown。
   */
  buildModelListCommand?(bin: string): string[];
  /** 解析 CLI stdout 的一行；无法识别返回 null。 */
  parseEvent(line: string): AgentEvent | null;
  /**
   * 可选：观测**不在 stdout 上**的错误。
   *
   * 为什么需要这个口子：opencode 撞上免费档额度耗尽时，既不往 stdout 输出、也不退出，
   * 只把错误写进自己的日志（2026-12-02 实测：stdout 静默 1932s，直到全局超时；
   * 错误原文只在 `~/.local/share/opencode/log/opencode.log` 里）。stdout 是空的，
   * 任何基于 stdout 的正则/看门狗都无从下手。
   *
   * 契约：实现方只管「看到本 session 的错误就回调」，**不要**自己判断终态、也不要杀进程——
   * 「这条错误之后还有没有 stdout」只有 runner 知道（可恢复的错误 CLI 会自己重试并继续输出）。
   * 返回 stop()；返回 null = 该 executor 没有可观测的外部错误源。
   *
   * `env` 是 worker **实际拿到的**环境（`buildAgentEnv` 的产物）：日志路径必须从它推，
   * 不能读 runner 自己的 `process.env`——profile 里可以给 worker 单独设 `XDG_DATA_HOME`，
   * 那时 CLI 写的地方与 runner 的默认路径不是同一个目录，读错了就静默失明。
   */
  watchExternalErrors?(args: { sessionId: string; onError: (message: string) => void; env: NodeJS.ProcessEnv }): (() => void) | null;
}

import { claudeExecutor } from "./claude.js";
import { opencodeExecutor } from "./opencode.js";
import { fakeExecutor } from "./fake.js";

const registry: Record<string, Executor> = { claude: claudeExecutor, opencode: opencodeExecutor, fake: fakeExecutor };

export function getExecutor(name: string): Executor {
  const ex = registry[name];
  if (!ex) throw new Error(`unknown executor "${name}"`);
  return ex;
}