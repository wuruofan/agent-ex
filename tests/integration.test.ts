// 集成测试：端到端真实链路（submit → runner → agent → 终态）。
// 不走 mock，spawn 真实进程。覆盖 happy path + cancel 级联 + 超时 + 续跑。
//
// 实施要点：
// - 自定义 inline fake-agent 写到 /tmp/afex-int-*（macOS 上 /var/folders spawn .cjs 报 ENOEXEC）。
// - 模板字面量首字符直接是 #!：\n 会让 file/lspawn 看不到 shebang。
// - profile.env.PATH 必须注入：buildAgentEnv 显式构造 PATH 不继承 process.env，
//   而 `#!/usr/bin/env node` 需要 env 找到 node。
// - bin=可执行文件本身，args=[]。runner 会先 `slice(1)` 去掉 argv[0] 再 spawn（2026-10-08 修），
//   所以这里不必再为「bin 被重复夹带进 argv」做规避；仍用独立可执行文件而非 `node script.cjs`，
//   是为了避开 buildAgentEnv 自建 PATH 时对解释器查找的影响（见下一条）。
// - FAKE_MODE & FAKE_PIDFILE 通过 profile.env 传到 agent 子进程。
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, readFileSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";

// 集成测试直接跑预编译的 dist/runner.js（生产同款路径），避开 tsx 冷启动给每个 runner 进程加的延迟——
// 否则本机 spawn 延迟会把测试内部 timing 阈值（waitForTerminal 8s / pidfile 4s / 并发 8s）拖爆而误报失败。
// dist 缺失时整组优雅 skip，避免 `npm test` 因未构建而红；`npm run test:integration` 会先 build。
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const builtRunner = join(repoRoot, "dist", "runner.js");
const builtRunnerExists = existsSync(builtRunner);
if (!builtRunnerExists) {
  console.warn(`[integration] SKIP: ${builtRunner} not found. Run \`npm run build\` first.`);
}
const suite = builtRunnerExists ? describe : describe.skip;

import { submit } from "../src/tools/submit.js";
import { status } from "../src/tools/status.js";
import { cancel } from "../src/tools/cancel.js";
import { openStore } from "../src/store.js";
import { spawnDetachedRunner } from "../src/spawn-runner.js";
import { killTree, isPsAvailable } from "../src/proc-tree.js";
import { scanNotifyFailures } from "../src/doctor.js";

// 依赖 `ps` 才能发现「逃逸孙进程」的用例：ps 不可用时（如 WorkBuddy Bash 工具的 Seatbelt 沙箱
// 拒绝执行 setuid 的 /bin/ps）显式跳过，而不是以「假红」形式报错。详见 src/proc-tree.ts。
const hasPs = isPsAvailable();
const psRequired = hasPs ? it : it.skip;

let home: string;
let fakeAgent: string;

// inline fake-agent：模式由 FAKE_MODE 决定；可选 FAKE_PIDFILE 写入自身 pid 让 cancel 测试验证。
const AGENT_BODY = `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("data", () => {});
process.stdin.on("end", () => {});
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const mode = process.env.FAKE_MODE ?? "ok";
if (process.env.FAKE_PIDFILE) {
  try { require("node:fs").writeFileSync(process.env.FAKE_PIDFILE, String(process.pid)); } catch {}
}
if (mode === "hang") {
  emit({ type: "system", subtype: "init", session_id: "sid-hang-" + process.pid });
  // 响应 SIGTERM/SIGKILL 才能让 runner 的 timeout 信号真正杀进程
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === "silent") {
  // 首步看门狗场景（2026-11-24 回归）：复刻 opencode 免费档额度耗尽的挂死形态 ——
  // worker 进程活着、stdout 零输出、也不退出。旧实现只能等全局超时（默认 3600s）才落终态，
  // 任务在 running 上白躺一小时（实测那次挂了 40 分钟才发现）。
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === "escape") {
  // P0-2 逃逸场景：agent 派生 detached 心跳子进程（脱离 runner 进程组，模拟 agent Bash 工具的
  // 逃逸长命令），自身 hang 等待 cancel。修复前 cancel 杀不掉该子进程，心跳文件持续增长。
  emit({ type: "system", subtype: "init", session_id: "sid-esc-" + process.pid });
  const { spawn } = require("node:child_process");
  const hbChild = spawn(process.execPath, ["-e", \`
    const fs = require("node:fs");
    let i = 0;
    const t = setInterval(() => { fs.appendFileSync(process.env.HB_PATH, i++ + "\\\\n"); }, 50);
    process.on("SIGTERM", () => process.exit(0));
  \`], { detached: true, env: { ...process.env, HB_PATH: process.env.FAKE_HB }, stdio: "ignore" });
  hbChild.unref();
  try { require("node:fs").writeFileSync(process.env.FAKE_HB_PIDFILE, String(hbChild.pid)); } catch {}
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === "hold-pipe") {
  // 2026-11-16 复现：agent 自己退出，但一个 detached 孙进程**继承了 stdout** ⇒ 管道写端一直开着
  // ⇒ Node 的 child 'close' 事件（进程退出 + stdio 全关）永不触发。
  // 孙进程在 agent 退出后被 init 收养（ppid=1）⇒ killTree 的后代快照扫不到它 ⇒ 杀不掉、管道不关。
  // 旧实现把「落终态」挂在 close 上 ⇒ 任务永远停在 running（2026-11-15 真实任务 task_mwhlwihp_29b736
  // 挂了 16.5 小时，最后靠人工 cancel 收场）。
  emit({ type: "system", subtype: "init", session_id: "sid-hp-" + process.pid });
  const { spawn } = require("node:child_process");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],   // 继承 stdout/stderr ⇒ 管道不会 EOF
  });
  holder.unref();
  try { require("node:fs").writeFileSync(process.env.FAKE_HOLDER_PIDFILE, String(holder.pid)); } catch {}
  process.exit(0);
} else if (mode === "quota") {
  // 配额告警场景：吐一个 429 的 api_retry 事件（claude executor 转成 quotaWarning ⇒ runner 推配额卡），
  // 然后**保持进程活着**——这样 runner 不会落终态、不会推终态卡，
  // 测试才有「只有配额卡在飞」的干净窗口（终态卡会把通知槽占掉，测不出提示通知的处境）。
  emit({ type: "system", subtype: "init", session_id: "sid-qw-" + process.pid });
  emit({ type: "system", subtype: "api_retry", error_status: 429, error: "rate limit exceeded", attempt: 1 });
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === "external-log") {
  // 2026-12-02 真实故障复现（task_mx5ka4j0_48c4e8）：opencode 先正常吐 step_start，撞上免费档
  // 额度后**只往自己的日志写一行错误**，stdout 一个字没有、进程也不退出 ⇒ 旧实现只能等全局超时。
  // 事件按 opencode 的 JSON 格式发、日志按 opencode 的 logfmt 格式写 ⇒ 走生产代码里真实的 watcher。
  emit({ type: "step_start", timestamp: Date.now(), sessionID: "ses_e2e_" + process.pid, part: { type: "step-start" } });
  const fs2 = require("node:fs");
  const p2 = require("node:path");
  const logPath = process.env.FAKE_OPENCODE_LOG;
  setTimeout(() => {
    try {
      fs2.mkdirSync(p2.dirname(logPath), { recursive: true });
      fs2.appendFileSync(logPath, 'timestamp=' + new Date().toISOString().slice(0, 19) + 'Z level=ERROR run=e2e ' +
        'message="stream error" providerID=opencode modelID=e2e-free session.id=ses_e2e_' + process.pid +
        ' small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached."\\n');
    } catch {}
  }, 500);
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (mode === "needs_input") {
  emit({ type: "system", subtype: "init", session_id: "sid-ni-" + process.pid });
  emit({ type: "assistant", message: { content: [{ type: "text", text: "❓NEEDS_INPUT: which database engine?" }] } });
  emit({ type: "result", subtype: "success", result: "❓NEEDS_INPUT: which database engine?", is_error: false });
} else if (mode === "transient") {
  // 瞬态重试验收：用计数器文件记录这是第几次运行（runner 每次重试都是全新进程）。
  // 前 FAKE_FAIL_TIMES 次吐 429 终态报错，之后成功——验证 runner 兜底重试能救回任务。
  emit({ type: "system", subtype: "init", session_id: "sid-tr-" + process.pid });
  const fs = require("node:fs");
  const cntFile = process.env.FAKE_ATTEMPT_FILE || "/tmp/afex-attempt.txt";
  let n = 0;
  try { n = Number(fs.readFileSync(cntFile, "utf8")) || 0; } catch {}
  n++;
  try { fs.writeFileSync(cntFile, String(n)); } catch {}
  const failTimes = Number(process.env.FAKE_FAIL_TIMES ?? "2");
  if (n <= failTimes) {
    emit({ type: "assistant", message: { content: [{ type: "text", text: "API Error: Request rejected (429) · 当前已达到 Token Plan 用量上限" }] } });
    emit({ type: "result", subtype: "error", result: "API Error: Request rejected (429) · 当前已达到 Token Plan 用量上限", is_error: true });
  } else {
    emit({ type: "assistant", message: { content: [{ type: "text", text: "all done" }] } });
    emit({ type: "result", subtype: "success", result: "all done", is_error: false });
  }
} else {
  emit({ type: "system", subtype: "init", session_id: "sid-ok-" + process.pid });
  // 真实 agent 每一步都会先 Read：这条只读事件不得进 files_changed（回归护栏）
  emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/tmp/fake-readonly.txt" } }] } });
  emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "/tmp/fake.txt" } }] } });
  emit({ type: "assistant", message: { content: [{ type: "text", text: "all done" }] } });
  emit({ type: "result", subtype: "success", result: "all done", is_error: false });
}
`;

function setupHome(extraProfileEnv: Record<string, string> = {}, timeoutSec = 30): void {
  fakeAgent = join(home, "fake-agent.cjs");
  writeFileSync(fakeAgent, AGENT_BODY);
  chmodSync(fakeAgent, 0o755);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    executors: { fake: { bin: fakeAgent, extra_flags: [] } },
    profiles: { fake: { executor: "fake", env: { PATH: process.env.PATH ?? "", ...extraProfileEnv }, cost: "free" } },
    notify: { feishu_webhook_url: "https://example.invalid/hook", dry_run: true },
    defaults: { profile: "fake", timeout_sec: timeoutSec },
  }));
}

beforeEach(() => {
  home = mkdtempSync("/tmp/afex-int-");
  process.env.AGENT_EX_HOME = home;
  process.env.AGENT_EX_RUNNER = builtRunner;
  mkdirSync(join(home, "logs"), { recursive: true });
  setupHome();
});

afterEach(() => {
  // 兜底清理：escape 测试若失败可能残留 detached 心跳子进程，按 pidfile 追杀
  const hbPidfile = join(home, "hb-child.pid");
  try {
    if (existsSync(hbPidfile)) {
      const pid = Number(readFileSync(hbPidfile, "utf8"));
      if (pid > 0) killTree(pid);
    }
  } catch { /* 清理失败不阻断 */ }
  // hold-pipe 用例的管道持有者：它刻意逃出 killTree 的快照范围，只能按 pidfile 单独杀
  const holderPidfile = join(home, "holder.pid");
  try {
    if (existsSync(holderPidfile)) {
      const pid = Number(readFileSync(holderPidfile, "utf8"));
      if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { /* 已死 */ } }
    }
  } catch { /* 清理失败不阻断 */ }
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
  delete process.env.AGENT_EX_HOME;
  delete process.env.AGENT_EX_RUNNER;
});

// 阈值说明：这些是"挂死"的上界，不是性能断言——条件一满足就立刻返回，所以放宽只影响
// 真失败时的耗时。取值依据：本机一次 node 进程启动要加载上百个模块，文件 open 慢的机器上
// （实测 25-50ms/次 open）光启动就是 10s 级；原来的 8s/4s/5s 会把它误判成"没完成"。
async function waitForTerminal(id: string, timeoutMs = 25_000): Promise<string> {
  const db = join(home, "tasks.db");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = openStore(db).getTask(id);
    if (t && (t.status === "completed" || t.status === "failed" || t.status === "cancelled" || t.status === "needs_input")) {
      return t.status;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout (${timeoutMs}ms) waiting terminal state for ${id}`);
}

/**
 * 等 `notify_failed` 落成 true。
 *
 * 为什么不能「等到终态就立刻读」：runner 的 finalize 是**先**把状态 transition 到终态、
 * **再**发终态卡、失败时 patch 这个字段（发卡是异步 I/O，不能让终态等它）
 * ⇒ 「终态可见」与「notify_failed 已写」之间有一个窗口。
 * 2026-12-10 Linux CI 实测到这条竞态：读赢了 ⇒ 断言红，而产品行为完全正确
 * （DB 里最终是 true，只是晚几十毫秒）。
 */
async function waitForNotifyFailed(id: string, timeoutMs = 10_000): Promise<boolean> {
  const db = join(home, "tasks.db");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = openStore(db).getTask(id) as { notify_failed?: boolean } | undefined;
    if (t?.notify_failed) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function waitForPidfile(path: string, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return Number(require("node:fs").readFileSync(path, "utf8"));
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout waiting pidfile: ${path}`);
}

function hbLines(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").split("\n").filter(Boolean).length;
}

async function waitForHbLines(path: string, min: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hbLines(path) >= min) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout waiting heartbeat lines >= ${min}: ${path}`);
}

suite("integration: full task lifecycle", () => {
  it("submit → runner → fake-agent (ok) → completed", async () => {
    const r = await submit({ prompt: "hello", project_path: home });
    expect(r).toMatchObject({ status: "queued", rounds: 1 });
    const id = (r as { task_id: string }).task_id;
    expect(await waitForTerminal(id)).toBe("completed");
    const final = status({ task_id: id }) as { status: string; result?: string };
    expect(final.result).toContain("all done");
  }, 10_000);

  // files_changed 的语义是「改过什么」，不是「碰过什么」。fake-agent 每轮先 Read 一个它从不写的
  // 文件（/tmp/fake-readonly.txt），只 Write /tmp/fake.txt —— 旧实现把 Read 也塞进 Set，此断言必红。
  it("files_changed 只记改动过的文件，Read 过的文件不算", async () => {
    const r = await submit({ prompt: "hello", project_path: home });
    const id = (r as { task_id: string }).task_id;
    expect(await waitForTerminal(id)).toBe("completed");
    const t = openStore(join(home, "tasks.db")).getTask(id) as { files_changed: string[] };
    expect(t.files_changed).toEqual(["/tmp/fake.txt"]);
  }, 10_000);
});

suite("integration: cancel cascades to agent process", () => {
  it("cancel kills the agent; no orphans (P0-2 regression)", async () => {
    const pidfile = join(home, "agent.pid");
    setupHome({ FAKE_MODE: "hang", FAKE_PIDFILE: pidfile });
    const r = await submit({ prompt: "hang", project_path: home });
    const id = (r as { task_id: string }).task_id;
    const agentPid = await waitForPidfile(pidfile);
    expect(agentPid).toBeGreaterThan(0);
    // 确认 agent 当前还活着
    expect(() => process.kill(agentPid, 0)).not.toThrow();
    // cancel
    expect(cancel({ task_id: id })).toMatchObject({ status: "cancelled" });
    // 给进程组信号传播时间
    await new Promise((r) => setTimeout(r, 800));
    // 核心断言：agent 进程已死，**没有孤儿**
    let agentAlive: "alive" | "dead" = "dead";
    try { process.kill(agentPid, 0); agentAlive = "alive"; } catch { /* dead */ }
    expect(agentAlive).toBe("dead");
    // 确认任务确实处于 cancelled 而非别的
    expect((openStore(join(home, "tasks.db")).getTask(id) as { status: string }).status).toBe("cancelled");
  }, 10_000);
});

suite("integration: cancel kills escaped descendant process", () => {
  psRequired("detached heartbeat spawned by agent stops after cancel (P0-2 regression)", async () => {
    const pidfile = join(home, "agent.pid");
    const hbChildPidfile = join(home, "hb-child.pid");
    const hb = join(home, "hb.txt");
    setupHome({
      FAKE_MODE: "escape", FAKE_PIDFILE: pidfile,
      FAKE_HB: hb, FAKE_HB_PIDFILE: hbChildPidfile,
    });
    const r = await submit({ prompt: "escape", project_path: home });
    const id = (r as { task_id: string }).task_id;
    await waitForPidfile(pidfile);
    const hbChildPid = await waitForPidfile(hbChildPidfile);
    // 心跳进程活着且正在写文件
    await waitForHbLines(hb, 1);
    expect(() => process.kill(hbChildPid, 0)).not.toThrow();

    // cancel → killTree：进程组 + 逃逸后代树都应被清
    expect(cancel({ task_id: id })).toMatchObject({ status: "cancelled" });
    await new Promise((res) => setTimeout(res, 500));

    // 修复核心断言：逃逸的 detached 心跳子进程必须死（旧实现会继续跑）
    let childAlive: "alive" | "dead" = "dead";
    try { process.kill(hbChildPid, 0); childAlive = "alive"; } catch { /* dead */ }
    expect(childAlive).toBe("dead");
    // 心跳文件停止增长
    const linesAtStop = hbLines(hb);
    await new Promise((res) => setTimeout(res, 700));
    expect(hbLines(hb)).toBe(linesAtStop);
    expect((openStore(join(home, "tasks.db")).getTask(id) as { status: string }).status).toBe("cancelled");
  }, 15_000);
});

suite("integration: timeout kills long-running agent", () => {
  it("hang mode > timeout_sec → failed(timeout) (P1 timeout regression)", async () => {
    setupHome({ FAKE_MODE: "hang" }, 2); // timeout_sec=2
    const r = await submit({ prompt: "hang slow", project_path: home });
    const id = (r as { task_id: string }).task_id;
    expect(await waitForTerminal(id, 10_000)).toBe("failed");
    const t = openStore(join(home, "tasks.db")).getTask(id) as { error?: string };
    expect(t.error).toMatch(/timeout/i);
  }, 12_000);
});

suite("integration: 首步看门狗（worker 活着但零输出）", () => {
  // 2026-11-24 回归：opencode 免费档额度耗尽时，worker 进程活着但 stdout 一行都不出、
  // 也不退出 ⇒ 旧实现只能等全局超时（默认 3600s）才落终态 ⇒ 任务在 running 上白躺一小时。
  it("stdout 一直无输出 → 看门狗判 failed（先于全局超时），错误文案点名额度/限流", async () => {
    process.env.AGENT_EX_FIRST_OUTPUT_TIMEOUT_MS = "1500";
    try {
      setupHome({ FAKE_MODE: "silent" }, 60); // timeout_sec=60：看门狗必须**先于**全局超时到
      const r = await submit({ prompt: "silent worker", project_path: home });
      const id = (r as { task_id: string }).task_id;
      expect(await waitForTerminal(id, 25_000)).toBe("failed");
      const t = openStore(join(home, "tasks.db")).getTask(id) as { error?: string; log_path?: string };
      expect(t.error).toMatch(/no output/i);
      expect(t.error).toMatch(/quota/i);
      // 只跑一次：额度是账号级共享的，重试只是白等（省一次 10 分钟白等）
      const spawns = readFileSync(t.log_path!, "utf8")
        .split("\n").filter((l) => l.includes('"event":"spawn"')).length;
      expect(spawns).toBe(1);
    } finally {
      delete process.env.AGENT_EX_FIRST_OUTPUT_TIMEOUT_MS;
    }
  }, 40_000);
});

suite("integration: 外部日志里的终态错误（opencode 免费档静默挂死）", () => {
  // 2026-12-02 真实故障（task_mx5ka4j0_48c4e8）：opencode 跑到第 25 步撞免费档额度，错误只写进
  // 自己的日志，stdout 从 11:41:35 一直到 12:13:47（全局超时）一个字都没有 —— 白等 1932s，
  // 落库只有一句 "timeout after 3000s"、result 0 字符。
  // 首步看门狗救不了它：opencode 启动就吐 step_start，闸门早就解除了（上线后零触发）。
  it("stdout 静默但厂商日志报了错 → 不等全局超时就落 failed，错误里带厂商原文", async () => {
    const xdg = join(home, "xdg");
    const logPath = join(xdg, "opencode", "log", "opencode.log");
    process.env.XDG_DATA_HOME = xdg;
    process.env.AGENT_EX_EXTERNAL_ERROR_GRACE_MS = "1500";
    try {
      // executor 用 opencode、bin 指向 fake agent：事件是 opencode 的 JSON、日志是 opencode 的
      // logfmt ⇒ 走的是生产代码里那条真实的 watcher 路径（没有测试专用钩子）。
      writeFileSync(join(home, "config.json"), JSON.stringify({
        // compat 显式 v1：fakeAgent 不实现 `run --help`（探测会一直等到超时）——
        // 这正是 spec §7 写明的 wrapper 代价，逃生舱就是显式 compat。本用例测的是 watcher，不是探测。
        executors: { opencode: { bin: fakeAgent, extra_flags: [], compat: "v1" } },
        profiles: {
          oc: {
            executor: "opencode",
            // XDG_DATA_HOME 必须走 **profile env**：watcher 的契约是「worker 实际拿到的环境」
            // （buildAgentEnv 只给 HOME/TMPDIR/PATH + profile env，不继承 runner 的 process.env），
            // 只设测试进程的 XDG_DATA_HOME ⇒ watcher 会去 tail 真实的 ~/.local/share 日志，永远等不到这行。
            env: { PATH: process.env.PATH ?? "", FAKE_MODE: "external-log", FAKE_OPENCODE_LOG: logPath, XDG_DATA_HOME: xdg },
            cost: "free",
          },
        },
        notify: { feishu_webhook_url: "https://example.invalid/hook", dry_run: true },
        defaults: { profile: "oc", timeout_sec: 600 }, // 全局超时远晚于 watcher 的判定
      }));

      const r = await submit({ prompt: "quota hang", project_path: home });
      const id = (r as { task_id: string }).task_id;
      expect(await waitForTerminal(id, 25_000)).toBe("failed");

      const t = openStore(join(home, "tasks.db")).getTask(id) as { error?: string; log_path?: string };
      // 判据是「错误 + 之后静默」：文案要说清是静默，且必须带上厂商原文（stdout/stderr 都没有它）
      expect(t.error).toMatch(/no output for 2s/i);
      expect(t.error).toContain("Free usage limit reached");
      const log = readFileSync(t.log_path!, "utf8");
      // 留一行可诊断的事件，而不是只靠 DB 里那句 error
      expect(log).toContain('"event":"external_error"');
      // 只跑一次：额度是账号级共享的，重试只是白等
      expect(log.split("\n").filter((l) => l.includes('"event":"spawn"')).length).toBe(1);
    } finally {
      delete process.env.XDG_DATA_HOME;
      delete process.env.AGENT_EX_EXTERNAL_ERROR_GRACE_MS;
    }
  }, 40_000);
});

suite("integration: timeout still reaches a terminal state when the agent never closes", () => {
  // 2026-11-16 回归：2026-11-15 的真实任务 task_mwhlwihp_29b736 在 running 挂了 16.5 小时。
  // 机制：agent 进程退出，但逃逸孙进程持有 stdout ⇒ Node 的 child 'close' 永不触发 ⇒
  // 旧实现把「落终态」挂在 close 上 ⇒ 任务永远 running，只能靠人工 cancel 收场。
  it("agent 已退出且 stdout 被逃逸孙进程持有 → 超时后任务仍落 failed(timeout)", async () => {
    const holderPidfile = join(home, "holder.pid");
    setupHome({ FAKE_MODE: "hold-pipe", FAKE_HOLDER_PIDFILE: holderPidfile }, 2); // timeout_sec=2
    const r = await submit({ prompt: "hold pipe", project_path: home });
    const id = (r as { task_id: string }).task_id;
    try {
      await waitForPidfile(holderPidfile);
      // 关键断言：超时后任务必须自己走到终态，而不是永远 running
      expect(await waitForTerminal(id, 25_000)).toBe("failed");
      const t = openStore(join(home, "tasks.db")).getTask(id) as { error?: string; ended_at?: number };
      expect(t.error).toMatch(/timeout after 2s \(round 1\)/);
      expect(t.ended_at).toBeGreaterThan(0);
    } finally {
      // 清理：RED 阶段任务不会自己终态，runner 会一直挂着 ⇒ 手动 cancel 收掉
      try { cancel({ task_id: id }); } catch { /* 已终态 */ }
    }
  }, 45_000);
});

suite("integration: 通知在飞时收到 SIGTERM", () => {
  // 2026-11-16 回归：runner 的 SIGTERM handler 只是**启动**了 Promise.race 就 process.exit(0)
  // ⇒ 通知的「回执」随进程一起消失：飞书若拒收（关键词不匹配等），notify_failed 不会被标上、
  // runner 日志里也不会有 [notifier] feishu rejected ⇒ DB 说「通知正常」、doctor 也扫不到。
  // 这里用「黑洞 webhook」（收下请求但永不响应）把通知卡在飞行中，再给 runner 发 SIGTERM。
  it("通知还没落地就退出 ⇒ notify_failed 必须被标上（回执不随进程一起丢）", async () => {
    const server = createServer(() => { /* 故意不 respond：让通知一直 in-flight */ });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    // 让 runner 的通知宽限走短路径（生产默认要覆盖 notifier 最坏耗时 ~35s）
    process.env.AGENT_EX_NOTIFY_GRACE_MS = "800";
    try {
      setupHome({ FAKE_MODE: "ok" }, 30);
      // 真发（dry_run=false）到本地黑洞 webhook
      writeFileSync(join(home, "config.json"), JSON.stringify({
        executors: { fake: { bin: fakeAgent, extra_flags: [] } },
        profiles: { fake: { executor: "fake", env: { PATH: process.env.PATH ?? "" }, cost: "free" } },
        notify: { feishu_webhook_url: `http://127.0.0.1:${port}/hook`, dry_run: false },
        defaults: { profile: "fake", timeout_sec: 30 },
      }));
      const r = await submit({ prompt: "notify in flight", project_path: home });
      const id = (r as { task_id: string }).task_id;
      const readTask = () => openStore(join(home, "tasks.db")).getTask(id) as
        { pid: number; notify_failed: boolean; status: string };
      // 任务已终态 ⇒ 卡片此刻正在飞
      expect(await waitForTerminal(id, 15_000)).toBe("completed");
      const pid = readTask().pid;
      expect(pid).toBeGreaterThan(0);
      // 模拟宿主拆进程树：给 runner 发 SIGTERM
      process.kill(pid, "SIGTERM");
      // runner 不该「静默退出」：等它把「通知没落地」标进 DB
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !readTask().notify_failed) {
        await new Promise((res) => setTimeout(res, 100));
      }
      expect(readTask().notify_failed).toBe(true);
    } finally {
      delete process.env.AGENT_EX_NOTIFY_GRACE_MS;
      server.close();
    }
  }, 40_000);
});

suite("integration: 配额告警卡在飞时收到 SIGTERM", () => {
  // 2026-11-16 回归：配额告警卡是 fire-and-forget，**不进 pendingNotify**
  // ⇒ SIGTERM（cancel / 宿主拆进程树）时 runner 直接 process.exit(0)，
  // 在飞的飞书请求被掐断 ⇒「这个任务正在配额上要挂了」的早期告警**静默丢失**。
  // 本地 webhook 收下请求后延迟 2.5s 才响应 ⇒ 卡确定在飞；此时给 runner 发 SIGTERM。
  it("配额告警卡在飞时收到 SIGTERM ⇒ runner 得等它落地再退出，卡不能被掐断", async () => {
    const received: string[] = [];
    let truncated = false;   // 响应写完前连接就断了 ⇒ 进程退出把请求掐了
    let responded = false;   // 响应完整写回
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        received.push(body);
        // ⚠️ close/finish 必须在**收到请求时就挂上**：客户端提前断开时，
        // 'close' 早于响应定时器触发，那时再挂就收不到了。
        let finished = false;
        res.on("finish", () => { finished = true; responded = true; });
        res.on("close", () => { if (!finished) truncated = true; });
        res.on("error", () => { /* 客户端已断开：写响应失败属预期 */ });
        // 延迟响应 ⇒ 此刻这张卡还在飞
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, msg: "ok" }));
        }, 2500);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const pidfile = join(home, "agent.pid");
    try {
      setupHome({ FAKE_MODE: "quota", FAKE_PIDFILE: pidfile }, 30);
      writeFileSync(join(home, "config.json"), JSON.stringify({
        executors: { fake: { bin: fakeAgent, extra_flags: [] } },
        profiles: {
          fake: {
            executor: "fake",
          cost: "free",
            env: { PATH: process.env.PATH ?? "", FAKE_MODE: "quota", FAKE_PIDFILE: pidfile },
          },
        },
        notify: { feishu_webhook_url: `http://127.0.0.1:${port}/hook`, dry_run: false },
        defaults: { profile: "fake", timeout_sec: 30 },
      }));
      const r = await submit({ prompt: "quota warning", project_path: home });
      const id = (r as { task_id: string }).task_id;
      // 等配额卡到达本地 webhook ⇒ 它此刻正在飞
      const arrived = Date.now() + 10_000;
      while (Date.now() < arrived && received.length === 0) {
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(received.length).toBe(1);
      expect(received[0]).toContain("配额告警");
      const pid = (openStore(join(home, "tasks.db")).getTask(id) as { pid: number }).pid;
      expect(pid).toBeGreaterThan(0);
      const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };

      // 模拟宿主拆进程树：给 runner 发 SIGTERM
      process.kill(pid, "SIGTERM");
      // 卡还没落地（webhook 要 2.5s 才回）⇒ runner 不能此刻就退出
      await new Promise((res) => setTimeout(res, 700));
      expect(alive()).toBe(true);

      // 最终它得退出（SIGTERM 被处理了），而且退出前卡已送达
      const exited = Date.now() + 15_000;
      while (Date.now() < exited && alive()) {
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(alive()).toBe(false);
      expect({ truncated, responded }).toEqual({ truncated: false, responded: true });
      // runner 退了 ⇒ agent 必须跟着死。宿主只 SIGTERM 了 runner 本体（没杀组），
      // agent 若还活着就是**孤儿**：没人杀它、没人读它的输出，它会一直烧 token。
      const agentPid = Number(readFileSync(pidfile, "utf8"));
      expect(agentPid).toBeGreaterThan(0);
      const agentGone = await (async () => {
        const dl = Date.now() + 6000;
        while (Date.now() < dl) {
          try { process.kill(agentPid, 0); } catch { return true; }
          await new Promise((res) => setTimeout(res, 50));
        }
        return false;
      })();
      expect(agentGone).toBe(true);
    } finally {
      // agent 还在跑（runner 退出不等于 agent 被杀）——按 pidfile 收尾
      try {
        const apid = Number(readFileSync(pidfile, "utf8"));
        if (apid > 0) { try { process.kill(apid, "SIGKILL"); } catch { /* 已死 */ } }
      } catch { /* 无 pidfile */ }
      server.close();
    }
  }, 40_000);

  // 不变式：**只有终态卡**决定 notify_failed。配额告警卡被掐断（黑洞）⇒
  // 宽限耗尽时不能因为它而标 notify_failed——那是终态卡的账。
  // 这里让 webhook 对**第一张（配额卡）永不响应**、对第二张（终态卡）正常响应：
  // 两张卡命运不同，才能把「配额卡失败」和「终态卡失败」分开验。
  it("配额卡被掐断也不许标 notify_failed（那是终态卡的账）", async () => {
    let seen = 0;
    const server = createServer((req, res) => {
      seen++;
      const n = seen;
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        if (n === 1) return; // 第一张（配额卡）：收下但永不响应 ⇒ 永远在飞
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, msg: "ok" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const pidfile = join(home, "agent.pid");
    // 宽限走短路径（生产默认 40s 是为了盖住 notifier 最坏耗时 ~35s）
    process.env.AGENT_EX_NOTIFY_GRACE_MS = "2000";
    try {
      setupHome({ FAKE_MODE: "quota", FAKE_PIDFILE: pidfile }, 30);
      writeFileSync(join(home, "config.json"), JSON.stringify({
        executors: { fake: { bin: fakeAgent, extra_flags: [] } },
        profiles: {
          fake: {
            executor: "fake",
          cost: "free",
            env: { PATH: process.env.PATH ?? "", FAKE_MODE: "quota", FAKE_PIDFILE: pidfile },
          },
        },
        notify: { feishu_webhook_url: `http://127.0.0.1:${port}/hook`, dry_run: false },
        defaults: { profile: "fake", timeout_sec: 30 },
      }));
      const r = await submit({ prompt: "quota warning black hole", project_path: home });
      const id = (r as { task_id: string }).task_id;
      const db = join(home, "tasks.db");
      const readTask = () => openStore(db).getTask(id) as { pid: number; notify_failed: boolean };
      // 等配额卡发出去（webhook 收到第一张）
      const arrived = Date.now() + 10_000;
      while (Date.now() < arrived && seen < 1) {
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(seen).toBe(1);
      const pid = readTask().pid;
      expect(pid).toBeGreaterThan(0);
      process.kill(pid, "SIGTERM");
      // 收尾会落一张终态卡（第二张）⇒ 它正常送达 ⇒ 终态通知已落地
      const second = Date.now() + 10_000;
      while (Date.now() < second && seen < 2) {
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(seen).toBe(2);
      // runner 最终退出（宽限耗尽 ⇒ 它不等那张永远不回的配额卡）
      const exited = Date.now() + 15_000;
      while (Date.now() < exited) {
        try { process.kill(pid, 0); } catch { break; }
        await new Promise((res) => setTimeout(res, 50));
      }
      // 终态卡已送达 ⇒ 不能标 notify_failed（配额卡被掐断不算终态通知失败）
      expect(readTask().notify_failed).toBe(false);
      // 宽限耗尽这件事要留下痕迹（否则「没人等」和「等了但没到」分不清）
      expect(readFileSync(join(home, "logs", `runner-${id}.log`), "utf8")).toContain("notify grace exhausted");
    } finally {
      delete process.env.AGENT_EX_NOTIFY_GRACE_MS;
      try {
        const apid = Number(readFileSync(pidfile, "utf8"));
        if (apid > 0) { try { process.kill(apid, "SIGKILL"); } catch { /* 已死 */ } }
      } catch { /* 无 pidfile */ }
      server.close();
    }
  }, 40_000);
});

suite("integration: 通知日志的卡片标签", () => {
  // 2026-11-17：doctor 要把「配额告警卡被拒收」与「终态卡被拒收」分桶——
  // 前者在 DB 里不写 notify_failed，后者写 ⇒ 两件事混在一起就是「口径矛盾」。
  // 桶靠日志里的 card= 标签区分 ⇒ runner 必须真的给每张卡打标签。
  it("配额卡与终态卡各带各的标签 ⇒ doctor 分桶后与 notify_failed 同一口径", async () => {
    let seen = 0;
    const server = createServer((req, res) => {
      seen++;
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        // 一律拒收（HTTP 200 + code=19024）⇒ 两张卡都会留下 [notifier] feishu rejected
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 19024, msg: "Key Words Not Found" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const pidfile = join(home, "agent.pid");
    try {
      setupHome({ FAKE_MODE: "quota", FAKE_PIDFILE: pidfile }, 30);
      writeFileSync(join(home, "config.json"), JSON.stringify({
        executors: { fake: { bin: fakeAgent, extra_flags: [] } },
        profiles: {
          fake: {
            executor: "fake",
          cost: "free",
            env: { PATH: process.env.PATH ?? "", FAKE_MODE: "quota", FAKE_PIDFILE: pidfile },
          },
        },
        notify: { feishu_webhook_url: `http://127.0.0.1:${port}/hook`, dry_run: false },
        defaults: { profile: "fake", timeout_sec: 30 },
      }));
      const r = await submit({ prompt: "card labels", project_path: home });
      const id = (r as { task_id: string }).task_id;
      // 等配额卡发出去（webhook 收到请求）
      const arrived = Date.now() + 10_000;
      while (Date.now() < arrived && seen < 1) {
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(seen).toBeGreaterThanOrEqual(1);
      const pid = (openStore(join(home, "tasks.db")).getTask(id) as { pid: number }).pid;
      expect(pid).toBeGreaterThan(0);
      // 收尾 ⇒ runner 落一张终态卡（failed）⇒ 日志里两张卡的标签必须能区分
      process.kill(pid, "SIGTERM");
      const exited = Date.now() + 30_000;
      while (Date.now() < exited) {
        try { process.kill(pid, 0); } catch { break; }
        await new Promise((res) => setTimeout(res, 50));
      }
      const log = readFileSync(join(home, "logs", `runner-${id}.log`), "utf8");
      expect(log).toContain("card=quota_warning");
      expect(log).toContain("card=failed");
      // doctor 分桶：配额卡是提示级、终态卡是任务级（任务级与 DB 的 notify_failed 同一口径）
      const s = scanNotifyFailures(home);
      expect(s.advisory_logs).toBe(1);
      expect(s.logs_with_rejects).toBe(1);
      expect(s.advisory_by_code["19024"]).toBeGreaterThan(0);
      expect(s.by_code["19024"]).toBeGreaterThan(0);
    } finally {
      try {
        const apid = Number(readFileSync(pidfile, "utf8"));
        if (apid > 0) { try { process.kill(apid, "SIGKILL"); } catch { /* 已死 */ } }
      } catch { /* 无 pidfile */ }
      server.close();
    }
  }, 60_000);
});

suite("integration: cancel 撞上在飞的配额卡", () => {
  // 2026-11-16 评审发现：cancel 走 killTree，**3s 后对整个进程组补 SIGKILL**
  // （src/proc-tree.ts 的 graceMs 默认 3000）⇒ 正在排空通知的 runner 会被硬杀，
  // 排在飞通知的回执随之丢失（卡本身早 flush 给飞书了，丢的是「飞书收没收」）。
  // 这里让 webhook 延迟 6s 才响应（> 3s 的 SIGKILL 宽限）⇒ runner 必须活过那一刀。
  it("宿主的 SIGKILL 不能掐断 runner 的排空 ⇒ 卡必须等到回执", async () => {
    const received: string[] = [];
    let truncated = false;
    let responded = false;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        received.push(body);
        let finished = false;
        res.on("finish", () => { finished = true; responded = true; });
        res.on("close", () => { if (!finished) truncated = true; });
        res.on("error", () => { /* 客户端已断开 */ });
        // 6s > killTree 的 3s SIGKILL 宽限 ⇒ 旧实现必被砍在这之前
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, msg: "ok" }));
        }, 6000);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const pidfile = join(home, "agent.pid");
    try {
      setupHome({ FAKE_MODE: "quota", FAKE_PIDFILE: pidfile }, 60);
      writeFileSync(join(home, "config.json"), JSON.stringify({
        executors: { fake: { bin: fakeAgent, extra_flags: [] } },
        profiles: {
          fake: {
            executor: "fake",
          cost: "free",
            env: { PATH: process.env.PATH ?? "", FAKE_MODE: "quota", FAKE_PIDFILE: pidfile },
          },
        },
        notify: { feishu_webhook_url: `http://127.0.0.1:${port}/hook`, dry_run: false },
        defaults: { profile: "fake", timeout_sec: 60 },
      }));
      const r = await submit({ prompt: "cancel during quota card", project_path: home });
      const id = (r as { task_id: string }).task_id;
      // 等配额卡到达 webhook ⇒ 它此刻正在飞
      const arrived = Date.now() + 10_000;
      while (Date.now() < arrived && received.length === 0) {
        await new Promise((res) => setTimeout(res, 50));
      }
      expect(received.length).toBe(1);
      // 走真实 cancel：killTree → SIGTERM 组播 → 3s 后 SIGKILL 组播
      cancel({ task_id: id });
      // 等回执落地（webhook 6s 才回）⇒ 卡必须送达、不能被 SIGKILL 砍掉
      const settled = Date.now() + 20_000;
      while (Date.now() < settled && !responded && !truncated) {
        await new Promise((res) => setTimeout(res, 100));
      }
      expect({ truncated, responded }).toEqual({ truncated: false, responded: true });
    } finally {
      try {
        const apid = Number(readFileSync(pidfile, "utf8"));
        if (apid > 0) { try { process.kill(apid, "SIGKILL"); } catch { /* 已死 */ } }
      } catch { /* 无 pidfile */ }
      server.close();
    }
  }, 45_000);
});

suite("integration: 通知的 webhook 解析失败", () => {
  // 2026-11-16 回归：webhook 写成 {env:VAR} 而变量缺失时 resolveEnvPlaceholders **抛错**。
  // 旧代码两处都没接：
  // - finalize：异常穿出 main ⇒ exit(1)，而 DB 早已落终态 ⇒ notify_failed=0、没有卡
  //   （注释写着「缺变量时抛错 → notify_failed」，承诺没兑现）；
  // - pushQuotaWarning：异常抛在 rl.on("line") 里 ⇒ uncaughtException ⇒ runner 当场死
  //   ⇒ 任务永远停在 running（2026-11-15 那类「卡在 running」的另一个成因）。
  it("终态卡的 webhook 解析失败 ⇒ 标 notify_failed，不能让 runner 崩掉", async () => {
    setupHome({}, 30);
    writeFileSync(join(home, "config.json"), JSON.stringify({
      executors: { fake: { bin: fakeAgent, extra_flags: [] } },
      profiles: { fake: { executor: "fake", env: { PATH: process.env.PATH ?? "" }, cost: "free" } },
      notify: { feishu_webhook_url: "{env:AFEX_MISSING_WEBHOOK}", dry_run: false },
      defaults: { profile: "fake", timeout_sec: 30 },
    }));
    const r = await submit({ prompt: "broken webhook", project_path: home });
    const id = (r as { task_id: string }).task_id;
    expect(await waitForTerminal(id, 15_000)).toBe("completed");
    // notify_failed 得「等」而不是「读到终态就读它」：两者不是一个瞬间（见 waitForNotifyFailed）
    expect(await waitForNotifyFailed(id)).toBe(true);
  }, 30_000);

  it("配额告警的 webhook 解析失败 ⇒ runner 不能崩，任务要走到终态", async () => {
    const pidfile = join(home, "agent.pid");
    setupHome({ FAKE_MODE: "quota", FAKE_PIDFILE: pidfile }, 6);
    writeFileSync(join(home, "config.json"), JSON.stringify({
      executors: { fake: { bin: fakeAgent, extra_flags: [] } },
      profiles: {
        fake: {
          executor: "fake",
        cost: "free",
          env: { PATH: process.env.PATH ?? "", FAKE_MODE: "quota", FAKE_PIDFILE: pidfile },
        },
      },
      notify: { feishu_webhook_url: "{env:AFEX_MISSING_WEBHOOK}", dry_run: false },
      defaults: { profile: "fake", timeout_sec: 6 },
    }));
    try {
      const r = await submit({ prompt: "quota + broken webhook", project_path: home });
      const id = (r as { task_id: string }).task_id;
      // runner 若死在 rl.on("line") 的异常里 ⇒ 任务永远停在 running ⇒ 这里超时失败
      expect(await waitForTerminal(id, 20_000)).toBe("failed");
    } finally {
      // runner 崩掉时 agent 会变孤儿（没人杀它）——按 pidfile 收尾，别把进程漏到机器上
      try {
        const apid = Number(readFileSync(pidfile, "utf8"));
        if (apid > 0) { try { process.kill(apid, "SIGKILL"); } catch { /* 已死 */ } }
      } catch { /* 无 pidfile */ }
    }
  }, 30_000);
});

suite("integration: runner 崩溃不留孤儿", () => {
  // 2026-11-17 实测：runner 崩了（uncaughtException）之后 agent 以 PPID=1 活到人工清理
  // ⇒ 持续烧 token。Node 的默认行为是「打印栈然后退」，没有机会收尾 ⇒ 必须自己装处理器。
  // 这里用编译产物跑一个最小 runner：登记一个长驻子进程 → 装致命异常处理器 → 异步抛异常。
  it("致命异常 ⇒ 先收掉 agent 再退（不留孤儿）", async () => {
    const script = join(home, "crash-child.mjs");
    const gcPidfile = join(home, "grandchild.pid");
    writeFileSync(script, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { attachAgent, installFatalAgentCleanup } from ${JSON.stringify(join(repoRoot, "dist", "agent-guard.js"))};
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(gcPidfile)}, String(gc.pid));
attachAgent(gc.pid);
installFatalAgentCleanup();
setTimeout(() => { throw new Error("boom"); }, 50);
`);
    const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
    const code = await new Promise<number | null>((res) => child.on("close", (c) => res(c)));
    expect(stderr).toContain("uncaughtException");
    expect(code).toBe(1);
    // 孙进程必须跟着死（不能以 PPID=1 变孤儿继续跑）
    const gcPid = Number(readFileSync(gcPidfile, "utf8"));
    expect(gcPid).toBeGreaterThan(0);
    const gone = await (async () => {
      const dl = Date.now() + 6000;
      while (Date.now() < dl) {
        try { process.kill(gcPid, 0); } catch { return true; }
        await new Promise((res) => setTimeout(res, 50));
      }
      return false;
    })();
    expect(gone).toBe(true);
  }, 30_000);
});

suite("integration: 终态卡的成本留痕（D10）", () => {
  // 卡面是「人读」的留痕面：footer 必须写明这次跑的是计费档、免费档还是未记录。
  async function captureCards(run: () => Promise<void>): Promise<string[]> {
    const cards: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        cards.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, msg: "ok" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      await run(port);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && cards.length === 0) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return cards;
    } finally {
      server.close();
    }
  }

  function writeCardCfg(port: number, cost: string): void {
    writeFileSync(join(home, "config.json"), JSON.stringify({
      executors: { fake: { bin: fakeAgent, extra_flags: [] } },
      profiles: {
        fake: {
          executor: "fake",
          cost,
          env: { PATH: process.env.PATH ?? "", FAKE_MODE: "ok" },
        },
      },
      notify: { feishu_webhook_url: `http://127.0.0.1:${port}/hook`, dry_run: false },
      defaults: { profile: "fake", timeout_sec: 30 },
    }));
  }

  it("metered 档 ⇒ 终态卡 footer 显示「计费档」", async () => {
    const cards = await captureCards(async (port) => {
      setupHome({ FAKE_MODE: "ok" }, 30);
      writeCardCfg(port, "metered");
      // 计费档必须带 allow_metered 才过得了闸门
      const r = await submit({ prompt: "cost card", project_path: home, allow_metered: true });
      const id = (r as { task_id: string }).task_id;
      expect(await waitForTerminal(id, 25_000)).toBe("completed");
    });
    expect(cards.length).toBeGreaterThan(0);
    expect(cards[0]).toContain("计费档");
  }, 60_000);

  it("升级前的历史行（cost 为空串）⇒ footer 显示「未记录」，不得落成 free", async () => {
    const cards = await captureCards(async (port) => {
      setupHome({ FAKE_MODE: "ok" }, 30);
      writeCardCfg(port, "free");
      // 直接造一条**没有 cost 列**的历史行（升级前的形状），再起 runner 跑它。
      const id = "task_legacy_cost";
      const store = openStore(join(home, "tasks.db"));
      store.createTask({
        id, prompt: "legacy", project_path: home, executor: "fake", profile: "fake",
        timeout_sec: 30, log_path: join(home, "logs", `${id}.jsonl`), role: "worker",
        created_at: Math.floor(Date.now() / 1000), cost: "",
      });
      store.close();
      spawnDetachedRunner(id);
      expect(await waitForTerminal(id, 25_000)).toBe("completed");
    });
    expect(cards.length).toBeGreaterThan(0);
    expect(cards[0]).toContain("未记录");
    expect(cards[0]).not.toContain("免费档");
  }, 60_000);
});

suite("integration: needs_input → continue → completed", () => {
  it("first round needs_input; submit(continue_of) re-spawns runner; second round completed", async () => {
    // 第一轮
    setupHome({ FAKE_MODE: "needs_input" });
    const r1 = await submit({ prompt: "ask me", project_path: home });
    const id = (r1 as { task_id: string }).task_id;
    expect(await waitForTerminal(id, 8_000)).toBe("needs_input");

    // 切到 ok 模式，让续跑直接成功
    setupHome({ FAKE_MODE: "ok" });
    const r2 = await submit({ prompt: "answer", continue_of: id, project_path: home });
    expect(r2).toMatchObject({ task_id: id, status: "running", rounds: 2 });
    expect(await waitForTerminal(id, 10_000)).toBe("completed");
    const t = openStore(join(home, "tasks.db")).getTask(id) as { status: string; rounds: number; result?: string };
    expect(t.status).toBe("completed");
    expect(t.rounds).toBe(2);
    expect(t.result).toContain("all done");
  }, 20_000);
});

suite("integration: concurrent submits", () => {
  // 并发安全：N 个任务同时提交到同一 home（共享 tasks.db），全部应各自进入终态、互不串扰。
  // SQLite WAL 模式保证 transition 原子性；本测试主要验证：
  //   1) 没有 task_id 重复 / 数据库错误
  //   2) 每个任务都到 completed（状态机不冲突）
  //   3) 日志文件按 task_id 隔离（不互踩）
  it("N parallel submits → all completed; no DB conflicts (concurrent regression)", async () => {
    const N = 4;
    const t0 = Date.now();
    const rs = await Promise.all(
      Array.from({ length: N }, (_, i) => submit({ prompt: `parallel-${i}`, project_path: home })),
    );
    const ids = rs.map((r) => (r as { task_id: string }).task_id);
    // task_id 互不重复
    expect(new Set(ids).size).toBe(N);
    // 全部进入终态（completed）。并发的 runner 各自 spawn fake-agent，互不冲突。
    await Promise.all(ids.map((id) => waitForTerminal(id, 15_000).then((s) => {
      expect({ id, s }).toEqual({ id, s: "completed" });
    })));
    // 每个 task 的 result 都填了，且 logs/ 下都有对应 jsonl
    const db = join(home, "tasks.db");
    for (const id of ids) {
      const t = openStore(db).getTask(id) as { status: string; result?: string };
      expect(t.status).toBe("completed");
      expect(t.result).toContain("all done");
      expect(existsSync(join(home, "logs", `${id}.jsonl`))).toBe(true);
    }
    // 端到端执行时间 sanity check：4 个任务并发跑（fake-agent 每轮 <200ms），整轮 < 8s
    expect(Date.now() - t0).toBeLessThan(8_000);
  }, 20_000);
});

suite("integration: transient API error retry (P0)", () => {
  it("retries on 429 and completes after transient failures", async () => {
    process.env.AGENT_EX_RETRY_BACKOFF_MS = "50,50";
    const attemptFile = join(home, "attempt.txt");
    setupHome({ FAKE_MODE: "transient", FAKE_ATTEMPT_FILE: attemptFile, FAKE_FAIL_TIMES: "2" });
    const r = await submit({ prompt: "do work", project_path: home });
    const id = (r as { task_id: string }).task_id;
    expect(await waitForTerminal(id, 12_000)).toBe("completed");
    const final = status({ task_id: id }) as { status: string; result?: string };
    expect(final.result).toContain("all done");
    // 前两次 429 各产生一条 _retry 标记；第 3 次成功不再重试
    const log = readFileSync(join(home, "logs", `${id}.jsonl`), "utf8");
    expect(log.split("\n").filter((l) => l.includes('"_retry"')).length).toBe(2);
    // 计数器到 3：runner 共运行 3 次（2 次重试 + 1 次成功）
    expect(Number(readFileSync(attemptFile, "utf8"))).toBe(3);
    delete process.env.AGENT_EX_RETRY_BACKOFF_MS;
  }, 15_000);

  it("gives up after MAX_ATTEMPTS when 429 never recovers", async () => {
    process.env.AGENT_EX_RETRY_BACKOFF_MS = "50,50";
    const attemptFile = join(home, "attempt.txt");
    setupHome({ FAKE_MODE: "transient", FAKE_ATTEMPT_FILE: attemptFile, FAKE_FAIL_TIMES: "99" });
    const r = await submit({ prompt: "do work", project_path: home });
    const id = (r as { task_id: string }).task_id;
    expect(await waitForTerminal(id, 12_000)).toBe("failed");
    const log = readFileSync(join(home, "logs", `${id}.jsonl`), "utf8");
    // MAX_ATTEMPTS=3 → 仅 2 次重试（第 3 次失败即终态 failed）
    expect(log.split("\n").filter((l) => l.includes('"_retry"')).length).toBe(2);
    expect(Number(readFileSync(attemptFile, "utf8"))).toBe(3);
    delete process.env.AGENT_EX_RETRY_BACKOFF_MS;
  }, 15_000);
});

// ── opencode compat（spec docs/specs/2026-12-03-opencode-version-detection.md §5 / §6.4）──
// 探能力不探版本：runner 起 `bin run --help`，合并 stdout+stderr 找 `--standalone`。
// 这里的 fake-opencode 同时扮演两个角色：探测时回 help、真正跑任务时吐 opencode 事件。
const FAKE_OPENCODE_BODY = `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
// 每次被调用都留痕：探测（run --help）与真正跑任务从这份记录里能分辨开
try { fs.appendFileSync(process.env.FAKE_PROBE_LOG, JSON.stringify({ argv, cwd: process.cwd() }) + "\\n"); } catch {}

// 1.x 拒绝 --standalone 的形态：打帮助 + exit 1（首行是 "opencode run [message..]"）。
// ⚠️ 帮助全文 > 2048B ⇒ runner 的 stderrTail 只留末 2048B，首行会被截掉 ⇒
//    任务 error 里**不能**指望 CLI 原文，必须由 runner 自带旗标上下文（spec §5.5.1）。
if (process.env.FAKE_REJECT_STANDALONE === "1" && argv.includes("--standalone")) {
  process.stderr.write("opencode run [message..]\\n\\nUsage: opencode run [message..] [flags]\\n\\nFlags:\\n" + "--fork\\n".repeat(500));
  process.exit(1);
}

if (argv[0] === "run" && argv[1] === "--help") {
  const mode = process.env.FAKE_HELP_MODE ?? "v1";
  if (mode === "v2") { process.stdout.write("  --standalone   Run with a private server\\n"); process.exit(0); }
  // 只有 cwd 里存在标记文件时才报 2.x：用来证明探测跑在 task.project_path 下，
  // 而不是 runner 自己的 cwd（否则探到的与将被 spawn 的不是同一个环境）。
  if (mode === "v2-if-marker") {
    const marker = fs.existsSync("help-v2.marker");
    if (marker) process.stdout.write("  --standalone   Run with a private server\\n");
    else process.stderr.write("  --auto   run without asking\\n");
    process.exit(0);
  }
  if (mode === "v1") { process.stderr.write("  --auto   run without asking\\n"); process.exit(0); }
  if (mode === "fail") { process.stderr.write("boom: unknown subcommand\\n"); process.exit(1); }
  if (mode === "hang") { setInterval(() => {}, 1000); } else { process.exit(0); }
} else {
  // 真正跑任务：opencode 事件格式（step_start + text），prompt 走 stdin。
  // ⚠️ 必须与 help 分支互斥：探测的 stdin 是 /dev/null，'end' 会立刻触发 ⇒ hang 模式会被自己杀掉。
  process.stdin.resume();
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => process.exit(0));
  const sid = "ses_fake_" + process.pid;
  process.stdout.write(JSON.stringify({ type: "step_start", timestamp: Date.now(), sessionID: sid, part: { type: "step-start" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "text", timestamp: Date.now(), sessionID: sid, part: { type: "text", text: "all done" } }) + "\\n");
}
`;

function setupOpencodeHome(opts: {
  helpMode?: string;
  extraFlags?: string[];
  compat?: string;
  bin?: string;
  timeoutSec?: number;
  profileEnv?: Record<string, string>;
} = {}): { probeLog: string; bin: string } {
  const bin = opts.bin ?? join(home, "fake-opencode.cjs");
  writeFileSync(bin, FAKE_OPENCODE_BODY);
  chmodSync(bin, 0o755);
  const probeLog = join(home, "probe-log.jsonl");
  const executor: Record<string, unknown> = { bin, extra_flags: opts.extraFlags ?? [] };
  if (opts.compat !== undefined) executor.compat = opts.compat;
  writeFileSync(join(home, "config.json"), JSON.stringify({
    executors: { opencode: executor },
    profiles: {
      oc: {
        executor: "opencode",
        env: {
          PATH: process.env.PATH ?? "",
          FAKE_HELP_MODE: opts.helpMode ?? "v1",
          FAKE_PROBE_LOG: probeLog,
          ...(opts.profileEnv ?? {}),
        },
        cost: "free",
      },
    },
    notify: { feishu_webhook_url: "https://example.invalid/hook", dry_run: true },
    defaults: { profile: "oc", timeout_sec: opts.timeoutSec ?? 30 },
  }));
  return { probeLog, bin };
}

function probeLines(path: string): Array<{ argv: string[]; cwd: string }> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { argv: string[]; cwd: string });
}

function logEvents(logPath: string): Array<Record<string, unknown>> {
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; }
  });
}

async function runOpencodeTask(): Promise<{ id: string; status: string; error?: string; logPath: string; events: Array<Record<string, unknown>> }> {
  const r = await submit({ prompt: "hello", project_path: home });
  const id = (r as { task_id: string }).task_id;
  const status = await waitForTerminal(id);
  const t = openStore(join(home, "tasks.db")).getTask(id) as { error?: string; log_path: string };
  return { id, status, error: t.error, logPath: t.log_path, events: logEvents(t.log_path) };
}

suite("integration: opencode compat 探测（探能力，不探版本号）", () => {
  it("auto + 1.x help（stderr）→ 不加 --standalone，探测恰好一次", async () => {
    const { probeLog } = setupOpencodeHome({ helpMode: "v1" });
    const { status, events } = await runOpencodeTask();
    expect(status).toBe("completed");
    const probes = events.filter((e) => e.event === "compat_probe");
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({ source: "auto", result: "v1" });
    const spawn = events.find((e) => e.event === "spawn") as { argv: string[] };
    expect(spawn.argv).not.toContain("--standalone");
    // 探的就是 `run --help`，且只探一次（缓存 + 不重复探测）
    expect(probeLines(probeLog).filter((l) => l.argv[1] === "--help")).toHaveLength(1);
  }, 20_000);

  it("auto + 2.x help（stdout）→ 恰好追加一个 --standalone", async () => {
    const { probeLog } = setupOpencodeHome({ helpMode: "v2" });
    const { status, events } = await runOpencodeTask();
    expect(status).toBe("completed");
    expect(events.filter((e) => e.event === "compat_probe")).toHaveLength(1);
    const spawn = events.find((e) => e.event === "spawn") as { argv: string[] };
    expect(spawn.argv.filter((a) => a === "--standalone")).toHaveLength(1);
    expect(spawn.argv[spawn.argv.length - 1]).toBe("--standalone");
    expect(probeLines(probeLog).filter((l) => l.argv[1] === "--help")).toHaveLength(1);
  }, 20_000);

  it("auto + 探测非 0 退出 → 任务 failed（带 bin 路径 + 逃生口令），不 spawn、不重试", async () => {
    const { probeLog, bin } = setupOpencodeHome({ helpMode: "fail" });
    const { status, error, events } = await runOpencodeTask();
    expect(status).toBe("failed");
    expect(error).toContain(bin);
    expect(error).toContain("AGENT_EX_OPENCODE_COMPAT");
    expect(error).toContain("config set executors.opencode.compat");
    // 探测失败**不重试**、agent 一次都没起
    expect(events.find((e) => e.event === "spawn")).toBeUndefined();
    expect(probeLines(probeLog).filter((l) => l.argv[1] === "--help")).toHaveLength(1);
    expect(events.filter((e) => e.event === "compat_probe")).toHaveLength(1);
  }, 20_000);

  it("auto + 探测超时 → failed，文案点名超时与可调阈值", async () => {
    process.env.AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS = "800";
    try {
      const { probeLog } = setupOpencodeHome({ helpMode: "hang" });
      const { status, error, events } = await runOpencodeTask();
      expect(status).toBe("failed");
      expect(error).toMatch(/timed out/i);
      expect(error).toContain("AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS");
      expect(events.find((e) => e.event === "spawn")).toBeUndefined();
      expect(probeLines(probeLog).filter((l) => l.argv[1] === "--help")).toHaveLength(1);
    } finally {
      delete process.env.AGENT_EX_OPENCODE_PROBE_TIMEOUT_MS;
    }
  }, 20_000);

  it("auto + help 两路都空 → failed（不知道就不猜）", async () => {
    const { bin } = setupOpencodeHome({ helpMode: "empty" });
    const { status, error } = await runOpencodeTask();
    expect(status).toBe("failed");
    expect(error).toContain(bin);
    expect(error).toContain("AGENT_EX_OPENCODE_COMPAT");
  }, 20_000);

  it("非法 env 值 → fail fast（任务 failed、列出合法值、一次探测都不跑）", async () => {
    process.env.AGENT_EX_OPENCODE_COMPAT = "V2";
    try {
      const { probeLog } = setupOpencodeHome({ helpMode: "v2" });
      const { status, error, events } = await runOpencodeTask();
      expect(status).toBe("failed");
      for (const v of ["auto", "v1", "v2"]) expect(error).toContain(v);
      expect(probeLines(probeLog)).toEqual([]);
      expect(events.find((e) => e.event === "spawn")).toBeUndefined();
    } finally {
      delete process.env.AGENT_EX_OPENCODE_COMPAT;
    }
  }, 20_000);

  it("config 显式 compat=v2 → 不探测、直接加 --standalone", async () => {
    const { probeLog } = setupOpencodeHome({ helpMode: "v1", compat: "v2" });
    const { status, events } = await runOpencodeTask();
    expect(status).toBe("completed");
    const spawn = events.find((e) => e.event === "spawn") as { argv: string[] };
    expect(spawn.argv.filter((a) => a === "--standalone")).toHaveLength(1);
    // 显式值是逃生舱：探测一次都不能跑（否则探测失败会把它拦下来）
    expect(probeLines(probeLog).filter((l) => l.argv[1] === "--help")).toEqual([]);
    const probes = events.filter((e) => e.event === "compat_probe");
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({ source: "config", result: "v2" });
  }, 20_000);

  it("env 优先于 config：env=v1 + config=v2 → 不加 --standalone", async () => {
    process.env.AGENT_EX_OPENCODE_COMPAT = "v1";
    try {
      const { probeLog } = setupOpencodeHome({ helpMode: "v2", compat: "v2" });
      const { status, events } = await runOpencodeTask();
      expect(status).toBe("completed");
      const spawn = events.find((e) => e.event === "spawn") as { argv: string[] };
      expect(spawn.argv).not.toContain("--standalone");
      expect(probeLines(probeLog).filter((l) => l.argv[1] === "--help")).toEqual([]);
      expect(events.filter((e) => e.event === "compat_probe")[0]).toMatchObject({ source: "env", result: "v1" });
    } finally {
      delete process.env.AGENT_EX_OPENCODE_COMPAT;
    }
  }, 20_000);

  it("extra_flags 里有 --server → 不追加 --standalone（2.x 两者互斥），并留一条事件", async () => {
    const { events, status } = await (async () => {
      setupOpencodeHome({ helpMode: "v2", extraFlags: ["--auto", "--server", "http://127.0.0.1:1"] });
      return runOpencodeTask();
    })();
    expect(status).toBe("completed");
    const spawn = events.find((e) => e.event === "spawn") as { argv: string[] };
    expect(spawn.argv).toContain("--server");
    expect(spawn.argv).not.toContain("--standalone");
    expect(events.some((e) => e.event === "compat_server_override")).toBe(true);
  }, 20_000);

  it("用户手写的 --standalone 在 compat=v1 下被剔除（否则 1.x 必然 exit 1）", async () => {
    setupOpencodeHome({ helpMode: "v1", compat: "v1", extraFlags: ["--auto", "--standalone"] });
    const { status, events } = await runOpencodeTask();
    expect(status).toBe("completed");
    const spawn = events.find((e) => e.event === "spawn") as { argv: string[] };
    expect(spawn.argv).not.toContain("--standalone");
    expect(spawn.argv).toContain("--auto");
  }, 20_000);

  it("只在 opencode executor 下探测：claude 任务一次探测都不跑", async () => {
    const probeLog = join(home, "probe-log.jsonl");
    writeFileSync(join(home, "config.json"), JSON.stringify({
      executors: { claude: { bin: fakeAgent, extra_flags: [] } },
      profiles: {
        c: { executor: "claude", env: { PATH: process.env.PATH ?? "", FAKE_PROBE_LOG: probeLog }, cost: "free" },
      },
      notify: { feishu_webhook_url: "https://example.invalid/hook", dry_run: true },
      defaults: { profile: "c", timeout_sec: 30 },
    }));
    const { status, events } = await runOpencodeTask();
    expect(status).toBe("completed");
    expect(probeLines(probeLog)).toEqual([]);
    expect(events.find((e) => e.event === "compat_probe")).toBeUndefined();
  }, 20_000);

  it("compat_probe 事件带 bin 与 result（spec §9.3 的形状，事后归因要靠它）", async () => {
    const { bin } = setupOpencodeHome({ helpMode: "v1" });
    const { events } = await runOpencodeTask();
    const probes = events.filter((e) => e.event === "compat_probe");
    expect(probes).toHaveLength(1);
    expect(probes[0]).toMatchObject({ bin, result: "v1", source: "auto" });
  });

  it("compat=v2 撞 1.x（bin 拒绝 --standalone）→ failed，error 自带旗标上下文，完整 CLI 原文在任务日志里", async () => {
    setupOpencodeHome({ helpMode: "v1", compat: "v2", profileEnv: { FAKE_REJECT_STANDALONE: "1" } });
    const { status, error, logPath } = await runOpencodeTask();
    expect(status).toBe("failed");
    // ⚠️ 断言的是 **runner 自带的**旗标上下文，不是 CLI 原文：
    // 1.x 的帮助 > 2048B，stderrTail 只留末 2048B ⇒ 首行 "opencode run [message..]" 必被截掉。
    expect(error).toContain("--standalone");
    expect(error).toContain("AGENT_EX_OPENCODE_COMPAT");
    // 完整 CLI 原文在任务日志里（stderr 全量逐块写入，不截断）
    expect(readFileSync(logPath, "utf8")).toContain("opencode run [message..]");
  });

  it("探测与 spawn 同构：探测的 cwd 是 task.project_path（不是 runner 自己的 cwd）", async () => {
    // 判据：bin 只在 cwd 里有 help-v2.marker 时才报 2.x。project_path = home（测试进程 cwd 是仓库根，
    // 那里没有标记文件）⇒ 探到 v2 就证明探测确实跑在 project_path 下。
    writeFileSync(join(home, "help-v2.marker"), "1");
    const { probeLog } = setupOpencodeHome({ helpMode: "v2-if-marker" });
    const { status, events } = await runOpencodeTask();
    expect(status).toBe("completed");
    const spawn = events.find((e) => e.event === "spawn") as { argv: string[] };
    expect(spawn.argv[spawn.argv.length - 1]).toBe("--standalone");
    // macOS 的 /tmp 是 /private/tmp 的软链 ⇒ 比 realpath，否则这条断言会假红
    const projReal = realpathSync(home);
    const probes = probeLines(probeLog).filter((l) => l.argv[1] === "--help");
    expect(probes).toHaveLength(1);
    expect(probes[0].cwd).toBe(projReal);
    // 真正跑任务的那次调用也在同一个 cwd（两次同构）
    expect(probeLines(probeLog).every((l) => l.cwd === projReal)).toBe(true);
  }, 20_000);

  it("profile 的 {env:VAR} 缺失 → 任务落 failed（不是卡在 running），且不 spawn 探测", async () => {
    // 评审 F5：`buildAgentEnv` 抛错原先会冒泡到 `main().catch` 的 process.exit(1)，
    // 那条路径不 finalize ⇒ 任务永远停在 running（2026-11-15 那类「没人知道它没了」）。
    // 判据：状态必须是 failed，error 点名缺失的变量，且探测**一次都没跑**（配置错就先别探）。
    const { probeLog } = setupOpencodeHome({
      helpMode: "v2",
      profileEnv: { UNRESOLVABLE: "{env:AFEX_MISSING_PROFILE_VAR}" },
    });
    const { status, error, events } = await runOpencodeTask();
    expect(status).toBe("failed");
    expect(error).toContain("AFEX_MISSING_PROFILE_VAR");
    expect(probeLines(probeLog)).toHaveLength(0);
    expect(events.some((e) => e.event === "spawn")).toBe(false);
  });

  it("显式 compat 下 {env:VAR} 缺失 → 同样落 failed（覆盖 spawn 前那次 env 构造）", async () => {
    // 上一条走的是「探测前」那处 buildAgentEnv；显式 compat 跳过探测 ⇒ 只剩 attempt 循环里那处。
    // 两处都必须 finalize，否则这条会以 running 结束（跑到底才发现）。
    const { probeLog } = setupOpencodeHome({
      compat: "v1",
      profileEnv: { UNRESOLVABLE: "{env:AFEX_MISSING_PROFILE_VAR2}" },
    });
    const { status, error, events } = await runOpencodeTask();
    expect(status).toBe("failed");
    expect(error).toContain("AFEX_MISSING_PROFILE_VAR2");
    expect(probeLines(probeLog)).toHaveLength(0);
    expect(events.some((e) => e.event === "spawn")).toBe(false);
  });

  // ── review-5 F2：探测阶段不得解析 {model:zen-free} ──
  // 一次解析 = 一次模型列表网络往返（上限 5s）；`run --help` 实测不读配置 ⇒ 探测前解析纯属白付。
  // 观测手段：NODE_OPTIONS --import 只给 **runner 进程** 注入 fetch 计数桩
  // （spawnDetachedRunner 继承 process.env；agent 的 env 由 buildAgentEnv 重建、不含 NODE_OPTIONS，
  // 所以计数只反映 runner 自己的解析，不含 agent 侧任何行为）。
  // 判据「一次任务恰好解析一次」：1 = attempt 前那次（必需）；2 = 有人把解析挪回探测之前（F2 复发）。
  const ZF_FETCH_STUB = [
    `import fs from "node:fs";`,
    `globalThis.fetch = async () => {`,
    `  try { fs.appendFileSync(process.env.ZF_FETCH_LOG, "1\\n"); } catch {}`,
    `  return new Response(JSON.stringify({ data: [{ id: "mimo-test-free" }] }), { status: 200 });`,
    `};`,
  ].join("\n");

  async function runZenFreeWithCounter(compat: "auto" | "v1") {
    const log = join(home, "zf-fetch.log");
    const stub = join(home, "zf-fetch-stub.mjs");
    writeFileSync(stub, ZF_FETCH_STUB);
    const prevOptions = process.env.NODE_OPTIONS;
    const prevLog = process.env.ZF_FETCH_LOG;
    process.env.NODE_OPTIONS = `${prevOptions ? `${prevOptions} ` : ""}--import ${pathToFileURL(stub).href}`;
    process.env.ZF_FETCH_LOG = log;
    try {
      setupOpencodeHome({
        helpMode: "v1",
        compat,
        profileEnv: { OPENCODE_CONFIG_CONTENT: '{"model":"{model:zen-free}"}' },
      });
      const res = await runOpencodeTask();
      const fetches = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
      return { ...res, fetches };
    } finally {
      if (prevOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = prevOptions;
      if (prevLog === undefined) delete process.env.ZF_FETCH_LOG; else process.env.ZF_FETCH_LOG = prevLog;
    }
  }

  for (const compat of ["v1", "auto"] as const) {
    it(`compat=${compat} + zen-free profile：探测不为 {model:zen-free} 付网络往返（整任务只解析一次）`, async () => {
      const { status, events, fetches } = await runZenFreeWithCounter(compat);
      expect(status).toBe("completed");
      // 桩真的生效、占位符真的被替换（否则「只解析一次」是空断言）
      expect(events.find((e) => e.event === "zen_model")).toMatchObject({ model: "opencode/mimo-test-free" });
      expect(fetches).toBe(1);
    }, 20_000);
  }
});
