/**
 * detached runner 入口：node runner.ts <task_id>
 * 生命周期：认领任务 → 组装命令 → spawn agent(detached) → 逐行解析事件/落库/写日志 → 终态 + 通知。
 */
import { appendFileSync, createWriteStream, readFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { openStore, type Task, type TaskPatch } from "./store.js";
import { loadConfig, resolveEnvPlaceholders } from "./config.js";
import { getExecutor } from "./executors/types.js";
import { resolveExtraFlags, decideStandalone } from "./executors/opencode.js";
import { isFileMutatingTool } from "./executors/file-tools.js";
import { isQuotaSignal } from "./executors/quota.js";
import { buildAgentEnv } from "./agent-env.js";
import { wrapInitialPrompt, wrapContinuePrompt, extractNeedsInput } from "./prompt.js";
import { resolveZenFreeEnv } from "./zen-free.js";
import { profileModelLabel } from "./model-check.js";
import { sendFeishuCard, buildFeishuCard } from "./notifier.js";
import { dbPath, drainDir, drainMarkerPath } from "./paths.js";
import { killTree } from "./proc-tree.js";
import { attachAgent, detachAgent, installFatalAgentCleanup, killAgentTreeSync, terminateAgentTree } from "./agent-guard.js";

const MAX_ROUNDS = 5;
/**
 * 通知等待的宽限：进程退出前最多等通知落地多久。
 *
 * 默认 40s —— 必须盖过 notifier 自己的最坏耗时（`notifier.ts` 的 post()：3 次尝试 × 10s
 * 超时 + 1s/4s 退避 ≈ 35s），否则「通知其实失败了、回执却被进程退出带走」会重演。
 * 可用 AGENT_EX_NOTIFY_GRACE_MS 覆盖（毫秒）—— 集成测试走短宽限。
 */
const NOTIFY_GRACE_MS = (() => {
  const v = Number(process.env.AGENT_EX_NOTIFY_GRACE_MS);
  return Number.isFinite(v) && v >= 0 ? v : 40_000;
})();
const MAX_RESULT_LEN = 4000;

/**
 * 超时后「强制收尾」的宽限：超时定时器触发后，再等这么久让 agent 自己走 close 路径。
 *
 * 为什么需要它（2026-11-16 定位的真实故障 task_mwhlwihp_29b736）：
 * 旧实现把「落终态」挂在 child 的 'close' 事件上（进程退出 **且** stdio 全关）。
 * 只要有**逃逸孙进程持有 stdout**（agent 自己退出、孙进程被 init 收养、killTree 的
 * ppid 快照扫不到它），管道写端就一直开着 ⇒ 'close' 永不触发 ⇒ 任务永远停在 running。
 * 实测那次挂了 16.5 小时，最后靠人工 cancel 收场。
 *
 * 宽限取 8s：killTree 内部在 SIGTERM 后 3s 补 SIGKILL，留 5s 余量给「能被杀掉的 agent」
 * 走正常 close 路径；超过宽限仍无 close ⇒ agent 侧已卡死，不能再等，直接落终态。
 */
const TIMEOUT_FINALIZE_GRACE_MS = 8000;

/**
 * 首步看门狗：spawn 之后多久内 stdout 还是**一行都没有**，就判定 worker 卡死。
 *
 * 为什么需要它（2026-11-24 实测的故障形态）：opencode 撞上免费档额度耗尽时报的是
 * `AI_APICallError: Free usage limit reached.`——但它**既不往 stdout 输出、也不退出**：
 * 进程活着、一句话不说。旧实现只有全局超时（`defaults.timeout_sec`，默认 3600s）兜底
 * ⇒ 任务在 running 上白躺一小时，没人知道它已经死了（实测挂死 40 分钟才发现）。
 *
 * 判据是「**首行** stdout」而不是「有没有最终结果」：worker 只要吐出第一行事件就说明它真的开工了
 * （之后卡住该由全局超时管）；一行都没有 ⇒ 它压根没跑起来。
 *
 * 取 10 分钟：本地慢模型 / 冷启动可能要几十秒才出第一行，10 分钟足够宽松；
 * 又远小于默认的 3600s 全局超时 ⇒ 看门狗先到，给出**可诊断**的失败而不是一句 timeout。
 * 可用 AGENT_EX_FIRST_OUTPUT_TIMEOUT_MS 覆盖（毫秒）——集成测试走短阈值。
 *
 * ⚠️ 前提：现有两个 executor 都是「启动即出首行」（claude 的 `stream-json` init 事件、
 * opencode 的 `step_start`）。将来若接入一个「攒到跑完才输出」的 executor，这条判据会把
 * 合法的长任务误判成 stall ⇒ 接新 executor 时先确认它会不会立刻吐第一行。
 *
 * ⚠️ 它盖不住**真实的高频形态**：opencode 启动即吐 `step_start`（看门狗当场解除），撞额度发生在
 * 第 N 步 ⇒ 任务「说着说着不说了」。2026-11-24 / 2026-12-02 两次真实故障都属于这种，本闸门
 * 上线后零触发。运行中期的静默改由 `EXTERNAL_ERROR_GRACE_MS` 那条路接管（见下）。
 */
const FIRST_OUTPUT_TIMEOUT_MS = (() => {
  const v = Number(process.env.AGENT_EX_FIRST_OUTPUT_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 600_000;
})();

/**
 * 外部日志里的终态错误：看到错误之后，再等多久**仍无 stdout** 才判定「CLI 死在请求里」。
 *
 * 为什么需要「错误 + 静默」两个条件，而不是见到错误就杀：CLI 会把**可恢复**的 stream error
 * 也写进同一份日志（429 / overloaded / ECONNRESET），然后自己重试并继续干活。实测 82 组
 * 「日志错误 ↔ 任务日志」配对里，恢复正常的那些在错误之后 0–89s 就又有 stdout；
 * 真正死掉的（2026-11-24 / 2026-12-02 两次免费档额度耗尽）则是**永远**不再有任何输出。
 *
 * 取 180s ≈ 实测最大恢复间隔（89s）的 2 倍，且从**第一条**错误起算（不随重复错误续期）：
 * 既不误杀「正在重试」的活任务，又比全局超时（任务常见 3000–3600s）快一个数量级。
 * 这个数只影响「多久发现」，不影响裁决方向。
 * 可用 AGENT_EX_EXTERNAL_ERROR_GRACE_MS 覆盖（毫秒）——集成测试走短阈值。
 */
const EXTERNAL_ERROR_GRACE_MS = (() => {
  const v = Number(process.env.AGENT_EX_EXTERNAL_ERROR_GRACE_MS);
  return Number.isFinite(v) && v > 0 ? v : 180_000;
})();

// 瞬态重试：agent 自身内部重试耗尽后仍把 429/529 当作终态报错时，runner 再兜底重试。
// 仅对「瞬时/可恢复」错误重试；timeout（真超时）、needs_input（等人工）、硬失败不重试。
const MAX_ATTEMPTS = 3;
// 退避可用 AGENT_EX_RETRY_BACKOFF_MS 覆盖（逗号分隔，毫秒），便于集成测试走短退避；生产默认 30s/60s。
const RETRY_BACKOFF_MS = (process.env.AGENT_EX_RETRY_BACKOFF_MS ?? "30000,60000")
  .split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);

/** 判断 agent 终态报错是否为可重试的瞬时错误（429 限流 / 529 集群过载 / 5xx / 连接重置 / 配额临时不可用）。 */
function isTransientError(text: string | null): boolean {
  if (!text) return false;
  const patterns = [
    /\b429\b/,                 // Too Many Requests / Token Plan 上限
    /\b529\b/,                 // MiniMax 集群过载
    /\b50[234]\b/,             // 502/503/504 网关/服务临时不可用
    /token plan/i,
    /用量上限/,
    /集群负载/,
    /request rejected/i,
    /rate.?limit/i,
    /econnreset|etimedout|socket hang up|fetch failed|connection reset|upstream connect error/i,
    /try again|稍后重试/i,
  ];
  return patterns.some((p) => p.test(text));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 单次 agent 运行的结果快照（供重试循环与终态裁决共用）。 */
interface RunOutcome {
  timedOut: boolean;
  /**
   * 判定 worker 挂死，且**不该重试**。两条路都归到它：
   * ① 首步看门狗：spawn 之后一行 stdout 都没有；
   * ② 外部错误后静默（`EXTERNAL_ERROR_GRACE_MS`）：CLI 报了一个终态错误（只写进它自己的日志），
   *    之后再没有任何 stdout——典型成因是模型额度/限流耗尽后 CLI 挂在请求里。
   * 与 timedOut 互斥：谁先到谁收尾。
   */
  stalled: boolean;
  question: string | null;
  resultText: string | null;
  resultIsError: boolean;
  stderrTail: string;
  lastAssistantText: string;
  code: number | null;
}

/**
 * 在飞的飞书请求（终态卡 + 配额告警卡）。
 *
 * 为什么是**集合**而不是单个 promise：
 * - 配额告警卡与终态卡可能同时在飞。单槽会被后写的那次覆盖 ⇒ 前一张失去追踪，
 *   进程退出时被掐断，而且没人知道它曾经飞过。
 * - 提示卡（配额告警）被掐断 ≠ 任务终态通知失败 ⇒ 只有**终态卡**决定 notify_failed。
 */
const pendingNotifies = new Set<Promise<void>>();
/** 终态通知的落地状态：只有它决定 notify_failed。 */
let terminalNotify: { settled: boolean } | null = null;
/** runner 正在收尾（SIGTERM / 致命异常）⇒ agent 的退出不再被当成「任务失败的原因」。 */
let shuttingDown = false;

/**
 * 登记一个在飞的飞书请求；settle 后自动移出集合。
 *
 * `isTerminal=true` 的那一个额外被记住「有没有落地」——退出前宽限耗尽时，
 * 只有它没落地才标 notify_failed（终态卡才是「任务已终态」的对外信号）。
 */
function trackNotify(p: Promise<void>, isTerminal: boolean): void {
  const rec = { settled: false };
  const tracked: Promise<void> = p.then(
    () => { rec.settled = true; },
    () => { rec.settled = true; },
  );
  pendingNotifies.add(tracked);
  void tracked.finally(() => { pendingNotifies.delete(tracked); });
  if (isTerminal) terminalNotify = rec;
}

/**
 * 等在飞的通知落地后退出进程；宽限耗尽仍未落地 ⇒ 先把「通知没送达」标进 DB 再走。
 *
 * 为什么不能直接 exit：飞书卡片是「任务已终态」唯一的对外信号，进程先走会把在飞的请求掐断，
 * **回执**（成功 / 被拒收 code=19024 等）随之一并丢失 ⇒ DB 显示 notify_failed=0（通知正常）、
 * runner 日志里也不会有 `[notifier] feishu rejected` ⇒ doctor 扫日志也扫不到 ⇒ 静默失败。
 * （2026-11-16 实测：旧 SIGTERM handler 只是**启动**了 Promise.race 就 process.exit(0)，等于没等。）
 *
 * 宽限耗尽时标 notify_failed 是保守但诚实的：这次退出会掐断请求，卡片多半真没送达；
 * 反过来若不标，DB 就会替一张没送到的卡背书。
 *
 * 等的是**所有**在飞通知（终态卡 + 配额告警卡），但只有终态卡没落地才标 notify_failed：
 * 配额告警卡是「早期提示信号」，它被掐断不代表任务通知失败（终态卡可能早就送到了）。
 */
async function exitAfterNotify(
  store: ReturnType<typeof openStore>,
  task: Task,
): Promise<void> {
  shuttingDown = true;
  markDraining(task.id);
  try {
    // **先**把 worker 收掉：它一停，close 事件让主流程去落终态（终态卡这时才被登记）。
    // 顺序反了的话——先排空后杀 agent——主流程会在我们退出前才发终态卡，那张卡必被掐断。
    await terminateAgentTree();
    // 再排空通知：终态卡 / 配额卡都得落地，回执不能随进程一起消失。
    await drainNotifications(store, task);
  } finally {
    clearDraining(task.id);
  }
  process.exit(0);
}

/**
 * 等所有在飞的通知落地（宽限内），返回时**没有**通知还在飞。
 *
 * 为什么要**循环**而不是取一次快照：排空期间可能又登记了新通知——
 * ① 迟到的配额告警卡（agent 的 stdout 还在缓冲里）；② 主流程刚落的终态卡。
 * 只等第一批 ⇒ 后登记的那些会被随进程一起掐断 ⇒ 回执丢失 ⇒ 静默失败。
 */
async function drainNotifications(
  store: ReturnType<typeof openStore>,
  task: Task,
): Promise<void> {
  const deadline = Date.now() + NOTIFY_GRACE_MS;
  for (;;) {
    const pending = [...pendingNotifies];
    if (!pending.length) return; // 没有在飞的了 ⇒ 收工
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const settled = await Promise.race([
      // 成功或失败都算「落地了」：失败时各自的 .then 已经把该标的都标上了。
      Promise.all(pending.map((p) => p.then(() => true, () => true))),
      sleep(remaining).then(() => false),
    ]);
    if (!settled) break;
    // 这一批都落地了 ⇒ 回去看有没有新登记的（continue）
  }
  console.error(`[runner] notify grace exhausted (${NOTIFY_GRACE_MS}ms); notifications still in flight`);
  if (terminalNotify && !terminalNotify.settled) {
    try { store.patch(task.id, { notify_failed: true }); } catch { /* best effort */ }
  }
}

/**
 * 写/删「正在排空通知」标记（见 paths.ts 的 drainMarkerPath）。
 *
 * 存在的唯一理由：宿主的 killTree 默认 3s 后补 SIGKILL，而 runner 排空通知最多要 40s ⇒
 * 不打招呼就被硬杀，回执丢失（静默失败）。标记失败只是退化成旧行为，不影响正确性。
 */
function markDraining(taskId: string): void {
  try {
    mkdirSync(drainDir(), { recursive: true });
    writeFileSync(drainMarkerPath(taskId), String(process.pid));
  } catch { /* 标记失败 ⇒ 退化成「可能被 SIGKILL 掐断回执」 */ }
}
function clearDraining(taskId: string): void {
  try { rmSync(drainMarkerPath(taskId), { force: true }); } catch { /* 已消失 */ }
}

/**
 * 本次运行**实际用到的**模型（zen-free 占位符解析后才非空），只用于卡片底部小字。
 *
 * 为什么让它当模块级变量：runner 是单任务进程（一次只跑一个 task），而终态由 finalize /
 * pushQuotaWarning 两个模块级函数收尾，模型却只有 main 的重试循环里解析得出来
 * （`resolveZenFreeEnv` 每次 attempt 前重算，撞限会换模）。穿参得改两处签名、还要一路透传，
 * 换来的是"更纯"——但这里没有第二个调用方，纯度没有承接者。
 */
let activeModel: string | null = null;

/**
 * 卡片底部小字：这次用哪个 profile、哪个模型跑的、跑的是哪一档成本（与 keyword 同一行，见 notifier.ts）。
 *
 * 只列事实、不加 `profile：`/`模型：` 标签——三个值都是标识符，位置即语义，
 * 标签只会让这行 12px 灰字变长、挤在一起反而不好扫（2026-11-10 用户定的格式）。
 * 模型取不到（opencode 可以完全不声明模型，走它自己的全局配置）就只留 profile：
 * 宁可少一个字段，也不写"默认模型"这种既不精确又占位的词。
 */
function cardFooter(task: Task, cfg: Awaited<ReturnType<typeof loadConfig>>): string {
  const model = activeModel ?? profileModelLabel(cfg.profiles[task.profile]?.env);
  // 成本留痕（设计文档 D10）：三档——计费档 / 免费档 / 未记录。
  // 空串（升级前的历史行）必须显示「未记录」，不能落到两档中的任何一档。
  return [task.profile, model, costLabel(task.cost)].filter(Boolean).join("  ·  ");
}

/** 成本留痕的标签：空串/未知 = 「未记录」（升级前的历史行，不是 free）。 */
function costLabel(cost: string | undefined): string {
  if (cost === "metered") return "计费档";
  if (cost === "free") return "免费档";
  return "未记录";
}

/**
 * `buildAgentEnv` 的失败可诊断版本：`{env:VAR}` 缺失时它**抛错**，而这个抛点有两处
 * （探测前、每次 attempt 前）。直接抛会冒泡到 `main().catch` 的 `process.exit(1)` ——
 * 那条路径**不 finalize**，任务永远停在 `running`（就是 2026-11-15 那类「没人知道它没了」）。
 * 所以统一转成结果值，由调用方落终态。
 */
function buildEnvOrError(
  bin: string,
  env: Record<string, string>,
  pathDirs: string[] | undefined,
): { ok: true; env: NodeJS.ProcessEnv } | { ok: false; message: string } {
  try {
    return { ok: true, env: buildAgentEnv(bin, env, pathDirs) };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}

async function main(): Promise<void> {
  const taskId = process.argv[2];
  if (!taskId) { console.error("usage: runner.ts <task_id>"); process.exit(2); }

  // 这里刻意**不** close：runner 是任务级短命进程（分钟级），整个生命周期就用这一个连接，
  // 进程退出即由内核释放 —— 这本来就是 SQLite 设计的正常关机路径，且不会有连接累积。
  // 需要显式 close 的是 server 侧的按需开库（submit/status/cancel），见 store.ts。
  const store = openStore(dbPath());
  const task = store.getTask(taskId)!; // 非空断言仅供闭包内类型窄化；下一行运行时 guard 兜底
  if (!task) { console.error(`task ${taskId} not found`); process.exit(2); }
  if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
    console.error(`task ${taskId} already terminal (${task.status}); exiting`);
    process.exit(0);
  }

  if (!store.claimToRunning(taskId, process.pid)) {
    const cur = store.getTask(taskId);
    console.error(`claim failed, task is ${cur?.status ?? "gone"}; exiting`);
    process.exit(0);
  }

  const cfg = loadConfig();
  const executorCfg = cfg.executors[task.executor];
  const executor = getExecutor(task.executor);
  const profile = cfg.profiles[task.profile];
  const profileEnv = profile?.env ?? {};
  const pathDirs = profile?.path_dirs;

  // 本轮原始输入：round1 用 task.prompt；续跑轮从日志读 server 预写的 user_prompt 行
  const rawInput = task.rounds === 1 ? task.prompt : readRoundInput(task.log_path, task.rounds);
  if (rawInput === null) {
    finalize(store, task, "failed", { error: `round ${task.rounds} input not found in log` }, cfg);
    return;
  }
  const prompt = task.rounds === 1 ? wrapInitialPrompt(rawInput, task.timeout_sec) : wrapContinuePrompt(rawInput, task.timeout_sec);
  appendFileSync(task.log_path, JSON.stringify({ type: "user_prompt", round: task.rounds, text: rawInput }) + "\n");
  // cancel 场景：server 端 killTree(runnerPid)（组杀 runner + agent；逃逸子进程靠 ppid 快照补杀）。
  // 真正**等**通知落地再退出（不是只启动 race 就走）——回执丢了就是静默失败，见 exitAfterNotify。
  process.on("SIGTERM", () => {
    void exitAfterNotify(store, task);
  });

  // ── opencode compat（spec §5 / §6.4）──────────────────────────────────────
  // 探**能力**不探版本：跑 `bin run --help`，合并 stdout+stderr 找 `--standalone`。
  // 决策只经 extra_flags 这一个既有通道进 argv（`Executor.buildCommand` 签名不变）。
  // 位置有三条硬要求：① spawn 之前；② 重试循环**之外**（探测失败不重试）；
  // ③ 失败必须落**任务终态**（`finalize`），不能抛错 / process.exit ——
  //    顶层兜底是 `main().catch(... exit(1))`，不调 finalize，任务会永远停在 running。
  let effectiveExtraFlags = executorCfg.extra_flags ?? [];
  /** 本次运行是否由 compat 追加了 `--standalone`（失败文案要自带这个旗标上下文，§5.5.1）。 */
  let standaloneAppended = false;
  if (executor.name === "opencode") {
    const compat = await import("./opencode-compat.js");
    const setting = compat.readCompatSetting({ env: process.env, configValue: executorCfg.compat });
    if (!setting.ok) {
      // 非法值 fail fast：静默当 auto 会让用户以为自己配生效了（§6.1）。
      appendFileSync(task.log_path, JSON.stringify({
        type: "_runner", event: "compat_probe", setting_ok: false,
        bin: executorCfg.bin, result: null,
        source: setting.source, value: setting.value, message: setting.message,
      }) + "\n");
      finalize(store, task, "failed", {
        error: `${setting.message} — set it to ${compat.COMPAT_VALUES.join(" | ")}, or unset it`,
      }, cfg);
      void exitAfterNotify(store, task);
      return;
    }
    const probeTimeoutMs = compat.probeTimeoutMs(process.env);
    // 探测 env（spec §4.3）：与真正 spawn 的 **bin / cwd / PATH** 同构，但**不解析 zen-free 占位符**。
    // 依据是实测（2026-12-04，1.19.6 与 2.4.4 各三种 OPENCODE_CONFIG_CONTENT：正常 / `{model:zen-free}`
    // / 不存在的 `{env:VAR}`）：`run --help` 的输出逐字节相同、exit 0 —— help 根本不读配置。
    // 而 `resolveZenFreeEnv` **没有缓存**（每次调用都是一次最长 5s 的网络往返），
    // 探测前解析一次纯属白付。
    // 只为 `auto` 构造：显式 v1/v2 不探测，也就不该为它解析 `{env:VAR}` 占位符。
    let probeEnv: NodeJS.ProcessEnv | null = null;
    if (setting.compat === "auto") {
      const built = buildEnvOrError(executorCfg.bin, profileEnv, pathDirs);
      if (!built.ok) {
        // `{env:VAR}` 缺失是配置错误，不是探测失败 —— 但同样必须落**任务终态**：
        // 抛出去会走到 `main().catch` 的 process.exit(1)，任务永远停在 running。
        appendFileSync(task.log_path, JSON.stringify({
          type: "_runner", event: "compat_probe", setting_ok: true, compat: setting.compat,
          bin: executorCfg.bin, result: null, source: setting.source, reason: "env",
        }) + "\n");
        finalize(store, task, "failed", { error: `cannot build the worker environment: ${built.message}` }, cfg);
        void exitAfterNotify(store, task);
        return;
      }
      probeEnv = built.env;
    }
    const decision = await compat.resolveCompat({
      compat: setting.compat,
      source: setting.source,
      probe: () =>
        compat.probeCompat({
          bin: executorCfg.bin,
          cwd: task.project_path,
          env: probeEnv ?? undefined,
          timeoutMs: probeTimeoutMs,
        }),
    });
    if (decision.verdict === null) {
      appendFileSync(task.log_path, JSON.stringify({
        type: "_runner", event: "compat_probe", setting_ok: true, compat: setting.compat,
        bin: executorCfg.bin, result: null,
        source: decision.source, reason: decision.probe?.reason ?? null,
      }) + "\n");
      finalize(store, task, "failed", {
        error: compatProbeFailureMessage(executorCfg.bin, decision.probe, probeTimeoutMs),
      }, cfg);
      void exitAfterNotify(store, task);
      return;
    }
    // 判定式只有一份（`decideStandalone`，spec §6.4）：runner 与 buildResolvedArgv 共用它。
    const standalone = decideStandalone(setting.compat, decision.probe?.verdict ?? null);
    const resolved = resolveExtraFlags(effectiveExtraFlags, standalone);
    effectiveExtraFlags = resolved.flags;
    standaloneAppended = standalone && !resolved.suppressedByServer;
    appendFileSync(task.log_path, JSON.stringify({
      type: "_runner", event: "compat_probe", setting_ok: true, compat: setting.compat,
      bin: executorCfg.bin, result: decision.verdict,
      source: decision.source,
      standalone: standaloneAppended, suppressed_by_server: resolved.suppressedByServer,
    }) + "\n");
    if (resolved.suppressedByServer) {
      // 2.x 实测 `--server` 与 `--standalone` 互斥（cannot be combined）⇒ 尊重用户显式指定的 server。
      appendFileSync(task.log_path, JSON.stringify({
        type: "_runner", event: "compat_server_override",
        note: "compat decided v2, but extra_flags already specify --server; --standalone was not appended "
          + "(opencode rejects combining --server with --standalone)",
      }) + "\n");
    }
  }

  // 配额/限流告警单任务只推一次（任务级去重，不依赖 DB 字段）。
  // runner 崩了 SIGTERM 整体收尾不再触发告警，故无需持久化。
  let quotaWarned = false;

  // 超时的错误文案：超时定时器与「强制收尾」两处共用，保证 DB 里与卡片上的说法一致。
  const timeoutError = `timeout after ${task.timeout_sec}s (round ${task.rounds})`;
  // 首步看门狗的阈值：默认 FIRST_OUTPUT_TIMEOUT_MS，但不能晚于本轮自身的超时
  // （否则永远是全局超时先到，看门狗形同虚设）。
  const firstOutputMs = Math.min(FIRST_OUTPUT_TIMEOUT_MS, task.timeout_sec * 1000);
  // 看门狗判定时的错误文案（**快照**）：强制收尾与终态裁决两处落终态共用同一份，
  // 保证 DB 里与卡片上的说法一致（worker 的 stderr 尾巴也只在判定那一刻取一次）。
  let stallMessage = "";
  // 本次运行是否已经由「强制收尾」路径落过终态（避免 close 到达后再 finalize 一次）。
  let forceFinalized = false;

  // 单次 agent 运行：spawn → 逐行解析事件/落库/写日志 → 终态时 resolve 出本次运行结果。
  // 不设 detached：agent 继承 runner 的进程组（runner 自己是 leader），便于 cancel 时组杀级联到 agent。
  // 注意：agent 的 Bash 工具可能派生出逃出该组的子进程（见 proc-tree.ts），cancel/timeout 用 killTree 兜底。
  // agentEnv 由调用方（重试循环）在每次 attempt 前构建：zen-free 占位符的动态解析结果随 attempt 变化（撞限换模）。
  function runAgent(attempt: number, agentEnv: NodeJS.ProcessEnv): Promise<RunOutcome> {
    return new Promise((resolve) => {
      forceFinalized = false;
      const files = new Set<string>(task.files_changed ?? []);
      const log = createWriteStream(task.log_path, { flags: "a" });
      // buildCommand 返回的完整 argv 含 bin 作为 [0]；spawn 的第一个参数**也**是 bin。
      // Node 的 spawn 不会替换 argv[0]，只会补一个 —— 两者叠加，child 实际收到
      // `[0]=bin(自身) [1]=bin [2]=run ...`，即 bin 被夹带成子命令的第一个位置参数。
      // opencode 会把它当 prompt 吞掉 → 参数解析失败、打 help、exit 1（2026-10-08 e2e 实测）。
      // claude CLI 忽略位置参数，所以这个 bug 一直潜伏、只有 opencode 暴露。
      // 故这里必须切掉 argv[0] 再交给 spawn。
      const fullArgv = executor.buildCommand(executorCfg.bin, effectiveExtraFlags, task.session_id ?? undefined);
      // 守卫：executor 若返回 [bin, bin, ...] 这类重复，去掉多余的前导bin（否则同样会被当位置参数）。
      const argv = fullArgv[0] === executorCfg.bin ? fullArgv.slice(1) : fullArgv;
      if (argv[0] === executorCfg.bin) {
        log.write(JSON.stringify({ type: "_runner", event: "argv_guard", duplicate_bin: true }) + "\n");
        argv.shift();
      }
      const child: ChildProcess = spawn(executorCfg.bin, argv, {
        cwd: task.project_path,
        env: agentEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      log.write(JSON.stringify({ type: "_runner", event: "spawn", argv: fullArgv, round: task.rounds, attempt, child_pid: child.pid }) + "\n");
      // 登记活着的 agent：runner 任何一条退出路径都得先把它收掉，否则它变孤儿持续烧 token
      // （见 src/agent-guard.ts 的不变式）。
      if (child.pid !== undefined) attachAgent(child.pid);
      child.stdin!.write(prompt);
      child.stdin!.end();

      let timedOut = false;
      // 首步看门狗判定：worker 活着但一句话都没说（见 FIRST_OUTPUT_TIMEOUT_MS）。
      let stalled = false;
      // stdout 是否已经出过第一行（出过 = worker 真的开工了，看门狗解除）。
      let gotOutput = false;
      // 首步看门狗定时器；worker 出第一行时解除。
      let firstOutputTimer: NodeJS.Timeout | null = null;
      // 超时后的「强制收尾」定时器：见 TIMEOUT_FINALIZE_GRACE_MS 的说明。
      // **不 unref**：它必须能把 runner 的事件循环钉住，宽限期内进程不能静默退出。
      let forceFinalizeTimer: NodeJS.Timeout | null = null;
      let lastAssistantText = "";
      let resultText: string | null = null;
      let resultIsError = false;
      let stderrTail = "";
      // 每轮超时：killTree(child.pid) 给 agent 发 SIGTERM（含其后代树，覆盖 agent Bash 工具逃出进程组的
      // 长命令子进程），3s 后未驯服者自动补 SIGKILL（killTree 内部兜底）。agent 退出后 child.close 触发，
      // 本次运行标记为 timedOut。
      // 注意：避免 kill(-process.pid) 给整个进程组——那会让 runner 自己 SIGTERM 跳过 child.close 处理；
      // killTree 只从 child.pid 向下清，不动 runner 所在的组根。
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        // 全局超时接管 ⇒ 首步看门狗不必再管（两条路径的收尾方式一样，但错误文案不同）。
        if (firstOutputTimer) { clearTimeout(firstOutputTimer); firstOutputTimer = null; }
        if (child.pid !== undefined) killTree(child.pid);
        // 兜底：agent 若在宽限期内不退出（逃逸孙进程持有 stdout / 进程卡在不可中断 IO），
        // 'close' 永不触发 ⇒ 靠 close 落终态会永远落不了 ⇒ 宽限一过就自己落终态，不等 close。
        forceFinalizeTimer = setTimeout(() => {
          forceFinalized = true;
          const text = (resultText ?? lastAssistantText ?? "").trim();
          finalize(store, task, "failed", { error: timeoutError, result: trunc(text) }, cfg);
          resolve({ timedOut: true, stalled: false, question: null, resultText, resultIsError, stderrTail, lastAssistantText, code: null });
          // 通知是「任务已失败」唯一的对外信号 ⇒ 等它落地再退出，别让进程先走把回执带跑。
          void exitAfterNotify(store, task);
        }, TIMEOUT_FINALIZE_GRACE_MS);
      }, task.timeout_sec * 1000);
      timeoutTimer.unref();

      // 首步看门狗：spawn 之后 firstOutputMs 内 stdout 一行都没有 ⇒ 判定 worker 没开工。
      // 到点动作与超时路径同构（killTree → 8s 强制收尾宽限），差别只在错误文案与「不重试」。
      firstOutputTimer = setTimeout(() => {
        if (gotOutput || timedOut) return; // 已经出过第一行 / 已被全局超时接管
        stalled = true;
        stallMessage = buildStallError(Math.round(firstOutputMs / 1000), task.rounds, stderrTail);
        log.write(JSON.stringify({ type: "_runner", event: "stalled", round: task.rounds, attempt, waited_ms: firstOutputMs }) + "\n");
        if (timeoutTimer) { clearTimeout(timeoutTimer); } // 看门狗先到 ⇒ 全局超时不参与
        if (child.pid !== undefined) killTree(child.pid);
        forceFinalizeTimer = setTimeout(() => {
          forceFinalized = true;
          const text = (resultText ?? lastAssistantText ?? "").trim();
          finalize(store, task, "failed", { error: stallMessage, result: trunc(text) }, cfg);
          resolve({ timedOut: false, stalled: true, question: null, resultText, resultIsError, stderrTail, lastAssistantText, code: null });
          void exitAfterNotify(store, task);
        }, TIMEOUT_FINALIZE_GRACE_MS);
      }, firstOutputMs);
      firstOutputTimer.unref();

      // ── 外部终态错误：观测面不在 stdout 上 ────────────────────────────────
      // opencode 撞免费档额度耗尽时只往自己的日志写错误，stdout 一个字没有（见
      // EXTERNAL_ERROR_GRACE_MS）。这里把「错误 + 之后一直静默」收敛成和首步看门狗同样的收尾：
      // killTree → 8s 宽限 → failed，只是错误文案带上厂商原文。
      //
      // 三个函数职责分开，别合并：
      //  - armExternalError：收到外部错误 ⇒ 起/续一个静默计时器（不算终态）；
      //  - disarmExternalError：只要 stdout 又动了 ⇒ 撤销候选（CLI 自己重试成功了）；
      //  - startExternalWatch：把观测面接上（session 未知时不接，拿到第一行后再调一次）。
      let externalError: string | null = null;
      let externalTimer: NodeJS.Timeout | null = null;
      let stopExternalWatch: (() => void) | null = null;

      const disarmExternalError = (): void => {
        externalError = null;
        if (externalTimer) { clearTimeout(externalTimer); externalTimer = null; }
      };

      const armExternalError = (message: string): void => {
        if (timedOut || stalled || forceFinalized || shuttingDown) return;
        externalError = message; // 原文取最新一条（重试时每个 attempt 各写一行）
        // ⚠️ 计时器**不续期**：从**第一条**错误起算。若每条重复错误都重置计时，"边重试边续期"
        // 会让它永不触发——而重试的终点本来就在 3 次之内（AI SDK），恢复期的实测上界是 89s，
        // 从第一条算 180s 仍然留了两倍余量。
        if (externalTimer) return;
        externalTimer = setTimeout(() => {
          externalTimer = null;
          if (timedOut || stalled || forceFinalized || shuttingDown) return;
          stalled = true; // 不重试：额度是账号级共享的，重试只是再白等一轮
          stallMessage = buildSilentAfterError(Math.round(EXTERNAL_ERROR_GRACE_MS / 1000), task.rounds, externalError ?? message);
          log.write(JSON.stringify({ type: "_runner", event: "external_error", round: task.rounds, attempt, message: trunc(message, 400) }) + "\n");
          if (firstOutputTimer) { clearTimeout(firstOutputTimer); firstOutputTimer = null; }
          clearTimeout(timeoutTimer);
          if (stopExternalWatch) { stopExternalWatch(); stopExternalWatch = null; }
          // 配额卡走和「stdout 里识别到 429」同一条路，文案用厂商原文，不重新拼关键词。
          if (!quotaWarned && isQuotaSignal(undefined, message)) {
            quotaWarned = true;
            pushQuotaWarning(cfg, task, { message: message.slice(0, 400) });
          }
          if (child.pid !== undefined) killTree(child.pid);
          forceFinalizeTimer = setTimeout(() => {
            forceFinalized = true;
            const text = (resultText ?? lastAssistantText ?? "").trim();
            finalize(store, task, "failed", { error: stallMessage, result: trunc(text) }, cfg);
            resolve({ timedOut: false, stalled: true, question: null, resultText, resultIsError, stderrTail, lastAssistantText, code: null });
            void exitAfterNotify(store, task);
          }, TIMEOUT_FINALIZE_GRACE_MS);
        }, EXTERNAL_ERROR_GRACE_MS);
        externalTimer.unref();
      };

      /** 接上外部错误源。session_id 首轮要等第一行才知道 ⇒ 那里会再调一次；已有则立即接。 */
      const startExternalWatch = (): void => {
        if (stopExternalWatch || !task.session_id || !executor.watchExternalErrors) return;
        try {
          stopExternalWatch = executor.watchExternalErrors({ sessionId: task.session_id, onError: armExternalError, env: agentEnv });
        } catch (e) {
          // 观测面起不来只是少一个信号，绝不能影响任务本身（可观测性只能是加法）。
          log.write(JSON.stringify({ type: "_runner", event: "external_watch_failed", error: String(e) }) + "\n");
          stopExternalWatch = null;
        }
      };
      startExternalWatch();

      const rl = createInterface({ input: child.stdout! });
      rl.on("line", (line) => {
        // 首行 stdout = worker 真的开工了 ⇒ 解除首步看门狗（之后卡住该由全局超时管）。
        if (!gotOutput) {
          gotOutput = true;
          if (firstOutputTimer) { clearTimeout(firstOutputTimer); firstOutputTimer = null; }
        }
        // worker 又说话了 ⇒ 外部日志里那条错误不是终态（CLI 自己重试回来了）。
        disarmExternalError();
        log.write(line + "\n");
        const ev = executor.parseEvent(line);
        if (!ev) return;
        const patch: TaskPatch = {};
        if (ev.sessionId && !task.session_id) {
          patch.session_id = ev.sessionId;
          task.session_id = ev.sessionId;
          startExternalWatch(); // 拿到 session 才能认领厂商日志里的行（首轮在这里接上）
        }
        if (ev.toolUse) {
          // files_changed 记「改过什么」不是「碰过什么」：只读工具（Read/Grep/Glob…）带 file 也不进。
          // 判据见 executors/file-tools.ts；progress 不受影响，仍如实回显最近一次工具调用。
          if (ev.toolUse.file && isFileMutatingTool(ev.toolUse.name)) files.add(ev.toolUse.file);
          patch.progress = `${ev.toolUse.name} ${ev.toolUse.file ?? ""}`.trim();
          patch.files_changed = [...files];
        }
        if (ev.assistantText) lastAssistantText = ev.assistantText;
        if (ev.result) { resultText = ev.result.text; resultIsError = ev.result.isError; }
        // 配额告警：识别到首个 429 / 硬配额信号时立即推一张 ⚠️ 卡，不再静默等终态。
        if (ev.quotaWarning && !quotaWarned) {
          quotaWarned = true;
          pushQuotaWarning(cfg, task, ev.quotaWarning);
        }
        if (Object.keys(patch).length) store.patch(taskId, patch);
      });
      child.stderr!.on("data", (d: Buffer) => {
        const s = d.toString();
        stderrTail = (stderrTail + s).slice(-2048);
        log.write(JSON.stringify({ type: "stderr", text: s }) + "\n");
      });

      child.on("close", (code) => {
        clearTimeout(timeoutTimer);
        if (firstOutputTimer) { clearTimeout(firstOutputTimer); firstOutputTimer = null; }
        // worker 已经退出了 ⇒ 外部错误候选和观测面都没用了（最坏是它自己把错误报了，走 result 分支）。
        disarmExternalError();
        if (stopExternalWatch) { stopExternalWatch(); stopExternalWatch = null; }
        // agent 已经退出 ⇒ 注销它（退出前不该再杀一个已经死掉的 pid）。
        detachAgent();
        // agent 正常退出了 ⇒ 宽限内的强制收尾不再需要（否则会把已完成的活判成超时失败）
        if (forceFinalizeTimer) { clearTimeout(forceFinalizeTimer); forceFinalizeTimer = null; }
        log.end();
        const finalText = (resultText ?? lastAssistantText ?? "").trim();
        const question = extractNeedsInput(finalText);
        resolve({ timedOut, stalled, question, resultText, resultIsError, stderrTail, lastAssistantText, code });
      });
    });
  }

  // 重试循环：仅对瞬时错误（429/529/5xx/连接重置/配额临时不可用）重试；
  // timeout（真超时）、needs_input（等人工）、硬失败不重试。第 MAX_ATTEMPTS 次仍失败即终态 failed。
  // zen-free 动态模型：占位符在**每次 attempt 前**解析（实时列表可能已轮换）；撞瞬时错误的模型
  // 进排除集 → 下一 attempt 自动路由到另一个 free 模型。非 zen profile 是零成本旁路（原样返回）。
  let outcome: RunOutcome | null = null;
  let attempt = 0;
  const zenExcluded = new Set<string>();
  while (attempt < MAX_ATTEMPTS) {
    attempt++;
    const resolved = await resolveZenFreeEnv(profileEnv, zenExcluded);
    if (resolved.model) {
      activeModel = resolved.model;
      appendFileSync(task.log_path, JSON.stringify({ type: "_runner", event: "zen_model", attempt, model: resolved.model, excluded: [...zenExcluded] }) + "\n");
    }
    const envBuilt = buildEnvOrError(executorCfg.bin, resolved.env, pathDirs);
    if (!envBuilt.ok) {
      // 同 `buildEnvOrError` 的注释：这条抛点在重试循环里，抛出去同样会漏掉 finalize。
      // 瞬时错误才重试；`{env:VAR}` 缺失重试多少次都一样 ⇒ 直接落 failed，不浪费退避。
      finalize(store, task, "failed", { error: `cannot build the worker environment: ${envBuilt.message}` }, cfg);
      void exitAfterNotify(store, task);
      return;
    }
    outcome = await runAgent(attempt, envBuilt.env);
    const finalText = (outcome.resultText ?? outcome.lastAssistantText ?? "").trim();
    if (outcome.stalled) break;           // 首步无输出（多半是额度/限流耗尽）：重试只是白等
    if (outcome.timedOut) break;           // 真超时，不是 API 瞬时错误
    if (outcome.question) break;           // 等人工，交给 dispatcher 代答/续跑
    if (outcome.resultIsError || outcome.code !== 0) {
      const errText = outcome.stderrTail || finalText || "";
      if (isTransientError(errText) && attempt < MAX_ATTEMPTS) {
        if (resolved.model) zenExcluded.add(resolved.model);
        appendFileSync(task.log_path, JSON.stringify({ type: "_retry", attempt, reason: trunc(errText, 200) }) + "\n");
        await sleep(RETRY_BACKOFF_MS[attempt - 1] ?? 60000);
        continue;
      }
    }
    break;
  }

  // 终态裁决（与单次运行的分支语义完全一致）
  const o = outcome!;
  const finalText = (o.resultText ?? o.lastAssistantText ?? "").trim();
  const question = o.question;
  if (o.stalled) {
    // 两条路都归到这里：① 首步看门狗（一行 stdout 都没有）；② 外部错误之后一直静默。
    // 共同点：worker 已经死了，重试只是白等。
    // 已被「强制收尾」路径落过终态就别再落一次（与 timeout 分支同理）。
    if (!forceFinalized) {
      finalize(store, task, "failed", { error: stallMessage, result: trunc(finalText) }, cfg);
    }
  } else if (o.timedOut) {
    // 已被「强制收尾」路径落过终态就别再落一次（transition 只认 running，重复调用会打出
    // "lost race" 噪音，且对人对日志都是误导——任务本来就是超时失败，不是别处改的）。
    if (!forceFinalized) {
      finalize(store, task, "failed", { error: timeoutError, result: trunc(finalText) }, cfg);
    }
  } else if (shuttingDown) {
    // runner 被收尾（SIGTERM / 致命异常）⇒ 任务没跑完。落 failed 而不是留在 running：
    // 留在 running 就是「没人知道它没了」，正是 2026-11-15 那类故障。
    // cancel 场景：服务端已把任务改成 cancelled ⇒ 这次 transition 失败 ⇒ 不发卡、只留一行日志。
    finalize(store, task, "failed", { error: "runner terminated before the task finished", result: trunc(finalText) }, cfg);
  } else if (question) {
    if (task.rounds >= MAX_ROUNDS) {
      finalize(store, task, "failed", { error: `rounds limit (${MAX_ROUNDS}) reached with pending question`, question: trunc(question) }, cfg);
    } else {
      finalize(store, task, "needs_input", { question: trunc(question), result: trunc(finalText) }, cfg);
    }
  } else if (o.resultIsError) {
    finalize(store, task, "failed", { error: trunc(withStandaloneContext(standaloneAppended, o.code, o.stderrTail || finalText || "agent reported error")), result: trunc(finalText) }, cfg);
  } else if (o.code === 0 && finalText) {
    finalize(store, task, "completed", { result: trunc(finalText) }, cfg);
  } else {
    finalize(store, task, "failed", { error: trunc(withStandaloneContext(standaloneAppended, o.code, o.stderrTail || `agent exited with code ${o.code ?? "?"}`)) }, cfg);
  }
}

function finalize(
  store: ReturnType<typeof openStore>, task: Task,
  to: "needs_input" | "completed" | "failed", patch: TaskPatch,
  cfg: Awaited<ReturnType<typeof loadConfig>>
): void {
  const ok = store.transition(task.id, ["running"], to, { ...patch, ended_at: Math.floor(Date.now() / 1000) });
  if (!ok) { console.error(`terminal transition to ${to} lost race; task state changed elsewhere`); return; }
  const detail = to === "needs_input" ? String(patch.question ?? "") : to === "completed" ? trunc(String(patch.result ?? "")) : String(patch.error ?? "");
  // feishu_webhook_url 支持 {env:VAR} 占位符；dry_run 时不解析（打日志即可），真实发送才解析，
  // 缺变量时 resolveEnvPlaceholders 会抛错 ⇒ 这里接住并标 notify_failed（**不能**让它穿出 finalize：
  // 任务此刻已落终态，异常冒到 main 就是 exit(1) ⇒ notify_failed 标不上、也没有卡发出）。
  const dryRun = cfg.notify.dry_run ?? true;
  let webhook: string;
  try {
    webhook = dryRun ? cfg.notify.feishu_webhook_url
      : resolveEnvPlaceholders({ url: cfg.notify.feishu_webhook_url }).url;
  } catch (e) {
    console.error("[notifier] webhook resolution failed:", e);
    try { store.patch(task.id, { notify_failed: true }); } catch { /* best effort */ }
    return;
  }
  // 登记进在飞集合：SIGTERM handler / 超时兜底会 process.exit(0)，
  // 不登记 ⇒ 这张终态卡会被退出掐断（回执丢失 ⇒ notify_failed 永远标不上）。
  // isTerminal=true ⇒ 只有它的落地状态决定 notify_failed。
  trackNotify(
    sendFeishuCard(webhook, buildFeishuCard(to, task.id, detail, cfg.notify.keyword, cardFooter(task, cfg)), { dryRun, label: to })
      .then((r) => { if (!r.ok) store.patch(task.id, { notify_failed: true }); })
      .catch((e) => { console.error("[notifier] unexpected:", e); store.patch(task.id, { notify_failed: true }); }),
    true,
  );
}

function readRoundInput(logPath: string, round: number): string | null {
  let found: string | null = null;
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    try {
      const j = JSON.parse(line);
      if (j?.type === "user_prompt" && j.round === round && typeof j.text === "string") found = j.text;
    } catch { /* skip event lines */ }
  }
  return found;
}

function trunc(s: string, max = MAX_RESULT_LEN): string {
  return s.length > max ? s.slice(0, max) + "…(truncated)" : s;
}

/**
 * 探测失败的任务级文案（spec §5.3）：**三种失败分开报** —— 用户的下一步动作完全不同。
 * 三条都必须带 bin 路径与逃生口令：这是 D3「fail fast」的真实代价，
 * 只给一句"probe failed"用户无从下手。
 */
function compatProbeFailureMessage(
  bin: string,
  probe: { stderr: string; reason?: string } | undefined,
  timeoutMs: number,
): string {
  const tail = probe?.stderr.trim() ? trunc(probe.stderr.trim(), 500) : "(no stderr)";
  const escape =
    `To skip probing, set it explicitly: AGENT_EX_OPENCODE_COMPAT=v1 (or v2), ` +
    `or agent-ex config set executors.opencode.compat v1`;
  if (probe?.reason === "spawn") {
    return `opencode compat probe could not start bin "${bin}": ${tail} — fix the bin path first (agent-ex config set executors.opencode.bin <path>). ${escape}`;
  }
  if (probe?.reason === "timeout") {
    return `opencode compat probe timed out after ${timeoutMs}ms for bin "${bin}" (raise it with AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS). ${escape}`;
  }
  return `opencode compat probe failed for bin "${bin}" ("${bin} run --help" exited non-zero or printed nothing): ${tail}. ${escape}`;
}

/**
 * compat 追加了 `--standalone` 之后的非 0 退出：文案**自带旗标上下文**（spec §5.5.1）。
 *
 * 为什么不能靠 CLI 原文：1.x 拒绝该 flag 时只是「打帮助 + exit 1」，而 `stderrTail` 只留末 2048B
 * ⇒ 帮助的首行（`opencode run [message..]`）被截掉，落进 error 的是选项列表的中段残片，
 * 既没有 "opencode run" 也没有 "unknown option" 字样（1.x 全文里根本没有这类措辞）。
 */
function withStandaloneContext(standaloneAppended: boolean, code: number | null, tail: string): string {
  if (!standaloneAppended || code === 0) return tail;
  return (
    `opencode exited ${code ?? "?"} after "--standalone" was appended — this bin may be 1.x, which rejects it ` +
    `(set AGENT_EX_OPENCODE_COMPAT=v1 / agent-ex config set executors.opencode.compat v1 to skip probing): ${tail}`
  );
}

/**
 * 首步无输出的错误文案：点名最常见的成因（模型额度/限流耗尽后 CLI 静默挂死），
 * 并带上 worker 的 stderr 尾巴——opencode 的真实报错只在它自己的日志里，
 * stderr 能捞到就带上（捞不到也不影响判断）。
 */
function buildStallError(seconds: number, round: number, stderrTail: string): string {
  const tail = stderrTail.trim();
  const hint = tail ? `; worker stderr: ${trunc(tail, 300)}` : "";
  return `worker produced no output for ${seconds}s (round ${round}) — most likely the model hit its quota/rate limit and the CLI hangs instead of failing${hint}`;
}

/**
 * 「报错之后就沉默」的文案（见 EXTERNAL_ERROR_GRACE_MS）。
 *
 * 必须带上**厂商原文**：这条错误只存在于 CLI 自己的日志里，stdout 与 stderr 都是空的
 * （2026-12-02 实测：opencode 免费档把 `Free usage limit reached.` 写进自己的日志后就不再出声）。
 * 不把原文带出来，用户看到的仍然是一句「它静默了」，等于什么都没说。
 */
function buildSilentAfterError(seconds: number, round: number, vendorMessage: string): string {
  return `worker reported a terminal error and then produced no output for ${seconds}s (round ${round}) — the CLI hangs instead of exiting (most likely quota/rate limit). vendor error: ${trunc(vendorMessage, 400)}`;
}

/**
 * 中途配额/限流告警推送：复用 finalize 的 webhook/env 解析路径。
 * 不阻塞事件循环；不修改任务状态（任务还在跑）。
 *
 * 它**也登记进在飞通知集合**：SIGTERM handler 与超时兜底都会 process.exit(0)，
 * 不登记 ⇒ 进程先走会把在飞的请求掐断 ⇒「这个任务正在配额上要挂了」的早期告警静默丢失。
 * （旧注释写的是「不进入 pendingNotify（避免被 SIGTERM 截断）」——因果正好写反了：
 * 登记才会被等、不登记才会被截断。）
 *
 * isTerminal=false ⇒ 这张卡被掐断**不**标 notify_failed：
 * 配额告警是提示信号，「任务已终态」那张卡才是任务通知的账；两者不能混。
 *
 * 唯一去重由 runner 主循环的 quotaWarned 局部标志保证（同任务只触发一次）。
 */
function pushQuotaWarning(
  cfg: Awaited<ReturnType<typeof loadConfig>>,
  task: Task,
  q: { status?: number; message: string; attempt?: number },
): void {
  const dryRun = cfg.notify.dry_run ?? true;
  let webhook: string;
  try {
    webhook = dryRun ? cfg.notify.feishu_webhook_url
      : resolveEnvPlaceholders({ url: cfg.notify.feishu_webhook_url }).url;
  } catch (e) {
    // 解析失败只是「这张提示卡发不出去」——**绝不能抛**：它跑在 rl.on("line") 里，
    // 抛出去就是 uncaughtException ⇒ runner 当场死 ⇒ 任务永远停在 running
    // （2026-11-15 那类「卡在 running」的另一个成因）。
    console.error("[quota-warn] webhook resolution failed:", e);
    return;
  }
  const parts: string[] = [];
  if (typeof q.status === "number") parts.push(`**状态码**：\`${q.status}\``);
  if (typeof q.attempt === "number") parts.push(`**重试次数**：${q.attempt}`);
  parts.push(`worker 触发配额/限流信号，正在重试；持续下去任务大概率失败，会自动推送终态卡片。`);
  if (q.message) parts.push(`\n> ${q.message}`);
  const detail = parts.join("\n\n");
  trackNotify(
    sendFeishuCard(webhook, buildFeishuCard("quota_warning", task.id, detail, cfg.notify.keyword, cardFooter(task, cfg)), { dryRun, label: "quota_warning" })
      // 飞书拒收是 **resolve {ok:false}**（不是 throw）⇒ 用 then 接，catch 只兜网络异常。
      .then((r) => {
        if (!r.ok) console.error(`[quota-warn] feishu rejected: code=${r.code} msg=${r.msg}`);
      })
      .catch((e) => { console.error("[quota-warn] unexpected:", e); }),
    false,
  );
}

// 进程 'exit' 钩子：任何退出路径（含将来新增的 process.exit）都不该把 agent 留成孤儿。
// 只能同步硬杀 —— 'exit' 钩子里没法 await。
process.on("exit", () => { killAgentTreeSync(); });
// 致命异常自己处理：Node 的默认行为是「打印栈然后退」⇒ agent 变孤儿。
// 装了 handler 之后 Node 不再自动退出 ⇒ 能先收干净 agent 再退（见 agent-guard.ts）。
installFatalAgentCleanup();

main().catch(async (e) => {
  console.error("[runner] fatal:", e);
  await terminateAgentTree();
  process.exit(1);
});